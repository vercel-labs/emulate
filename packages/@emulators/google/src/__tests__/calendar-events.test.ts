import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { Hono, Store, WebhookDispatcher, authMiddleware, type AppEnv, type TokenMap } from "@emulators/core";
import { googlePlugin, observeCalendarEventChanges, seedFromConfig, type CalendarEventChange } from "../index.js";

const owner = "owner@example.com";
const readScope = "https://www.googleapis.com/auth/calendar.events.readonly";
const writeScope = "https://www.googleapis.com/auth/calendar.events";
const freeBusyScope = "https://www.googleapis.com/auth/calendar.events.freebusy";
const eventsPath = "/calendar/v3/calendars/room/events";
const start = { dateTime: "2026-09-07T09:00:00.000Z" };
const end = { dateTime: "2026-09-07T10:00:00.000Z" };

interface EventBody {
  id: string;
  summary: string;
  description?: string;
  location?: string;
  transparency?: string;
  etag: string;
  created: string;
  updated: string;
  organizer: { email: string; self: boolean };
  attendees: Array<{ email: string }>;
  start: { dateTime?: string; date?: string };
  end: { dateTime?: string; date?: string };
}

interface TestAppOptions {
  strict?: boolean;
  tokens?: Record<string, string[]>;
}

function createTestApp(options: TestAppOptions = {}) {
  const store = new Store();
  const tokens: TokenMap = new Map();
  const accessTokens = new Map<string, { email: string; scopes: string[]; expiresAt: number; refreshToken: string }>();

  for (const [token, scopes] of Object.entries(options.tokens ?? { owner: [] })) {
    tokens.set(token, { login: owner, id: 1, scopes });
    accessTokens.set(token, {
      email: owner,
      scopes,
      expiresAt: Date.now() + 60 * 60 * 1000,
      refreshToken: `refresh-${token}`,
    });
  }

  const app = new Hono<AppEnv>();
  app.use("*", authMiddleware(tokens));
  googlePlugin.register(app, store, new WebhookDispatcher(), "http://localhost", tokens);
  seedFromConfig(store, "http://localhost", {
    users: [{ email: owner }],
    strict_scopes: options.strict ?? false,
    calendars: [
      { id: "room", summary: "Room", primary: true },
      { id: "other", summary: "Other" },
      { id: "team@group.calendar.google.com", summary: "Team" },
    ],
    calendar_events: [
      {
        id: "seededevt1",
        calendar_id: "room",
        summary: "Seeded",
        description: "Seeded description",
        location: "Room 1",
        start_date_time: "2026-09-05T10:00:00.000Z",
        end_date_time: "2026-09-05T11:00:00.000Z",
        attendees: [{ email: owner }, { email: "guest@example.com" }],
      },
    ],
  });
  store.setData("google.oauth.accessTokens", accessTokens);

  return { app, store };
}

function request(
  app: Hono<AppEnv>,
  path: string,
  init: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {},
) {
  const headers: Record<string, string> = { Authorization: `Bearer ${init.token ?? "owner"}`, ...init.headers };
  const raw = typeof init.body === "string" || init.body instanceof Uint8Array;
  const body =
    init.body === undefined ? undefined : raw ? (init.body as string | Uint8Array) : JSON.stringify(init.body);
  if (body !== undefined && headers["Content-Type"] === undefined) headers["Content-Type"] = "application/json";

  return app.request(`http://localhost${path}`, { method: init.method ?? "GET", headers, body });
}

describe("Calendar event identifiers", () => {
  it("keeps client-supplied ids and scopes duplicates to one calendar", async () => {
    const { app } = createTestApp();
    const event = { id: "bookingid1", summary: "Booking", start, end };

    const created = await request(app, eventsPath, { method: "POST", body: event });
    expect(created.status).toBe(200);
    expect(await created.json()).toMatchObject({ id: "bookingid1", summary: "Booking" });

    expect((await request(app, eventsPath, { method: "POST", body: event })).status).toBe(409);
    expect((await request(app, "/calendar/v3/calendars/other/events", { method: "POST", body: event })).status).toBe(
      200,
    );
  });

  it("rejects ids that are too short or outside base32hex", async () => {
    const { app } = createTestApp();

    for (const id of ["abcd", "booking_id", "Booking1"]) {
      const response = await request(app, eventsPath, { method: "POST", body: { id, start, end } });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: 400 } });
    }
  });

  it("validates the body before looking for a duplicate", async () => {
    const { app } = createTestApp();

    expect((await request(app, eventsPath, { method: "POST", body: { id: "nondates01" } })).status).toBe(400);
    expect((await request(app, eventsPath, { method: "POST", body: { id: "nondates01" } })).status).toBe(400);
  });

  it("rejects an empty client id", async () => {
    const { app } = createTestApp();

    const response = await request(app, eventsPath, { method: "POST", body: { id: "", start, end } });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 400 } });
  });
});

