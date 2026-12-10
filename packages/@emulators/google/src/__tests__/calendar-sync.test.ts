import { describe, expect, it } from "vitest";
import { Hono, Store, WebhookDispatcher, authMiddleware, type AppEnv, type TokenMap } from "@emulators/core";
import { googlePlugin, seedFromConfig } from "../index.js";

const owner = "owner@example.com";
const other = "other@example.com";
const eventsPath = "/calendar/v3/calendars/room/events";
const start = { dateTime: "2026-09-07T09:00:00.000Z" };
const end = { dateTime: "2026-09-07T10:00:00.000Z" };
const SYNC_MESSAGE = "Sync token is no longer valid, a full sync is required.";
const BYTE_BUDGET = 32 * 1024 * 1024;

interface EventsPage {
  kind: string;
  updated: string;
  items: Array<{ id: string; status?: string; summary?: string }>;
  nextPageToken?: string;
  nextSyncToken?: string;
  error?: {
    code: number;
    message: string;
    status?: string;
    errors: Array<{ domain: string; reason: string; message: string; location?: string; locationType?: string }>;
  };
}

interface SyncState {
  buckets: Array<{ userEmail: string; calendarId: string; retainedBytes: number; entries: unknown[] }>;
}

function seedEvents() {
  return ["a", "b", "c"].map((id) => ({
    id: `${id}event1`,
    calendar_id: "room",
    summary: id.toUpperCase(),
    description: `Event ${id}`,
    start_date: "2026-09-05",
    end_date: "2026-09-06",
  }));
}

function createApp() {
  const store = new Store();
  const tokens: TokenMap = new Map([
    ["owner", { login: owner, id: 1, scopes: [] }],
    ["other", { login: other, id: 2, scopes: [] }],
  ]);
  const app = new Hono<AppEnv>();
  app.use("*", authMiddleware(tokens));
  googlePlugin.register(app, store, new WebhookDispatcher(), "http://localhost", tokens);
  seedFromConfig(store, "http://localhost", {
    users: [{ email: owner }, { email: other }],
    calendars: [
      { id: "room", summary: "Room" },
      { id: "spare", summary: "Spare" },
      { id: "room", summary: "Other room", user_email: other },
    ],
    calendar_events: seedEvents(),
  });

  return { app, store };
}

