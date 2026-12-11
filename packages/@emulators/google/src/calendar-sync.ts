import type { Store } from "@emulators/core";
import { formatCalendarEventResource, getMatchingCalendarEvents } from "./calendar-helpers.js";
import type { GoogleCalendarEvent } from "./entities.js";
import { getGoogleStore, observeCalendarEventChanges, type CalendarEventChange, type GoogleStore } from "./store.js";

const STATE_KEY = "google.calendar_sync_state";
const STATE_VERSION = 1;
const MAX_SYNC_EVENT_BYTES = 32 * 1024 * 1024;
const MAX_SYNC_ENTRIES = 1000;
const MAX_SYNC_PAGES = 128;
const MAX_SYNC_PAGE_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_RESULTS = 250;
const MAX_MAX_RESULTS = 2500;
const SYNC_TOKEN_INVALID = "Sync token is no longer valid, a full sync is required.";
const PAGE_TOKEN_INVALID = "Invalid page token.";
const TOMBSTONE_PREFIX = "d:";

const encoder = new TextEncoder();

type SyncEntryKind = "upsert" | "deleted";

interface SyncLogEntry {
  seq: number;
  eventId: string;
  kind: SyncEntryKind;
  bytes: number;
  payload: Record<string, unknown>;
}

interface SyncPage {
  id: string;
  seq: number;
  eventIds: string[];
  fingerprint: string;
  bytes: number;
  touched: number;
}

interface SyncBucket {
  userEmail: string;
  calendarId: string;
  epoch: string;
  nextSeq: number;
  evictedThrough: number;
  updatedAt?: string;
  retainedBytes: number;
  pageBytes: number;
  entries: SyncLogEntry[];
  pages: SyncPage[];
}

interface SyncState {
  version: number;
  buckets: SyncBucket[];
}

interface DeltaWindow {
  baseSeq: number;
  afterSeq: number;
  maxSeq: number;
  limit: number;
}

interface DeltaCursor extends DeltaWindow {
  epoch: string;
}

/** The query parameters that shape one Calendar `events.list` request. */
export interface CalendarSyncOptions {
  syncToken?: string | null;
  pageToken?: string | null;
  showDeleted?: string | null;
  maxResults?: string | null;
  timeMin?: string | null;
  timeMax?: string | null;
  q?: string | null;
  orderBy?: string | null;
  iCalUID?: string | null;
  updatedMin?: string | null;
  privateExtendedProperty?: string | null;
  sharedExtendedProperty?: string | null;
}

/** One served page of a Calendar event list, carrying at most one continuation token. */
export interface CalendarSyncPage {
  ok: true;
  items: Record<string, unknown>[];
  updated: string;
  nextPageToken?: string;
  nextSyncToken?: string;
}

/** A rejected request with the status, reason, and message the route reports. */
export interface CalendarSyncFailure {
  ok: false;
  status: 400 | 410;
  message: string;
  reason: string;
}

export type CalendarSyncResult = CalendarSyncPage | CalendarSyncFailure;

const registeredStores = new WeakSet<Store>();

/** Subscribes the Calendar change log to a store once, so repeated registration cannot double count. */
export function registerCalendarSync(store: Store): void {
  if (registeredStores.has(store)) return;
  registeredStores.add(store);
  observeCalendarEventChanges(store, (change) => {
    recordCalendarEventChange(store, change);
  });
}

/** Serves one `events.list` request as a full sync, a delta sync, or a page of either. */
export function syncCalendarEvents(
  store: Store,
  gs: GoogleStore,
  userEmail: string,
  calendarId: string,
  options: CalendarSyncOptions,
): CalendarSyncResult {
  const limit = parseMaxResults(options.maxResults);
  if (limit === null) return failure(400, "Invalid maxResults.");
  if (!isShowDeleted(options.showDeleted)) return failure(400, "Invalid showDeleted.");
  if (options.syncToken != null && hasIncompatibleParameter(options)) {
    return failure(400, "Requested parameters cannot be combined with syncToken.");
  }

  const state = readState(store);

  if (options.pageToken != null) return resumePage(state, gs, userEmail, calendarId, options, limit);
  if (options.syncToken != null) return serveDelta(state, gs, userEmail, calendarId, options.syncToken, limit);
  return serveFullSync(state, store, gs, userEmail, calendarId, options, limit);
}

