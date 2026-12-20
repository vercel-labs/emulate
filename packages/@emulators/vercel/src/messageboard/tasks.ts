import { createHash, randomUUID } from "node:crypto";
import type { Context, RouteContext } from "@emulators/core";
import type { Actor, Board, Channel, Labels, Message, TaskRecord, TaskState, Thread } from "./types.js";
import type { Identity, Session } from "./context.js";
import {
  boardOf,
  bodyOf,
  canOf,
  canWrite,
  emit,
  fail,
  identityOf,
  mayRead,
  now,
  sessionOf,
  teamOf,
} from "./context.js";
import { messageId, showMessage, taskViewOf } from "./views.js";
import { principalKey, startThread } from "./writes.js";
import { resolveAttachments } from "./attachments.js";
import { ApiFault } from "./faults.js";

const TASK_LABEL = "board.task";
const PROFILE = /^[A-Za-z][A-Za-z0-9-]{0,31}$/;
const LABEL = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
const CLIENT_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const LEASE_MIN_S = 30;
const LEASE_MAX_S = 3600;
const LEASE_DEFAULT_S = 900;
const NEEDS_MAX = 20;
const BATCH_MAX = 100;
const OPEN_STATES: TaskState[] = ["waiting", "ready", "claimed", "blocked"];
const FINISHED: TaskState[] = ["completed", "failed", "canceled"];

const timers = new Map<string, { timer: ReturnType<typeof setTimeout>; epoch: number; token: string }>();

function isFailure(value: unknown): value is Response {
  return value instanceof Response;
}

function cloneTask(task: TaskRecord): TaskRecord {
  return {
    ...task,
    needs: [...task.needs],
    claim: task.claim ? { ...task.claim, ...(task.claim.actorRef ? { actorRef: task.claim.actorRef } : {}) } : null,
    blocked: task.blocked ? { ...task.blocked } : null,
  };
}

function lapsed(task: TaskRecord, at = Date.now()): boolean {
  return task.state === "claimed" && task.claim !== null && Date.parse(task.claim.until) <= at;
}

function stateNow(task: TaskRecord, at = Date.now()): TaskState {
  return lapsed(task, at) ? "ready" : task.state;
}

function finished(task: TaskRecord): boolean {
  return FINISHED.includes(task.state);
}

function leaseOf(value: unknown): number {
  const seconds = value === undefined || value === null ? LEASE_DEFAULT_S : Number(value);
  if (!Number.isFinite(seconds) || seconds < LEASE_MIN_S || seconds > LEASE_MAX_S)
    throw new ApiFault(400, "invalid_request", `lease: a lease is ${LEASE_MIN_S} to ${LEASE_MAX_S} seconds`);
  return Math.round(seconds);
}

function validLabels(value: Record<string, unknown>): boolean {
  const entries = Object.entries(value);
  return (
    entries.length <= 16 &&
    entries.every(([key, label]) => LABEL.test(key) && typeof label === "string" && label.length <= 200)
  );
}

function normalizeRef(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (value.startsWith("thr_")) return value;
  const message = /^msg_([0-9a-f-]{36})_([1-9]\d*)$/.exec(value);
  if (message) return message[2] === "1" ? `thr_${message[1]}` : null;
  return null;
}

function canPostIn(session: Session, board: Board, identity: Identity, name: string): boolean {
  const known = session.ms.channels.findBy("boardId", board.uid).find((channel) => channel.name === name);
  if (known) return canWrite(session, board, identity.who, "post", name);
  return canOf(session, board, identity.who, name).includes("post");
}

function channelOfThread(session: Session, thread: Thread): Channel | undefined {
  return session.ms.channels.findOneBy("uid", thread.channelId);
}

function rootOfThread(session: Session, thread: Thread): Message | undefined {
  return session.ms.messages.findOneBy("uid", messageId(thread.uid, 1));
}

function taskOfThread(
  session: Session,
  board: Board,
  threadId: string,
): {
  thread: Thread;
  channel: Channel;
  root: Message;
  task: TaskRecord;
} {
  const thread = session.ms.threads.findOneBy("uid", threadId);
  if (!thread || thread.boardId !== board.uid)
    throw new ApiFault(404, "message_not_found", `message not found: ${threadId}`);
  const channel = channelOfThread(session, thread);
  const root = rootOfThread(session, thread);
  if (!channel || !root || !root.task) throw new ApiFault(404, "not_a_task", `${threadId} isn't a task`);
  return { thread, channel, root, task: root.task };
}

function threadFor(session: Session, board: Board, ref: unknown): Thread {
  const threadId = normalizeRef(ref);
  const thread = threadId === null ? undefined : session.ms.threads.findOneBy("uid", threadId);
  if (!thread || thread.boardId !== board.uid)
    throw new ApiFault(404, "message_not_found", `message not found: ${String(ref)}`);
  return thread;
}

/** Whether `identity` may change a task: the actor that made it, its principal as itself, or manage. */
function owns(session: Session, board: Board, identity: Identity, channel: Channel, task: TaskRecord): boolean {
  if (canWrite(session, board, identity.who, "manage", channel.name)) return true;
  const principal = principalKey(identity.actor);
  if (task.owner !== principal) return false;
  if (identity.actor.id === principal) return true;
  return task.by === identity.actor.id;
}

function requireOwner(session: Session, board: Board, identity: Identity, channel: Channel, task: TaskRecord): void {
  // Changing a task writes its board.task label: a grant that no longer allows labelling ends these actions.
  if (!canWrite(session, board, identity.who, "label", channel.name))
    throw new ApiFault(403, "forbidden", "changing a task takes label at its channel");
  if (!owns(session, board, identity, channel, task))
    throw new ApiFault(403, "task_not_owned", "this task is someone else's to change");
}

