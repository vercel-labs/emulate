import type { Context, RouteContext, Store } from "@emulators/core";
import type { ExpoFault, ExpoPushReceipt, ExpoPushTicket } from "../entities.js";
import {
  MAX_PAYLOAD_BYTES,
  MAX_RECEIPT_IDS,
  MAX_RECIPIENTS_PER_REQUEST,
  isExpoPushToken,
  isPlainObject,
  pushErrorMessage,
  readJsonBody,
  requestError,
  seededUuid,
  validateMessage,
} from "../helpers.js";
import { decideFault } from "../rules.js";
import { MAX_EXPO_MESSAGES, MAX_EXPO_REQUESTS, getConfig, getExpoStore, nextTicketOrdinal } from "../store.js";

interface Recipient {
  token: string;
  message: Record<string, unknown>;
  /** Original request message, used to lazily memoize payload-size checks once per message. */
  sourceMessage: Record<string, unknown>;
}

interface Decision {
  ticket: ExpoPushTicket;
  receipt: ExpoPushReceipt | null;
}

/** `Bearer`, one or more spaces or tabs, then the credential, with nothing after it. */
const BEARER = /^Bearer[ \t]+(\S+)$/i;

const UNAUTHORIZED_MESSAGE =
  "An access token is required to send push notifications for this project. Send it as Authorization: Bearer <token>.";

/**
 * With an `accessToken` in the seed, requests must present it as `Authorization: Bearer <token>`, the way Expo's
 * enhanced push security does. The scheme and the credential are matched as sent: a bare token without the scheme, or
 * a credential with anything after it, is refused.
 */
function isAuthorized(c: Context, store: Store): boolean {
  const required = getConfig(store).accessToken;
  if (required === null) return true;
  const credential = BEARER.exec(c.req.header("authorization") ?? "");
  return credential !== null && credential[1] === required;
}

/** Bytes the platform counts against the 4096 byte limit; `to` is not part of the payload. */
function payloadBytes(message: Record<string, unknown>): number {
  const { to: _to, ...payload } = message;
  return Buffer.byteLength(JSON.stringify(payload), "utf8");
}

/**
 * Recipients the request addresses, summed from each `to` length without copying a message per recipient.
 * `validateMessage` has already refused a missing or empty `to`, so a bare token counts as one recipient.
 */
function countRecipients(messages: Array<Record<string, unknown>>): number {
  let total = 0;
  for (const message of messages) {
    const to = message.to;
    total += Array.isArray(to) ? to.length : 1;
  }
  return total;
}

type Expansion = { ok: true; recipients: Recipient[] } | { ok: false; total: number };

/**
 * Splits each message into one recipient per token, keeping request order. The count is summed first, so a
 * request over `MAX_RECIPIENTS_PER_REQUEST` is refused before the first `{ ...message, to: token }` copy is
 * made.
 */
function expand(messages: Array<Record<string, unknown>>): Expansion {
  const total = countRecipients(messages);
  if (total > MAX_RECIPIENTS_PER_REQUEST) return { ok: false, total };

  const recipients: Recipient[] = [];
  for (const message of messages) {
    const to = message.to as string | string[];
    for (const token of Array.isArray(to) ? to : [to]) {
      recipients.push({ token, message: { ...message, to: token }, sourceMessage: message });
    }
  }
  return { ok: true, recipients };
}