function serveFullSync(
  state: SyncState,
  store: Store,
  gs: GoogleStore,
  userEmail: string,
  calendarId: string,
  options: CalendarSyncOptions,
  limit: number,
): CalendarSyncResult {
  const { bucket, created } = findOrCreateBucket(state, userEmail, calendarId);
  const events = getMatchingCalendarEvents(gs, userEmail, calendarId, {
    showDeleted: options.showDeleted,
    timeMin: options.timeMin,
    timeMax: options.timeMax,
    q: options.q,
    orderBy: options.orderBy,
  });
  const keys = [...collectTombstoneKeys(bucket, options, events), ...events.map((event) => event.google_id)];
  const updated = calendarUpdatedAt(gs, bucket);

  if (keys.length <= limit) {
    if (created) writeState(store, state);
    return {
      ok: true,
      items: resolvePageKeys(gs, bucket, keys),
      updated,
      nextSyncToken: syncTokenFor(bucket, bucket.nextSeq),
    };
  }

  const page = createPage(bucket, keys, buildFingerprint(options, limit));
  if (created || page) writeState(store, state);
  if (!page) return failure(400, "The result set is too large to page through.");

  return {
    ok: true,
    items: resolvePageKeys(gs, bucket, keys.slice(0, limit)),
    updated,
    nextPageToken: fullPageToken(bucket, page.id, limit),
  };
}

function serveDelta(
  state: SyncState,
  gs: GoogleStore,
  userEmail: string,
  calendarId: string,
  rawToken: string,
  limit: number,
): CalendarSyncResult {
  const bucket = findBucket(state, userEmail, calendarId);
  if (!bucket) return failure(410, SYNC_TOKEN_INVALID);

  const token = parseSyncToken(rawToken);
  if (!token) return failure(410, SYNC_TOKEN_INVALID);
  if (!isServableToken(bucket, token.seq, token.epoch)) return failure(410, SYNC_TOKEN_INVALID);

  return buildDeltaPage(gs, bucket, {
    baseSeq: token.seq,
    afterSeq: token.seq,
    maxSeq: bucket.nextSeq,
    limit,
  });
}

function resumePage(
  state: SyncState,
  gs: GoogleStore,
  userEmail: string,
  calendarId: string,
  options: CalendarSyncOptions,
  limit: number,
): CalendarSyncResult {
  const rawToken = options.pageToken as string;
  const full = parseFullPageToken(rawToken);
  if (full) return resumeFullSync(state, gs, userEmail, calendarId, options, full, limit);

  const delta = parseDeltaPageToken(rawToken);
  if (delta) return resumeDeltaPage(state, gs, userEmail, calendarId, options.syncToken, delta, limit);

  return failure(400, PAGE_TOKEN_INVALID);
}

function resumeFullSync(
  state: SyncState,
  gs: GoogleStore,
  userEmail: string,
  calendarId: string,
  options: CalendarSyncOptions,
  cursor: { epoch: string; pageId: string; offset: number },
  limit: number,
): CalendarSyncResult {
  if (options.syncToken != null) return failure(400, PAGE_TOKEN_INVALID);

  const bucket = findBucket(state, userEmail, calendarId);
  if (!bucket || bucket.epoch !== cursor.epoch) return failure(400, PAGE_TOKEN_INVALID);

  const page = bucket.pages.find((candidate) => candidate.id === cursor.pageId);
  if (!page || page.fingerprint !== buildFingerprint(options, limit)) return failure(400, PAGE_TOKEN_INVALID);
  if (cursor.offset < 1 || cursor.offset >= page.eventIds.length) return failure(400, PAGE_TOKEN_INVALID);

  const items = resolvePageKeys(gs, bucket, page.eventIds.slice(cursor.offset, cursor.offset + limit));
  const hasMore = cursor.offset + limit < page.eventIds.length;
  return {
    ok: true,
    items,
    updated: calendarUpdatedAt(gs, bucket),
    nextPageToken: hasMore ? fullPageToken(bucket, page.id, cursor.offset + limit) : undefined,
    nextSyncToken: hasMore ? undefined : syncTokenFor(bucket, page.seq),
  };
}