function ownActor(owner: string, value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !value.startsWith(`${owner}+`) || !PROFILE.test(value.slice(owner.length + 1)))
    throw new ApiFault(
      400,
      "invalid_request",
      `for: a task is assigned to one of its owner's profiles, ${owner}+<profile>, got ${String(value)}`,
    );
  return value;
}

/** Emits a task's change and keeps its root wearing the state. */
function record(
  session: Session,
  board: Board,
  channel: Channel,
  thread: Thread,
  message: Message,
  task: TaskRecord,
  actor: Actor,
  type: string,
  from?: TaskState,
): void {
  const snapshot = cloneTask(task);
  const labels = { ...message.labels, [TASK_LABEL]: task.state };
  session.ms.messages.update(message.id, { task: cloneTask(task), labels });
  message.task = task;
  message.labels = labels;
  const diff = from !== undefined && from !== task.state ? { [TASK_LABEL]: { from, to: task.state } } : undefined;
  emit(session, board, channel, {
    type,
    actor,
    threadId: thread.uid,
    message: 1,
    messageId: messageId(thread.uid, 1),
    task: snapshot,
    ...(diff ? { labels: diff } : {}),
  });
}

function armExpiry(
  session: Session,
  board: Board,
  channel: Channel,
  thread: Thread,
  message: Message,
  task: TaskRecord,
): void {
  const kept = timers.get(message.uid);
  if (kept) clearTimeout(kept.timer);
  timers.delete(message.uid);
  if (!task.claim) return;
  const token = task.claim.token;
  const epoch = task.epoch;
  const actor = task.claim.actorRef ?? message.createdBy;
  const delay = Date.parse(task.claim.until) - Date.now();
  if (!Number.isFinite(delay) || delay <= 0) return;
  const timer = setTimeout(() => {
    timers.delete(message.uid);
    const current = session.ms.messages.findOneBy("uid", message.uid);
    const held = current?.task;
    if (!current || !held || held.state !== "claimed" || held.epoch !== epoch || held.claim?.token !== token) return;
    if (Date.parse(held.claim.until) > Date.now()) return;
    const from = held.state;
    held.state = "ready";
    held.claim = null;
    record(session, board, channel, thread, current, held, actor, "task.expired", from);
  }, delay + 5);
  timer.unref?.();
  timers.set(message.uid, { timer, epoch, token });
}

/** Folds a claim onto a task: an expired one first when a lease ran out, then the claim. */
function claiming(
  session: Session,
  board: Board,
  channel: Channel,
  thread: Thread,
  message: Message,
  task: TaskRecord,
  identity: Identity,
  lease: number,
  token: string,
): { epoch: number; until: string } {
  if (task.state === "claimed") {
    const from = task.state;
    task.state = "ready";
    task.claim = null;
    record(session, board, channel, thread, message, task, identity.actor, "task.expired", from);
  }
  const epoch = task.epoch + 1;
  const until = new Date(Date.now() + lease * 1000).toISOString();
  const from = task.state;
  task.state = "claimed";
  task.epoch = epoch;
  task.claim = { actor: identity.actor.id, until, token, actorRef: identity.actor };
  record(session, board, channel, thread, message, task, identity.actor, "task.claimed", from);
  return { epoch, until };
}

function claimable(task: TaskRecord, identity: Identity): void {
  if (task.state === "waiting")
    throw new ApiFault(409, "task_waiting", `this task waits for ${task.needs.map((need) => `#${need}`).join(", ")}`);
  if (task.state === "blocked")
    throw new ApiFault(409, "task_blocked", `this task is held for a person: ${task.blocked?.reason ?? ""}`);
  if (finished(task)) throw new ApiFault(409, "task_finished", `this task is ${task.state}`);
  if (task.for !== null && !(task.for === identity.actor.id && task.owner === principalKey(identity.actor)))
    throw new ApiFault(409, "task_assigned", `this task is assigned to ${task.for}`);
  if (task.state === "claimed" && !lapsed(task))
    throw new ApiFault(409, "task_claimed", `this task is claimed until ${task.claim?.until ?? ""}`);
}

function fenced(task: TaskRecord, epoch: unknown, token: unknown): void {
  if (
    task.state !== "claimed" ||
    !task.claim ||
    task.epoch !== Number(epoch) ||
    Date.parse(task.claim.until) <= Date.now() ||
    task.claim.token !== String(token)
  )
    throw new ApiFault(409, "claim_lost", "this claim is over: claim the task again");
}

function needsFor(
  session: Session,
  board: Board,
  identity: Identity,
  refs: unknown,
  self: string | null,
): { ids: string[]; completed: boolean } {
  if (refs === undefined || refs === null) return { ids: [], completed: true };
  if (!Array.isArray(refs)) throw new ApiFault(400, "invalid_needs", "needs is a list of tasks");
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const ref of refs) {
    const threadId = normalizeRef(ref);
    if (threadId === null) throw new ApiFault(400, "invalid_needs", `needs: ${String(ref)} isn't a task`);
    if (threadId === self) throw new ApiFault(400, "invalid_needs", `needs: ${String(ref)} is the task itself`);
    if (seen.has(threadId)) continue;
    seen.add(threadId);
    ids.push(threadId);
  }
  if (ids.length > NEEDS_MAX)
    throw new ApiFault(400, "invalid_needs", `needs: a task waits for at most ${NEEDS_MAX} tasks`);
  let completed = true;
  for (const threadId of ids) {
    const thread = session.ms.threads.findOneBy("uid", threadId);
    const channel = thread ? channelOfThread(session, thread) : undefined;
    const root = thread ? rootOfThread(session, thread) : undefined;
    if (
      !thread ||
      thread.boardId !== board.uid ||
      !channel ||
      !root?.task ||
      !mayRead(session, board, identity.who, channel)
    )
      throw new ApiFault(400, "invalid_needs", `needs: #${threadId} isn't a task`);
    if (root.task.state === "canceled")
      throw new ApiFault(400, "invalid_needs", `needs: #${threadId} was canceled: it can never complete`);
    if (root.task.state !== "completed") completed = false;
  }
  return { ids, completed };
}

