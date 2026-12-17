import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "crypto";
import { escapeHtml, type Store } from "@emulators/core";
import type {
  MicrosoftAttachment,
  MicrosoftInternetMessageHeader,
  MicrosoftMailFolder,
  MicrosoftMessage,
  MicrosoftRecipient,
  MicrosoftUser,
} from "./entities.js";
import type { MicrosoftStore } from "./store.js";

const DELTA_SECRET_KEY = "microsoft.mail.deltaSecret";
const DELTA_SEQ_KEY = "microsoft.mail.deltaSeq";
const SNAPSHOT_ACCESS_KEY = "microsoft.mail.deltaSnapshotAccess";
const TOMBSTONE_KEY = "microsoft.mail.tombstones";
const EVICTED_KEY = "microsoft.mail.evictedTombstones";
const SNAPSHOT_KEY = "microsoft.mail.deltaSnapshots";
export const MAX_TOMBSTONES = 5000;
const DELTA_SNAPSHOT_TTL_MS = 15 * 60 * 1000;

/**
 * Retained delta snapshots keep one frozen copy of a delta round so continuation
 * pages stay stable while the mailbox changes. They are bounded per mailbox and
 * globally, in both count and estimated size, so repeated initial reads cannot
 * accumulate full-folder copies without limit.
 */
export const MAX_DELTA_SNAPSHOTS = 32;
export const MAX_DELTA_SNAPSHOTS_PER_MAILBOX = 8;
export const MAX_DELTA_SNAPSHOT_ENTRIES = 8000;
export const MAX_DELTA_SNAPSHOT_ENTRIES_PER_MAILBOX = 2000;
export const MAX_DELTA_SNAPSHOT_BYTES = 2 * 1024 * 1024;
export const MAX_DELTA_SNAPSHOT_BYTES_PER_MAILBOX = 512 * 1024;
/** Estimated per-entry cost: object overhead plus the identifier the snapshot stores. */
export const DELTA_SNAPSHOT_ENTRY_OVERHEAD_BYTES = 128;
export const DELTA_SNAPSHOT_BASE_BYTES = 256;

/** Cap on the whole request body, so a streaming upload can never buffer without bound. */
export const MAX_REQUEST_BODY_BYTES = 10 * 1024 * 1024;
/** Cap on the number of file attachments in one message. */
export const MAX_ATTACHMENT_COUNT = 20;
/** Cap on the decoded size of one attachment. */
export const MAX_ATTACHMENT_BYTES = 3 * 1024 * 1024;
/** Cap on the decoded size of all attachments in one message. */
export const MAX_ATTACHMENTS_TOTAL_BYTES = 6 * 1024 * 1024;

const MAX_FILTER_LENGTH = 512;
const MAX_FILTER_CLAUSES = 8;
const MAX_SUBJECT_LENGTH = 4000;

/** Thrown for malformed or unsupported `$filter` and `$orderby` input. */
export class MailQueryError extends Error {}

/** Thrown for malformed message payloads, including attachment validation failures. */
export class MailPayloadError extends Error {
  constructor(
    message: string,
    readonly code = "BadRequest",
  ) {
    super(message);
  }
}

interface WellKnownFolderDefinition {
  wellKnownName: string;
  displayName: string;
}

/** Default top-level folders every mailbox starts with. */
export const WELL_KNOWN_FOLDERS: WellKnownFolderDefinition[] = [
  { wellKnownName: "inbox", displayName: "Inbox" },
  { wellKnownName: "drafts", displayName: "Drafts" },
  { wellKnownName: "sentitems", displayName: "Sent Items" },
  { wellKnownName: "deleteditems", displayName: "Deleted Items" },
  { wellKnownName: "archive", displayName: "Archive" },
  { wellKnownName: "junkemail", displayName: "Junk Email" },
  { wellKnownName: "outbox", displayName: "Outbox" },
];

export function mailboxKey(email: string): string {
  return email.trim().toLowerCase();
}

export function folderIdFor(user: MicrosoftUser, seed: string): string {
  return "AAMkAD" + createHash("sha256").update(`${user.oid}:${seed}`).digest("base64url");
}

export function newMessageId(): string {
  return "AAMkAD" + randomBytes(30).toString("base64url");
}

export function newChangeKey(): string {
  return randomBytes(12).toString("base64url");
}

function newAttachmentId(): string {
  return "AAMkAD" + randomBytes(18).toString("base64url");
}

export function findUserForMailbox(ms: MicrosoftStore, identifier: string): MicrosoftUser | undefined {
  const needle = mailboxKey(identifier);
  return ms.users
    .all()
    .find(
      (user) =>
        user.oid === identifier || mailboxKey(user.email) === needle || mailboxKey(user.preferred_username) === needle,
    );
}

export function findUserByAddress(ms: MicrosoftStore, address: string): MicrosoftUser | undefined {
  const needle = mailboxKey(address);
  return ms.users.all().find((user) => mailboxKey(user.email) === needle);
}

export function findUserByOid(ms: MicrosoftStore, oid: string): MicrosoftUser | undefined {
  return ms.users.all().find((user) => user.oid === oid);
}

export function foldersFor(ms: MicrosoftStore, user: MicrosoftUser): MicrosoftMailFolder[] {
  return ms.mailFolders.findBy("user_email", user.email);
}

/** Creates the default folder set for a mailbox the first time it is used. */
export function ensureMailbox(ms: MicrosoftStore, user: MicrosoftUser): void {
  if (foldersFor(ms, user).length > 0) return;
  for (const definition of WELL_KNOWN_FOLDERS) {
    ms.mailFolders.insert({
      user_email: user.email,
      folder_id: folderIdFor(user, definition.wellKnownName),
      display_name: definition.displayName,
      parent_folder_id: null,
      well_known_name: definition.wellKnownName,
    });
  }
}

export function findMailFolder(
  ms: MicrosoftStore,
  user: MicrosoftUser,
  folderIdOrName: string,
): MicrosoftMailFolder | undefined {
  const folders = foldersFor(ms, user);
  const needle = folderIdOrName.trim();
  const byId = folders.find((folder) => folder.folder_id === needle);
  if (byId) return byId;
  const lower = needle.toLowerCase();
  return folders.find((folder) => folder.well_known_name?.toLowerCase() === lower);
}

export function childFoldersOf(ms: MicrosoftStore, parent: MicrosoftMailFolder): MicrosoftMailFolder[] {
  return ms.mailFolders
    .findBy("user_email", parent.user_email)
    .filter((folder) => folder.parent_folder_id === parent.folder_id);
}

export function messagesInFolder(ms: MicrosoftStore, folder: MicrosoftMailFolder): MicrosoftMessage[] {
  return ms.messages
    .findBy("user_email", folder.user_email)
    .filter((message) => message.folder_id === folder.folder_id);
}

export function messagesFor(ms: MicrosoftStore, user: MicrosoftUser): MicrosoftMessage[] {
  return ms.messages.findBy("user_email", user.email);
}

export function createFolderRecord(
  ms: MicrosoftStore,
  user: MicrosoftUser,
  displayName: string,
  parent: MicrosoftMailFolder | null,
): MicrosoftMailFolder {
  const seed = parent ? `${parent.folder_id}:${randomUUID()}` : `custom:${randomUUID()}`;
  return ms.mailFolders.insert({
    user_email: user.email,
    folder_id: folderIdFor(user, seed),
    display_name: displayName,
    parent_folder_id: parent?.folder_id ?? null,
    well_known_name: null,
  });
}

export function formatMailFolder(
  ms: MicrosoftStore,
  folder: MicrosoftMailFolder,
  select: string[] | null = null,
): Record<string, unknown> {
  const messages = messagesInFolder(ms, folder);
  const resource: Record<string, unknown> = {
    id: folder.folder_id,
    displayName: folder.display_name,
    parentFolderId: folder.parent_folder_id,
    childFolderCount: childFoldersOf(ms, folder).length,
    totalItemCount: messages.length,
    unreadItemCount: messages.filter((message) => !message.is_read).length,
  };
  if (folder.well_known_name) {
    resource.wellKnownName = folder.well_known_name;
  }
  return applySelect(resource, select);
}

export function formatRecipient(recipient: MicrosoftRecipient): Record<string, unknown> {
  return { emailAddress: { name: recipient.name, address: recipient.address } };
}

export function formatAttachment(attachment: MicrosoftAttachment): Record<string, unknown> {
  return {
    "@odata.type": "#microsoft.graph.fileAttachment",
    id: attachment.attachment_id,
    name: attachment.name,
    contentType: attachment.content_type,
    size: attachment.size,
    isInline: attachment.is_inline,
    contentBytes: attachment.content_bytes,
  };
}