function resumeDeltaPage(
  state: SyncState,
  gs: GoogleStore,
  userEmail: string,
  calendarId: string,
  rawSyncToken: string | null | undefined,
  cursor: DeltaCursor,
  limit: number,
): CalendarSyncResult {
  if (rawSyncToken == null) return failure(400, PAGE_TOKEN_INVALID);

  const bucket = findBucket(state, userEmail, calendarId);
  if (!bucket || bucket.epoch !== cursor.epoch) return failure(400, PAGE_TOKEN_INVALID);

  const token = parseSyncToken(rawSyncToken);
  if (!token || token.seq !== cursor.baseSeq) return failure(400, PAGE_TOKEN_INVALID);
  if (!isServableToken(bucket, token.seq, token.epoch)) return failure(410, SYNC_TOKEN_INVALID);
  if (cursor.afterSeq < cursor.baseSeq) return failure(400, PAGE_TOKEN_INVALID);
  if (cursor.limit !== limit) return failure(400, PAGE_TOKEN_INVALID);
  if (cursor.maxSeq < cursor.baseSeq || cursor.maxSeq > bucket.nextSeq) return failure(400, PAGE_TOKEN_INVALID);

  return buildDeltaPage(gs, bucket, cursor);
}

function buildDeltaPage(gs: GoogleStore, bucket: SyncBucket, cursor: DeltaWindow): CalendarSyncResult {
  const { baseSeq, afterSeq, maxSeq, limit } = cursor;
  if (afterSeq < bucket.evictedThrough) return failure(410, SYNC_TOKEN_INVALID);

  const pending = bucket.entries.filter((entry) => entry.seq > afterSeq && entry.seq <= maxSeq);
  const page = pending.slice(0, limit);
  const items = page.map((entry) => formatEntry(gs, bucket, entry));
  const hasMore = pending.length > page.length;
  const nextAfterSeq = page.length > 0 ? page[page.length - 1].seq : afterSeq;

  const updated = calendarUpdatedAt(gs, bucket);
  if (hasMore) {
    return {
      ok: true,
      items,
      updated,
      nextPageToken: deltaPageToken(bucket, baseSeq, nextAfterSeq, maxSeq, limit),
    };
  }

  return {
    ok: true,
    items,
    updated,
    nextSyncToken: syncTokenFor(bucket, maxSeq),
  };
}

function recordCalendarEventChange(store: Store, change: CalendarEventChange): void {
  const state = readState(store);
  const { bucket } = findOrCreateBucket(state, change.userEmail, change.calendarId);
  bucket.nextSeq += 1;
  bucket.updatedAt = change.type === "deleted" ? new Date().toISOString() : change.event.updated_at;
  appendEntry(bucket, buildEntry(store, change, bucket.nextSeq));
  writeState(store, state);
}

function buildEntry(store: Store, change: CalendarEventChange, seq: number): SyncLogEntry {
  const payload: Record<string, unknown> =
    change.type === "deleted"
      ? { kind: "calendar#event", id: change.event.google_id, status: "cancelled" }
      : formatCalendarEventResource(getGoogleStore(store), change.event);
  const kind: SyncEntryKind = change.type === "deleted" ? "deleted" : "upsert";
  const eventId = change.event.google_id;

  return { seq, eventId, kind, bytes: byteLength({ seq, eventId, kind, payload }), payload };
}

function appendEntry(bucket: SyncBucket, entry: SyncLogEntry): void {
  const previous = bucket.entries.findIndex((candidate) => candidate.eventId === entry.eventId);
  if (previous >= 0) {
    bucket.retainedBytes -= bucket.entries[previous].bytes;
    bucket.entries.splice(previous, 1);
  }

  if (entry.bytes > MAX_SYNC_EVENT_BYTES) {
    bucket.entries = [];
    bucket.retainedBytes = 0;
    bucket.evictedThrough = Math.max(bucket.evictedThrough, entry.seq);
    return;
  }

  while (
    bucket.entries.length > 0 &&
    (bucket.retainedBytes + entry.bytes > MAX_SYNC_EVENT_BYTES || bucket.entries.length >= MAX_SYNC_ENTRIES)
  ) {
    const oldest = bucket.entries.shift() as SyncLogEntry;
    bucket.retainedBytes -= oldest.bytes;
    bucket.evictedThrough = Math.max(bucket.evictedThrough, oldest.seq);
  }

  bucket.entries.push(entry);
  bucket.retainedBytes += entry.bytes;
}