function request(app: Hono<AppEnv>, path: string, init: { method?: string; token?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { Authorization: `Bearer ${init.token ?? "owner"}` };
  const body = init.body === undefined ? undefined : JSON.stringify(init.body);
  if (body !== undefined) headers["Content-Type"] = "application/json";

  return app.request(`http://localhost${path}`, { method: init.method ?? "GET", headers, body });
}

async function list(app: Hono<AppEnv>, path: string, token?: string) {
  const response = await request(app, path, { token });
  return { status: response.status, body: (await response.json()) as EventsPage };
}

async function firstSyncToken(app: Hono<AppEnv>) {
  const page = await list(app, `${eventsPath}?maxResults=250`);
  expect(page.status).toBe(200);
  expect(page.body.nextSyncToken).toBeTruthy();

  return page.body.nextSyncToken as string;
}

function syncPath(token: string, extra = "") {
  const path = `${eventsPath}?syncToken=${encodeURIComponent(token)}`;
  return extra ? `${path}&${extra}` : path;
}

function retainedStateBytes(store: Store) {
  const state = store.getData("google.calendar_sync_state") ?? null;
  return new TextEncoder().encode(JSON.stringify(state)).byteLength;
}

describe("Calendar incremental synchronization", () => {
  it("mints nextSyncToken on the last page and keeps the traversal frozen", async () => {
    const { app } = createApp();
    const first = await list(app, `${eventsPath}?maxResults=2`);
    expect(first.status).toBe(200);
    expect(first.body.items).toHaveLength(2);
    expect(first.body.nextSyncToken).toBeUndefined();
    expect(first.body.nextPageToken).toBeTruthy();
    expect(Number.isFinite(Date.parse(first.body.updated))).toBe(true);

    const created = await request(app, eventsPath, {
      method: "POST",
      body: { id: "createdevt1", summary: "Created mid traversal", start, end },
    });
    expect(created.status).toBe(200);

    const seen = first.body.items.map((event) => event.id);
    let pageToken = first.body.nextPageToken;
    let last: EventsPage | undefined;
    while (pageToken) {
      last = (await list(app, `${eventsPath}?maxResults=2&pageToken=${encodeURIComponent(pageToken)}`)).body;
      if (last.nextPageToken) expect(last.nextSyncToken).toBeUndefined();
      seen.push(...last.items.map((event) => event.id));
      pageToken = last.nextPageToken;
    }

    expect(seen).toEqual(["aevent1", "bevent1", "cevent1"]);
    expect(last?.nextSyncToken).toBeTruthy();

    const delta = await list(app, syncPath(last?.nextSyncToken as string));
    expect(delta.body.items.map((event) => event.id)).toEqual(["createdevt1"]);
  });

  it("reports created, updated, and deleted events once with a minimal tombstone", async () => {
    const { app } = createApp();
    const token = await firstSyncToken(app);

    const created = await request(app, eventsPath, {
      method: "POST",
      body: { id: "createdevt1", summary: "Created", start, end },
    });
    expect(created.status).toBe(200);
    expect(
      (await request(app, `${eventsPath}/aevent1`, { method: "PATCH", body: { summary: "Changed" } })).status,
    ).toBe(200);
    expect((await request(app, `${eventsPath}/bevent1`, { method: "DELETE" })).status).toBe(204);

    const delta = await list(app, syncPath(token));
    expect(delta.status).toBe(200);
    expect(delta.body.items.map((event) => event.id).sort()).toEqual(["aevent1", "bevent1", "createdevt1"]);
    expect(delta.body.items.find((event) => event.id === "aevent1")).toMatchObject({ summary: "Changed" });
    expect(delta.body.items.find((event) => event.id === "bevent1")).toEqual({
      kind: "calendar#event",
      id: "bevent1",
      status: "cancelled",
    });

    const empty = await list(app, syncPath(delta.body.nextSyncToken as string));
    expect(empty.body.items).toEqual([]);
    expect(empty.body.nextSyncToken).toBeTruthy();
  });

  it("pages a delta and puts nextSyncToken on the last page only", async () => {
    const { app } = createApp();
    const token = await firstSyncToken(app);
    for (const id of ["deltaevt01", "deltaevt02"]) {
      const created = await request(app, eventsPath, { method: "POST", body: { id, summary: id, start, end } });
      expect(created.status).toBe(200);
    }

    const first = await list(app, syncPath(token, "maxResults=1"));
    expect(first.status).toBe(200);
    expect(first.body.items).toHaveLength(1);
    expect(first.body.nextPageToken).toBeTruthy();
    expect(first.body.nextSyncToken).toBeUndefined();

    const second = await list(
      app,
      syncPath(token, `maxResults=1&pageToken=${encodeURIComponent(first.body.nextPageToken as string)}`),
    );
    expect(second.body.items).toHaveLength(1);
    expect(second.body.nextPageToken).toBeUndefined();
    expect(second.body.nextSyncToken).toBeTruthy();

    const settled = await list(app, syncPath(second.body.nextSyncToken as string));
    expect(settled.body.items).toEqual([]);
  });

  it("rejects every parameter documented as incompatible with syncToken", async () => {
    const { app } = createApp();
    const token = await firstSyncToken(app);
    const incompatible = [
      "iCalUID=abc%40google.com",
      "orderBy=startTime",
      "privateExtendedProperty=key%3Dvalue",
      "q=event",
      "sharedExtendedProperty=key%3Dvalue",
      "timeMin=2026-09-01T00:00:00Z",
      "timeMax=2026-12-01T00:00:00Z",
      "updatedMin=2026-09-01T00:00:00Z",
      "showDeleted=false",
    ];

    for (const query of incompatible) {
      const page = await list(app, syncPath(token, query));
      expect(page.status, query).toBe(400);
      expect(page.body.error?.code, query).toBe(400);
    }

    expect((await list(app, `${eventsPath}?maxResults=250&q=event`)).status).toBe(200);
  });

  it("returns the documented 410 body for unknown, foreign, and expired tokens", async () => {
    const { app } = createApp();
    const token = await firstSyncToken(app);

    const unknown = await list(app, syncPath("invalid-token"));
    expect(unknown.status).toBe(410);
    expect(unknown.body).toEqual({
      error: {
        code: 410,
        message: SYNC_MESSAGE,
        errors: [
          {
            message: SYNC_MESSAGE,
            domain: "calendar",
            reason: "fullSyncRequired",
            locationType: "parameter",
            location: "syncToken",
          },
        ],
      },
    });

    const foreignCalendar = await list(
      app,
      `/calendar/v3/calendars/spare/events?syncToken=${encodeURIComponent(token)}`,
    );
    expect(foreignCalendar.status).toBe(410);
    expect(foreignCalendar.body.error?.errors[0].reason).toBe("fullSyncRequired");

    const foreignUser = await list(app, syncPath(token), "other");
    expect(foreignUser.status).toBe(410);
  });

  it("filters cancelled events in a full sync unless showDeleted is true", async () => {
    const { app } = createApp();
    const cancelled = await request(app, `${eventsPath}/cevent1`, { method: "PATCH", body: { status: "cancelled" } });
    expect(cancelled.status).toBe(200);

    const hidden = await list(app, `${eventsPath}?maxResults=250`);
    expect(hidden.body.items.map((event) => event.id)).toEqual(["aevent1", "bevent1"]);

    const shown = await list(app, `${eventsPath}?maxResults=250&showDeleted=true`);
    expect(shown.body.items.map((event) => event.id)).toEqual(["aevent1", "bevent1", "cevent1"]);
    expect(shown.body.nextSyncToken).toBeTruthy();
  });

  it("rejects invalid pagination and paging inputs", async () => {
    const { app } = createApp();
    const first = await list(app, `${eventsPath}?maxResults=1`);
    const pageToken = encodeURIComponent(first.body.nextPageToken as string);

    expect((await list(app, `${eventsPath}?pageToken=not-a-page-token`)).status).toBe(400);
    expect((await list(app, `${eventsPath}?maxResults=0`)).status).toBe(400);
    expect((await list(app, `${eventsPath}?maxResults=2501`)).status).toBe(400);
    expect((await list(app, `${eventsPath}?maxResults=1.5`)).status).toBe(400);
    expect((await list(app, `${eventsPath}?showDeleted=maybe`)).status).toBe(400);
    expect((await list(app, `${eventsPath}?maxResults=1&pageToken=${pageToken}`, "other")).status).toBe(400);
    expect((await list(app, `${eventsPath}?maxResults=1&q=event&pageToken=${pageToken}`)).status).toBe(400);
    expect((await list(app, `${eventsPath}?maxResults=1&pageToken=${pageToken}&syncToken=s1.p1.0`)).status).toBe(400);
  });

  it("keeps tokens across a store snapshot and drops them after a reset", async () => {
    const { app, store } = createApp();
    const token = await firstSyncToken(app);

    store.restore(JSON.parse(JSON.stringify(store.snapshot())));
    const restored = await list(app, syncPath(token));
    expect(restored.status).toBe(200);
    expect(restored.body.items).toEqual([]);

    store.reset();
    seedFromConfig(store, "http://localhost", {
      users: [{ email: owner }],
      calendars: [{ id: "room", summary: "Room" }],
      calendar_events: seedEvents(),
    });
    const expired = await list(app, syncPath(token));
    expect(expired.status).toBe(410);
    expect(expired.body.error?.message).toBe(SYNC_MESSAGE);
  });

  it("drops a change larger than the budget and expires older tokens instead of retaining it", async () => {
    const { app, store } = createApp();
    const token = await firstSyncToken(app);

    const created = await request(app, eventsPath, {
      method: "POST",
      body: { id: "hugeevt01", summary: "Huge", description: "x".repeat(33 * 1024 * 1024), start, end },
    });
    expect(created.status).toBe(200);

    const expired = await list(app, syncPath(token));
    expect(expired.status).toBe(410);
    expect(expired.body.error?.errors[0].reason).toBe("fullSyncRequired");
    expect(retainedStateBytes(store)).toBeLessThan(BYTE_BUDGET);

    const full = await list(app, `${eventsPath}?maxResults=250`);
    expect(full.body.items.map((event) => event.id)).toContain("hugeevt01");
  }, 60_000);

  it("bounds retained change bytes and leaves another calendar untouched", async () => {
    const { app, store } = createApp();
    const roomToken = await firstSyncToken(app);
    const spareToken = (await list(app, "/calendar/v3/calendars/spare/events?maxResults=250")).body
      .nextSyncToken as string;

    for (let index = 0; index < 33; index += 1) {
      const created = await request(app, eventsPath, {
        method: "POST",
        body: {
          id: `bulkevt${index.toString().padStart(3, "0")}`,
          summary: `Bulk ${index}`,
          description: "y".repeat(1024 * 1024),
          start,
          end,
        },
      });
      expect(created.status).toBe(200);
    }

    const state = store.getData<SyncState>("google.calendar_sync_state");
    const bucket = state?.buckets.find((candidate) => candidate.userEmail === owner && candidate.calendarId === "room");
    expect(bucket?.retainedBytes).toBeLessThanOrEqual(BYTE_BUDGET);
    expect(bucket?.entries.length).toBeLessThan(33);
    expect(retainedStateBytes(store)).toBeLessThan(2 * BYTE_BUDGET);

    expect((await list(app, syncPath(roomToken))).status).toBe(410);
    expect(
      (await list(app, "/calendar/v3/calendars/spare/events?syncToken=" + encodeURIComponent(spareToken))).status,
    ).toBe(200);
  }, 60_000);

  it("does not grow retained state on repeated delta polls", async () => {
    const { app, store } = createApp();
    const token = await firstSyncToken(app);
    const before = retainedStateBytes(store);

    for (let index = 0; index < 20; index += 1) {
      const page = await list(app, syncPath(token));
      expect(page.status).toBe(200);
      expect(page.body.items).toEqual([]);
      expect(page.body.nextSyncToken).toBeTruthy();
    }

    expect(retainedStateBytes(store)).toBe(before);
  });

  it("freezes the delta ceiling so a concurrent write is not duplicated", async () => {
    const { app } = createApp();
    const token = await firstSyncToken(app);
    for (const id of ["ceiling01", "ceiling02"]) {
      const created = await request(app, eventsPath, { method: "POST", body: { id, summary: id, start, end } });
      expect(created.status).toBe(200);
    }

    const first = await list(app, syncPath(token, "maxResults=1"));
    expect(first.body.items.map((event) => event.id)).toEqual(["ceiling01"]);
    const pageToken = first.body.nextPageToken as string;

    const patched = await request(app, `${eventsPath}/ceiling01`, { method: "PATCH", body: { summary: "Updated" } });
    expect(patched.status).toBe(200);

    const second = await list(app, syncPath(token, `maxResults=1&pageToken=${encodeURIComponent(pageToken)}`));
    expect(second.body.items.map((event) => event.id)).toEqual(["ceiling02"]);
    expect(second.body.nextPageToken).toBeUndefined();

    const next = await list(app, syncPath(second.body.nextSyncToken as string));
    expect(next.body.items).toEqual([expect.objectContaining({ id: "ceiling01", summary: "Updated" })]);
  });

  it("lists API deleted events as cancelled when showDeleted is true", async () => {
    const { app } = createApp();
    expect((await request(app, `${eventsPath}/aevent1`, { method: "DELETE" })).status).toBe(204);

    const withoutDeleted = await list(app, `${eventsPath}?maxResults=250`);
    expect(withoutDeleted.body.items.map((event) => event.id)).toEqual(["bevent1", "cevent1"]);

    const withDeleted = await list(app, `${eventsPath}?maxResults=250&showDeleted=true`);
    expect(withDeleted.body.items.map((event) => event.id)).toEqual(["aevent1", "bevent1", "cevent1"]);
    expect(withDeleted.body.items[0]).toEqual({ kind: "calendar#event", id: "aevent1", status: "cancelled" });

    const explicit = await list(app, `${eventsPath}?maxResults=250&showDeleted=false`);
    expect(explicit.body.items.map((event) => event.id)).toEqual(["bevent1", "cevent1"]);
  });

  it("reuses an existing bucket without writing store data again", async () => {
    const { app, store } = createApp();
    expect((await list(app, `${eventsPath}?maxResults=250`)).status).toBe(200);

    const writes = store.writes;
    const generation = store.generation;
    for (let index = 0; index < 5; index += 1) {
      expect((await list(app, `${eventsPath}?maxResults=250`)).status).toBe(200);
    }

    expect(store.writes).toBe(writes);
    expect(store.generation).toBe(generation);
  });

  it("rejects a continuation that changes maxResults", async () => {
    const { app } = createApp();
    const full = await list(app, `${eventsPath}?maxResults=2`);
    const pageToken = encodeURIComponent(full.body.nextPageToken as string);
    expect((await list(app, `${eventsPath}?maxResults=2&pageToken=${pageToken}`)).status).toBe(200);
    expect((await list(app, `${eventsPath}?maxResults=3&pageToken=${pageToken}`)).status).toBe(400);

    const token = await firstSyncToken(app);
    for (const id of ["delta001", "delta002"]) {
      const created = await request(app, eventsPath, { method: "POST", body: { id, summary: id, start, end } });
      expect(created.status).toBe(200);
    }

    const delta = await list(app, syncPath(token, "maxResults=1"));
    const deltaPageToken = encodeURIComponent(delta.body.nextPageToken as string);
    expect((await list(app, syncPath(token, `maxResults=2&pageToken=${deltaPageToken}`))).status).toBe(400);
    expect((await list(app, syncPath(token, `maxResults=1&pageToken=${deltaPageToken}`))).status).toBe(200);
  });
});