function acyclic(session: Session, id: string, added: string[]): void {
  const reached = new Map(added.map((need) => [need, need]));
  let level = [...added];
  while (level.length > 0) {
    const next: string[] = [];
    for (const at of level) {
      const root = session.ms.messages.findOneBy("uid", messageId(at, 1));
      const task = root?.task;
      if (!task) continue;
      for (const need of task.needs) {
        if (need === id)
          throw new ApiFault(
            400,
            "invalid_needs",
            `needs: #${reached.get(at)} waits for #${id} already: they would wait for each other`,
          );
        if (reached.has(need)) continue;
        reached.set(need, reached.get(at)!);
        next.push(need);
      }
    }
    if (reached.size > 500)
      throw new ApiFault(400, "invalid_needs", "needs: too many tasks behind it to check that none waits for this one");
    level = next;
  }
}

function readyDependents(session: Session, board: Board, completed: Thread, actor: Actor): void {
  for (const message of session.ms.messages.findBy("boardId", board.uid)) {
    const task = message.task;
    if (!task || message.sequence !== 1 || task.state !== "waiting" || !task.needs.includes(completed.uid)) continue;
    const satisfied = task.needs.every(
      (need) => session.ms.messages.findOneBy("uid", messageId(need, 1))?.task?.state === "completed",
    );
    if (!satisfied) continue;
    const thread = session.ms.threads.findOneBy("uid", message.threadId);
    const channel = thread ? channelOfThread(session, thread) : undefined;
    if (!thread || !channel) continue;
    const from = task.state;
    task.state = "ready";
    record(session, board, channel, thread, message, task, actor, "task.ready", from);
  }
}

function taskItem(session: Session, thread: Thread, task: TaskRecord): Record<string, unknown> {
  const root = rootOfThread(session, thread)!;
  return {
    id: thread.uid,
    channelId: thread.channelId,
    messageCount: thread.messageCount,
    lastActivityAt: thread.lastActivityAt,
    ...(thread.lastMessage ? { lastMessage: thread.lastMessage } : {}),
    message: showMessage(session.ms, root),
    ...taskViewOf(task),
  };
}

function nextClaimable(
  session: Session,
  board: Board,
  identity: Identity,
  channelName: string,
  labels: Record<string, string>,
  from: string[],
): { thread: Thread; channel: Channel; root: Message } | null {
  const subtree = channelName.endsWith("/");
  const path = subtree ? channelName.slice(0, -1) : channelName;
  const owners = new Set([principalKey(identity.actor), ...from]);
  const candidates: { thread: Thread; channel: Channel; root: Message }[] = [];
  for (const thread of session.ms.threads.findBy("boardId", board.uid)) {
    const channel = channelOfThread(session, thread);
    const root = rootOfThread(session, thread);
    if (!channel || !root?.task) continue;
    if (channel.name !== path && !(subtree && channel.name.startsWith(`${path}/`))) continue;
    if (!mayRead(session, board, identity.who, channel)) continue;
    // Claiming writes the task's board.task label, and a grant on this channel may be narrower than its parent's.
    if (!canWrite(session, board, identity.who, "label", channel.name)) continue;
    const task = root.task;
    if (stateNow(task) !== "ready") continue;
    if (task.for !== null && !(task.for === identity.actor.id && task.owner === principalKey(identity.actor))) continue;
    if (task.for === null && !owners.has(task.owner)) continue;
    if (!Object.entries(labels).every(([key, value]) => root.labels[key] === value)) continue;
    candidates.push({ thread, channel, root });
  }
  const order = new Map(session.ms.messages.all().map((message, at) => [message.uid, at]));
  candidates.sort((a, b) => (order.get(a.root.uid) ?? 0) - (order.get(b.root.uid) ?? 0));
  return candidates[0] ?? null;
}

type BatchSpec = {
  text: string;
  labels: Labels;
  forActor: string | null;
  external: string[];
  inside: number[];
  completed: boolean;
  attachments: ReturnType<typeof resolveAttachments>;
};