function createPage(bucket: SyncBucket, eventIds: string[], fingerprint: string): SyncPage | undefined {
  const bytes = byteLength(eventIds);
  if (bytes > MAX_SYNC_PAGE_BYTES) return undefined;

  while (
    bucket.pages.length > 0 &&
    (bucket.pageBytes + bytes > MAX_SYNC_PAGE_BYTES || bucket.pages.length >= MAX_SYNC_PAGES)
  ) {
    evictOldestPage(bucket);
  }

  const page: SyncPage = { id: createId(), seq: bucket.nextSeq, eventIds, fingerprint, bytes, touched: Date.now() };
  bucket.pages.push(page);
  bucket.pageBytes += bytes;
  return page;
}

function evictOldestPage(bucket: SyncBucket): void {
  let oldest = 0;
  for (let index = 1; index < bucket.pages.length; index += 1) {
    if (bucket.pages[index].touched < bucket.pages[oldest].touched) oldest = index;
  }

  const [removed] = bucket.pages.splice(oldest, 1);
  bucket.pageBytes -= removed.bytes;
}

function formatEntry(gs: GoogleStore, bucket: SyncBucket, entry: SyncLogEntry): Record<string, unknown> {
  if (entry.kind === "deleted") return entry.payload;

  const event = resolveLiveEvent(gs, bucket.userEmail, bucket.calendarId, entry.eventId);
  return event ? formatCalendarEventResource(gs, event) : entry.payload;
}

function collectTombstoneKeys(
  bucket: SyncBucket,
  options: CalendarSyncOptions,
  events: GoogleCalendarEvent[],
): string[] {
  if (options.showDeleted !== "true") return [];
  if (options.q != null || options.timeMin != null || options.timeMax != null) return [];

  const liveIds = new Set(events.map((event) => event.google_id));
  return bucket.entries
    .filter((entry) => entry.kind === "deleted" && !liveIds.has(entry.eventId))
    .map((entry) => `${TOMBSTONE_PREFIX}${entry.eventId}`);
}

function resolvePageKeys(gs: GoogleStore, bucket: SyncBucket, keys: string[]): Record<string, unknown>[] {
  const items: Record<string, unknown>[] = [];
  for (const key of keys) {
    const item = resolvePageKey(gs, bucket, key);
    if (item) items.push(item);
  }

  return items;
}

function resolvePageKey(gs: GoogleStore, bucket: SyncBucket, key: string): Record<string, unknown> | undefined {
  if (key.startsWith(TOMBSTONE_PREFIX)) {
    const eventId = key.slice(TOMBSTONE_PREFIX.length);
    return bucket.entries.find((entry) => entry.kind === "deleted" && entry.eventId === eventId)?.payload;
  }

  const event = resolveLiveEvent(gs, bucket.userEmail, bucket.calendarId, key);
  return event ? formatCalendarEventResource(gs, event) : undefined;
}

function calendarUpdatedAt(gs: GoogleStore, bucket: SyncBucket): string {
  if (bucket.updatedAt) return bucket.updatedAt;
  let latest = gs.calendars
    .findBy("google_id", bucket.calendarId)
    .find((calendar) => calendar.user_email === bucket.userEmail)?.updated_at;
  for (const event of gs.calendarEvents.findBy("calendar_google_id", bucket.calendarId)) {
    if (event.user_email !== bucket.userEmail) continue;
    if (!latest || event.updated_at > latest) latest = event.updated_at;
  }
  return latest ?? new Date(0).toISOString();
}