export function pushRoutes(ctx: RouteContext): void {
  const { app, store } = ctx;
  const es = () => getExpoStore(store);

  function recordRequest(path: string, status: number, recipients: number, errorCode: string | null): number {
    const id = es().requests.insert({ path, status, recipients, error_code: errorCode }).id;
    es().requests.trim(MAX_EXPO_REQUESTS);
    return id;
  }

  function reject(c: Context, status: number, code: string, message: string, recipients = 0, details?: unknown) {
    recordRequest(new URL(c.req.url).pathname, status, recipients, code);
    return requestError(c, status, code, message, details);
  }

  app.post("/--/api/v2/push/send", async (c) => {
    if (!isAuthorized(c, store)) return reject(c, 401, "UNAUTHORIZED", UNAUTHORIZED_MESSAGE);

    const body = await readJsonBody(c);
    if (!body.ok) return reject(c, body.status, body.code, body.message);

    const list = Array.isArray(body.value) ? body.value : [body.value];
    if (list.length === 0) return reject(c, 400, "VALIDATION_ERROR", "Request body must not be an empty array");
    for (const message of list) {
      const violation = validateMessage(message);
      if (violation) return reject(c, 400, "VALIDATION_ERROR", violation);
    }

    const expanded = expand(list as Array<Record<string, unknown>>);
    if (!expanded.ok) {
      return reject(
        c,
        400,
        "PUSH_TOO_MANY_NOTIFICATIONS",
        `You are trying to send ${expanded.total} push notifications in one request. Send ${MAX_RECIPIENTS_PER_REQUEST} or fewer.`,
        expanded.total,
      );
    }
    const recipients = expanded.recipients;

    const byProject = new Map<string, string[]>();
    for (const { token } of recipients) {
      const project = es().devices.findOneBy("token", token)?.project;
      if (project) byProject.set(project, [...(byProject.get(project) ?? []), token]);
    }
    if (byProject.size > 1) {
      return reject(
        c,
        400,
        "PUSH_TOO_MANY_EXPERIENCE_IDS",
        "You are trying to send push notifications to different Expo experiences. Send each project in its own request.",
        recipients.length,
        Object.fromEntries(byProject),
      );
    }

    const config = getConfig(store);
    const payloadTooBigByMessage = new Map<Record<string, unknown>, boolean>();
    const isPayloadTooBig = (source: Record<string, unknown>): boolean => {
      const cached = payloadTooBigByMessage.get(source);
      if (cached !== undefined) return cached;
      const tooBig = payloadBytes(source) > MAX_PAYLOAD_BYTES;
      payloadTooBigByMessage.set(source, tooBig);
      return tooBig;
    };
    const decisions: Decision[] = [];
    for (const { token, message, sourceMessage } of recipients) {
      let ticketError: ExpoFault | null = null;
      if (!isExpoPushToken(token)) ticketError = { at: "ticket", error: "DeviceNotRegistered" };
      else if (isPayloadTooBig(sourceMessage)) ticketError = { at: "ticket", error: "MessageTooBig" };

      const fault = ticketError ?? decideFault(store, config, { token, message });

      if (fault?.at === "request") {
        return reject(
          c,
          fault.status ?? 429,
          fault.code ?? "TOO_MANY_REQUESTS",
          fault.message ?? "You are exceeding the request limit for this project. Retry with exponential backoff.",
          recipients.length,
        );
      }

      if (fault?.at === "ticket") {
        decisions.push({
          ticket: {
            status: "error",
            message: fault.message ?? pushErrorMessage(fault.error, token, "ticket"),
            details: { error: fault.error },
          },
          receipt: null,
        });
        continue;
      }

      const id = seededUuid(config.seed, nextTicketOrdinal(store));
      let receipt: ExpoPushReceipt = { status: "ok" };
      if (fault?.at === "receipt") {
        receipt = {
          status: "error",
          message: fault.message ?? pushErrorMessage(fault.error, token, "receipt"),
          details: { error: fault.error },
        };
      } else if (es().devices.findOneBy("token", token)?.registered === false) {
        receipt = {
          status: "error",
          message: pushErrorMessage("DeviceNotRegistered", token, "receipt"),
          details: { error: "DeviceNotRegistered" },
        };
      }
      decisions.push({ ticket: { status: "ok", id }, receipt });
    }

    const requestId = recordRequest(new URL(c.req.url).pathname, 200, recipients.length, null);
    recipients.forEach(({ token, message }, index) => {
      const { ticket, receipt } = decisions[index];
      es().messages.insert({ request_id: requestId, index, token, message, ticket, receipt });
    });
    es().messages.trim(MAX_EXPO_MESSAGES);

    const tickets = decisions.map((decision) => decision.ticket);
    // Expo answers a single message to a single recipient with one ticket object, everything else with an array.
    const single = !Array.isArray(body.value) && tickets.length === 1;
    return c.json({ data: single ? tickets[0] : tickets }, 200);
  });

  app.post("/--/api/v2/push/getReceipts", async (c) => {
    if (!isAuthorized(c, store)) return reject(c, 401, "UNAUTHORIZED", UNAUTHORIZED_MESSAGE);

    const body = await readJsonBody(c);
    if (!body.ok) return reject(c, body.status, body.code, body.message);

    const ids = isPlainObject(body.value) ? body.value.ids : undefined;
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) {
      return reject(c, 400, "VALIDATION_ERROR", '"ids" must be an array of strings');
    }
    if (ids.length > MAX_RECEIPT_IDS) {
      return reject(
        c,
        400,
        "PUSH_TOO_MANY_RECEIPTS",
        `You are trying to get ${ids.length} push receipts in one request. Ask for ${MAX_RECEIPT_IDS} or fewer.`,
      );
    }

    const wanted = new Set(ids as string[]);
    const data: Record<string, ExpoPushReceipt> = {};
    for (const record of es().messages.all()) {
      if (record.ticket.status !== "ok" || !record.receipt) continue;
      if (wanted.has(record.ticket.id)) data[record.ticket.id] = record.receipt;
    }
    recordRequest(new URL(c.req.url).pathname, 200, wanted.size, null);
    return c.json({ data }, 200);
  });
}