export function formatMessage(
  message: MicrosoftMessage,
  options: { select?: string[] | null; includeAttachments?: boolean } = {},
): Record<string, unknown> {
  const resource: Record<string, unknown> = {
    "@odata.etag": `W/"${message.change_key}"`,
    id: message.graph_id,
    createdDateTime: message.created_at,
    lastModifiedDateTime: message.updated_at,
    receivedDateTime: message.received_at,
    sentDateTime: message.sent_at,
    hasAttachments: message.has_attachments,
    subject: message.subject,
    bodyPreview: message.body_preview,
    importance: message.importance,
    isDraft: message.is_draft,
    isRead: message.is_read,
    changeKey: message.change_key,
    internetMessageId: message.internet_message_id,
    conversationId: message.conversation_id,
    parentFolderId: message.folder_id,
    body: { contentType: message.body_content_type, content: message.body_content },
    from: { emailAddress: { name: message.from_name, address: message.from_address } },
    sender: { emailAddress: { name: message.from_name, address: message.from_address } },
    toRecipients: message.to_recipients.map(formatRecipient),
    ccRecipients: message.cc_recipients.map(formatRecipient),
    bccRecipients: message.bcc_recipients.map(formatRecipient),
    replyTo: (message.reply_to ?? []).map(formatRecipient),
  };
  // Graph only returns internetMessageHeaders when $select names it, and a draft has only its custom headers.
  if (options.select?.includes("internetMessageHeaders")) {
    resource.internetMessageHeaders = message.is_draft
      ? (message.internet_message_headers ?? [])
      : messageHeaderFields(message);
  }
  if (options.includeAttachments) {
    resource.attachments = message.attachments.map(formatAttachment);
  }
  return applySelect(resource, options.select ?? null);
}

export function applySelect(resource: Record<string, unknown>, select: string[] | null): Record<string, unknown> {
  if (!select || select.length === 0) return resource;
  const selected: Record<string, unknown> = {};
  for (const field of select) {
    if (Object.hasOwn(resource, field)) {
      selected[field] = resource[field];
    }
  }
  selected.id = resource.id;
  return selected;
}

export function parseSelect(raw: string | null | undefined): string[] | null {
  if (!raw) return null;
  const fields = raw
    .split(",")
    .map((field) => field.trim())
    .filter(Boolean);
  return fields.length > 0 ? fields : null;
}