function resolveLiveEvent(
  gs: GoogleStore,
  userEmail: string,
  calendarId: string,
  eventId: string,
): GoogleCalendarEvent | undefined {
  return gs.calendarEvents
    .findBy("google_id", eventId)
    .find((event) => event.user_email === userEmail && event.calendar_google_id === calendarId);
}

function isServableToken(bucket: SyncBucket, seq: number, epoch: string): boolean {
  return epoch === bucket.epoch && seq <= bucket.nextSeq && seq >= bucket.evictedThrough;
}

function findBucket(state: SyncState, userEmail: string, calendarId: string): SyncBucket | undefined {
  return state.buckets.find((bucket) => bucket.userEmail === userEmail && bucket.calendarId === calendarId);
}

function findOrCreateBucket(
  state: SyncState,
  userEmail: string,
  calendarId: string,
): { bucket: SyncBucket; created: boolean } {
  const existing = findBucket(state, userEmail, calendarId);
  if (existing) return { bucket: existing, created: false };

  const bucket: SyncBucket = {
    userEmail,
    calendarId,
    epoch: createId(),
    nextSeq: 0,
    evictedThrough: 0,
    retainedBytes: 0,
    pageBytes: 0,
    entries: [],
    pages: [],
  };
  state.buckets.push(bucket);
  return { bucket, created: true };
}

function readState(store: Store): SyncState {
  const raw = store.getData<unknown>(STATE_KEY);
  if (!isRecord(raw) || raw.version !== STATE_VERSION || !Array.isArray(raw.buckets)) {
    return { version: STATE_VERSION, buckets: [] };
  }

  const buckets: SyncBucket[] = [];
  for (const candidate of raw.buckets) {
    const bucket = parseBucket(candidate);
    if (bucket) buckets.push(bucket);
  }

  return { version: STATE_VERSION, buckets };
}

function writeState(store: Store, state: SyncState): void {
  store.setData(STATE_KEY, state);
}

function parseBucket(raw: unknown): SyncBucket | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.userEmail !== "string" || !raw.userEmail) return null;
  if (typeof raw.calendarId !== "string" || !raw.calendarId) return null;
  if (typeof raw.epoch !== "string" || !raw.epoch) return null;
  if (!isCounter(raw.nextSeq) || !isCounter(raw.evictedThrough)) return null;
  if (!Array.isArray(raw.entries) || !Array.isArray(raw.pages)) return null;

  const bucket: SyncBucket = {
    userEmail: raw.userEmail,
    calendarId: raw.calendarId,
    epoch: raw.epoch,
    nextSeq: raw.nextSeq,
    evictedThrough: raw.evictedThrough,
    ...(typeof raw.updatedAt === "string" && raw.updatedAt ? { updatedAt: raw.updatedAt } : {}),
    retainedBytes: 0,
    pageBytes: 0,
    entries: [],
    pages: [],
  };

  for (const candidate of raw.entries) {
    const entry = parseEntry(candidate);
    if (entry) bucket.entries.push(entry);
  }
  for (const candidate of raw.pages) {
    const page = parsePage(candidate);
    if (page) bucket.pages.push(page);
  }

  bucket.entries.sort((left, right) => left.seq - right.seq);
  trimBucket(bucket);
  return bucket;
}

function trimBucket(bucket: SyncBucket): void {
  while (bucket.entries.length > MAX_SYNC_ENTRIES) {
    const oldest = bucket.entries.shift() as SyncLogEntry;
    bucket.evictedThrough = Math.max(bucket.evictedThrough, oldest.seq);
  }
  while (bucket.pages.length > MAX_SYNC_PAGES) {
    evictOldestPage(bucket);
  }

  bucket.retainedBytes = bucket.entries.reduce((total, entry) => total + entry.bytes, 0);
  bucket.pageBytes = bucket.pages.reduce((total, page) => total + page.bytes, 0);
}

function parseEntry(raw: unknown): SyncLogEntry | null {
  if (!isRecord(raw)) return null;
  if (!isCounter(raw.seq) || !isCounter(raw.bytes)) return null;
  if (typeof raw.eventId !== "string" || !raw.eventId) return null;
  if (raw.kind !== "upsert" && raw.kind !== "deleted") return null;
  if (!isRecord(raw.payload)) return null;

  return { seq: raw.seq, eventId: raw.eventId, kind: raw.kind, bytes: raw.bytes, payload: raw.payload };
}