function planBatch(
  session: Session,
  board: Board,
  identity: Identity,
  specs: Array<Record<string, unknown>>,
): BatchSpec[] {
  const keys = new Map<string, number>();
  for (const [at, spec] of specs.entries()) {
    const key = spec.key;
    if (typeof key !== "string") continue;
    if (keys.has(key)) throw new ApiFault(400, "invalid_needs", `needs: two tasks of the batch have the key ${key}`);
    keys.set(key, at);
  }
  const plan: BatchSpec[] = [];
  for (const [at, spec] of specs.entries()) {
    const text = typeof spec.text === "string" ? spec.text : "";
    if (text.length === 0 || text.length > 10_000 || text.trim().length === 0)
      throw new ApiFault(400, "invalid_message", "A message is 1 to 10000 characters.");
    const labels =
      spec.labels && typeof spec.labels === "object" && !Array.isArray(spec.labels)
        ? (spec.labels as Record<string, unknown>)
        : {};
    if (!validLabels(labels)) throw new ApiFault(400, "invalid_label");
    if (Object.keys(labels).some((name) => name.startsWith("board.")))
      throw new ApiFault(400, "reserved_label", "Labels under board. are the board's own.");
    const forActor = ownActor(principalKey(identity.actor), spec.for);
    const refs = Array.isArray(spec.needs) ? (spec.needs as unknown[]) : [];
    const external: string[] = [];
    const inside: number[] = [];
    for (const ref of refs) {
      if (ref !== null && typeof ref === "object" && typeof (ref as { key?: unknown }).key === "string") {
        const other = keys.get((ref as { key: string }).key);
        if (other === undefined)
          throw new ApiFault(
            400,
            "invalid_needs",
            `needs: no task of the batch has the key ${(ref as { key: string }).key}`,
          );
        if (other === at) throw new ApiFault(400, "invalid_needs", "needs: the task waits for itself");
        inside.push(other);
      } else {
        const threadId = normalizeRef(ref);
        if (threadId === null) throw new ApiFault(400, "invalid_needs", `needs: ${String(ref)} isn't a task`);
        external.push(threadId);
      }
    }
    const checked = needsFor(session, board, identity, external, null);
    plan.push({
      text,
      labels: labels as Labels,
      forActor,
      external: checked.ids,
      inside,
      completed: checked.completed,
      attachments: resolveAttachments(session, board, identity, spec.attachments),
    });
  }
  const state = new Uint8Array(specs.length);
  const visit = (at: number): void => {
    if (state[at] === 2) return;
    if (state[at] === 1) throw new ApiFault(400, "invalid_needs", "needs: the tasks wait for each other");
    state[at] = 1;
    for (const next of plan[at]!.inside) visit(next);
    state[at] = 2;
  };
  for (let at = 0; at < specs.length; at += 1) visit(at);
  return plan;
}

/** Holds a task when anyone but its owner edits its root: the edit ends any claim. */
export function taskEdited(session: Session, board: Board, thread: Thread, message: Message, identity: Identity): void {
  const task = message.task;
  if (!task || message.sequence !== 1) return;
  const channel = channelOfThread(session, thread);
  if (!channel) return;
  if (owns(session, board, identity, channel, task)) return;
  const from = task.state;
  task.state = "blocked";
  task.claim = null;
  task.blocked = { kind: "edited", reason: `#${message.uid} was edited by ${identity.actor.id}` };
  record(session, board, channel, thread, message, task, identity.actor, "task.blocked", from);
}