describe("Calendar single-event reads", () => {
  it("returns one event for the authenticated user and calendar", async () => {
    const { app } = createTestApp();
    const response = await request(app, `${eventsPath}/seededevt1`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      kind: "calendar#event",
      id: "seededevt1",
      summary: "Seeded",
      organizer: { email: owner, self: true },
      start: { dateTime: "2026-09-05T10:00:00.000Z" },
      attendees: [{ email: owner }, { email: "guest@example.com" }],
    });
  });

  it("returns 404 for unknown ids, other calendars and unauthenticated callers", async () => {
    const { app } = createTestApp();

    expect((await request(app, `${eventsPath}/missingevt`)).status).toBe(404);
    expect((await request(app, "/calendar/v3/calendars/other/events/seededevt1")).status).toBe(404);
    expect((await app.request(`http://localhost${eventsPath}/seededevt1`)).status).toBe(401);
  });

  it("keeps organizer email valid for secondary calendars", async () => {
    const { app } = createTestApp();

    const team = await request(app, "/calendar/v3/calendars/team@group.calendar.google.com/events", {
      method: "POST",
      body: { id: "orgtest001", summary: "Team sync", start, end },
    });
    expect(team.status).toBe(200);
    expect(await team.json()).toMatchObject({ organizer: { email: "team@group.calendar.google.com", self: false } });

    const other = await request(app, "/calendar/v3/calendars/other/events", {
      method: "POST",
      body: { id: "orgother01", summary: "Other", start, end },
    });
    expect(other.status).toBe(200);
    expect(await other.json()).toMatchObject({ organizer: { email: owner, self: false } });
  });
});

describe("Calendar partial updates", () => {
  it("updates supplied fields, preserves omitted ones, and advances updated and etag", async () => {
    const { app } = createTestApp();
    const before = (await (await request(app, `${eventsPath}/seededevt1`)).json()) as EventBody;

    const patched = await request(app, `${eventsPath}/seededevt1`, {
      method: "PATCH",
      body: { id: "differentid", summary: "Renamed" },
    });
    expect(patched.status).toBe(200);
    const body = (await patched.json()) as EventBody;

    expect(body).toMatchObject({
      id: "seededevt1",
      summary: "Renamed",
      description: "Seeded description",
      location: "Room 1",
      start: { dateTime: "2026-09-05T10:00:00.000Z" },
      end: { dateTime: "2026-09-05T11:00:00.000Z" },
      attendees: [{ email: owner }, { email: "guest@example.com" }],
    });
    expect(Date.parse(body.updated)).toBeGreaterThan(Date.parse(before.updated));
    expect(body.etag).not.toBe(before.etag);

    const reread = (await (await request(app, `${eventsPath}/seededevt1`)).json()) as EventBody;
    expect(reread).toMatchObject({ summary: "Renamed", description: "Seeded description" });
  });

  it("preserves transparency through a summary-only patch", async () => {
    const { app } = createTestApp();
    const created = await request(app, eventsPath, {
      method: "POST",
      body: {
        id: "transpevt1",
        summary: "Available",
        transparency: "transparent",
        start: { date: "2026-09-05" },
        end: { date: "2026-09-06" },
      },
    });
    expect(created.status).toBe(200);

    const patched = await request(app, `${eventsPath}/transpevt1`, {
      method: "PATCH",
      body: { summary: "Still available" },
    });
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({ summary: "Still available", transparency: "transparent" });
  });

  it("recomputes hangoutLink when patching conferenceData without an explicit hangoutLink", async () => {
    const { app } = createTestApp();
    const created = await request(app, eventsPath, {
      method: "POST",
      body: {
        id: "confevt001",
        summary: "Sync",
        start,
        end,
        conferenceData: {
          entryPoints: [{ entryPointType: "video", uri: "https://meet.google.com/old-room" }],
        },
      },
    });
    expect(created.status).toBe(200);
    expect(await created.json()).toMatchObject({ hangoutLink: "https://meet.google.com/old-room" });

    const renamed = await request(app, `${eventsPath}/confevt001`, {
      method: "PATCH",
      body: { summary: "Renamed sync" },
    });
    expect(renamed.status).toBe(200);
    expect(await renamed.json()).toMatchObject({ hangoutLink: "https://meet.google.com/old-room" });

    const moved = await request(app, `${eventsPath}/confevt001`, {
      method: "PATCH",
      body: {
        conferenceData: {
          entryPoints: [{ entryPointType: "video", uri: "https://meet.google.com/new-room" }],
        },
      },
    });
    expect(moved.status).toBe(200);
    expect(await moved.json()).toMatchObject({
      hangoutLink: "https://meet.google.com/new-room",
      conferenceData: {
        entryPoints: [{ entryPointType: "video", uri: "https://meet.google.com/new-room" }],
      },
    });

    const fetched = (await (await request(app, `${eventsPath}/confevt001`)).json()) as Record<string, unknown>;
    const roundTripped = await request(app, `${eventsPath}/confevt001`, {
      method: "PATCH",
      body: {
        ...fetched,
        conferenceData: {
          entryPoints: [{ entryPointType: "video", uri: "https://meet.google.com/third-room" }],
        },
      },
    });
    expect(roundTripped.status).toBe(200);
    expect(await roundTripped.json()).toMatchObject({
      hangoutLink: "https://meet.google.com/third-room",
      conferenceData: {
        entryPoints: [{ entryPointType: "video", uri: "https://meet.google.com/third-room" }],
      },
    });

    const cleared = await request(app, `${eventsPath}/confevt001`, {
      method: "PATCH",
      body: { conferenceData: null },
    });
    expect(cleared.status).toBe(200);
    const clearedBody = (await cleared.json()) as Record<string, unknown>;
    expect(clearedBody.hangoutLink).toBeUndefined();
    expect(clearedBody.conferenceData).toBeUndefined();
  });

  it("returns Google API 400 errors for malformed and non-object JSON across Gmail, Drive, and Calendar", async () => {
    const { app } = createTestApp();
    for (const path of ["/gmail/v1/users/me/messages/send", "/drive/v3/files", eventsPath]) {
      for (const payload of ["{", "[]"]) {
        const response = await app.request(`http://localhost${path}`, {
          method: "POST",
          headers: { Authorization: "Bearer owner", "Content-Type": "application/json" },
          body: payload,
        });
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({
          error: {
            code: 400,
            status: "INVALID_ARGUMENT",
            errors: [{ reason: "invalidArgument" }],
          },
        });
      }
    }
  });
});