function parsePage(raw: unknown): SyncPage | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.id !== "string" || !raw.id) return null;
  if (typeof raw.fingerprint !== "string") return null;
  if (!isCounter(raw.seq) || !isCounter(raw.bytes) || !isCounter(raw.touched)) return null;
  if (!Array.isArray(raw.eventIds) || raw.eventIds.some((eventId) => typeof eventId !== "string")) return null;

  return {
    id: raw.id,
    seq: raw.seq,
    eventIds: raw.eventIds as string[],
    fingerprint: raw.fingerprint,
    bytes: raw.bytes,
    touched: raw.touched,
  };
}

function parseMaxResults(raw: string | null | undefined): number | null {
  if (raw == null) return DEFAULT_MAX_RESULTS;
  if (!/^\d{1,4}$/.test(raw)) return null;

  const parsed = Number(raw);
  if (parsed < 1 || parsed > MAX_MAX_RESULTS) return null;
  return parsed;
}

function isShowDeleted(raw: string | null | undefined): boolean {
  return raw == null || raw === "true" || raw === "false";
}

function hasIncompatibleParameter(options: CalendarSyncOptions): boolean {
  return (
    options.iCalUID != null ||
    options.orderBy != null ||
    options.privateExtendedProperty != null ||
    options.q != null ||
    options.sharedExtendedProperty != null ||
    options.timeMin != null ||
    options.timeMax != null ||
    options.updatedMin != null ||
    options.showDeleted === "false"
  );
}

function buildFingerprint(options: CalendarSyncOptions, limit: number): string {
  return JSON.stringify([
    options.timeMin ?? null,
    options.timeMax ?? null,
    options.q ?? null,
    options.orderBy ?? null,
    options.showDeleted === "true",
    limit,
  ]);
}

function fullPageToken(bucket: SyncBucket, pageId: string, offset: number): string {
  return `p1.${bucket.epoch}.${pageId}.${offset}`;
}

function deltaPageToken(bucket: SyncBucket, baseSeq: number, afterSeq: number, maxSeq: number, limit: number): string {
  return `p2.${bucket.epoch}.${baseSeq}.${afterSeq}.${maxSeq}.${limit}`;
}

function syncTokenFor(bucket: SyncBucket, seq: number): string {
  return `s1.${bucket.epoch}.${seq}`;
}

function parseFullPageToken(raw: string): { epoch: string; pageId: string; offset: number } | null {
  const parts = raw.split(".");
  if (parts.length !== 4 || parts[0] !== "p1") return null;
  if (!parts[1] || !parts[2]) return null;

  const offset = parseCounter(parts[3]);
  if (offset === null) return null;
  return { epoch: parts[1], pageId: parts[2], offset };
}

function parseDeltaPageToken(raw: string): DeltaCursor | null {
  const parts = raw.split(".");
  if (parts.length !== 6 || parts[0] !== "p2" || !parts[1]) return null;

  const baseSeq = parseCounter(parts[2]);
  const afterSeq = parseCounter(parts[3]);
  const maxSeq = parseCounter(parts[4]);
  const limit = parseCounter(parts[5]);
  if (baseSeq === null || afterSeq === null || maxSeq === null || limit === null) return null;

  return { epoch: parts[1], baseSeq, afterSeq, maxSeq, limit };
}

function parseSyncToken(raw: string): { epoch: string; seq: number } | null {
  const parts = raw.split(".");
  if (parts.length !== 3 || parts[0] !== "s1" || !parts[1]) return null;

  const seq = parseCounter(parts[2]);
  if (seq === null) return null;
  return { epoch: parts[1], seq };
}

function parseCounter(raw: string): number | null {
  if (!/^\d{1,15}$/.test(raw)) return null;

  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function createId(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

function byteLength(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).byteLength;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCounter(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function failure(status: 400 | 410, message: string): CalendarSyncFailure {
  return { ok: false, status, message, reason: status === 410 ? "fullSyncRequired" : "invalidArgument" };
}