export function taskRoutes(context: RouteContext): void {
  const session = sessionOf(context);
  const app = context.app;

  const identified = (c: Context): { identity: Identity; board: Board } | Response => {
    const team = teamOf(c, session.vs);
    const identity = identityOf(c, session, team);
    if (isFailure(identity)) return identity;
    const board = boardOf(c, session, identity);
    if (isFailure(board)) return board;
    return { identity, board };
  };

  const guarded =
    (handler: (c: Context) => Promise<Response> | Response) =>
    async (c: Context): Promise<Response> => {
      try {
        return await handler(c);
      } catch (error) {
        if (error instanceof ApiFault) return fail(c, error.status, error.code, error.message);
        throw error;
      }
    };

  app.get(
    "/v2/messageboard/boards/:board/tasks",
    guarded((c) => {
      const found = identified(c);
      if (isFailure(found)) return found;
      const { identity, board } = found;
      const wanted = c.req.query("state") ?? "open";
      if (!["open", "all", "ready", ...OPEN_STATES, "completed", "failed", "canceled"].includes(wanted))
        throw new ApiFault(400, "invalid_request", `state: ${wanted} isn't a task's state`);
      const channelName = c.req.query("channel");
      const subtree = channelName !== undefined && channelName.endsWith("/");
      const path = channelName === undefined ? null : subtree ? channelName.slice(0, -1) : channelName;
      const labelParams = [...(c.req.queries("label") ?? []), ...(c.req.queries("label[]") ?? [])].filter(
        (value): value is string => value !== undefined,
      );
      const labels = labelParams.map((value) => {
        const [key, val] = value.split("=", 2) as [string, string | undefined];
        return { key, value: val };
      });
      const owner = c.req.query("owner");
      const assignee = c.req.query("for");
      const needsRef = c.req.query("needs");
      const needed = needsRef === undefined ? null : normalizeRef(needsRef);
      if (needsRef !== undefined && needed === null) return c.json({ tasks: [], cursor: c.req.query("after") ?? "0" });
      const afterRef = c.req.query("cursor") ?? c.req.query("after");
      const after = afterRef === undefined ? null : normalizeRef(afterRef);
      if (afterRef !== undefined && after === null)
        throw new ApiFault(400, "invalid_cursor", `${afterRef} isn't a cursor`);
      const order = new Map(session.ms.messages.all().map((message, at) => [message.uid, at]));
      const afterRoot = after === null ? null : session.ms.messages.findOneBy("uid", messageId(after, 1));
      const afterAt = afterRoot ? (order.get(afterRoot.uid) ?? -1) : -1;
      const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 50) || 50, 1), 500);

      const rows: { thread: Thread; channel: Channel; root: Message; task: TaskRecord }[] = [];
      for (const thread of session.ms.threads.findBy("boardId", board.uid)) {
        const channel = channelOfThread(session, thread);
        const root = rootOfThread(session, thread);
        if (!channel || !root?.task) continue;
        if (!mayRead(session, board, identity.who, channel)) continue;
        if (path !== null && channel.name !== path && !(subtree && channel.name.startsWith(`${path}/`))) continue;
        const task = root.task;
        const state = stateNow(task);
        if (wanted === "open" && !OPEN_STATES.includes(state)) continue;
        if (wanted === "ready" && state !== "ready") continue;
        if (wanted !== "open" && wanted !== "all" && wanted !== "ready" && state !== wanted) continue;
        if (
          !labels.every(
            ({ key, value }) => root.labels[key] !== undefined && (value === undefined || root.labels[key] === value),
          )
        )
          continue;
        if (owner !== undefined && task.owner !== owner) continue;
        if (assignee !== undefined && task.for !== assignee) continue;
        if (needed !== null && !task.needs.includes(needed)) continue;
        if (afterAt >= 0 && (order.get(root.uid) ?? -1) <= afterAt) continue;
        rows.push({ thread, channel, root, task });
      }
      rows.sort((a, b) => (order.get(a.root.uid) ?? 0) - (order.get(b.root.uid) ?? 0));
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return c.json({
        tasks: page.map((row) => taskItem(session, row.thread, row.task)),
        cursor: page.length < limit || !last ? "" : last.thread.uid,
      });
    }),
  );

  app.post(
    "/v2/messageboard/boards/:board/tasks",
    guarded(async (c) => {
      const found = identified(c);
      if (isFailure(found)) return found;
      const { identity, board } = found;
      const body = await bodyOf(c);
      if (body === null) return fail(c, 400, "invalid_request", "The request body isn't JSON.");
      const actor = identity.actor;
      const owner = principalKey(actor);
      const forActor = ownActor(owner, body.for);

      if (body.threadId !== undefined || body.re !== undefined) {
        const thread = threadFor(session, board, body.threadId ?? body.re);
        const channel = channelOfThread(session, thread);
        const root = rootOfThread(session, thread);
        if (!channel || !root)
          throw new ApiFault(404, "message_not_found", `message not found: ${String(body.threadId ?? body.re)}`);
        if (!canWrite(session, board, identity.who, "label", channel.name)) throw new ApiFault(403, "forbidden");
        if (root.task) throw new ApiFault(409, "already_a_task", `#${thread.uid} is a task already`);
        const needs = needsFor(session, board, identity, body.needs, thread.uid);
        const claimRequested = body.claim !== undefined && body.claim !== null;
        const lease = claimRequested ? leaseOf(body.claim.leaseSeconds ?? body.lease) : LEASE_DEFAULT_S;
        if (claimRequested && needs.ids.length > 0 && !needs.completed)
          throw new ApiFault(409, "task_waiting", "the task would wait for its needs");
        if (claimRequested && forActor !== null && forActor !== actor.id)
          throw new ApiFault(409, "task_assigned", `the task would be assigned to ${forActor}`);
        const task: TaskRecord = {
          state: needs.ids.length > 0 ? "waiting" : "ready",
          owner,
          by: actor.id,
          for: forActor,
          needs: needs.ids,
          epoch: 0,
          claim: null,
          blocked: null,
          result: null,
          reason: null,
        };
        record(session, board, channel, thread, root, task, actor, "task.made", undefined);
        if (needs.ids.length > 0 && needs.completed) {
          const from = task.state;
          task.state = "ready";
          record(session, board, channel, thread, root, task, actor, "task.ready", from);
        }
        let claim: { epoch: number; until: string } | null = null;
        if (claimRequested) {
          const token = String(body.claim.claimToken ?? body.claimToken ?? randomUUID());
          claim = claiming(session, board, channel, thread, root, task, identity, lease, token);
          armExpiry(session, board, channel, thread, root, task);
        }
        return c.json({ task: taskItem(session, thread, task), ...(claim ? { claimed: true } : {}) });
      }

      const channelName = typeof body.channel === "string" ? body.channel : null;
      if (channelName === null) throw new ApiFault(400, "invalid_request", "A task names a channel or a thread");
      if (!/^[a-z0-9_-]+(\/[a-z0-9_-]+)*$/.test(channelName) || channelName.length > 80)
        throw new ApiFault(400, "invalid_channel_name");
      if (!canPostIn(session, board, identity, channelName)) throw new ApiFault(403, "forbidden");
      const text = typeof body.text === "string" ? body.text : "";
      if (text.length === 0 || text.length > 10_000 || text.trim().length === 0)
        throw new ApiFault(400, "invalid_message", "A message is 1 to 10000 characters.");
      const labels =
        body.labels && typeof body.labels === "object" && !Array.isArray(body.labels)
          ? (body.labels as Record<string, unknown>)
          : {};
      if (!validLabels(labels)) throw new ApiFault(400, "invalid_label");
      if (Object.keys(labels).some((key) => key.startsWith("board.")))
        throw new ApiFault(400, "reserved_label", "Labels under board. are the board's own.");
      const clientId = body.clientId;
      if (clientId !== undefined && (typeof clientId !== "string" || !CLIENT_ID.test(clientId)))
        throw new ApiFault(400, "invalid_client_id");
      if (typeof clientId === "string") {
        const again = session.ms.messages.findOneBy("clientKey", `${board.uid}|${owner}|${clientId}`);
        if (again) {
          if (again.sequence === 1 && again.task) {
            const thread = session.ms.threads.findOneBy("uid", again.threadId)!;
            return c.json({ task: taskItem(session, thread, again.task) });
          }
          throw new ApiFault(409, "duplicate_id", `a message already landed with the ID ${clientId}`);
        }
      }
      const needs = needsFor(session, board, identity, body.needs, null);
      const claimRequested = body.claim !== undefined && body.claim !== null;
      const lease = claimRequested ? leaseOf(body.claim.leaseSeconds ?? body.lease) : LEASE_DEFAULT_S;
      if (claimRequested && needs.ids.length > 0 && !needs.completed)
        throw new ApiFault(409, "task_waiting", "the task would wait for its needs");
      if (claimRequested && forActor !== null && forActor !== actor.id)
        throw new ApiFault(409, "task_assigned", `the task would be assigned to ${forActor}`);
      const attachments = resolveAttachments(session, board, identity, body.attachments);
      const existing = session.ms.channels.findBy("boardId", board.uid).find((channel) => channel.name === channelName);
      const channel =
        existing ??
        session.ms.channels.insert({
          uid: `chn_${randomUUID()}`,
          boardId: board.uid,
          name: channelName,
          createdAt: now(),
        });
      const made = startThread(session, board, channel, actor, text, labels as Labels, clientId, attachments);
      const thread = session.ms.threads.findOneBy("uid", (made.thread as { id: string }).id)!;
      const root = rootOfThread(session, thread)!;
      const task: TaskRecord = {
        state: needs.ids.length > 0 ? "waiting" : "ready",
        owner,
        by: actor.id,
        for: forActor,
        needs: needs.ids,
        epoch: 0,
        claim: null,
        blocked: null,
        result: null,
        reason: null,
      };
      root.task = task;
      record(session, board, channel, thread, root, task, actor, "task.made", undefined);
      if (needs.ids.length > 0 && needs.completed) {
        const from = task.state;
        task.state = "ready";
        record(session, board, channel, thread, root, task, actor, "task.ready", from);
      }
      let claim: { epoch: number; until: string } | null = null;
      if (claimRequested) {
        const token = String(body.claim.claimToken ?? body.claimToken ?? randomUUID());
        claim = claiming(session, board, channel, thread, root, task, identity, lease, token);
        armExpiry(session, board, channel, thread, root, task);
      }
      return c.json({ task: taskItem(session, thread, task), ...(claim ? { claimed: true } : {}) });
    }),
  );

  app.post(
    "/v2/messageboard/boards/:board/tasks/batch",
    guarded(async (c) => {
      const found = identified(c);
      if (isFailure(found)) return found;
      const { identity, board } = found;
      const body = await bodyOf(c);
      if (body === null) return fail(c, 400, "invalid_request", "The request body isn't JSON.");
      const channelName = typeof body.channel === "string" ? body.channel : null;
      if (channelName === null) throw new ApiFault(400, "invalid_request", "A batch names a channel");
      if (!canPostIn(session, board, identity, channelName)) throw new ApiFault(403, "forbidden");
      const specs = Array.isArray(body.tasks) ? (body.tasks as Array<Record<string, unknown>>) : [];
      if (specs.length === 0) throw new ApiFault(400, "invalid_request", "A batch holds at least one task");
      if (specs.length > BATCH_MAX)
        throw new ApiFault(400, "batch_too_large", `a batch holds ${BATCH_MAX} tasks at most`);

      const hash = createHash("sha256")
        .update(JSON.stringify({ channel: channelName, tasks: specs }))
        .digest("hex");
      const key = body.idempotencyKey ?? body.id;
      const receiptKey =
        typeof key === "string" ? `task-batch:${board.uid}:${principalKey(identity.actor)}:${key}` : null;
      if (receiptKey !== null) {
        const receipt = session.ms.receipts.findOneBy("key", receiptKey);
        if (receipt && receipt.boardId === board.uid) {
          const answer = JSON.parse(receipt.answer) as { hash: string; ids: string[] };
          if (answer.hash !== hash)
            throw new ApiFault(409, "duplicate_id", `the ID ${String(key)} already named a different batch`);
          // The receipt names threads, and a grant may have moved since: answer with the ones this caller still reads.
          const threads = answer.ids
            .map((id) => session.ms.threads.findOneBy("uid", id))
            .filter((thread): thread is Thread => thread !== undefined && thread.boardId === board.uid)
            .filter((thread) => {
              const channel = channelOfThread(session, thread);
              return (
                channel !== undefined &&
                rootOfThread(session, thread)?.task !== undefined &&
                mayRead(session, board, identity.who, channel)
              );
            });
          return c.json({
            tasks: threads.map((thread) => taskItem(session, thread, rootOfThread(session, thread)!.task!)),
          });
        }
      }

      const plan = planBatch(session, board, identity, specs);
      const existing = session.ms.channels.findBy("boardId", board.uid).find((channel) => channel.name === channelName);
      const channel =
        existing ??
        session.ms.channels.insert({
          uid: `chn_${randomUUID()}`,
          boardId: board.uid,
          name: channelName,
          createdAt: now(),
        });
      const actor = identity.actor;
      const roots = new Map<number, { thread: Thread; root: Message; task: TaskRecord }>();
      for (const at of specs.keys()) {
        const step = plan[at]!;
        const created = startThread(
          session,
          board,
          channel,
          actor,
          step.text,
          step.labels,
          undefined,
          step.attachments,
        );
        const thread = session.ms.threads.findOneBy("uid", (created.thread as { id: string }).id)!;
        const root = rootOfThread(session, thread)!;
        roots.set(at, {
          thread,
          root,
          task: {
            state: "waiting",
            owner: principalKey(actor),
            by: actor.id,
            for: step.forActor,
            needs: [],
            epoch: 0,
            claim: null,
            blocked: null,
            result: null,
            reason: null,
          },
        });
      }
      for (const [at] of specs.entries()) {
        const step = plan[at]!;
        const entry = roots.get(at)!;
        const needs = [...step.external, ...step.inside.map((other) => roots.get(other)!.thread.uid)];
        const task = entry.task;
        task.needs = needs;
        task.state = needs.length > 0 ? "waiting" : "ready";
        record(session, board, channel, entry.thread, entry.root, task, actor, "task.made", undefined);
        if (needs.length > 0 && step.completed && step.inside.length === 0) {
          const from = task.state;
          task.state = "ready";
          record(session, board, channel, entry.thread, entry.root, task, actor, "task.ready", from);
        }
      }
      if (receiptKey !== null) {
        session.ms.receipts.insert({
          uid: `rcp_${randomUUID()}`,
          boardId: board.uid,
          key: receiptKey,
          answer: JSON.stringify({ hash, ids: [...roots.values()].map((entry) => entry.thread.uid) }),
          at: now(),
        });
      }
      return c.json({
        tasks: [...roots.values()].map((entry) => taskItem(session, entry.thread, entry.task)),
      });
    }),
  );

  app.post(
    "/v2/messageboard/boards/:board/tasks/claim",
    guarded(async (c) => {
      const found = identified(c);
      if (isFailure(found)) return found;
      const { identity, board } = found;
      const body = await bodyOf(c);
      if (body === null) return fail(c, 400, "invalid_request", "The request body isn't JSON.");
      const channelName = typeof body.channel === "string" ? body.channel : "";
      if (channelName.length === 0) throw new ApiFault(400, "invalid_request", "A ready claim names a channel");
      const labels = body.labels && typeof body.labels === "object" ? (body.labels as Record<string, string>) : {};
      const from = Array.isArray(body.from) ? (body.from as string[]) : [];
      const lease = leaseOf(body.leaseSeconds ?? body.lease);
      const wait = Math.max(0, Math.min(Number(body.wait ?? 0) || 0, 300));
      const deadline = Date.now() + wait * 1000;
      for (;;) {
        const next = nextClaimable(session, board, identity, channelName, labels, from);
        if (next) {
          // Checked again here, after any wait: the grants that made this task claimable may have changed.
          if (!canWrite(session, board, identity.who, "label", next.channel.name))
            throw new ApiFault(403, "forbidden", "claiming a task takes label at its channel");
          const token = String(body.claimToken ?? randomUUID());
          const claim = claiming(
            session,
            board,
            next.channel,
            next.thread,
            next.root,
            next.root.task!,
            identity,
            lease,
            token,
          );
          armExpiry(session, board, next.channel, next.thread, next.root, next.root.task!);
          return c.json({ task: taskItem(session, next.thread, next.root.task!), claim: { ...claim, token } });
        }
        if (Date.now() >= deadline) return c.json({ task: null });
        await new Promise((resolve) => setTimeout(resolve, Math.min(250, Math.max(0, deadline - Date.now()))));
      }
    }),
  );

  app.post(
    "/v2/messageboard/boards/:board/tasks/:task/:action",
    guarded(async (c) => {
      const found = identified(c);
      if (isFailure(found)) return found;
      const { identity, board } = found;
      const action = c.req.param("action");
      const body = await bodyOf(c);
      if (body === null) return fail(c, 400, "invalid_request", "The request body isn't JSON.");
      const { thread, channel, root, task } = taskOfThread(session, board, c.req.param("task"));
      // Every action answers with the task's root message, so the channel has to be one this caller reads.
      if (!mayRead(session, board, identity.who, channel))
        throw new ApiFault(404, "channel_not_found", "channel_not_found");
      const actor = identity.actor;
      const proof = body.claimToken ?? body.token;

      switch (action) {
        case "claim": {
          if (!canWrite(session, board, identity.who, "label", channel.name)) throw new ApiFault(403, "forbidden");
          const lease = leaseOf(body.leaseSeconds ?? body.lease);
          claimable(task, identity);
          const token = String(body.claimToken ?? randomUUID());
          const claim = claiming(session, board, channel, thread, root, task, identity, lease, token);
          armExpiry(session, board, channel, thread, root, task);
          return c.json({ task: taskItem(session, thread, task), claim: { ...claim, token } });
        }
        case "renew": {
          const lease = leaseOf(body.leaseSeconds ?? body.lease);
          fenced(task, body.epoch, proof);
          const until = new Date(Date.now() + lease * 1000).toISOString();
          task.claim!.until = until;
          record(session, board, channel, thread, root, task, actor, "task.renewed");
          armExpiry(session, board, channel, thread, root, task);
          return c.json({ task: taskItem(session, thread, task) });
        }
        case "release": {
          fenced(task, body.epoch, proof);
          const from = task.state;
          task.state = "ready";
          task.claim = null;
          record(session, board, channel, thread, root, task, actor, "task.released", from);
          return c.json({ task: taskItem(session, thread, task) });
        }
        case "complete": {
          fenced(task, body.epoch, proof);
          let result: string | null = null;
          if (body.result !== undefined) {
            if (typeof body.result !== "string" || body.result.trim().length === 0 || body.result.length > 1000)
              throw new ApiFault(400, "invalid_request", "result: a task's result is 1 to 1000 characters");
            result = body.result;
          }
          const from = task.state;
          task.state = "completed";
          task.claim = null;
          task.result = result;
          record(session, board, channel, thread, root, task, actor, "task.completed", from);
          readyDependents(session, board, thread, actor);
          return c.json({ task: taskItem(session, thread, task) });
        }
        case "fail": {
          fenced(task, body.epoch, proof);
          const reason = typeof body.reason === "string" ? body.reason : "";
          if (reason.trim().length === 0)
            throw new ApiFault(400, "invalid_request", "reason: a task's reason isn't empty");
          const from = task.state;
          task.state = "failed";
          task.claim = null;
          task.reason = reason;
          record(session, board, channel, thread, root, task, actor, "task.failed", from);
          return c.json({ task: taskItem(session, thread, task) });
        }
        case "block": {
          const hasProof = body.epoch !== undefined && proof !== undefined;
          const reason = typeof body.reason === "string" ? body.reason : "";
          if (reason.trim().length === 0)
            throw new ApiFault(400, "invalid_request", "reason: a task's reason isn't empty");
          const kind = typeof body.kind === "string" ? body.kind : null;
          if (hasProof) {
            fenced(task, body.epoch, proof);
          } else {
            requireOwner(session, board, identity, channel, task);
            if (task.state === "claimed" && !lapsed(task))
              throw new ApiFault(
                409,
                "task_claimed",
                `this task is claimed until ${task.claim?.until ?? ""}: only its claim holds it`,
              );
            if (task.state === "blocked") throw new ApiFault(409, "task_blocked", "this task is held already");
            if (finished(task)) throw new ApiFault(409, "task_finished", `this task is ${task.state}`);
          }
          const from = task.state;
          task.state = "blocked";
          task.claim = null;
          task.blocked = { kind, reason };
          record(session, board, channel, thread, root, task, actor, "task.blocked", from);
          return c.json({ task: taskItem(session, thread, task) });
        }
        case "unblock": {
          requireOwner(session, board, identity, channel, task);
          if (finished(task)) throw new ApiFault(409, "task_finished", `this task is ${task.state}`);
          if (task.state !== "blocked") return c.json({ task: taskItem(session, thread, task) });
          const from = task.state;
          task.state = task.needs.length > 0 ? "waiting" : "ready";
          task.blocked = null;
          record(session, board, channel, thread, root, task, actor, "task.unblocked", from);
          if (task.needs.length > 0 && task.state === "waiting") {
            const done = task.needs.every(
              (need) => session.ms.messages.findOneBy("uid", messageId(need, 1))?.task?.state === "completed",
            );
            if (done) {
              const waiting = task.state;
              task.state = "ready";
              record(session, board, channel, thread, root, task, actor, "task.ready", waiting);
            }
          }
          return c.json({ task: taskItem(session, thread, task) });
        }
        case "reopen": {
          requireOwner(session, board, identity, channel, task);
          if (task.state === "completed" || task.state === "canceled")
            throw new ApiFault(409, "task_finished", `this task is ${task.state}`);
          if (task.state === "failed") {
            const from = task.state;
            task.state = "ready";
            task.reason = null;
            record(session, board, channel, thread, root, task, actor, "task.reopened", from);
          }
          return c.json({ task: taskItem(session, thread, task) });
        }
        case "assign": {
          requireOwner(session, board, identity, channel, task);
          if (finished(task)) throw new ApiFault(409, "task_finished", `this task is ${task.state}`);
          const assigned = ownActor(task.owner, body.for);
          if (task.for !== assigned) {
            const from = task.state;
            task.for = assigned;
            record(session, board, channel, thread, root, task, actor, "task.assigned", from);
          }
          return c.json({ task: taskItem(session, thread, task) });
        }
        case "needs": {
          requireOwner(session, board, identity, channel, task);
          if (finished(task)) throw new ApiFault(409, "task_finished", `this task is ${task.state}`);
          const over = lapsed(task);
          if (task.state === "claimed" && !over)
            throw new ApiFault(409, "task_claimed", `this task is claimed until ${task.claim?.until ?? ""}`);
          const needs = needsFor(session, board, identity, body.needs, thread.uid);
          const same = needs.ids.length === task.needs.length && needs.ids.every((need) => task.needs.includes(need));
          if (same) return c.json({ task: taskItem(session, thread, task) });
          acyclic(
            session,
            thread.uid,
            needs.ids.filter((need) => !task.needs.includes(need)),
          );
          if (over) {
            const from = task.state;
            task.state = "ready";
            task.claim = null;
            record(session, board, channel, thread, root, task, actor, "task.expired", from);
          }
          const from = task.state;
          task.needs = needs.ids;
          if (task.state !== "blocked") task.state = needs.ids.length > 0 ? "waiting" : "ready";
          record(session, board, channel, thread, root, task, actor, "task.needs_changed", from);
          if (needs.ids.length > 0 && needs.completed && task.state === "waiting") {
            const waiting = task.state;
            task.state = "ready";
            record(session, board, channel, thread, root, task, actor, "task.ready", waiting);
          }
          return c.json({ task: taskItem(session, thread, task) });
        }
        case "cancel": {
          requireOwner(session, board, identity, channel, task);
          if (task.state === "completed" || task.state === "canceled")
            throw new ApiFault(409, "task_finished", `this task is ${task.state}`);
          const reason = typeof body.reason === "string" ? body.reason : "";
          if (reason.trim().length === 0)
            throw new ApiFault(400, "invalid_request", "reason: a task's reason isn't empty");
          const from = task.state;
          task.state = "canceled";
          task.claim = null;
          task.blocked = null;
          task.reason = reason;
          record(session, board, channel, thread, root, task, actor, "task.canceled", from);
          return c.json({ task: taskItem(session, thread, task) });
        }
        default:
          return fail(c, 404, "not_found");
      }
    }),
  );
}