describe("Calendar recurrence handling", () => {
  it("rejects non-empty recurrence but accepts an empty list", async () => {
    const { app } = createTestApp();
    const recurrence = ["RRULE:FREQ=DAILY"];

    const created = await request(app, eventsPath, {
      method: "POST",
      body: { id: "recurring1", start, end, recurrence },
    });
    expect(created.status).toBe(400);
    expect((await request(app, `${eventsPath}/recurring1`)).status).toBe(404);

    const patched = await request(app, `${eventsPath}/seededevt1`, { method: "PATCH", body: { recurrence } });
    expect(patched.status).toBe(400);
    expect((await request(app, `${eventsPath}/seededevt1`, { method: "PATCH", body: { recurrence: [] } })).status).toBe(
      200,
    );
  });
});

describe("Calendar full replacement", () => {
  it("replaces the whole event and clears omitted fields", async () => {
    const { app } = createTestApp();
    const replaced = await request(app, `${eventsPath}/seededevt1`, {
      method: "PUT",
      body: {
        summary: "Replaced",
        location: "Room 2",
        start: { dateTime: "2026-09-08T09:00:00.000Z" },
        end: { dateTime: "2026-09-08T10:00:00.000Z" },
      },
    });
    expect(replaced.status).toBe(200);

    const body = (await replaced.json()) as EventBody;
    expect(body).toMatchObject({
      id: "seededevt1",
      summary: "Replaced",
      location: "Room 2",
      start: { dateTime: "2026-09-08T09:00:00.000Z" },
    });
    expect(body.description).toBeUndefined();
    expect(body.attendees).toEqual([]);
  });

  it("requires start and end on replacement", async () => {
    const { app } = createTestApp();
    const response = await request(app, `${eventsPath}/seededevt1`, { method: "PUT", body: { summary: "No dates" } });
    expect(response.status).toBe(400);
    await expect((await request(app, `${eventsPath}/seededevt1`)).json()).resolves.toMatchObject({
      summary: "Seeded",
    });
  });

  it("stores an empty summary when a replacement omits the title", async () => {
    const { app } = createTestApp();
    const replaced = await request(app, `${eventsPath}/seededevt1`, { method: "PUT", body: { start, end } });
    expect(replaced.status).toBe(200);
    expect(await replaced.json()).toMatchObject({ id: "seededevt1", summary: "" });

    const listed = await request(app, `${eventsPath}?orderBy=updated`);
    expect(listed.status).toBe(200);
    expect(await listed.json()).toMatchObject({ items: [{ id: "seededevt1", summary: "" }] });
  });
});