export function parseTop(raw: string | null | undefined, fallback: number): number {
  const parsed = Number.parseInt(raw ?? "", 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(parsed, 1000);
}

export function parseSkip(raw: string | null | undefined): number {
  const parsed = Number.parseInt(raw ?? "", 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return parsed;
}

// ---------- OData filter and orderby parsing ----------

export type MailFilter = (message: MicrosoftMessage) => boolean;

const CLAUSE_PATTERN = /^([A-Za-z][A-Za-z0-9_.]*)\s+(eq|ne|ge|gt|le|lt)\s+([\s\S]+)$/;
const BOOLEAN_VALUE = /^(true|false)$/i;
const NUMBER_VALUE = /^-?\d+(?:\.\d+)?$/;
const DATE_VALUE = /^\d{4}-\d{2}-\d{2}/;

/** Splits `$filter` on top-level `and`, ignoring `and` inside single-quoted literals. */
function splitFilterClauses(filter: string): string[] {
  const clauses: string[] = [];
  let start = 0;
  let inQuote = false;
  for (let index = 0; index < filter.length; index += 1) {
    const char = filter[index];
    if (char === "'") {
      if (inQuote && filter[index + 1] === "'") {
        index += 1;
        continue;
      }
      inQuote = !inQuote;
      continue;
    }
    if (inQuote) continue;
    if ((char === " " || char === "\t") && filter.slice(index, index + 5).toLowerCase() === " and ") {
      clauses.push(filter.slice(start, index));
      start = index + 5;
      index += 4;
    }
  }
  if (inQuote) throw new MailQueryError("Unterminated string literal.");
  clauses.push(filter.slice(start));
  return clauses;
}

/**
 * Reads an OData string literal, where a doubled single quote escapes one quote and a
 * lone single quote closes the literal. Anything after the closing quote is invalid.
 */
function parseStringLiteral(value: string): string {
  let body = "";
  for (let index = 1; index < value.length; index += 1) {
    const char = value[index];
    if (char !== "'") {
      body += char;
      continue;
    }
    if (value[index + 1] === "'") {
      body += "'";
      index += 1;
      continue;
    }
    const trailing = value.slice(index + 1).trim();
    if (trailing) throw new MailQueryError(`Unsupported text '${trailing}' after a string literal.`);
    return body;
  }
  throw new MailQueryError("Unterminated string literal.");
}

function parseLiteral(raw: string): string | boolean {
  const value = raw.trim();
  if (!value) throw new MailQueryError("Missing comparison value.");
  if (value.startsWith("'")) return parseStringLiteral(value);
  if (BOOLEAN_VALUE.test(value)) return value.toLowerCase() === "true";
  if (NUMBER_VALUE.test(value)) return value;
  if (DATE_VALUE.test(value)) return value;
  throw new MailQueryError(`Unsupported comparison value '${value}'.`);
}

function compileClause(rawClause: string): MailFilter {
  const clause = rawClause.trim();
  if (!clause) throw new MailQueryError("Empty filter clause.");
  const match = CLAUSE_PATTERN.exec(clause);
  if (!match) throw new MailQueryError(`Unsupported filter clause '${clause}'.`);
  const field = match[1].toLowerCase();
  const operator = match[2].toLowerCase();
  const value = parseLiteral(match[3]);

  if (field === "isread" || field === "isdraft" || field === "hasattachments") {
    if (typeof value !== "boolean") throw new MailQueryError(`'${match[1]}' requires a boolean value.`);
    if (operator !== "eq" && operator !== "ne") {
      throw new MailQueryError(`'${match[1]}' only supports eq and ne.`);
    }
    return (message) => {
      const actual =
        field === "isread" ? message.is_read : field === "isdraft" ? message.is_draft : message.has_attachments;
      return operator === "eq" ? actual === value : actual !== value;
    };
  }

  if (field === "receiveddatetime") {
    if (typeof value !== "string") throw new MailQueryError("'receivedDateTime' requires a date/time value.");
    const expected = Date.parse(value);
    if (Number.isNaN(expected)) throw new MailQueryError(`'${value}' is not a valid date/time value.`);
    return (message) => {
      const actual = Date.parse(message.received_at);
      if (Number.isNaN(actual)) return true;
      if (operator === "ge") return actual >= expected;
      if (operator === "gt") return actual > expected;
      if (operator === "le") return actual <= expected;
      if (operator === "lt") return actual < expected;
      if (operator === "ne") return actual !== expected;
      return actual === expected;
    };
  }

  if (field === "subject") {
    if (typeof value !== "string") throw new MailQueryError("'subject' requires a string value.");
    if (operator !== "eq" && operator !== "ne") throw new MailQueryError("'subject' only supports eq and ne.");
    return (message) => (operator === "eq" ? message.subject === value : message.subject !== value);
  }

  throw new MailQueryError(`Unsupported filter field '${match[1]}'.`);
}

/**
 * Parses the subset of OData `$filter` that clients use against messages, once per request.
 * Unsupported or malformed syntax raises `MailQueryError` instead of being ignored.
 */
export function parseMessageFilter(raw: string | null | undefined): MailFilter | null {
  const filter = (raw ?? "").trim();
  if (!filter) return null;
  if (filter.length > MAX_FILTER_LENGTH) {
    throw new MailQueryError(`The filter is longer than ${MAX_FILTER_LENGTH} characters.`);
  }
  const clauses = splitFilterClauses(filter)
    .map((clause) => clause.trim())
    .filter(Boolean);
  if (clauses.length === 0) throw new MailQueryError("The filter has no clauses.");
  if (clauses.length > MAX_FILTER_CLAUSES) {
    throw new MailQueryError(`The filter has more than ${MAX_FILTER_CLAUSES} clauses.`);
  }
  const predicates = clauses.map(compileClause);
  return (message) => predicates.every((predicate) => predicate(message));
}

/** Applies a filter to one message, treating unsupported syntax as a non-match. */
export function messageMatchesFilter(message: MicrosoftMessage, filter: string | null | undefined): boolean {
  let predicate: MailFilter | null;
  try {
    predicate = parseMessageFilter(filter);
  } catch (error) {
    if (error instanceof MailQueryError) return false;
    throw error;
  }
  return predicate ? predicate(message) : true;
}

export interface MailOrderBy {
  field: "received_at" | "sent_at" | "subject" | "is_read";
  direction: 1 | -1;
}

const ORDER_BY_FIELDS: Record<string, MailOrderBy["field"]> = {
  receiveddatetime: "received_at",
  sentdatetime: "sent_at",
  subject: "subject",
  isread: "is_read",
};

export function parseOrderBy(raw: string | null | undefined): MailOrderBy {
  const value = (raw ?? "").trim();
  if (!value) return { field: "received_at", direction: -1 };
  if (value.includes(",")) throw new MailQueryError("Only one $orderby field is supported.");
  const parts = value.split(/\s+/);
  if (parts.length > 2) throw new MailQueryError(`Unsupported $orderby expression '${value}'.`);
  const field = ORDER_BY_FIELDS[parts[0].toLowerCase()];
  if (!field) throw new MailQueryError(`Unsupported $orderby field '${parts[0]}'.`);
  // OData sorts ascending when the direction is left out.
  const rawDirection = (parts[1] ?? "asc").toLowerCase();
  if (rawDirection !== "asc" && rawDirection !== "desc") {
    throw new MailQueryError(`Unsupported $orderby direction '${parts[1]}'.`);
  }
  return { field, direction: rawDirection === "asc" ? 1 : -1 };
}

/**
 * Graph answers `InefficientFilter` when `$filter` and `$orderby` are combined and
 * the sorted property is not the first one the filter names.
 */
export function isInefficientFilter(filter: string, orderBy: string): boolean {
  const sorted = orderBy.trim().split(/\s+/)[0].toLowerCase();
  const first = CLAUSE_PATTERN.exec(splitFilterClauses(filter.trim())[0].trim());
  return !first || first[1].toLowerCase() !== sorted;
}

export function sortMessages(messages: MicrosoftMessage[], orderBy: MailOrderBy): MicrosoftMessage[] {
  return [...messages].sort((left, right) => {
    let comparison: number;
    if (orderBy.field === "subject") {
      comparison = left.subject.localeCompare(right.subject);
    } else if (orderBy.field === "is_read") {
      comparison = Number(left.is_read) - Number(right.is_read);
    } else {
      comparison = Date.parse(left[orderBy.field]) - Date.parse(right[orderBy.field]) || 0;
    }
    if (comparison === 0) comparison = left.delta_seq - right.delta_seq;
    return comparison * orderBy.direction;
  });
}

// ---------- Delta sync ----------

export interface DeltaToken {
  version: 2;
  kind: "delta" | "next";
  /** Canonical mailbox identifier (the user object id) */
  mailbox: string;
  folder: string;
  /** Frozen snapshot a continuation token pages through; empty for delta tokens */
  snapshot: string;
  offset: number;
  /** High-water mark of the round, or the cursor a delta link resumes from */
  cursor: number;
  /** Normalized query binding */
  filter: string;
  select: string;
  expand: string;
  top: number;
}

export interface DeltaSnapshotEntry {
  kind: "message" | "removed";
  graph_id: string;
  seq: number;
}

export interface DeltaSnapshot {
  id: string;
  mailbox: string;
  folder: string;
  created_at: number;
  /** Wall-clock time the snapshot was last resolved; informational only. */
  last_used_at: number;
  /**
   * Monotonic access counter, the authority for least-recently-used ordering. Two
   * accesses in the same millisecond still get distinct, increasing values, so
   * eviction order never depends on insertion or map order.
   */
  access_seq?: number;
  /** Delta sequence the round was frozen at */
  high_water: number;
  /** Delta cursor the round was collected from, 0 for an initial read */
  cursor: number;
  /** Normalized `$filter` the round was frozen with */
  filter: string;
  /** Whether the round was an initial full-folder read */
  initial: boolean;
  entries: DeltaSnapshotEntry[];
}

export type DeltaSnapshotDraft = Omit<DeltaSnapshot, "id" | "created_at" | "last_used_at" | "access_seq">;

export interface DeltaSnapshotStats {
  count: number;
  entries: number;
  bytes: number;
}

export type DeltaChange =
  | { kind: "message"; seq: number; message: MicrosoftMessage }
  | { kind: "removed"; seq: number; graph_id: string };

export interface MailTombstone {
  seq: number;
  user_email: string;
  folder_id: string;
  graph_id: string;
}

type EvictedWatermarks = Record<string, number>;

function deltaSecret(store: Store): string {
  let secret = store.getData<string>(DELTA_SECRET_KEY);
  if (!secret) {
    secret = randomBytes(32).toString("hex");
    store.setData(DELTA_SECRET_KEY, secret);
  }
  return secret;
}

export function currentDeltaSeq(store: Store): number {
  return store.getData<number>(DELTA_SEQ_KEY) ?? 0;
}

export function allocateDeltaSeq(store: Store): number {
  const next = currentDeltaSeq(store) + 1;
  store.setData(DELTA_SEQ_KEY, next);
  return next;
}

export function encodeDeltaToken(store: Store, token: DeltaToken): string {
  const body = Buffer.from(JSON.stringify(token), "utf8").toString("base64url");
  const signature = createHmac("sha256", deltaSecret(store)).update(body).digest("base64url");
  return `${body}.${signature}`;
}

export function decodeDeltaToken(store: Store, raw: string): DeltaToken | null {
  const separator = raw.lastIndexOf(".");
  if (separator <= 0) return null;
  const body = raw.slice(0, separator);
  const signature = raw.slice(separator + 1);
  if (!body || !signature) return null;

  const expected = createHmac("sha256", deltaSecret(store)).update(body).digest();
  const provided = Buffer.from(signature, "base64url");
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;

  const token = parsed as Record<string, unknown>;
  if (token.version !== 2) return null;
  if (token.kind !== "delta" && token.kind !== "next") return null;
  if (typeof token.mailbox !== "string" || token.mailbox.length === 0) return null;
  if (typeof token.folder !== "string" || token.folder.length === 0) return null;
  if (typeof token.snapshot !== "string") return null;
  if (token.kind === "next" && token.snapshot.length === 0) return null;
  if (token.kind === "delta" && token.snapshot.length !== 0) return null;
  if (typeof token.cursor !== "number" || !Number.isInteger(token.cursor) || token.cursor < 0) return null;
  if (typeof token.offset !== "number" || !Number.isInteger(token.offset) || token.offset < 0) return null;
  if (typeof token.filter !== "string") return null;
  if (typeof token.select !== "string") return null;
  if (typeof token.expand !== "string") return null;
  if (typeof token.top !== "number" || !Number.isInteger(token.top) || token.top <= 0) return null;

  return {
    version: 2,
    kind: token.kind,
    mailbox: token.mailbox,
    folder: token.folder,
    snapshot: token.snapshot,
    offset: token.offset,
    cursor: token.cursor,
    filter: token.filter,
    select: token.select,
    expand: token.expand,
    top: token.top,
  };
}

function deltaSnapshots(store: Store): Map<string, DeltaSnapshot> {
  const cutoff = Date.now() - DELTA_SNAPSHOT_TTL_MS;
  const stored = store.getData<Map<string, DeltaSnapshot>>(SNAPSHOT_KEY) ?? new Map<string, DeltaSnapshot>();
  let changed = false;
  for (const [id, snapshot] of stored) {
    if (snapshot.created_at < cutoff) {
      stored.delete(id);
      changed = true;
    }
  }

  // Give snapshots restored without an access counter a deterministic order, oldest first.
  if ([...stored.values()].some((snapshot) => typeof snapshot.access_seq !== "number")) {
    const ordered = [...stored.values()].sort(
      (left, right) => left.created_at - right.created_at || left.id.localeCompare(right.id),
    );
    let next = nextSnapshotAccessSeq(store);
    for (const snapshot of ordered) {
      if (typeof snapshot.access_seq !== "number") snapshot.access_seq = next++;
    }
    store.setData(SNAPSHOT_ACCESS_KEY, next);
    changed = true;
  }

  if (changed || store.getData(SNAPSHOT_KEY) === undefined) store.setData(SNAPSHOT_KEY, stored);
  return stored;
}

/** Issues the next access counter value for least-recently-used ordering. */
function nextSnapshotAccessSeq(store: Store): number {
  const next = (store.getData<number>(SNAPSHOT_ACCESS_KEY) ?? 0) + 1;
  store.setData(SNAPSHOT_ACCESS_KEY, next);
  return next;
}

/** Marks a snapshot as the most recently used one. */
function touchDeltaSnapshot(store: Store, snapshot: DeltaSnapshot): void {
  snapshot.access_seq = nextSnapshotAccessSeq(store);
  snapshot.last_used_at = Date.now();
}

/** UTF-8 byte length of a retained string, the unit the snapshot budgets are measured in. */
function utf8Bytes(value: string | undefined): number {
  return value ? Buffer.byteLength(value, "utf8") : 0;
}

/**
 * Rough retained cost of one snapshot: fixed overhead, every retained
 * variable-length field, and each entry with its identifier. Strings are charged
 * in UTF-8 bytes, and the normalized `$filter` text is charged in full.
 */
export function estimateDeltaSnapshotBytes(
  snapshot: Pick<DeltaSnapshot, "mailbox" | "folder" | "filter" | "entries">,
): number {
  let bytes = DELTA_SNAPSHOT_BASE_BYTES;
  bytes += utf8Bytes(snapshot.mailbox);
  bytes += utf8Bytes(snapshot.folder);
  bytes += utf8Bytes(snapshot.filter);
  for (const entry of snapshot.entries) {
    bytes += DELTA_SNAPSHOT_ENTRY_OVERHEAD_BYTES + utf8Bytes(entry.graph_id);
  }
  return bytes;
}

/** Snapshots that can still be referenced by a continuation token. */
export function listDeltaSnapshots(store: Store): DeltaSnapshot[] {
  return [...deltaSnapshots(store).values()];
}

export function deltaSnapshotStats(store: Store): DeltaSnapshotStats {
  const stats: DeltaSnapshotStats = { count: 0, entries: 0, bytes: 0 };
  for (const snapshot of deltaSnapshots(store).values()) {
    stats.count += 1;
    stats.entries += snapshot.entries.length;
    stats.bytes += estimateDeltaSnapshotBytes(snapshot);
  }
  return stats;
}

/**
 * Stores a snapshot only when it fits the retained budget. Expired snapshots are
 * pruned first. Eviction then proceeds in two phases: while the snapshot's own
 * mailbox is over a mailbox limit, only that mailbox's least recently used
 * snapshots are evicted; once inside every mailbox limit, the global least
 * recently used snapshots are evicted while a global limit is exceeded. A
 * snapshot that cannot fit on its own is not retained.
 */
export function retainDeltaSnapshot(store: Store, draft: DeltaSnapshotDraft): DeltaSnapshot | null {
  const snapshots = deltaSnapshots(store);
  const now = Date.now();
  const snapshot: DeltaSnapshot = {
    ...draft,
    id: randomUUID(),
    created_at: now,
    last_used_at: now,
    access_seq: nextSnapshotAccessSeq(store),
  };
  const entries = snapshot.entries.length;
  const bytes = estimateDeltaSnapshotBytes(snapshot);

  // A snapshot that exceeds a limit on its own never fits, so refuse it before
  // evicting anything that could still serve a continuation.
  if (entries > MAX_DELTA_SNAPSHOT_ENTRIES_PER_MAILBOX || bytes > MAX_DELTA_SNAPSHOT_BYTES_PER_MAILBOX) return null;
  if (entries > MAX_DELTA_SNAPSHOT_ENTRIES || bytes > MAX_DELTA_SNAPSHOT_BYTES) return null;

  const measured = [...snapshots.values()].map((candidate) => ({
    candidate,
    bytes: estimateDeltaSnapshotBytes(candidate),
    sameMailbox: candidate.mailbox === snapshot.mailbox,
  }));

  let globalCount = measured.length + 1;
  let globalEntries = measured.reduce((total, item) => total + item.candidate.entries.length, entries);
  let globalBytes = measured.reduce((total, item) => total + item.bytes, bytes);
  let mailboxCount = measured.reduce((total, item) => total + (item.sameMailbox ? 1 : 0), 1);
  let mailboxEntries = measured.reduce(
    (total, item) => total + (item.sameMailbox ? item.candidate.entries.length : 0),
    entries,
  );
  let mailboxBytes = measured.reduce((total, item) => total + (item.sameMailbox ? item.bytes : 0), bytes);

  const mailboxOverLimit = (): boolean =>
    mailboxCount > MAX_DELTA_SNAPSHOTS_PER_MAILBOX ||
    mailboxEntries > MAX_DELTA_SNAPSHOT_ENTRIES_PER_MAILBOX ||
    mailboxBytes > MAX_DELTA_SNAPSHOT_BYTES_PER_MAILBOX;
  const globalOverLimit = (): boolean =>
    globalCount > MAX_DELTA_SNAPSHOTS ||
    globalEntries > MAX_DELTA_SNAPSHOT_ENTRIES ||
    globalBytes > MAX_DELTA_SNAPSHOT_BYTES;

  // Ordering is the monotonic access counter, so two accesses in the same
  // millisecond still evict in the order they happened.
  const byAccess = (left: (typeof measured)[number], right: (typeof measured)[number]): number =>
    (left.candidate.access_seq ?? 0) - (right.candidate.access_seq ?? 0);
  const mailboxCandidates = measured.filter((item) => item.sameMailbox).sort(byAccess);
  const globalCandidates = [...measured].sort(byAccess);

  const evict = (item: (typeof measured)[number]): void => {
    if (!snapshots.delete(item.candidate.id)) return;
    globalCount -= 1;
    globalEntries -= item.candidate.entries.length;
    globalBytes -= item.bytes;
    if (item.sameMailbox) {
      mailboxCount -= 1;
      mailboxEntries -= item.candidate.entries.length;
      mailboxBytes -= item.bytes;
    }
  };

  // Phase 1: reclaim only the incoming mailbox's budget while it is exceeded.
  for (const item of mailboxCandidates) {
    if (!mailboxOverLimit()) break;
    evict(item);
  }

  // Phase 2: reclaim the global budget while it is exceeded.
  for (const item of globalCandidates) {
    if (!globalOverLimit()) break;
    evict(item);
  }

  if (mailboxOverLimit() || globalOverLimit()) return null;

  snapshots.set(snapshot.id, snapshot);
  store.setData(SNAPSHOT_KEY, snapshots);
  return snapshot;
}

export function findDeltaSnapshot(store: Store, id: string): DeltaSnapshot | undefined {
  if (!id) return undefined;
  const snapshots = deltaSnapshots(store);
  const snapshot = snapshots.get(id);
  if (!snapshot) return undefined;
  touchDeltaSnapshot(store, snapshot);
  store.setData(SNAPSHOT_KEY, snapshots);
  return snapshot;
}

interface DeltaSnapshotKey {
  mailbox: string;
  folder: string;
  cursor: number;
  highWater: number;
  initial: boolean;
  filter: string;
}

/** Reuses a retained round frozen from the same mailbox, folder, cursor, and filter. */
function findReusableDeltaSnapshot(store: Store, key: DeltaSnapshotKey): DeltaSnapshot | undefined {
  const snapshots = deltaSnapshots(store);
  let reusable: DeltaSnapshot | undefined;
  for (const snapshot of snapshots.values()) {
    if (snapshot.mailbox !== key.mailbox || snapshot.folder !== key.folder) continue;
    if (snapshot.cursor !== key.cursor || snapshot.high_water !== key.highWater) continue;
    if (snapshot.initial !== key.initial || snapshot.filter !== key.filter) continue;
    if (!reusable || (snapshot.access_seq ?? 0) > (reusable.access_seq ?? 0)) reusable = snapshot;
  }
  return reusable;
}

export function listTombstones(store: Store): MailTombstone[] {
  return store.getData<MailTombstone[]>(TOMBSTONE_KEY) ?? [];
}

function evictedWatermarks(store: Store): EvictedWatermarks {
  return store.getData<EvictedWatermarks>(EVICTED_KEY) ?? {};
}

function watermarkKey(userEmail: string, folderId: string): string {
  return `${mailboxKey(userEmail)}|${folderId}`;
}

/** Highest tombstone sequence evicted for a folder, used to reject stale cursors. */
export function evictedTombstoneSeq(store: Store, userEmail: string, folderId: string): number {
  return evictedWatermarks(store)[watermarkKey(userEmail, folderId)] ?? 0;
}

export function recordTombstone(store: Store, entry: Omit<MailTombstone, "seq"> & { seq?: number }): void {
  const tombstones = listTombstones(store);
  tombstones.push({
    seq: entry.seq ?? allocateDeltaSeq(store),
    user_email: entry.user_email,
    folder_id: entry.folder_id,
    graph_id: entry.graph_id,
  });
  if (tombstones.length > MAX_TOMBSTONES) {
    const evicted = tombstones.splice(0, tombstones.length - MAX_TOMBSTONES);
    const watermarks = evictedWatermarks(store);
    for (const tombstone of evicted) {
      const key = watermarkKey(tombstone.user_email, tombstone.folder_id);
      watermarks[key] = Math.max(watermarks[key] ?? 0, tombstone.seq);
    }
    store.setData(EVICTED_KEY, watermarks);
  }
  store.setData(TOMBSTONE_KEY, tombstones);
}

export function collectFolderChanges(
  ms: MicrosoftStore,
  store: Store,
  folder: MicrosoftMailFolder,
  cursor: number,
  highWater: number,
): DeltaChange[] {
  const live = messagesInFolder(ms, folder);
  const liveIds = new Set(live.map((message) => message.graph_id));
  const changes: DeltaChange[] = [];

  for (const message of live) {
    if (message.delta_seq > cursor && message.delta_seq <= highWater) {
      changes.push({ kind: "message", seq: message.delta_seq, message });
    }
  }

  const folderOwner = mailboxKey(folder.user_email);
  for (const tombstone of listTombstones(store)) {
    if (tombstone.folder_id !== folder.folder_id) continue;
    if (mailboxKey(tombstone.user_email) !== folderOwner) continue;
    if (tombstone.seq <= cursor || tombstone.seq > highWater) continue;
    if (liveIds.has(tombstone.graph_id)) continue;
    changes.push({ kind: "removed", seq: tombstone.seq, graph_id: tombstone.graph_id });
  }

  changes.sort((left, right) => left.seq - right.seq);
  return changes;
}

export interface DeltaSnapshotOptions {
  mailbox: string;
  cursor: number;
  highWater: number;
  initial: boolean;
  filter: MailFilter | null;
  /** Normalized `$filter` text, used to match a retained round with the same query binding. */
  filterKey: string;
  /** Page size of the request; a round that fits on one page is never retained. */
  pageSize: number;
}

/** Collects the entries one delta round freezes, in the order pages are served. */
function collectDeltaSnapshotEntries(
  ms: MicrosoftStore,
  store: Store,
  folder: MicrosoftMailFolder,
  options: DeltaSnapshotOptions,
): DeltaSnapshotEntry[] {
  const entries: DeltaSnapshotEntry[] = [];

  if (options.initial) {
    const messages = messagesInFolder(ms, folder).filter((message) => !options.filter || options.filter(message));
    for (const message of sortMessages(messages, { field: "received_at", direction: -1 })) {
      entries.push({ kind: "message", graph_id: message.graph_id, seq: message.delta_seq });
    }
  } else {
    const changes = collectFolderChanges(ms, store, folder, options.cursor, options.highWater);
    for (const change of changes) {
      if (change.kind === "removed") {
        entries.push({ kind: "removed", graph_id: change.graph_id, seq: change.seq });
      } else if (!options.filter || options.filter(change.message)) {
        entries.push({ kind: "message", graph_id: change.message.graph_id, seq: change.seq });
      }
    }
  }

  return entries;
}

/**
 * Freezes one delta round. Paging later reads the frozen entries, so a message
 * deleted mid-pagination cannot shift the remaining pages. A round that fits on
 * the first page is served from memory and never retained, because no
 * continuation token will reference it. A round that needs further pages is
 * retained, and returns null when it cannot fit the retention budget.
 */
export function createDeltaSnapshot(
  ms: MicrosoftStore,
  store: Store,
  folder: MicrosoftMailFolder,
  options: DeltaSnapshotOptions,
): DeltaSnapshot | null {
  const reusable = findReusableDeltaSnapshot(store, {
    mailbox: options.mailbox,
    folder: folder.folder_id,
    cursor: options.cursor,
    highWater: options.highWater,
    initial: options.initial,
    filter: options.filterKey,
  });
  if (reusable) {
    if (reusable.entries.length > options.pageSize) {
      touchDeltaSnapshot(store, reusable);
      store.setData(SNAPSHOT_KEY, deltaSnapshots(store));
    }
    return reusable;
  }

  const now = Date.now();
  const draft: DeltaSnapshotDraft = {
    mailbox: options.mailbox,
    folder: folder.folder_id,
    high_water: options.highWater,
    cursor: options.cursor,
    filter: options.filterKey,
    initial: options.initial,
    entries: collectDeltaSnapshotEntries(ms, store, folder, options),
  };

  if (draft.entries.length <= options.pageSize) {
    return { ...draft, id: "", created_at: now, last_used_at: now };
  }

  return retainDeltaSnapshot(store, draft);
}

/** Renders one frozen snapshot entry, marking messages that left the folder as removed. */
export function formatSnapshotEntry(
  ms: MicrosoftStore,
  user: MicrosoftUser,
  folder: MicrosoftMailFolder,
  entry: DeltaSnapshotEntry,
  options: { select?: string[] | null; includeAttachments?: boolean } = {},
): Record<string, unknown> {
  const message =
    entry.kind === "message" ? messagesFor(ms, user).find((item) => item.graph_id === entry.graph_id) : undefined;
  if (!message || message.folder_id !== folder.folder_id) {
    return { id: entry.graph_id, "@removed": { reason: "deleted" } };
  }
  return formatMessage(message, options);
}

// ---------- Message parsing ----------

export interface MessageInput {
  subject: string;
  bodyContentType: "text" | "html";
  bodyContent: string;
  to: MicrosoftRecipient[];
  cc: MicrosoftRecipient[];
  bcc: MicrosoftRecipient[];
  attachments: MicrosoftAttachment[];
  isRead: boolean;
  importance: string;
  internetMessageId?: string;
  replyTo: MicrosoftRecipient[];
  headers: MicrosoftInternetMessageHeader[];
}

const MAX_CUSTOM_HEADERS = 5;
const HEADER_NAME_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

export function parseInternetMessageHeaders(value: unknown): MicrosoftInternetMessageHeader[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new MailPayloadError("The internetMessageHeaders property must be an array.");
  if (value.length > MAX_CUSTOM_HEADERS) {
    throw new MailPayloadError(
      `Maximum number of headers in one message should be less than or equal to ${MAX_CUSTOM_HEADERS}.`,
      "InvalidInternetMessageHeaderCollection",
    );
  }
  return value.map((raw) => {
    const record = asRecord(raw);
    if (!record) throw new MailPayloadError("Each internet message header must be an object.");
    const name = stringValue(record.name)?.trim() ?? "";
    if (!/^x-/i.test(name)) {
      throw new MailPayloadError(
        `The internet message header name '${name}' should start with 'x-' or 'X-'.`,
        "InvalidInternetMessageHeader",
      );
    }
    if (!HEADER_NAME_PATTERN.test(name)) {
      throw new MailPayloadError(
        `The internet message header name '${name}' is not valid.`,
        "InvalidInternetMessageHeader",
      );
    }
    if (typeof record.value !== "string") {
      throw new MailPayloadError(`The internet message header '${name}' must have a string value.`);
    }
    return { name, value: sanitizeHeaderValue(record.value) };
  });
}

const ADDRESS_PATTERN = /^[^\s@<>()[\],;:"]+@[^\s@<>()[\],;:"]+$/;
const MEDIA_TYPE_PATTERN = /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

export function isValidAddress(address: string): boolean {
  if (!address || address.length > 320) return false;
  if (/[\x00-\x1f\x7f]/.test(address)) return false;
  return ADDRESS_PATTERN.test(address);
}

/** Accepts only a plain `type/subtype` media type, without parameters. */
export function parseMediaType(value: string): string | null {
  const trimmed = value.trim();
  if (!MEDIA_TYPE_PATTERN.test(trimmed)) return null;
  return trimmed.toLowerCase();
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function parseRecipients(value: unknown): MicrosoftRecipient[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new MailPayloadError("Recipient collections must be arrays.");
  const recipients: MicrosoftRecipient[] = [];
  for (const raw of value) {
    const record = asRecord(raw);
    if (!record) throw new MailPayloadError("Each recipient must be an object.");
    const addressRecord = asRecord(record.emailAddress) ?? record;
    const address = stringValue(addressRecord.address)?.trim() ?? "";
    if (!isValidAddress(address)) {
      throw new MailPayloadError(`The recipient address '${address}' is not a valid email address.`);
    }
    recipients.push({ name: stringValue(addressRecord.name)?.trim() ?? "", address });
  }
  return recipients;
}

/** Decodes strict canonical base64, or returns null when the input is not canonical. */
function decodeCanonicalBase64(value: string): Buffer | null {
  const cleaned = value.replace(/\s+/g, "");
  if (cleaned.length % 4 !== 0) return null;
  if (cleaned.length === 0) return Buffer.alloc(0);
  if (!BASE64_PATTERN.test(cleaned)) return null;
  const bytes = Buffer.from(cleaned, "base64");
  if (bytes.toString("base64") !== cleaned) return null;
  return bytes;
}

function sanitizeAttachmentName(value: string | undefined): string {
  const name = (value ?? "")
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .replace(/[\r\n]/g, " ")
    .trim();
  return name || "attachment";
}

export function parseAttachments(value: unknown): MicrosoftAttachment[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new MailPayloadError("The attachments property must be an array.");
  if (value.length > MAX_ATTACHMENT_COUNT) {
    throw new MailPayloadError(`A message can carry at most ${MAX_ATTACHMENT_COUNT} attachments.`);
  }

  const attachments: MicrosoftAttachment[] = [];
  let totalBytes = 0;

  for (const raw of value) {
    const record = asRecord(raw);
    if (!record) throw new MailPayloadError("Each attachment must be an object.");
    const name = sanitizeAttachmentName(stringValue(record.name));
    const rawType = stringValue(record.contentType);
    const contentType = rawType ? parseMediaType(rawType) : "application/octet-stream";
    if (!contentType) {
      throw new MailPayloadError(`The attachment contentType '${rawType}' is not a valid media type.`);
    }

    const encoded = stringValue(record.contentBytes);
    if (encoded === undefined) throw new MailPayloadError(`The attachment '${name}' is missing contentBytes.`);
    const bytes = decodeCanonicalBase64(encoded);
    if (!bytes) throw new MailPayloadError(`The attachment '${name}' contentBytes is not canonical base64.`);
    if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
      throw new MailPayloadError(`The attachment '${name}' is larger than ${MAX_ATTACHMENT_BYTES} bytes.`);
    }
    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_ATTACHMENTS_TOTAL_BYTES) {
      throw new MailPayloadError(`The attachments total more than ${MAX_ATTACHMENTS_TOTAL_BYTES} bytes.`);
    }

    const contentId = stringValue(record.contentId)?.trim();
    if (contentId && /[\x00-\x1f\x7f<>]/.test(contentId)) {
      throw new MailPayloadError(`The attachment '${name}' has an invalid contentId.`);
    }

    attachments.push({
      attachment_id: stringValue(record.id) ?? newAttachmentId(),
      name,
      content_type: contentType,
      size: bytes.byteLength,
      content_bytes: bytes.toString("base64"),
      is_inline: record.isInline === true,
      content_id: contentId || null,
    });
  }

  return attachments;
}

function normalizeSubject(value: string | undefined): string {
  if (!value) return "";
  return value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").slice(0, MAX_SUBJECT_LENGTH);
}

function normalizeImportance(value: string | undefined): string {
  const importance = (value ?? "").trim().toLowerCase();
  return importance === "low" || importance === "high" ? importance : "normal";
}

export function parseMessageInput(body: Record<string, unknown>): MessageInput {
  const bodyRecord = asRecord(body.body);
  const contentType = stringValue(bodyRecord?.contentType) ?? stringValue(body.contentType) ?? "text";
  return {
    subject: normalizeSubject(stringValue(body.subject)),
    bodyContentType: contentType.toLowerCase() === "html" ? "html" : "text",
    bodyContent: stringValue(bodyRecord?.content) ?? stringValue(body.content) ?? "",
    to: parseRecipients(body.toRecipients),
    cc: parseRecipients(body.ccRecipients),
    bcc: parseRecipients(body.bccRecipients),
    attachments: parseAttachments(body.attachments),
    isRead: body.isRead === true,
    importance: normalizeImportance(stringValue(body.importance)),
    internetMessageId: stringValue(body.internetMessageId),
    replyTo: parseRecipients(body.replyTo),
    headers: parseInternetMessageHeaders(body.internetMessageHeaders),
  };
}

/** Graph truncates `bodyPreview` to this many characters. */
export const MAX_PREVIEW_LENGTH = 255;
/** Preview extraction reads at most this many leading characters of a body. */
export const MAX_PREVIEW_SCAN_CHARS = 64 * 1024;

/** Named character references common in message bodies. */
const PREVIEW_ENTITIES = new Map<string, string>([
  ["amp", "&"],
  ["apos", "'"],
  ["gt", ">"],
  ["lt", "<"],
  ["nbsp", " "],
  ["quot", '"'],
]);

/** Elements whose character data is markup rather than prose. */
const PREVIEW_SKIPPED_ELEMENTS = new Set(["script", "style"]);

const MAX_ENTITY_NAME_CHARS = 10;
const MAX_TAG_NAME_CHARS = 16;
const DECIMAL_DIGITS = /^[0-9]+$/;
const HEX_DIGITS = /^[0-9a-fA-F]+$/;

/** Matches the code points `\s` covers, without running a regular expression per character. */
function isPreviewWhitespace(code: number): boolean {
  return (
    (code >= 0x09 && code <= 0x0d) ||
    code === 0x20 ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

function isTagNameChar(code: number): boolean {
  return (
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x30 && code <= 0x39) ||
    code === 0x2d ||
    code === 0x3a
  );
}

/** True when the `<` at `index` opens markup rather than sitting in prose. */
function isTagOpening(content: string, index: number, end: number): boolean {
  if (index + 1 >= end) return false;
  const code = content.charCodeAt(index + 1);
  if (code === 0x2f || code === 0x21 || code === 0x3f) return true;
  return (code >= 0x61 && code <= 0x7a) || (code >= 0x41 && code <= 0x5a);
}

/** Resolves one `&...;` reference body. Names and numeric forms are length capped by the caller. */
function decodePreviewEntity(name: string): string | undefined {
  if (name.length < 2) return undefined;
  if (name[0] !== "#") return PREVIEW_ENTITIES.get(name);
  const hex = name[1] === "x" || name[1] === "X";
  const digits = name.slice(hex ? 2 : 1);
  if (digits.length === 0 || digits.length > 8) return undefined;
  if (!(hex ? HEX_DIGITS : DECIMAL_DIGITS).test(digits)) return undefined;
  const code = Number.parseInt(digits, hex ? 16 : 10);
  if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return undefined;
  if (code >= 0xd800 && code <= 0xdfff) return undefined;
  return String.fromCodePoint(code);
}

/** Reads an entity reference at `start`, bounded to the name length, or returns null. */
function readPreviewEntity(content: string, start: number, end: number): { value: string; next: number } | null {
  const stop = Math.min(end, start + MAX_ENTITY_NAME_CHARS + 2);
  for (let index = start + 1; index < stop; index += 1) {
    const code = content.charCodeAt(index);
    if (code === 0x3b) {
      const value = decodePreviewEntity(content.slice(start + 1, index));
      return value === undefined ? null : { value, next: index + 1 };
    }
    if (code === 0x26 || code === 0x3c || isPreviewWhitespace(code)) return null;
  }
  return null;
}

/**
 * Builds the `bodyPreview` value for a message body. HTML is reduced to text by one linear
 * scan: tags are dropped, `<style>` and `<script>` content is skipped, common entities are
 * decoded, runs of whitespace collapse to a single space, and the scan stops after the first
 * 255 preview characters or 64 KiB of input, whichever comes first. Nothing here backtracks,
 * so a body of unclosed or unbalanced tags costs the same as plain text.
 */
export function previewBody(contentType: "text" | "html", content: string): string {
  const html = contentType === "html";
  const limit = Math.min(content.length, MAX_PREVIEW_SCAN_CHARS);
  const preview: string[] = [];
  let previewLength = 0;
  let pendingSpace = false;
  let inTag = false;
  let tagName = "";
  let tagNameDone = true;
  let tagClosing = false;
  let tagSelfClosing = false;
  let skippingElement: string | null = null;

  const appendText = (text: string): void => {
    for (const ch of text) {
      if (isPreviewWhitespace(ch.charCodeAt(0))) {
        if (previewLength > 0) pendingSpace = true;
        continue;
      }
      if (previewLength + (pendingSpace ? 1 : 0) + ch.length > MAX_PREVIEW_LENGTH) return;
      if (pendingSpace) {
        preview.push(" ");
        previewLength += 1;
      }
      pendingSpace = false;
      preview.push(ch);
      previewLength += ch.length;
    }
  };

  for (let index = 0; index < limit; index += 1) {
    if (previewLength >= MAX_PREVIEW_LENGTH) break;
    const code = content.codePointAt(index) ?? 0;
    const ch = code > 0xffff ? content.slice(index, index + 2) : content[index];
    if (code > 0xffff) index += 1;

    if (inTag) {
      if (tagNameDone) {
        const close = content.indexOf(">", index);
        if (close === -1 || close >= limit) break;
        if (close > index) {
          tagSelfClosing = content.charCodeAt(close - 1) === 0x2f;
          index = close - 1;
          continue;
        }
      }
      if (ch === ">") {
        inTag = false;
        const name = tagName.toLowerCase();
        if (skippingElement === null) {
          if (previewLength > 0) pendingSpace = true;
          if (!tagClosing && !tagSelfClosing && PREVIEW_SKIPPED_ELEMENTS.has(name)) {
            skippingElement = name;
          }
        } else if (tagClosing && name === skippingElement) {
          skippingElement = null;
          if (previewLength > 0) pendingSpace = true;
        }
        tagName = "";
        tagNameDone = true;
        tagClosing = false;
        tagSelfClosing = false;
        continue;
      }
      if (!tagNameDone && tagName.length === 0 && !tagClosing && ch === "/") {
        tagClosing = true;
        continue;
      }
      if (!tagNameDone) {
        if (!isTagNameChar(ch.charCodeAt(0))) {
          tagNameDone = true;
        } else if (tagName.length < MAX_TAG_NAME_CHARS) {
          tagName += ch;
          tagSelfClosing = false;
          continue;
        }
      }
      tagSelfClosing = ch === "/";
      continue;
    }

    if (html && ch === "<" && isTagOpening(content, index, limit)) {
      inTag = true;
      tagName = "";
      tagNameDone = false;
      tagClosing = false;
      tagSelfClosing = false;
      continue;
    }

    if (skippingElement !== null) continue;

    if (html && ch === "&") {
      const entity = readPreviewEntity(content, index, limit);
      if (entity) {
        appendText(entity.value);
        index = entity.next - 1;
        continue;
      }
    }

    appendText(ch);
  }

  return preview.join("");
}

export function cloneAttachments(attachments: MicrosoftAttachment[]): MicrosoftAttachment[] {
  return attachments.map((attachment) => ({ ...attachment, attachment_id: newAttachmentId() }));
}

export interface MessageThread {
  conversationId: string;
  inReplyTo: string | null;
  references: string[];
}

export function newThread(): MessageThread {
  return { conversationId: randomUUID(), inReplyTo: null, references: [] };
}

export function replyThread(original: MicrosoftMessage): MessageThread {
  return {
    conversationId: original.conversation_id,
    inReplyTo: original.internet_message_id,
    references: [...(original.references ?? []), original.internet_message_id],
  };
}

/**
 * Threads a delivered copy: it joins the conversation of any message in the
 * recipient's mailbox that shares a Message-ID with it, or starts a new one.
 */
function deliveredThread(ms: MicrosoftStore, target: MicrosoftUser, message: MicrosoftMessage): MessageThread {
  const related = new Set([message.internet_message_id, ...(message.references ?? [])]);
  const match = messagesFor(ms, target).find((candidate) => related.has(candidate.internet_message_id));
  return {
    conversationId: match ? match.conversation_id : randomUUID(),
    inReplyTo: message.in_reply_to ?? null,
    references: message.references ?? [],
  };
}

export function replySubject(subject: string): string {
  return /^re:/i.test(subject.trim()) ? subject : `RE: ${subject}`;
}

function textToHtml(text: string): string {
  return escapeHtml(text).replace(/\r\n|\r|\n/g, "<br>");
}

function htmlBodyInner(html: string): string {
  const lower = html.toLowerCase();
  const open = lower.indexOf("<body");
  const close = lower.lastIndexOf("</body>");
  const start = open === -1 ? -1 : lower.indexOf(">", open);
  if (start === -1 || close === -1 || start > close) return html;
  return html.slice(start + 1, close);
}

function quotedAddress(recipient: MicrosoftRecipient): string {
  return recipient.name ? `${recipient.name} <${recipient.address}>` : recipient.address;
}

/** Builds Outlook's reply layout: the new text, a rule, then the original under a From/Sent/To/Subject block. */
export function replyBody(original: MicrosoftMessage, reply: string): string {
  const lines = [
    `<b>From:</b> ${escapeHtml(quotedAddress({ name: original.from_name, address: original.from_address }))}`,
    `<b>Sent:</b> ${escapeHtml(formatDate(original.sent_at))}`,
    `<b>To:</b> ${escapeHtml(original.to_recipients.map(quotedAddress).join("; "))}`,
  ];
  if (original.cc_recipients.length > 0) {
    lines.push(`<b>Cc:</b> ${escapeHtml(original.cc_recipients.map(quotedAddress).join("; "))}`);
  }
  lines.push(`<b>Subject:</b> ${escapeHtml(original.subject)}`);
  const quoted =
    original.body_content_type === "html" ? htmlBodyInner(original.body_content) : textToHtml(original.body_content);
  return (
    `<html><body>${reply}<hr style="display:inline-block;width:98%" tabindex="-1">` +
    `<div id="divRplyFwdMsg" dir="ltr"><font face="Calibri, sans-serif" style="font-size:11pt" color="#000000">` +
    `${lines.join("<br>")}</font><div>&nbsp;</div></div>${quoted}</body></html>`
  );
}

/**
 * Builds the draft for `createReply`. Properties the caller sets in `message` win over
 * the ones derived from the original, and `message.body` takes the place of `comment`.
 */
export function replyInput(
  original: MicrosoftMessage,
  comment: string | undefined,
  overrides: Record<string, unknown>,
): MessageInput {
  const input = parseMessageInput(overrides);
  let reply = comment ?? "";
  if (overrides.body !== undefined) {
    reply = input.bodyContentType === "html" ? htmlBodyInner(input.bodyContent) : textToHtml(input.bodyContent);
  }
  const sender = { name: original.from_name, address: original.from_address };
  return {
    ...input,
    subject: overrides.subject === undefined ? replySubject(original.subject) : input.subject,
    bodyContentType: "html",
    bodyContent: replyBody(original, reply),
    to: overrides.toRecipients !== undefined ? input.to : original.reply_to?.length ? original.reply_to : [sender],
    isRead: true,
  };
}

export function insertMessage(
  ms: MicrosoftStore,
  store: Store,
  user: MicrosoftUser,
  folder: MicrosoftMailFolder,
  input: MessageInput & {
    isDraft?: boolean;
    receivedAt?: string;
    sentAt?: string;
    /** Internal envelope sender for delivered copies; the mailbox always owns `from`. */
    envelopeFrom?: MicrosoftRecipient;
    thread: MessageThread;
  },
): MicrosoftMessage {
  const now = new Date().toISOString();
  const from = input.envelopeFrom ?? { name: user.name, address: user.email };
  return ms.messages.insert({
    user_email: user.email,
    graph_id: newMessageId(),
    folder_id: folder.folder_id,
    change_key: newChangeKey(),
    delta_seq: allocateDeltaSeq(store),
    internet_message_id: input.internetMessageId ?? `<${randomUUID()}@emulate.local>`,
    conversation_id: input.thread.conversationId,
    subject: input.subject,
    body_content_type: input.bodyContentType,
    body_content: input.bodyContent,
    body_preview: previewBody(input.bodyContentType, input.bodyContent),
    from_name: from.name,
    from_address: from.address,
    to_recipients: input.to,
    cc_recipients: input.cc,
    bcc_recipients: input.bcc,
    received_at: input.receivedAt ?? now,
    sent_at: input.sentAt ?? now,
    is_read: input.isRead,
    is_draft: input.isDraft ?? false,
    has_attachments: input.attachments.length > 0,
    importance: input.importance,
    attachments: input.attachments,
    reply_to: input.replyTo,
    internet_message_headers: input.headers,
    in_reply_to: input.thread.inReplyTo,
    references: input.thread.references,
  });
}

export function updateMessage(
  ms: MicrosoftStore,
  store: Store,
  message: MicrosoftMessage,
  patch: Partial<MicrosoftMessage>,
): MicrosoftMessage {
  const updated = ms.messages.update(message.id, {
    ...patch,
    change_key: newChangeKey(),
    delta_seq: allocateDeltaSeq(store),
  });
  if (!updated) {
    throw new Error(`Microsoft message ${message.graph_id} disappeared while updating`);
  }
  return updated;
}

export function moveMessage(
  ms: MicrosoftStore,
  store: Store,
  message: MicrosoftMessage,
  destination: MicrosoftMailFolder,
): MicrosoftMessage {
  recordTombstone(store, {
    user_email: message.user_email,
    folder_id: message.folder_id,
    graph_id: message.graph_id,
  });
  return updateMessage(ms, store, message, { folder_id: destination.folder_id });
}

/**
 * Stamps a message as sent and files it in the given folder. The sent copy always carries
 * the mailbox owner as `from` and `sender`, so a draft can never go out under another
 * seeded user's identity, and the returned record is marked as no longer a draft.
 */
export function sendDraft(
  ms: MicrosoftStore,
  store: Store,
  user: MicrosoftUser,
  destination: MicrosoftMailFolder,
  message: MicrosoftMessage,
): MicrosoftMessage {
  const settled = updateMessage(ms, store, message, {
    from_name: user.name,
    from_address: user.email,
    is_draft: false,
    sent_at: new Date().toISOString(),
  });
  return moveMessage(ms, store, settled, destination);
}

export function removeMessage(ms: MicrosoftStore, store: Store, message: MicrosoftMessage): void {
  recordTombstone(store, {
    user_email: message.user_email,
    folder_id: message.folder_id,
    graph_id: message.graph_id,
  });
  ms.messages.delete(message.id);
}

/**
 * Delivers a copy of a sent message to the inbox of every local recipient. Recipient
 * copies keep `To` and `Cc` but drop blind recipients; only the sender's Sent Items
 * copy retains `Bcc`.
 */
export function deliverMessage(ms: MicrosoftStore, store: Store, message: MicrosoftMessage): void {
  const recipients = [...message.to_recipients, ...message.cc_recipients, ...message.bcc_recipients];
  const delivered = new Set<string>();
  const envelopeFrom = { name: message.from_name, address: message.from_address };

  for (const recipient of recipients) {
    const key = mailboxKey(recipient.address);
    if (delivered.has(key)) continue;
    const target = findUserByAddress(ms, recipient.address);
    if (!target) continue;
    delivered.add(key);

    ensureMailbox(ms, target);
    const inbox = findMailFolder(ms, target, "inbox");
    if (!inbox) continue;

    insertMessage(ms, store, target, inbox, {
      subject: message.subject,
      bodyContentType: message.body_content_type,
      bodyContent: message.body_content,
      to: message.to_recipients,
      cc: message.cc_recipients,
      bcc: [],
      attachments: cloneAttachments(message.attachments),
      isRead: false,
      isDraft: false,
      receivedAt: new Date().toISOString(),
      sentAt: message.sent_at,
      importance: message.importance,
      replyTo: message.reply_to ?? [],
      headers: message.internet_message_headers ?? [],
      internetMessageId: message.internet_message_id,
      envelopeFrom,
      thread: deliveredThread(ms, target, message),
    });
  }
}

// ---------- Raw MIME ----------

const CRLF = "\r\n";
const ATTR_CHARS = /[A-Za-z0-9!#$&+.^_`|~-]/;
const DISPLAY_SPECIALS = /[()<>@,;:\\".[\]]/;

/** Replaces lone surrogates with U+FFFD so the value is always valid UTF-16. */
function wellFormed(value: string): string {
  let output = "";
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        output += value[index] + value[index + 1];
        index += 1;
      } else {
        output += "\ufffd";
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      output += "\ufffd";
      continue;
    }
    output += value[index];
  }
  return output;
}

/** Strips CR, LF, and control characters from a header value. */
function sanitizeHeaderValue(value: string): string {
  return wellFormed(value)
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function encodeHeaderText(value: string): string {
  const clean = sanitizeHeaderValue(value);
  if (/^[\x20-\x7e]*$/.test(clean)) return clean;
  const words: string[] = [];
  let current = "";
  for (const char of wellFormed(clean)) {
    if (current && Buffer.byteLength(current + char, "utf8") > 45) {
      words.push(current);
      current = "";
    }
    current += char;
  }
  if (current) words.push(current);
  return words.map((word) => `=?UTF-8?B?${Buffer.from(word, "utf8").toString("base64")}?=`).join(`${CRLF} `);
}

function quoteDisplayName(name: string): string | null {
  const clean = sanitizeHeaderValue(name);
  if (!clean) return null;
  if (/[^\x20-\x7e]/.test(clean)) return encodeHeaderText(clean);
  if (DISPLAY_SPECIALS.test(clean)) return `"${clean.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  return clean;
}

function formatAddress(name: string, address: string): string | null {
  if (!isValidAddress(address)) return null;
  const display = quoteDisplayName(name);
  return display ? `${display} <${address}>` : `<${address}>`;
}

function formatAddressList(recipients: MicrosoftRecipient[]): string {
  const formatted = recipients
    .map((recipient) => formatAddress(recipient.name, recipient.address))
    .filter((value): value is string => value !== null);
  return formatted.join(", ");
}

function sanitizeParameterValue(value: string): string {
  return wellFormed(value)
    .replace(/[^\x20-\x7e]/g, "_")
    .replace(/["\\]/g, "_");
}

/** Percent-encodes UTF-8 bytes without `encodeURIComponent`, so lone surrogates cannot throw. */
function encodeExtendedValue(value: string): string {
  let encoded = "";
  for (const byte of Buffer.from(wellFormed(value), "utf8")) {
    const char = String.fromCharCode(byte);
    encoded += ATTR_CHARS.test(char) ? char : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return encoded;
}

/** One serializer for every MIME parameter: quoted ASCII plus RFC 2231 for non-ASCII. */
function serializeParameter(name: string, value: string): string {
  const parts = [`${name}="${sanitizeParameterValue(value)}"`];
  if (/[^\x20-\x7e]/.test(value)) {
    parts.push(`${name}*=UTF-8''${encodeExtendedValue(value)}`);
  }
  return parts.join("; ");
}

function wrapBase64(value: string): string {
  const chunks = value.match(/.{1,76}/g);
  return chunks ? chunks.join(CRLF) : "";
}

function canonicalBase64(value: string): string {
  const bytes = decodeCanonicalBase64(value);
  return bytes ? bytes.toString("base64") : "";
}

function normalizeBody(value: string): string {
  return value.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n").join(CRLF);
}

function formatDate(value: string): string {
  const parsed = new Date(value);
  return (Number.isNaN(parsed.getTime()) ? new Date() : parsed).toUTCString();
}

/** Builds the RFC 5322 / MIME bytes that Microsoft Graph returns from `/$value`. */
export function messageHeaderFields(message: MicrosoftMessage): MicrosoftInternetMessageHeader[] {
  const to = formatAddressList(message.to_recipients) || "undisclosed-recipients:;";
  const cc = formatAddressList(message.cc_recipients);
  const replyTo = formatAddressList(message.reply_to ?? []);
  const from = formatAddress(message.from_name, message.from_address);
  const fields: MicrosoftInternetMessageHeader[] = [{ name: "Date", value: formatDate(message.sent_at) }];
  if (from) fields.push({ name: "From", value: from });
  fields.push({ name: "To", value: to });
  if (cc) fields.push({ name: "Cc", value: cc });
  if (replyTo) fields.push({ name: "Reply-To", value: replyTo });
  fields.push({ name: "Subject", value: encodeHeaderText(message.subject) });
  fields.push({ name: "Message-ID", value: sanitizeHeaderValue(message.internet_message_id) });
  if (message.in_reply_to) fields.push({ name: "In-Reply-To", value: sanitizeHeaderValue(message.in_reply_to) });
  if (message.references?.length) {
    fields.push({ name: "References", value: message.references.map(sanitizeHeaderValue).join(" ") });
  }
  for (const header of message.internet_message_headers ?? []) {
    fields.push({ name: header.name, value: sanitizeHeaderValue(header.value) });
  }
  fields.push({ name: "MIME-Version", value: "1.0" });
  return fields;
}

export function buildRawMimeMessage(message: MicrosoftMessage): Buffer {
  const contentType = message.body_content_type === "html" ? "text/html" : "text/plain";
  const headers = messageHeaderFields(message).map((field) => `${field.name}: ${field.value}`);

  const body = normalizeBody(message.body_content);

  if (message.attachments.length === 0) {
    const lines = [...headers, `Content-Type: ${contentType}; charset="utf-8"`, "Content-Transfer-Encoding: 8bit", ""];
    return Buffer.from(lines.join(CRLF) + CRLF + body + CRLF, "utf8");
  }

  const boundary = `----=_emulate_${randomBytes(12).toString("hex")}`;
  const lines = [...headers, `Content-Type: multipart/mixed; ${serializeParameter("boundary", boundary)}`, ""];

  lines.push(`--${boundary}`);
  lines.push(`Content-Type: ${contentType}; charset="utf-8"`);
  lines.push("Content-Transfer-Encoding: 8bit");
  lines.push("");
  lines.push(body);

  for (const attachment of message.attachments) {
    const disposition = attachment.is_inline ? "inline" : "attachment";
    const partType = parseMediaType(attachment.content_type) ?? "application/octet-stream";
    lines.push(`--${boundary}`);
    lines.push(`Content-Type: ${partType}; ${serializeParameter("name", attachment.name)}`);
    lines.push("Content-Transfer-Encoding: base64");
    lines.push(`Content-Disposition: ${disposition}; ${serializeParameter("filename", attachment.name)}`);
    if (attachment.content_id) {
      lines.push(`Content-ID: <${sanitizeHeaderValue(attachment.content_id)}>`);
    }
    lines.push("");
    lines.push(wrapBase64(canonicalBase64(attachment.content_bytes)));
  }

  lines.push(`--${boundary}--`);
  return Buffer.from(lines.join(CRLF) + CRLF, "utf8");
}