describe("Calendar write preconditions", () => {
  it("keeps concurrent patches to disjoint fields and returns distinct etags", async () => {
    const { app } = createTestApp();
    const eventPath = `${eventsPath}/seededevt1`;

    const [summaryPatch, locationPatch] = await Promise.all([
      request(app, eventPath, { method: "PATCH", body: { summary: "Concurrent" } }),
      request(app, eventPath, { method: "PATCH", body: { location: "Room 9" } }),
    ]);
    expect(summaryPatch.status).toBe(200);
    expect(locationPatch.status).toBe(200);

    const bodies = (await Promise.all([summaryPatch.json(), locationPatch.json()])) as EventBody[];
    expect(bodies[0].etag).not.toBe(bodies[1].etag);
    expect(await (await request(app, eventPath)).json()).toMatchObject({
      summary: "Concurrent",
      location: "Room 9",
    });
  });

  it("rejects a stale If-Match and accepts the current etag", async () => {
    const { app } = createTestApp();
    const eventPath = `${eventsPath}/seededevt1`;
    const current = (await (await request(app, eventPath)).json()) as EventBody;

    const guarded = await request(app, eventPath, {
      method: "PATCH",
      body: { summary: "Guarded" },
      headers: { "If-Match": current.etag },
    });
    expect(guarded.status).toBe(200);

    const stalePatch = await request(app, eventPath, {
      method: "PATCH",
      body: { summary: "Stale" },
      headers: { "If-Match": current.etag },
    });
    expect(stalePatch.status).toBe(412);
    expect(await stalePatch.json()).toMatchObject({ error: { code: 412, errors: [{ reason: "conditionNotMet" }] } });

    const latest = (await (await request(app, eventPath)).json()) as EventBody;
    expect(latest.summary).toBe("Guarded");
    expect(
      (await request(app, eventPath, { method: "PUT", body: { start, end }, headers: { "If-Match": latest.etag } }))
        .status,
    ).toBe(200);
    expect(
      (await request(app, eventPath, { method: "PUT", body: { start, end }, headers: { "If-Match": latest.etag } }))
        .status,
    ).toBe(412);
  });

  it("enforces If-Match on delete and accepts a wildcard", async () => {
    const { app } = createTestApp();
    const eventPath = `${eventsPath}/seededevt1`;
    const current = (await (await request(app, eventPath)).json()) as EventBody;
    await request(app, eventPath, { method: "PATCH", body: { summary: "Changed" } });

    expect((await request(app, eventPath, { method: "DELETE", headers: { "If-Match": current.etag } })).status).toBe(
      412,
    );
    expect((await request(app, eventPath)).status).toBe(200);
    expect((await request(app, eventPath, { method: "DELETE", headers: { "If-Match": "*" } })).status).toBe(204);
    expect((await request(app, eventPath)).status).toBe(404);
  });
});

describe("Calendar request transport", () => {
  it("accepts gzip bodies and POST with a PATCH override", async () => {
    const { app } = createTestApp();
    const response = await request(app, `${eventsPath}/seededevt1`, {
      method: "POST",
      body: new Uint8Array(gzipSync(JSON.stringify({ summary: "Compressed patch" }))),
      headers: {
        "Content-Type": "application/json",
        "Content-Encoding": "gzip",
        "X-HTTP-Method-Override": "PATCH",
      },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: "seededevt1", summary: "Compressed patch" });
  });

  it("rejects POST without a PATCH override and bodies that are not valid gzip", async () => {
    const { app } = createTestApp();

    expect((await request(app, `${eventsPath}/seededevt1`, { method: "POST", body: {} })).status).toBe(405);

    const malformed = await request(app, `${eventsPath}/seededevt1`, {
      method: "PATCH",
      body: new Uint8Array([1, 2, 3]),
      headers: { "Content-Type": "application/json", "Content-Encoding": "gzip" },
    });
    expect(malformed.status).toBe(400);
  });

  it("rejects malformed JSON with 400 and emits no mutation", async () => {
    const { app, store } = createTestApp();
    const changes: CalendarEventChange[] = [];
    const stop = observeCalendarEventChanges(store, (change) => {
      changes.push(change);
    });

    const malformed = await request(app, `${eventsPath}/seededevt1`, { method: "PATCH", body: '{"summary":' });
    stop();

    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({ error: { code: 400 } });
    expect(changes).toEqual([]);
    expect(await (await request(app, `${eventsPath}/seededevt1`)).json()).toMatchObject({ summary: "Seeded" });
  });
});

describe("Calendar strict scopes", () => {
  it("enforces read and write scopes on single-event routes", async () => {
    const { app } = createTestApp({
      strict: true,
      tokens: { read: [readScope], write: [writeScope], freebusy: [freeBusyScope] },
    });

    expect((await request(app, `${eventsPath}/seededevt1`, { token: "read" })).status).toBe(200);
    expect(
      (await request(app, eventsPath, { method: "POST", token: "read", body: { id: "scopedevt1", start, end } }))
        .status,
    ).toBe(403);
    expect(
      (await request(app, `${eventsPath}/seededevt1`, { method: "PATCH", token: "read", body: { summary: "x" } }))
        .status,
    ).toBe(403);
    expect(
      (await request(app, `${eventsPath}/seededevt1`, { method: "PUT", token: "read", body: { start, end } })).status,
    ).toBe(403);
    expect((await request(app, `${eventsPath}/seededevt1`, { method: "DELETE", token: "read" })).status).toBe(403);

    expect((await request(app, eventsPath, { token: "freebusy" })).status).toBe(403);
    expect((await request(app, `${eventsPath}/seededevt1`, { token: "freebusy" })).status).toBe(403);
    expect(
      (
        await request(app, "/calendar/v3/freeBusy", {
          method: "POST",
          token: "freebusy",
          body: { timeMin: start.dateTime, timeMax: end.dateTime, items: [{ id: "room" }] },
        })
      ).status,
    ).toBe(200);

    expect(
      (await request(app, eventsPath, { method: "POST", token: "write", body: { id: "scopedevt1", start, end } }))
        .status,
    ).toBe(200);
    expect(
      (await request(app, `${eventsPath}/scopedevt1`, { method: "PATCH", token: "write", body: { summary: "x" } }))
        .status,
    ).toBe(200);
    expect(
      (await request(app, `${eventsPath}/scopedevt1`, { method: "PUT", token: "write", body: { start, end } })).status,
    ).toBe(200);
    expect((await request(app, `${eventsPath}/scopedevt1`, { method: "DELETE", token: "write" })).status).toBe(204);
  });
});

describe("Calendar event mutation hook", () => {
  it("reports committed writes only and stops after unsubscribe", async () => {
    const { app, store } = createTestApp();
    const changes: CalendarEventChange[] = [];
    const stop = observeCalendarEventChanges(store, (change) => {
      changes.push(change);
    });

    await request(app, eventsPath, { method: "POST", body: { id: "hookevt01", summary: "Hook", start, end } });
    await request(app, `${eventsPath}/hookevt01`, {
      method: "PUT",
      body: { summary: "Replaced", start, end },
    });
    await request(app, `${eventsPath}/hookevt01`, { method: "PATCH", body: { summary: "Patched" } });
    await request(app, `${eventsPath}/hookevt01`, { method: "DELETE" });

    expect(changes.map((change) => change.type)).toEqual(["created", "updated", "updated", "deleted"]);
    expect(
      changes.every(
        (change) =>
          change.calendarId === "room" && change.userEmail === owner && change.event.google_id === "hookevt01",
      ),
    ).toBe(true);

    const committed = changes.length;
    await request(app, eventsPath, { method: "POST", body: { id: "seededevt1", summary: "Dup", start, end } });
    await request(app, eventsPath, { method: "POST", body: { id: "bad id", start, end } });
    await request(app, `${eventsPath}/missingevt`, { method: "PATCH", body: { summary: "x" } });
    expect(changes.length).toBe(committed);

    stop();
    await request(app, eventsPath, { method: "POST", body: { id: "afterstop1", summary: "Ignored", start, end } });
    expect(changes.length).toBe(committed);
  });

  it("keeps a failing listener from failing the write", async () => {
    const { app, store } = createTestApp();
    const stop = observeCalendarEventChanges(store, () => {
      throw new Error("listener failed");
    });

    const created = await request(app, eventsPath, {
      method: "POST",
      body: { id: "failured1", summary: "Writes", start, end },
    });
    stop();

    expect(created.status).toBe(200);
  });
});
