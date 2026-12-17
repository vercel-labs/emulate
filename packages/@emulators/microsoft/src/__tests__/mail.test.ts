import { describe, it, expect, beforeEach } from "vitest";
import { Hono } from "@emulators/core";
import { Store, WebhookDispatcher, authMiddleware, type TokenMap } from "@emulators/core";
import { microsoftPlugin, seedFromConfig, getMicrosoftStore } from "../index.js";
import {
  MAX_ATTACHMENT_BYTES,
  MAX_DELTA_SNAPSHOTS,
  MAX_DELTA_SNAPSHOTS_PER_MAILBOX,
  MAX_DELTA_SNAPSHOT_ENTRIES,
  MAX_DELTA_SNAPSHOT_ENTRIES_PER_MAILBOX,
  MAX_DELTA_SNAPSHOT_BYTES,
  MAX_DELTA_SNAPSHOT_BYTES_PER_MAILBOX,
  MAX_TOMBSTONES,
  currentDeltaSeq,
  deltaSnapshotStats,
  encodeDeltaToken,
  estimateDeltaSnapshotBytes,
  findDeltaSnapshot,
  listDeltaSnapshots,
  previewBody,
  recordTombstone,
  retainDeltaSnapshot,
} from "../mail.js";

const base = "http://localhost:4000";
const DEFAULT_SCOPE = "openid email profile Mail.ReadWrite Mail.Send";

interface TestAppOptions {
  /** Attach the generic fallback principal the CLI uses when it starts the emulator. */
  fallback?: boolean;
  /** Seed the oauth_clients registrations. */
  clients?: boolean;
}

function createTestApp(options: TestAppOptions = {}) {
  const store = new Store();
  const webhooks = new WebhookDispatcher();
  const tokenMap: TokenMap = new Map();
  const fallbackUser = options.fallback ? { login: "testuser@example.com", id: 1, scopes: [] } : undefined;

  const app = new Hono();
  app.use("*", authMiddleware(tokenMap, undefined, fallbackUser));
  microsoftPlugin.register(app as any, store, webhooks, base, tokenMap);
  microsoftPlugin.seed?.(store, base);
  seedFromConfig(store, base, {
    users: [
      { email: "testuser@example.com", name: "Test User" },
      { email: "other@example.com", name: "Other User" },
    ],
    ...(options.clients === false
      ? {}
      : {
          oauth_clients: [
            {
              client_id: "test-client",
              client_secret: "test-secret",
              name: "Test App",
              redirect_uris: ["http://localhost:3000/callback"],
              app_roles: ["Mail.ReadWrite", "Mail.Send"],
            },
            {
              client_id: "readonly-client",
              client_secret: "readonly-secret",
              name: "Read Only App",
              redirect_uris: ["http://localhost:3000/callback"],
              app_roles: ["Mail.Read"],
            },
            {
              client_id: "norole-client",
              client_secret: "norole-secret",
              name: "No Role App",
              redirect_uris: ["http://localhost:3000/callback"],
            },
          ],
        }),
  });

  return { app, store, webhooks, tokenMap };
}

async function getAuthCode(app: Hono, email: string, scope = DEFAULT_SCOPE): Promise<string> {
  const formData = new URLSearchParams({
    email,
    redirect_uri: "http://localhost:3000/callback",
    scope,
    state: "test-state",
    nonce: "test-nonce",
    client_id: "test-client",
    response_mode: "query",
    code_challenge: "",
    code_challenge_method: "",
  });

  const res = await app.request(`${base}/oauth2/v2.0/authorize/callback`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: formData.toString(),
  });

  const location = res.headers.get("location") ?? "";
  return new URL(location).searchParams.get("code") ?? "";
}

async function accessTokenFor(app: Hono, email: string, scope = DEFAULT_SCOPE): Promise<string> {
  const code = await getAuthCode(app, email, scope);
  const formData = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    client_id: "test-client",
    client_secret: "test-secret",
    redirect_uri: "http://localhost:3000/callback",
  });

  const res = await app.request(`${base}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: formData.toString(),
  });
  const body = (await res.json()) as Record<string, unknown>;
  return body.access_token as string;
}

async function clientCredentialsToken(
  app: Hono,
  clientId: string,
  clientSecret: string,
  scope = "https://graph.microsoft.com/.default",
): Promise<string> {
  const formData = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: clientId,
    client_secret: clientSecret,
    scope,
  });

  const res = await app.request(`${base}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: formData.toString(),
  });
  const body = (await res.json()) as Record<string, unknown>;
  return body.access_token as string;
}

function authHeaders(token: string, json = false): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    ...(json ? { "Content-Type": "application/json" } : {}),
  };
}

function selfRecipient(email = "testuser@example.com") {
  return [{ emailAddress: { name: "Test User", address: email } }];
}

async function sendMail(app: Hono, token: string, message: Record<string, unknown>): Promise<Response> {
  return app.request(`${base}/v1.0/me/sendMail`, {
    method: "POST",
    headers: authHeaders(token, true),
    body: JSON.stringify({ message }),
  });
}

async function getJson(app: Hono, path: string, token: string) {
  const res = await app.request(path.startsWith("http") ? path : `${base}${path}`, {
    headers: authHeaders(token),
  });
  const body = (await res.json()) as Record<string, any>;
  return { res, body };
}

function parseMime(raw: string) {
  const separator = raw.indexOf("\r\n\r\n");
  const headerBlock = separator >= 0 ? raw.slice(0, separator) : raw;
  const body = separator >= 0 ? raw.slice(separator + 4) : "";
  const headers = new Map<string, string>();
  for (const line of headerBlock.split("\r\n")) {
    if (!line) continue;
    const index = line.indexOf(":");
    if (index <= 0) continue;
    headers.set(line.slice(0, index).toLowerCase(), line.slice(index + 1).trim());
  }
  return { headers, body };
}

describe("Microsoft Graph mail", () => {
  let app: Hono;
  let store: Store;

  beforeEach(() => {
    const testApp = createTestApp();
    app = testApp.app;
    store = testApp.store;
  });

  it("requires an access token for mailbox routes", async () => {
    const ms = getMicrosoftStore(store);
    const user = ms.users.findOneBy("email", "testuser@example.com")!;

    for (const path of [
      "/v1.0/me/mailFolders",
      `/v1.0/users/${user.oid}/mailFolders`,
      "/v1.0/me/mailFolders/inbox/messages",
      "/v1.0/me/mailFolders/inbox/messages/delta",
    ]) {
      const res = await app.request(`${base}${path}`);
      expect(res.status).toBe(401);
      const body = (await res.json()) as { error: Record<string, unknown> };
      expect(body.error.code).toBe("InvalidAuthenticationToken");
    }
  });

  it("lists well-known folders, resolves them case-insensitively, and supports child folders", async () => {
    const token = await accessTokenFor(app, "testuser@example.com");
    const ms = getMicrosoftStore(store);
    const user = ms.users.findOneBy("email", "testuser@example.com")!;

    const list = await getJson(app, "/v1.0/me/mailFolders", token);
    expect(list.res.status).toBe(200);
    const names = (list.body.value as Array<Record<string, any>>).map((folder) => folder.wellKnownName);
    expect(names).toEqual(expect.arrayContaining(["inbox", "drafts", "sentitems", "deleteditems"]));

    const inbox = await getJson(app, "/v1.0/me/mailFolders/inbox", token);
    expect(inbox.res.status).toBe(200);
    expect(inbox.body.displayName).toBe("Inbox");
    expect(inbox.body.wellKnownName).toBe("inbox");

    const inboxByMixedCase = await getJson(app, "/v1.0/me/mailFolders/InBox", token);
    expect(inboxByMixedCase.res.status).toBe(200);
    expect(inboxByMixedCase.body.id).toBe(inbox.body.id);

    const inboxById = await getJson(app, `/v1.0/users/${user.oid}/mailFolders/${inbox.body.id}`, token);
    expect(inboxById.res.status).toBe(200);
    expect(inboxById.body.id).toBe(inbox.body.id);

    const created = await app.request(`${base}/v1.0/me/mailFolders`, {
      method: "POST",
      headers: authHeaders(token, true),
      body: JSON.stringify({ displayName: "Receipts", parentFolderId: inbox.body.id }),
    });
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as Record<string, any>;
    expect(createdBody.displayName).toBe("Receipts");
    expect(createdBody.parentFolderId).toBe(inbox.body.id);

    const children = await getJson(app, `/v1.0/users/${user.oid}/mailFolders/${inbox.body.id}/childFolders`, token);
    expect(children.res.status).toBe(200);
    expect((children.body.value as Array<Record<string, any>>).map((folder) => folder.displayName)).toEqual([
      "Receipts",
    ]);

    const refreshedInbox = await getJson(app, "/v1.0/me/mailFolders/inbox", token);
    expect(refreshedInbox.body.childFolderCount).toBe(1);

    const childrenFromMe = await getJson(app, "/v1.0/me/mailFolders/inbox/childFolders", token);
    expect((childrenFromMe.body.value as Array<Record<string, any>>).map((folder) => folder.displayName)).toEqual([
      "Receipts",
    ]);
  });

  it("runs a full delta sync cycle with additions, an empty poll, and a removal", async () => {
    const token = await accessTokenFor(app, "testuser@example.com");

    const welcome = await sendMail(app, token, {
      subject: "Welcome",
      body: { contentType: "text", content: "First message" },
      toRecipients: selfRecipient(),
    });
    expect(welcome.status).toBe(202);

    const initial = await getJson(app, "/v1.0/me/mailFolders/inbox/messages/delta", token);
    expect(initial.res.status).toBe(200);
    const initialValues = initial.body.value as Array<Record<string, any>>;
    expect(initialValues).toHaveLength(1);
    expect(initialValues[0].subject).toBe("Welcome");
    const firstDeltaLink = initial.body["@odata.deltaLink"] as string;
    expect(firstDeltaLink).toContain("$deltatoken=");

    const withAttachment = await sendMail(app, token, {
      subject: "With attachment",
      body: { contentType: "html", content: "<p>Report attached</p>" },
      toRecipients: selfRecipient(),
      attachments: [
        {
          "@odata.type": "#microsoft.graph.fileAttachment",
          name: "note.txt",
          contentType: "text/plain",
          contentBytes: Buffer.from("attachment-body").toString("base64"),
        },
      ],
    });
    expect(withAttachment.status).toBe(202);

    const second = await getJson(app, firstDeltaLink, token);
    expect(second.res.status).toBe(200);
    const secondValues = second.body.value as Array<Record<string, any>>;
    expect(secondValues).toHaveLength(1);
    expect(secondValues[0].subject).toBe("With attachment");
    expect(secondValues[0].hasAttachments).toBe(true);
    const secondDeltaLink = second.body["@odata.deltaLink"] as string;
    expect(secondDeltaLink).toBeDefined();
    expect(secondDeltaLink).not.toBe(firstDeltaLink);

    const empty = await getJson(app, secondDeltaLink, token);
    expect(empty.res.status).toBe(200);
    expect(empty.body.value).toEqual([]);
    const thirdDeltaLink = empty.body["@odata.deltaLink"] as string;

    const removed = await app.request(`${base}/v1.0/me/messages/${secondValues[0].id}`, {
      method: "DELETE",
      headers: authHeaders(token),
    });
    expect(removed.status).toBe(204);

    const afterDelete = await getJson(app, thirdDeltaLink, token);
    expect(afterDelete.res.status).toBe(200);
    const deletionValues = afterDelete.body.value as Array<Record<string, any>>;
    expect(deletionValues).toHaveLength(1);
    expect(deletionValues[0].id).toBe(secondValues[0].id);
    expect(deletionValues[0]["@removed"]).toEqual({ reason: "deleted" });
  });

  it("pages delta results with $top and keeps the cursor across pages", async () => {
    const token = await accessTokenFor(app, "testuser@example.com");

    for (const subject of ["One", "Two", "Three"]) {
      const res = await sendMail(app, token, {
        subject,
        body: { contentType: "text", content: subject },
        toRecipients: selfRecipient(),
      });
      expect(res.status).toBe(202);
    }

    const firstPage = await getJson(app, "/v1.0/me/mailFolders/inbox/messages/delta?$top=2", token);
    expect(firstPage.res.status).toBe(200);
    expect(firstPage.body.value as unknown[]).toHaveLength(2);
    expect(firstPage.body["@odata.nextLink"]).toBeDefined();
    expect(firstPage.body["@odata.deltaLink"]).toBeUndefined();

    const secondPage = await getJson(app, firstPage.body["@odata.nextLink"] as string, token);
    expect(secondPage.res.status).toBe(200);
    expect(secondPage.body.value as unknown[]).toHaveLength(1);
    const deltaLink = secondPage.body["@odata.deltaLink"] as string;
    expect(deltaLink).toBeDefined();

    const settled = await getJson(app, deltaLink, token);
    expect(settled.body.value).toEqual([]);

    const changedDeltaLink = settled.body["@odata.deltaLink"] as string;
    for (const subject of ["Four", "Five", "Six"]) {
      await sendMail(app, token, {
        subject,
        body: { contentType: "text", content: subject },
        toRecipients: selfRecipient(),
      });
    }

    const changedFirst = await getJson(app, `${changedDeltaLink}&$top=2`, token);
    expect(changedFirst.body.value as unknown[]).toHaveLength(2);
    const changedNext = await getJson(app, changedFirst.body["@odata.nextLink"] as string, token);
    expect(changedNext.body.value as unknown[]).toHaveLength(1);
    const changedSettled = await getJson(app, changedNext.body["@odata.deltaLink"] as string, token);
    expect(changedSettled.body.value).toEqual([]);
  });

  it("does not retain delta snapshots when the whole round fits on the first page", async () => {
    const token = await accessTokenFor(app, "testuser@example.com");

    for (const subject of ["One", "Two"]) {
      const res = await sendMail(app, token, {
        subject,
        body: { contentType: "text", content: subject },
        toRecipients: selfRecipient(),
      });
      expect(res.status).toBe(202);
    }

    const first = await getJson(app, "/v1.0/me/mailFolders/inbox/messages/delta", token);
    expect(first.res.status).toBe(200);
    expect(first.body.value as unknown[]).toHaveLength(2);
    expect(first.body["@odata.nextLink"]).toBeUndefined();
    expect(first.body["@odata.deltaLink"]).toBeDefined();
    expect(listDeltaSnapshots(store)).toHaveLength(0);
    expect(deltaSnapshotStats(store)).toEqual({ count: 0, entries: 0, bytes: 0 });

    const wider = await getJson(app, "/v1.0/me/mailFolders/inbox/messages/delta?$top=50", token);
    expect(wider.res.status).toBe(200);
    expect(wider.body["@odata.nextLink"]).toBeUndefined();
    expect(deltaSnapshotStats(store).count).toBe(0);
  });

  it("reuses an active snapshot for an identical paginated round", async () => {
    const token = await accessTokenFor(app, "testuser@example.com");

    for (const subject of ["One", "Two", "Three"]) {
      const res = await sendMail(app, token, {
        subject,
        body: { contentType: "text", content: subject },
        toRecipients: selfRecipient(),
      });
      expect(res.status).toBe(202);
    }

    const first = await getJson(app, "/v1.0/me/mailFolders/inbox/messages/delta?$top=2", token);
    expect(first.res.status).toBe(200);
    expect(first.body["@odata.nextLink"]).toBeDefined();
    const afterFirst = deltaSnapshotStats(store);
    expect(afterFirst.count).toBe(1);
    const snapshotId = listDeltaSnapshots(store)[0].id;

    const repeated = await getJson(app, "/v1.0/me/mailFolders/inbox/messages/delta?$top=2", token);
    expect(repeated.res.status).toBe(200);
    expect(repeated.body["@odata.nextLink"]).toBeDefined();
    expect(deltaSnapshotStats(store)).toEqual(afterFirst);
    expect(listDeltaSnapshots(store)[0].id).toBe(snapshotId);

    const secondPage = await getJson(app, repeated.body["@odata.nextLink"] as string, token);
    expect(secondPage.res.status).toBe(200);
    expect(secondPage.body.value as unknown[]).toHaveLength(1);
    expect(secondPage.body["@odata.deltaLink"]).toBeDefined();
  });

  it("bounds retained snapshots per mailbox and rejects evicted continuations", async () => {
    const token = await accessTokenFor(app, "testuser@example.com");
    const nextLinks: string[] = [];

    const seed = await sendMail(app, token, {
      subject: "Seed",
      body: { contentType: "text", content: "Seed" },
      toRecipients: selfRecipient(),
    });
    expect(seed.status).toBe(202);

    for (let index = 0; index < MAX_DELTA_SNAPSHOTS_PER_MAILBOX + 2; index += 1) {
      const sent = await sendMail(app, token, {
        subject: `Round ${index}`,
        body: { contentType: "text", content: `Round ${index}` },
        toRecipients: selfRecipient(),
      });
      expect(sent.status).toBe(202);

      const page = await getJson(app, "/v1.0/me/mailFolders/inbox/messages/delta?$top=1", token);
      expect(page.res.status).toBe(200);
      const nextLink = page.body["@odata.nextLink"] as string | undefined;
      expect(nextLink).toBeDefined();
      nextLinks.push(nextLink!);
    }

    const stats = deltaSnapshotStats(store);
    expect(stats.count).toBeLessThanOrEqual(MAX_DELTA_SNAPSHOTS_PER_MAILBOX);
    expect(stats.count).toBeLessThanOrEqual(MAX_DELTA_SNAPSHOTS);
    expect(stats.entries).toBeLessThanOrEqual(MAX_DELTA_SNAPSHOT_ENTRIES_PER_MAILBOX);
    expect(stats.entries).toBeLessThanOrEqual(MAX_DELTA_SNAPSHOT_ENTRIES);

    const evicted = await getJson(app, nextLinks[0], token);
    expect(evicted.res.status).toBe(410);
    expect((evicted.body.error as Record<string, unknown>).code).toBe("SyncStateNotFound");

    const active = await getJson(app, nextLinks[nextLinks.length - 1], token);
    expect(active.res.status).toBe(200);
    expect(active.body.value as unknown[]).toHaveLength(1);
    expect(active.body["@odata.nextLink"]).toBeDefined();
  });

  it("reports an oversized initial round as an actionable capacity error, not an evicted continuation", async () => {
    const token = await accessTokenFor(app, "testuser@example.com");
    const total = MAX_DELTA_SNAPSHOT_ENTRIES_PER_MAILBOX + 1;

    for (let index = 0; index < total; index += 1) {
      const sent = await sendMail(app, token, {
        subject: `Bulk ${index}`,
        body: { contentType: "text", content: `Bulk ${index}` },
        toRecipients: selfRecipient(),
      });
      expect(sent.status).toBe(202);
    }

    // The page size does not change the size of the round, so every attempt
    // reports the limit itself.
    for (const top of ["1000", "100"]) {
      const page = await getJson(app, `/v1.0/me/mailFolders/inbox/messages/delta?$top=${top}`, token);
      expect(page.res.status).toBe(422);
      const error = page.body.error as Record<string, unknown>;
      expect(error.code).toBe("DeltaRoundTooLarge");
      expect(String(error.message)).toContain("$filter");
      expect(String(error.message)).toContain("/messages");
      expect(listDeltaSnapshots(store)).toHaveLength(0);
    }
  }, 20_000);

  it("evicts least recently used snapshots to stay inside the global count budget", () => {
    const retained: NonNullable<ReturnType<typeof retainDeltaSnapshot>>[] = [];
    const rounds = MAX_DELTA_SNAPSHOTS + MAX_DELTA_SNAPSHOTS_PER_MAILBOX;
    for (let index = 0; index < rounds; index += 1) {
      const snapshot = retainDeltaSnapshot(store, {
        mailbox: `mailbox-${index}`,
        folder: "inbox",
        high_water: index + 1,
        cursor: 0,
        filter: "",
        initial: true,
        entries: Array.from({ length: 20 }, (_, entry) => ({
          kind: "message" as const,
          graph_id: `message-${index}-${entry}`,
          seq: entry + 1,
        })),
      });
      expect(snapshot).not.toBeNull();
      if (snapshot) retained.push(snapshot);
    }

    const stats = deltaSnapshotStats(store);
    expect(stats.count).toBe(MAX_DELTA_SNAPSHOTS);
    expect(stats.entries).toBeLessThanOrEqual(MAX_DELTA_SNAPSHOT_ENTRIES);
    expect(findDeltaSnapshot(store, retained[0].id)).toBeUndefined();
    expect(findDeltaSnapshot(store, retained[retained.length - 1].id)).toBeDefined();
  });

  it("evicts snapshots when the global entry budget is reached", () => {
    const entryCount = 900;
    const capacity = Math.floor(MAX_DELTA_SNAPSHOT_ENTRIES / entryCount);
    expect(capacity).toBeGreaterThan(0);

    for (let index = 0; index < capacity + 2; index += 1) {
      const snapshot = retainDeltaSnapshot(store, {
        mailbox: `mailbox-${index}`,
        folder: "inbox",
        high_water: index + 1,
        cursor: 0,
        filter: "",
        initial: true,
        entries: Array.from({ length: entryCount }, (_, entry) => ({
          kind: "message" as const,
          graph_id: `message-${index}-${entry}`,
          seq: entry + 1,
        })),
      });
      expect(snapshot).not.toBeNull();
    }

    const stats = deltaSnapshotStats(store);
    expect(stats.count).toBe(capacity);
    expect(stats.entries).toBeLessThanOrEqual(MAX_DELTA_SNAPSHOT_ENTRIES);
  });

  it("evicts the incoming mailbox's own least recently used snapshot before a foreign one", () => {
    const fillers = [0, 1, 2, 3, 4, 5, 6].map((index) => {
      const snapshot = retainDeltaSnapshot(store, {
        mailbox: `mailbox-${index}`,
        folder: "inbox",
        high_water: index + 1,
        cursor: 0,
        filter: "",
        initial: true,
        entries: [{ kind: "message", graph_id: `message-${index}`, seq: 1 }],
      });
      expect(snapshot).not.toBeNull();
      return snapshot!;
    });

    const incomingMailbox = "mailbox-incoming";
    const firstIncoming = retainDeltaSnapshot(store, {
      mailbox: incomingMailbox,
      folder: "inbox",
      high_water: 100,
      cursor: 0,
      filter: "",
      initial: true,
      entries: [{ kind: "message", graph_id: "incoming-1", seq: 1 }],
    });
    expect(firstIncoming).not.toBeNull();

    // Touch every snapshot in the same turn, so ordering cannot rely on the clock.
    findDeltaSnapshot(store, fillers[6].id);
    findDeltaSnapshot(store, fillers[0].id);
    findDeltaSnapshot(store, firstIncoming!.id);

    // A fresh round for the incoming mailbox refills its budget.
    for (let index = 0; index < MAX_DELTA_SNAPSHOTS_PER_MAILBOX; index += 1) {
      const snapshot = retainDeltaSnapshot(store, {
        mailbox: incomingMailbox,
        folder: "inbox",
        high_water: 200 + index,
        cursor: 0,
        filter: "",
        initial: true,
        entries: [{ kind: "message", graph_id: `incoming-${index + 2}`, seq: 1 }],
      });
      expect(snapshot).not.toBeNull();
    }

    // The global budget is not exceeded, so the touched foreign snapshot survives.
    expect(findDeltaSnapshot(store, fillers[6].id)).toBeDefined();
    // The oldest snapshot in the incoming mailbox is not the one just touched.
    expect(findDeltaSnapshot(store, firstIncoming!.id)).toBeUndefined();
  });

  it("charges the retained filter and UTF-8 lengths against the mailbox byte cap", () => {
    // Small identifiers keep the entry cap slack, so the byte cap is the binding
    // limit and the estimate alone decides admission.
    const entryCount = 500;
    const entries = Array.from({ length: entryCount }, (_, entry) => ({
      kind: "message" as const,
      graph_id: `m${entry % 10}`,
      seq: entry + 1,
    }));
    const draft = { mailbox: "", folder: "inbox", high_water: 1, cursor: 0, initial: true, entries };
    const bare = estimateDeltaSnapshotBytes({ ...draft, filter: "" });
    // Spend the remaining margin on a retained filter. Its last character is two
    // UTF-16 code units and four UTF-8 bytes, so the charge follows byte length.
    const margin = MAX_DELTA_SNAPSHOT_BYTES_PER_MAILBOX - bare;
    expect(margin).toBeGreaterThan(4);
    const filter = "a".repeat(margin - 2) + String.fromCodePoint(0x1f600);
    expect(filter.length).toBe(margin);
    expect(Buffer.byteLength(filter, "utf8")).toBe(margin + 2);

    const filtered = estimateDeltaSnapshotBytes({ ...draft, filter });
    expect(filtered).toBeGreaterThan(MAX_DELTA_SNAPSHOT_BYTES_PER_MAILBOX);
    expect(filtered).toBe(bare + Buffer.byteLength(filter, "utf8"));

    // A round that fits is retained, and a filtered round that does not is refused.
    const retained = retainDeltaSnapshot(store, { ...draft, filter: "" });
    expect(retained).not.toBeNull();
    expect(deltaSnapshotStats(store).bytes).toBe(bare);
    expect(retainDeltaSnapshot(store, { ...draft, filter })).toBeNull();
    expect(deltaSnapshotStats(store).count).toBe(1);

    // A filter of the same code-unit length that stays inside the byte cap fits,
    // so the cap is enforced by the measurement rather than by a fixed rule.
    const asciiFilter = "a".repeat(filter.length);
    expect(Buffer.byteLength(asciiFilter, "utf8")).toBe(filter.length);
    const fits = retainDeltaSnapshot(store, { ...draft, filter: asciiFilter });
    expect(fits).not.toBeNull();
  });

  it("charges UTF-8 lengths against the global byte cap", () => {
    const entryCount = 1000;
    const graphIdLength = 100;
    const filter = `subject eq '${"x".repeat(497)}'` + String.fromCodePoint(0x1f600);
    const entries = (prefix: string) =>
      Array.from({ length: entryCount }, (_, entry) => ({
        kind: "message" as const,
        graph_id: `${prefix}-${String(entry).padStart(graphIdLength - 3, "0")}`,
        seq: entry + 1,
      }));

    const perSnapshot = estimateDeltaSnapshotBytes({
      mailbox: "mailbox-0",
      folder: "inbox",
      filter,
      entries: entries("0"),
    });
    // Each round fits the mailbox cap on its own, so the global cap is the binding limit.
    expect(perSnapshot).toBeLessThan(MAX_DELTA_SNAPSHOT_BYTES_PER_MAILBOX);
    const capacity = Math.floor(MAX_DELTA_SNAPSHOT_BYTES / perSnapshot);
    expect(capacity).toBeGreaterThan(0);
    expect(capacity + 1).toBeLessThanOrEqual(MAX_DELTA_SNAPSHOTS);

    const retained: NonNullable<ReturnType<typeof retainDeltaSnapshot>>[] = [];
    for (let index = 0; index < capacity; index += 1) {
      const snapshot = retainDeltaSnapshot(store, {
        mailbox: `mailbox-${index}`,
        folder: "inbox",
        high_water: index + 1,
        cursor: 0,
        filter,
        initial: true,
        entries: entries(String(index)),
      });
      expect(snapshot).not.toBeNull();
      if (snapshot) retained.push(snapshot);
    }
    expect(deltaSnapshotStats(store).bytes).toBeLessThanOrEqual(MAX_DELTA_SNAPSHOT_BYTES);

    // A new mailbox's round is admitted by evicting the least recently used
    // snapshots until the global byte budget fits again.
    const overflow = retainDeltaSnapshot(store, {
      mailbox: "mailbox-overflow",
      folder: "inbox",
      high_water: 10_000,
      cursor: 0,
      filter,
      initial: true,
      entries: entries("overflow"),
    });
    expect(overflow).not.toBeNull();
    const stats = deltaSnapshotStats(store);
    expect(stats.bytes).toBeLessThanOrEqual(MAX_DELTA_SNAPSHOT_BYTES);
    expect(stats.count).toBeLessThan(capacity + 1);
    expect(findDeltaSnapshot(store, retained[0].id)).toBeUndefined();
    expect(findDeltaSnapshot(store, overflow!.id)).toBeDefined();
  });

  it("returns changeKey, rotates it on mutations, and exposes a raw MIME message", async () => {
    const token = await accessTokenFor(app, "testuser@example.com");
    const ms = getMicrosoftStore(store);
    const user = ms.users.findOneBy("email", "testuser@example.com")!;

    const sent = await sendMail(app, token, {
      subject: "Raw message",
      body: { contentType: "text", content: "Hello from MIME" },
      toRecipients: selfRecipient(),
      attachments: [
        {
          name: "note.txt",
          contentType: "text/plain",
          contentBytes: Buffer.from("attachment-body").toString("base64"),
        },
      ],
    });
    expect(sent.status).toBe(202);

    const delta = await getJson(app, "/v1.0/me/mailFolders/inbox/messages/delta", token);
    const message = (delta.body.value as Array<Record<string, any>>)[0];
    expect(message.changeKey).toBeTruthy();

    const detail = await getJson(app, `/v1.0/users/${user.oid}/messages/${message.id}`, token);
    expect(detail.res.status).toBe(200);
    expect(detail.body.changeKey).toBe(message.changeKey);
    expect(detail.body["@odata.etag"]).toBe(`W/"${message.changeKey}"`);

    const patched = await app.request(`${base}/v1.0/me/messages/${message.id}`, {
      method: "PATCH",
      headers: authHeaders(token, true),
      body: JSON.stringify({ isRead: true }),
    });
    expect(patched.status).toBe(200);
    const patchedBody = (await patched.json()) as Record<string, any>;
    expect(patchedBody.isRead).toBe(true);
    expect(patchedBody.changeKey).not.toBe(message.changeKey);

    const raw = await app.request(`${base}/v1.0/users/${user.oid}/messages/${message.id}/$value`, {
      headers: authHeaders(token),
    });
    expect(raw.status).toBe(200);
    expect(raw.headers.get("content-type")).toContain("message/rfc822");

    const rawText = await raw.text();
    const outer = parseMime(rawText);
    expect(outer.headers.get("mime-version")).toBe("1.0");
    expect(outer.headers.get("from")).toContain("testuser@example.com");
    expect(outer.headers.get("to")).toContain("testuser@example.com");
    expect(outer.headers.get("subject")).toBe("Raw message");
    expect(outer.headers.get("message-id")).toMatch(/^<.+>$/);
    expect(outer.headers.get("date")).toBeTruthy();

    const contentType = outer.headers.get("content-type") ?? "";
    expect(contentType).toContain("multipart/mixed");
    const boundary = /boundary="([^"]+)"/.exec(contentType)?.[1];
    expect(boundary).toBeTruthy();

    const segments = outer.body.split(`--${boundary}`);
    expect(segments.some((segment) => segment.includes("Hello from MIME"))).toBe(true);
    const attachmentSegment = segments.find((segment) => segment.includes("Content-Disposition: attachment"));
    expect(attachmentSegment).toBeTruthy();
    expect(attachmentSegment).toContain("Content-Transfer-Encoding: base64");
    expect(attachmentSegment).toContain('filename="note.txt"');
    const attachmentBody = attachmentSegment!.split("\r\n\r\n")[1] ?? "";
    expect(Buffer.from(attachmentBody.replace(/\r\n/g, "").trim(), "base64").toString()).toBe("attachment-body");
  });

  it("supports $top, $select, and $filter on folder messages", async () => {
    const token = await accessTokenFor(app, "testuser@example.com");

    for (const subject of ["Alpha", "Beta", "Gamma"]) {
      const res = await sendMail(app, token, {
        subject,
        body: { contentType: "text", content: `${subject} body` },
        toRecipients: selfRecipient(),
      });
      expect(res.status).toBe(202);
    }

    const top = await getJson(app, "/v1.0/me/mailFolders/inbox/messages?$top=2", token);
    expect(top.res.status).toBe(200);
    expect((top.body.value as unknown[]).length).toBe(2);
    expect(top.body["@odata.nextLink"]).toBeDefined();

    const nextPage = await getJson(app, top.body["@odata.nextLink"] as string, token);
    expect((nextPage.body.value as Array<Record<string, any>>).length).toBe(1);

    const selected = await getJson(app, "/v1.0/me/mailFolders/inbox/messages?$select=subject,isRead", token);
    const selectedMessage = (selected.body.value as Array<Record<string, any>>)[0];
    expect(Object.keys(selectedMessage).sort()).toEqual(["id", "isRead", "subject"]);

    const filtered = await getJson(app, "/v1.0/me/mailFolders/inbox/messages?$filter=isRead%20eq%20false", token);
    expect((filtered.body.value as unknown[]).length).toBe(3);

    const bySubject = await getJson(app, "/v1.0/me/mailFolders/inbox/messages?$filter=subject%20eq%20'Beta'", token);
    const beta = bySubject.body.value as Array<Record<string, any>>;
    expect(beta).toHaveLength(1);
    expect(beta[0].subject).toBe("Beta");
  });

  it("lists messages across every folder of the mailbox", async () => {
    const token = await accessTokenFor(app, "testuser@example.com");
    const since = new Date(Date.now() - 60_000).toISOString().replace(/\.\d{3}Z$/, "Z");

    for (const subject of ["Charlie", "Alpha", "Bravo"]) {
      expect((await sendMail(app, token, { subject, toRecipients: selfRecipient() })).status).toBe(202);
    }
    const draft = await app.request(`${base}/v1.0/me/messages`, {
      method: "POST",
      headers: authHeaders(token, true),
      body: JSON.stringify({ subject: "Draft" }),
    });
    expect(draft.status).toBe(201);

    const all = await getJson(app, "/v1.0/me/messages", token);
    expect(all.res.status).toBe(200);
    expect(all.body["@odata.context"]).toBe(`${base}/v1.0/$metadata#users('testuser@example.com')/messages`);
    expect(all.body.value).toHaveLength(7);
    expect(all.body["@odata.nextLink"]).toBeUndefined();

    const seen = new Set<string>();
    let next: string | undefined = "/v1.0/me/messages?$top=3";
    while (next) {
      const page = await getJson(app, next, token);
      for (const message of page.body.value as Array<Record<string, any>>) seen.add(message.id);
      next = page.body["@odata.nextLink"] as string | undefined;
    }
    expect(seen.size).toBe(7);

    const query = new URLSearchParams({
      $filter: `receivedDateTime ge ${since}`,
      $orderby: "receivedDateTime",
      $select: "subject,receivedDateTime",
    });
    const oldestFirst = await getJson(app, `/v1.0/me/messages?${query}`, token);
    expect(oldestFirst.res.status).toBe(200);
    const received = (oldestFirst.body.value as Array<Record<string, any>>).map((message) =>
      Date.parse(message.receivedDateTime),
    );
    expect(received).toEqual([...received].sort((left, right) => left - right));

    const bySubject = await getJson(app, "/v1.0/me/messages?$orderby=subject", token);
    expect((bySubject.body.value as Array<Record<string, any>>).map((message) => message.subject)).toEqual([
      "Alpha",
      "Alpha",
      "Bravo",
      "Bravo",
      "Charlie",
      "Charlie",
      "Draft",
    ]);

    const inefficient = await getJson(
      app,
      `/v1.0/me/messages?$filter=${encodeURIComponent("isRead eq false")}&$orderby=receivedDateTime`,
      token,
    );
    expect(inefficient.res.status).toBe(400);
    expect(inefficient.body.error.code).toBe("InefficientFilter");
    expect(inefficient.body.error.message).toBe("The restriction or sort order is too complex for this operation.");

    const inFolder = await getJson(
      app,
      `/v1.0/me/mailFolders/inbox/messages?$filter=${encodeURIComponent("isRead eq false")}&$orderby=subject`,
      token,
    );
    expect(inFolder.body.error.code).toBe("InefficientFilter");

    const byUser = await getJson(app, "/v1.0/users/testuser@example.com/messages", token);
    expect(byUser.body.value).toHaveLength(7);
  });

  it("creates a reply draft that quotes the original and threads with it after sending", async () => {
    const senderToken = await accessTokenFor(app, "testuser@example.com");
    const replierToken = await accessTokenFor(app, "other@example.com");
    const otherRecipient = [{ emailAddress: { name: "Other User", address: "other@example.com" } }];

    const created = await app.request(`${base}/v1.0/me/messages`, {
      method: "POST",
      headers: authHeaders(senderToken, true),
      body: JSON.stringify({
        subject: "Hello",
        body: { contentType: "text", content: "First line\nSecond <line>" },
        toRecipients: otherRecipient,
      }),
    });
    const original = (await created.json()) as Record<string, any>;
    const send = await app.request(`${base}/v1.0/me/messages/${original.id}/send`, {
      method: "POST",
      headers: authHeaders(senderToken),
    });
    expect(send.status).toBe(202);

    const received = (await getJson(app, "/v1.0/me/mailFolders/inbox/messages", replierToken)).body.value[0];
    expect(received.internetMessageId).toBe(original.internetMessageId);

    const reply = await app.request(`${base}/v1.0/me/messages/${received.id}/createReply`, {
      method: "POST",
      headers: authHeaders(replierToken, true),
      body: JSON.stringify({ comment: "<p>Thanks</p>" }),
    });
    expect(reply.status).toBe(201);
    const draft = (await reply.json()) as Record<string, any>;
    const drafts = (await getJson(app, "/v1.0/me/mailFolders/drafts", replierToken)).body;
    expect(draft["@odata.context"]).toBe(`${base}/v1.0/$metadata#users('other@example.com')/messages/$entity`);
    expect(draft.isDraft).toBe(true);
    expect(draft.parentFolderId).toBe(drafts.id);
    expect(draft.subject).toBe("RE: Hello");
    expect(draft.conversationId).toBe(received.conversationId);
    expect(draft.toRecipients).toEqual([{ emailAddress: { name: "Test User", address: "testuser@example.com" } }]);
    expect(draft.body.contentType).toBe("html");
    expect(draft.body.content).toMatch(/^<html><body><p>Thanks<\/p><hr/);
    expect(draft.body.content).toContain("<b>From:</b> Test User &lt;testuser@example.com&gt;");
    expect(draft.body.content).toContain("<b>Subject:</b> Hello");
    expect(draft.body.content).toContain("First line<br>Second &lt;line&gt;");

    const sendReply = await app.request(`${base}/v1.0/me/messages/${draft.id}/send`, {
      method: "POST",
      headers: authHeaders(replierToken),
    });
    expect(sendReply.status).toBe(202);

    const answer = (await getJson(app, "/v1.0/me/mailFolders/inbox/messages", senderToken)).body.value[0];
    expect(answer.subject).toBe("RE: Hello");
    expect(answer.conversationId).toBe(original.conversationId);
    const headers = await getJson(app, `/v1.0/me/messages/${answer.id}?$select=internetMessageHeaders`, senderToken);
    const fields = new Map(
      (headers.body.internetMessageHeaders as Array<{ name: string; value: string }>).map((header) => [
        header.name,
        header.value,
      ]),
    );
    expect(fields.get("In-Reply-To")).toBe(original.internetMessageId);
    expect(fields.get("References")).toBe(original.internetMessageId);

    // A follow-up from the sender's own Sent Items copy, the way a sequence tool answers its own thread.
    const followUp = await app.request(`${base}/v1.0/me/messages/${original.id}/createReply`, {
      method: "POST",
      headers: authHeaders(senderToken, true),
      body: JSON.stringify({ message: { toRecipients: otherRecipient }, comment: "Checking in." }),
    });
    const followUpDraft = (await followUp.json()) as Record<string, any>;
    expect(followUpDraft.toRecipients).toEqual(otherRecipient);
    expect(followUpDraft.conversationId).toBe(original.conversationId);
    await app.request(`${base}/v1.0/me/messages/${followUpDraft.id}/send`, {
      method: "POST",
      headers: authHeaders(senderToken),
    });

    const replierInbox = (await getJson(app, "/v1.0/me/mailFolders/inbox/messages", replierToken)).body.value as Array<
      Record<string, any>
    >;
    expect(replierInbox).toHaveLength(2);
    expect(new Set(replierInbox.map((message) => message.conversationId))).toEqual(new Set([received.conversationId]));

    const again = await app.request(`${base}/v1.0/me/messages/${answer.id}/createReply`, {
      method: "POST",
      headers: authHeaders(senderToken),
    });
    expect(((await again.json()) as Record<string, any>).subject).toBe("RE: Hello");
  });

  it("honors replyTo and message overrides and rejects invalid createReply requests", async () => {
    const token = await accessTokenFor(app, "testuser@example.com");
    const readOnly = await accessTokenFor(app, "testuser@example.com", "openid Mail.Read");

    await sendMail(app, token, {
      subject: "Invoice",
      body: {
        contentType: "html",
        content: "<html><head><style>p{}</style></head><body><p>Due Friday</p></body></html>",
      },
      toRecipients: selfRecipient(),
      replyTo: [{ emailAddress: { name: "Billing", address: "billing@example.com" } }],
    });
    const inbox = (await getJson(app, "/v1.0/me/mailFolders/inbox/messages", token)).body.value[0];
    const path = `${base}/v1.0/me/messages/${inbox.id}/createReply`;

    const toReplyTo = await app.request(path, { method: "POST", headers: authHeaders(token) });
    expect(toReplyTo.status).toBe(201);
    const toReplyToDraft = (await toReplyTo.json()) as Record<string, any>;
    expect(toReplyToDraft.toRecipients).toEqual([
      { emailAddress: { name: "Billing", address: "billing@example.com" } },
    ]);
    expect(toReplyToDraft.body.content).toContain("<p>Due Friday</p>");
    expect(toReplyToDraft.body.content).not.toContain("<style>");

    const overridden = await app.request(path, {
      method: "POST",
      headers: authHeaders(token, true),
      body: JSON.stringify({
        message: {
          subject: "Custom subject",
          body: { contentType: "text", content: "Paid <today>" },
          ccRecipients: [{ emailAddress: { address: "cc@example.com" } }],
        },
      }),
    });
    const overriddenDraft = (await overridden.json()) as Record<string, any>;
    expect(overriddenDraft.subject).toBe("Custom subject");
    expect(overriddenDraft.ccRecipients).toEqual([{ emailAddress: { name: "", address: "cc@example.com" } }]);
    expect(overriddenDraft.body.content).toMatch(/^<html><body>Paid &lt;today&gt;<hr/);

    const folderScoped = await app.request(`${base}/v1.0/me/mailFolders/inbox/messages/${inbox.id}/createReply`, {
      method: "POST",
      headers: authHeaders(token),
    });
    expect(folderScoped.status).toBe(201);

    const wrongFolder = await app.request(`${base}/v1.0/me/mailFolders/archive/messages/${inbox.id}/createReply`, {
      method: "POST",
      headers: authHeaders(token),
    });
    expect(wrongFolder.status).toBe(404);

    const both = await app.request(path, {
      method: "POST",
      headers: authHeaders(token, true),
      body: JSON.stringify({ comment: "Hi", message: { body: { contentType: "text", content: "Hi" } } }),
    });
    expect(both.status).toBe(400);

    const mime = await app.request(path, {
      method: "POST",
      headers: { ...authHeaders(token), "Content-Type": "text/plain" },
      body: Buffer.from("Subject: hi\r\n\r\nhi").toString("base64"),
    });
    expect(mime.status).toBe(400);

    const missing = await app.request(`${base}/v1.0/me/messages/AAMkADmissing/createReply`, {
      method: "POST",
      headers: authHeaders(token),
    });
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as Record<string, any>).error.code).toBe("ErrorItemNotFound");

    const denied = await app.request(path, { method: "POST", headers: authHeaders(readOnly) });
    expect(denied.status).toBe(403);
  });

  it("keeps custom internet message headers and returns headers only on $select", async () => {
    const token = await accessTokenFor(app, "testuser@example.com");

    const sent = await sendMail(app, token, {
      subject: "Out of office",
      body: { contentType: "text", content: "Away until Monday." },
      toRecipients: selfRecipient(),
      replyTo: [{ emailAddress: { name: "Desk", address: "desk@example.com" } }],
      internetMessageHeaders: [{ name: "X-Autoreply", value: "yes" }],
    });
    expect(sent.status).toBe(202);

    const inbox = await getJson(app, "/v1.0/me/mailFolders/inbox/messages", token);
    const message = (inbox.body.value as Array<Record<string, any>>)[0];
    expect(message.internetMessageHeaders).toBeUndefined();
    expect(message.replyTo).toEqual([{ emailAddress: { name: "Desk", address: "desk@example.com" } }]);

    const selected = await getJson(
      app,
      `/v1.0/me/messages/${message.id}?$select=subject,internetMessageHeaders`,
      token,
    );
    const headers = new Map(
      (selected.body.internetMessageHeaders as Array<{ name: string; value: string }>).map((header) => [
        header.name,
        header.value,
      ]),
    );
    expect(headers.get("X-Autoreply")).toBe("yes");
    expect(headers.get("Reply-To")).toBe("Desk <desk@example.com>");
    expect(headers.get("Message-ID")).toBe(message.internetMessageId);
    expect(headers.get("Subject")).toBe("Out of office");

    const raw = await app.request(`${base}/v1.0/me/messages/${message.id}/$value`, { headers: authHeaders(token) });
    const mime = parseMime(await raw.text());
    expect(mime.headers.get("x-autoreply")).toBe("yes");
    expect(mime.headers.get("reply-to")).toBe("Desk <desk@example.com>");

    const draft = await app.request(`${base}/v1.0/me/messages`, {
      method: "POST",
      headers: authHeaders(token, true),
      body: JSON.stringify({ subject: "Draft", internetMessageHeaders: [{ name: "x-campaign", value: "42" }] }),
    });
    const draftBody = (await draft.json()) as Record<string, any>;
    const draftHeaders = await getJson(app, `/v1.0/me/messages/${draftBody.id}?$select=internetMessageHeaders`, token);
    expect(draftHeaders.body.internetMessageHeaders).toEqual([{ name: "x-campaign", value: "42" }]);

    const standard = await sendMail(app, token, {
      toRecipients: selfRecipient(),
      internetMessageHeaders: [{ name: "In-Reply-To", value: "<a@example.com>" }],
    });
    expect(standard.status).toBe(400);
    const standardError = (await standard.json()) as Record<string, any>;
    expect(standardError.error).toEqual({
      code: "InvalidInternetMessageHeader",
      message: "The internet message header name 'In-Reply-To' should start with 'x-' or 'X-'.",
    });

    const tooMany = await sendMail(app, token, {
      toRecipients: selfRecipient(),
      internetMessageHeaders: Array.from({ length: 6 }, (_, index) => ({ name: `X-Custom-${index}`, value: "1" })),
    });
    expect(tooMany.status).toBe(400);
    const tooManyError = (await tooMany.json()) as Record<string, any>;
    expect(tooManyError.error.code).toBe("InvalidInternetMessageHeaderCollection");
  });

  it("reads and replies to messages restored from state saved before reply and header fields existed", async () => {
    const token = await accessTokenFor(app, "testuser@example.com");
    await sendMail(app, token, {
      subject: "Saved earlier",
      body: { contentType: "text", content: "Old state." },
      toRecipients: selfRecipient(),
    });

    const snapshot = JSON.parse(JSON.stringify(store.snapshot()));
    for (const message of snapshot.collections["microsoft.messages"].items) {
      delete message.reply_to;
      delete message.internet_message_headers;
      delete message.in_reply_to;
      delete message.references;
    }
    store.restore(snapshot);

    const inbox = await getJson(app, "/v1.0/me/mailFolders/inbox/messages", token);
    expect(inbox.res.status).toBe(200);
    const message = (inbox.body.value as Array<Record<string, any>>)[0];
    expect(message.replyTo).toEqual([]);

    const selected = await getJson(app, `/v1.0/me/messages/${message.id}?$select=internetMessageHeaders`, token);
    expect(selected.res.status).toBe(200);
    const names = (selected.body.internetMessageHeaders as Array<{ name: string }>).map((header) => header.name);
    expect(names).not.toContain("References");

    const raw = await app.request(`${base}/v1.0/me/messages/${message.id}/$value`, { headers: authHeaders(token) });
    expect(raw.status).toBe(200);

    const reply = await app.request(`${base}/v1.0/me/messages/${message.id}/createReply`, {
      method: "POST",
      headers: authHeaders(token),
    });
    expect(reply.status).toBe(201);
    const draft = (await reply.json()) as Record<string, any>;
    expect(draft.toRecipients).toEqual(selfRecipient());
    expect(draft.conversationId).toBe(message.conversationId);

    const sendReply = await app.request(`${base}/v1.0/me/messages/${draft.id}/send`, {
      method: "POST",
      headers: authHeaders(token),
    });
    expect(sendReply.status).toBe(202);
  });

  it("handles malformed, tampered, and cross-mailbox delta tokens without server errors", async () => {
    const token = await accessTokenFor(app, "testuser@example.com");
    const otherToken = await accessTokenFor(app, "other@example.com");
    const ms = getMicrosoftStore(store);
    const other = ms.users.findOneBy("email", "other@example.com")!;

    const malformed = await getJson(app, "/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=not-a-token", token);
    expect(malformed.res.status).toBe(400);
    expect((malformed.body.error as Record<string, unknown>).code).toBe("InvalidDeltaToken");

    const initial = await getJson(app, "/v1.0/me/mailFolders/inbox/messages/delta", token);
    const deltaLink = new URL(initial.body["@odata.deltaLink"] as string);
    const validToken = deltaLink.searchParams.get("$deltatoken") as string;
    const tampered = validToken.slice(0, -2) + (validToken.endsWith("AA") ? "BB" : "AA");
    const tamperedRes = await getJson(app, `/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=${tampered}`, token);
    expect(tamperedRes.res.status).toBe(400);

    const otherInbox = await getJson(app, "/v1.0/me/mailFolders/inbox", otherToken);
    const crossMailbox = await getJson(
      app,
      `/v1.0/users/${other.oid}/mailFolders/${otherInbox.body.id}/messages/delta?$deltatoken=${validToken}`,
      otherToken,
    );
    expect(crossMailbox.res.status).toBe(410);
    expect((crossMailbox.body.error as Record<string, unknown>).code).toBe("SyncStateNotFound");
  });

  it("returns clean errors for unknown users, folders, and messages, and blocks cross-user reads", async () => {
    const token = await accessTokenFor(app, "testuser@example.com");
    const otherToken = await accessTokenFor(app, "other@example.com");
    const ms = getMicrosoftStore(store);
    const user = ms.users.findOneBy("email", "testuser@example.com")!;

    const unknownUser = await getJson(app, "/v1.0/users/missing-user/mailFolders", token);
    expect(unknownUser.res.status).toBe(404);

    const unknownFolder = await getJson(app, "/v1.0/me/mailFolders/does-not-exist", token);
    expect(unknownFolder.res.status).toBe(404);
    expect((unknownFolder.body.error as Record<string, unknown>).code).toBe("ErrorItemNotFound");

    const unknownMessage = await getJson(app, "/v1.0/me/messages/does-not-exist", token);
    expect(unknownMessage.res.status).toBe(404);

    const crossUser = await getJson(app, `/v1.0/users/${user.oid}/mailFolders`, otherToken);
    expect(crossUser.res.status).toBe(403);
    expect((crossUser.body.error as Record<string, unknown>).code).toBe("ErrorAccessDenied");
  });

  it("creates a draft, sends it, and moves the copy into Sent Items", async () => {
    const token = await accessTokenFor(app, "testuser@example.com");

    const created = await app.request(`${base}/v1.0/me/messages`, {
      method: "POST",
      headers: authHeaders(token, true),
      body: JSON.stringify({
        subject: "Draft subject",
        body: { contentType: "text", content: "Draft body" },
        toRecipients: selfRecipient(),
      }),
    });
    expect(created.status).toBe(201);
    const draft = (await created.json()) as Record<string, any>;
    expect(draft.isDraft).toBe(true);

    const drafts = await getJson(app, "/v1.0/me/mailFolders/drafts/messages", token);
    expect((drafts.body.value as Array<Record<string, any>>).map((message) => message.id)).toContain(draft.id);

    const send = await app.request(`${base}/v1.0/me/messages/${draft.id}/send`, {
      method: "POST",
      headers: authHeaders(token),
    });
    expect(send.status).toBe(202);

    const sentItems = await getJson(app, "/v1.0/me/mailFolders/sentitems/messages", token);
    expect((sentItems.body.value as Array<Record<string, any>>).map((message) => message.id)).toContain(draft.id);

    const inbox = await getJson(app, "/v1.0/me/mailFolders/inbox/messages", token);
    const delivered = inbox.body.value as Array<Record<string, any>>;
    expect(delivered.map((message) => message.subject)).toEqual(["Draft subject"]);
  });

  it("rejects sending a message that is not a draft", async () => {
    const token = await accessTokenFor(app, "testuser@example.com");

    const seeded = await sendMail(app, token, {
      subject: "Already sent",
      body: { contentType: "text", content: "Mail sent once" },
      toRecipients: selfRecipient(),
    });
    expect(seeded.status).toBe(202);

    const inbox = await getJson(app, "/v1.0/me/mailFolders/inbox/messages", token);
    const received = inbox.body.value as Array<Record<string, any>>;
    expect(received).toHaveLength(1);
    expect(received[0].isDraft).toBe(false);

    const replay = await app.request(`${base}/v1.0/me/messages/${received[0].id}/send`, {
      method: "POST",
      headers: authHeaders(token),
    });
    expect(replay.status).toBe(400);
    const replayBody = (await replay.json()) as Record<string, any>;
    expect(replayBody.error.code).toBe("ErrorInvalidRequest");
    expect(replayBody.error.message).toBe("Message is not a draft.");

    const sentItems = await getJson(app, "/v1.0/me/mailFolders/sentitems/messages", token);
    expect((sentItems.body.value as Array<Record<string, any>>).map((message) => message.subject)).toEqual([
      "Already sent",
    ]);

    const inboxAfter = await getJson(app, "/v1.0/me/mailFolders/inbox/messages", token);
    expect(inboxAfter.body.value as Array<Record<string, any>>).toHaveLength(1);

    const untouched = await getJson(app, `/v1.0/me/messages/${received[0].id}`, token);
    expect(untouched.res.status).toBe(200);
    expect(untouched.body.parentFolderId).toBe(received[0].parentFolderId);
    expect(untouched.body.isDraft).toBe(false);
  });

  it("sends a draft as the mailbox owner even when the stored draft claims another sender", async () => {
    const token = await accessTokenFor(app, "testuser@example.com");
    const ms = getMicrosoftStore(store);
    const other = ms.users.findOneBy("email", "other@example.com")!;

    const created = await app.request(`${base}/v1.0/me/messages`, {
      method: "POST",
      headers: authHeaders(token, true),
      body: JSON.stringify({
        subject: "Claimed sender",
        body: { contentType: "text", content: "Body" },
        toRecipients: selfRecipient(),
      }),
    });
    expect(created.status).toBe(201);
    const draft = (await created.json()) as Record<string, any>;

    const stored = ms.messages.findOneBy("graph_id", draft.id)!;
    ms.messages.update(stored.id, { from_name: other.name, from_address: other.email });

    const send = await app.request(`${base}/v1.0/me/messages/${draft.id}/send`, {
      method: "POST",
      headers: authHeaders(token),
    });
    expect(send.status).toBe(202);

    const sentItems = await getJson(app, "/v1.0/me/mailFolders/sentitems/messages", token);
    const sent = (sentItems.body.value as Array<Record<string, any>>).find((message) => message.id === draft.id);
    expect(sent?.from.emailAddress).toEqual({ name: "Test User", address: "testuser@example.com" });
    expect(sent?.sender.emailAddress).toEqual({ name: "Test User", address: "testuser@example.com" });
    expect(sent?.isDraft).toBe(false);

    const inbox = await getJson(app, "/v1.0/me/mailFolders/inbox/messages", token);
    const delivered = inbox.body.value as Array<Record<string, any>>;
    expect(delivered).toHaveLength(1);
    expect(delivered[0].from.emailAddress.address).toBe("testuser@example.com");
  });

  it("rejects bearer tokens that only the core fallback principal recognizes", async () => {
    const fallbackApp = createTestApp({ fallback: true });

    const unknown = await fallbackApp.app.request(`${base}/v1.0/me/mailFolders`, {
      headers: authHeaders("not-a-microsoft-token"),
    });
    expect(unknown.status).toBe(401);
    expect(((await unknown.json()) as Record<string, any>).error.code).toBe("InvalidAuthenticationToken");

    const otherMailbox = await fallbackApp.app.request(`${base}/v1.0/me/mailFolders`, {
      headers: authHeaders("microsoft_made_up_token"),
    });
    expect(otherMailbox.status).toBe(401);

    const token = await accessTokenFor(fallbackApp.app, "testuser@example.com");
    const accepted = await fallbackApp.app.request(`${base}/v1.0/me/mailFolders`, { headers: authHeaders(token) });
    expect(accepted.status).toBe(200);
  });

  it("enforces delegated mail scopes per operation and keeps mailboxes isolated", async () => {
    const ms = getMicrosoftStore(store);
    const other = ms.users.findOneBy("email", "other@example.com")!;

    const readWrite = await accessTokenFor(app, "testuser@example.com", "openid email profile Mail.ReadWrite");
    const read = await getJson(app, "/v1.0/me/mailFolders/inbox/messages", readWrite);
    expect(read.res.status).toBe(200);

    const deniedSend = await sendMail(app, readWrite, {
      subject: "No send scope",
      body: { contentType: "text", content: "x" },
      toRecipients: selfRecipient(),
    });
    expect(deniedSend.status).toBe(403);
    expect(((await deniedSend.json()) as Record<string, any>).error.code).toBe("ErrorAccessDenied");

    const profileOnly = await accessTokenFor(app, "testuser@example.com", "openid email profile User.Read");
    const deniedRead = await getJson(app, "/v1.0/me/mailFolders", profileOnly);
    expect(deniedRead.res.status).toBe(403);

    const crossMailbox = await getJson(app, `/v1.0/users/${other.oid}/mailFolders`, readWrite);
    expect(crossMailbox.res.status).toBe(403);
  });

  it("denies delegated tokens that carry no mail scope", async () => {
    const expectNoMailAccess = async (token: string, label: string) => {
      expect(token.startsWith("microsoft_")).toBe(true);

      // The token authenticates; only the mail operations are closed off.
      const profile = await getJson(app, "/v1.0/me", token);
      expect(profile.res.status).toBe(200);

      const list = await getJson(app, "/v1.0/me/mailFolders", token);
      expect(list.res.status).toBe(403);
      expect((list.body.error as Record<string, any>).code).toBe("ErrorAccessDenied");

      const draft = await app.request(`${base}/v1.0/me/messages`, {
        method: "POST",
        headers: authHeaders(token, true),
        body: JSON.stringify({
          subject: `${label} draft`,
          body: { contentType: "text", content: "x" },
          toRecipients: selfRecipient(),
        }),
      });
      expect(draft.status).toBe(403);
      expect(((await draft.json()) as Record<string, any>).error.code).toBe("ErrorAccessDenied");

      const sent = await sendMail(app, token, {
        subject: `${label} send`,
        body: { contentType: "text", content: "x" },
        toRecipients: selfRecipient(),
      });
      expect(sent.status).toBe(403);
      expect(((await sent.json()) as Record<string, any>).error.code).toBe("ErrorAccessDenied");
    };

    await expectNoMailAccess(await accessTokenFor(app, "testuser@example.com", ""), "No scope");
    await expectNoMailAccess(
      await accessTokenFor(app, "testuser@example.com", "https://graph.microsoft.com/.default"),
      "Default scope",
    );
  });

  it("requires a registered client and a mail app role for application tokens", async () => {
    const ms = getMicrosoftStore(store);
    const user = ms.users.findOneBy("email", "testuser@example.com")!;

    const writable = await clientCredentialsToken(app, "test-client", "test-secret");
    const list = await getJson(app, `/v1.0/users/${user.oid}/mailFolders`, writable);
    expect(list.res.status).toBe(200);

    const sent = await app.request(`${base}/v1.0/users/${user.oid}/sendMail`, {
      method: "POST",
      headers: authHeaders(writable, true),
      body: JSON.stringify({
        message: {
          subject: "From the app",
          body: { contentType: "text", content: "app mail" },
          toRecipients: selfRecipient("other@example.com"),
        },
      }),
    });
    expect(sent.status).toBe(202);

    const meRoute = await getJson(app, "/v1.0/me/mailFolders", writable);
    expect(meRoute.res.status).toBe(400);

    const readOnly = await clientCredentialsToken(app, "readonly-client", "readonly-secret");
    const readAllowed = await getJson(app, `/v1.0/users/${user.oid}/mailFolders`, readOnly);
    expect(readAllowed.res.status).toBe(200);
    const writeDenied = await app.request(`${base}/v1.0/users/${user.oid}/sendMail`, {
      method: "POST",
      headers: authHeaders(readOnly, true),
      body: JSON.stringify({
        message: {
          subject: "Not allowed",
          body: { contentType: "text", content: "x" },
          toRecipients: selfRecipient(),
        },
      }),
    });
    expect(writeDenied.status).toBe(403);

    const noRole = await clientCredentialsToken(app, "norole-client", "norole-secret");
    const noRoleList = await getJson(app, `/v1.0/users/${user.oid}/mailFolders`, noRole);
    expect(noRoleList.res.status).toBe(403);

    const unconfigured = createTestApp({ clients: false });
    const ghostUser = getMicrosoftStore(unconfigured.store).users.findOneBy("email", "other@example.com")!;
    const ghostToken = await clientCredentialsToken(unconfigured.app, "ghost-client", "any-secret");
    const ghostList = await getJson(unconfigured.app, `/v1.0/users/${ghostUser.oid}/mailFolders`, ghostToken);
    expect(ghostList.res.status).toBe(403);
  });

  it("grants client credentials tokens only the mail app roles registered on the client", async () => {
    const ms = getMicrosoftStore(store);
    const user = ms.users.findOneBy("email", "testuser@example.com")!;
    const requested = "https://graph.microsoft.com/Mail.ReadWrite https://graph.microsoft.com/Mail.Send";

    const sendAsToken = (token: string) =>
      app.request(`${base}/v1.0/users/${user.oid}/sendMail`, {
        method: "POST",
        headers: authHeaders(token, true),
        body: JSON.stringify({
          message: {
            subject: "Requested scope only",
            body: { contentType: "text", content: "x" },
            toRecipients: selfRecipient(),
          },
        }),
      });

    const noRole = await clientCredentialsToken(app, "norole-client", "norole-secret", requested);
    const noRoleList = await getJson(app, `/v1.0/users/${user.oid}/mailFolders`, noRole);
    expect(noRoleList.res.status).toBe(403);
    expect((noRoleList.body.error as Record<string, any>).code).toBe("ErrorAccessDenied");
    expect((await sendAsToken(noRole)).status).toBe(403);

    const readOnly = await clientCredentialsToken(app, "readonly-client", "readonly-secret", requested);
    const readAllowed = await getJson(app, `/v1.0/users/${user.oid}/mailFolders`, readOnly);
    expect(readAllowed.res.status).toBe(200);
    expect((await sendAsToken(readOnly)).status).toBe(403);
  });

  it("pages a frozen delta snapshot after a page-one message is deleted", async () => {
    const token = await accessTokenFor(app, "testuser@example.com");
    for (const subject of ["First", "Second", "Third"]) {
      const res = await sendMail(app, token, {
        subject,
        body: { contentType: "text", content: subject },
        toRecipients: selfRecipient(),
      });
      expect(res.status).toBe(202);
    }

    const first = await getJson(app, "/v1.0/me/mailFolders/inbox/messages/delta?$top=2", token);
    expect(first.res.status).toBe(200);
    const firstPage = first.body.value as Array<Record<string, any>>;
    expect(firstPage.map((message) => message.subject)).toEqual(["Third", "Second"]);
    const nextLink = first.body["@odata.nextLink"] as string;
    expect(nextLink).toBeDefined();

    const deleted = await app.request(`${base}/v1.0/me/messages/${firstPage[0].id}`, {
      method: "DELETE",
      headers: authHeaders(token),
    });
    expect(deleted.status).toBe(204);

    const midPagination = await sendMail(app, token, {
      subject: "Fourth",
      body: { contentType: "text", content: "Fourth" },
      toRecipients: selfRecipient(),
    });
    expect(midPagination.status).toBe(202);

    const second = await getJson(app, nextLink, token);
    expect(second.res.status).toBe(200);
    const secondPage = second.body.value as Array<Record<string, any>>;
    expect(secondPage.map((message) => message.subject)).toEqual(["First"]);

    const deltaLink = second.body["@odata.deltaLink"] as string;
    expect(deltaLink).toBeDefined();

    // The next round reports the deletion and the message sent mid-pagination, once each.
    const after = await getJson(app, deltaLink, token);
    expect(after.res.status).toBe(200);
    const afterValues = after.body.value as Array<Record<string, any>>;
    const removed = afterValues.filter((message) => message["@removed"]);
    expect(removed.map((message) => message.id)).toEqual([firstPage[0].id]);
    const added = afterValues.filter((message) => !message["@removed"]).map((message) => message.subject);
    expect(added).toEqual(["Fourth"]);
  });

  it("rejects empty, mismatched, and evicted delta cursors", async () => {
    const token = await accessTokenFor(app, "testuser@example.com");
    const ms = getMicrosoftStore(store);
    const user = ms.users.findOneBy("email", "testuser@example.com")!;

    const emptyDelta = await getJson(app, "/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=", token);
    expect(emptyDelta.res.status).toBe(400);
    expect((emptyDelta.body.error as Record<string, any>).code).toBe("InvalidDeltaToken");

    const emptySkip = await getJson(app, "/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=", token);
    expect(emptySkip.res.status).toBe(400);
    expect((emptySkip.body.error as Record<string, any>).code).toBe("InvalidDeltaToken");

    const initial = await getJson(app, "/v1.0/me/mailFolders/inbox/messages/delta", token);
    const deltaLink = initial.body["@odata.deltaLink"] as string;
    const deltaToken = new URL(deltaLink).searchParams.get("$deltatoken") as string;

    const wrongParameter = await getJson(
      app,
      `/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=${deltaToken}`,
      token,
    );
    expect(wrongParameter.res.status).toBe(400);
    expect((wrongParameter.body.error as Record<string, any>).code).toBe("InvalidDeltaToken");

    const inbox = await getJson(app, "/v1.0/me/mailFolders/inbox", token);
    const orphan = encodeDeltaToken(store, {
      version: 2,
      kind: "next",
      mailbox: user.oid,
      folder: inbox.body.id,
      snapshot: "missing-snapshot",
      offset: 0,
      cursor: currentDeltaSeq(store),
      filter: "",
      select: "",
      expand: "",
      top: 100,
    });
    const expired = await getJson(app, `/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=${orphan}`, token);
    expect(expired.res.status).toBe(410);
    expect((expired.body.error as Record<string, any>).code).toBe("SyncStateNotFound");

    for (let index = 0; index < MAX_TOMBSTONES + 1; index += 1) {
      recordTombstone(store, { user_email: user.email, folder_id: inbox.body.id, graph_id: `evicted-${index}` });
    }

    const evicted = await getJson(app, deltaLink, token);
    expect(evicted.res.status).toBe(410);
    expect((evicted.body.error as Record<string, any>).code).toBe("SyncStateNotFound");
  });

  it("parses $filter once with a quote-aware tokenizer and rejects unsupported syntax", async () => {
    const token = await accessTokenFor(app, "testuser@example.com");
    for (const subject of ["rock and roll", "jazz"]) {
      const res = await sendMail(app, token, {
        subject,
        body: { contentType: "text", content: subject },
        toRecipients: selfRecipient(),
      });
      expect(res.status).toBe(202);
    }

    const quoted = await getJson(
      app,
      `/v1.0/me/mailFolders/inbox/messages?$filter=${encodeURIComponent("subject eq 'rock and roll'")}`,
      token,
    );
    expect(quoted.res.status).toBe(200);
    expect((quoted.body.value as Array<Record<string, any>>).map((message) => message.subject)).toEqual([
      "rock and roll",
    ]);

    const conjunction = await getJson(
      app,
      `/v1.0/me/mailFolders/inbox/messages?$filter=${encodeURIComponent("isRead eq false and subject eq 'jazz'")}`,
      token,
    );
    expect((conjunction.body.value as Array<Record<string, any>>).map((message) => message.subject)).toEqual(["jazz"]);

    for (const filter of ["subject eq", "toRecipients eq 'x'", "isRead eq 'yes'", "subject eq 'jazz"]) {
      const invalid = await getJson(
        app,
        `/v1.0/me/mailFolders/inbox/messages?$filter=${encodeURIComponent(filter)}`,
        token,
      );
      expect(invalid.res.status).toBe(400);
      expect((invalid.body.error as Record<string, any>).code).toBe("BadRequest");
    }

    const tooLong = `${"isRead eq false and ".repeat(30)}isRead eq false`;
    const longFilter = await getJson(
      app,
      `/v1.0/me/mailFolders/inbox/messages?$filter=${encodeURIComponent(tooLong)}`,
      token,
    );
    expect(longFilter.res.status).toBe(400);

    const tooMany = Array.from({ length: 9 }, () => "isRead eq false").join(" and ");
    const manyClauses = await getJson(
      app,
      `/v1.0/me/mailFolders/inbox/messages?$filter=${encodeURIComponent(tooMany)}`,
      token,
    );
    expect(manyClauses.res.status).toBe(400);

    const ordered = await getJson(
      app,
      `/v1.0/me/mailFolders/inbox/messages?$orderby=${encodeURIComponent("subject asc")}`,
      token,
    );
    expect(ordered.res.status).toBe(200);
    expect((ordered.body.value as Array<Record<string, any>>).map((message) => message.subject)).toEqual([
      "jazz",
      "rock and roll",
    ]);

    for (const orderBy of ["bogus asc", "receivedDateTime sideways", "subject asc,isRead desc"]) {
      const invalid = await getJson(
        app,
        `/v1.0/me/mailFolders/inbox/messages?$orderby=${encodeURIComponent(orderBy)}`,
        token,
      );
      expect(invalid.res.status).toBe(400);
    }

    const prototypeSelect = await getJson(app, "/v1.0/me/mailFolders/inbox/messages?$select=constructor", token);
    const selected = (prototypeSelect.body.value as Array<Record<string, any>>)[0];
    expect(Object.keys(selected)).toEqual(["id"]);
  });

  it("unescapes doubled single quotes inside $filter string literals", async () => {
    const token = await accessTokenFor(app, "testuser@example.com");
    const sent = await sendMail(app, token, {
      subject: "O'Brien",
      body: { contentType: "text", content: "apostrophe" },
      toRecipients: selfRecipient(),
    });
    expect(sent.status).toBe(202);

    const escaped = await getJson(
      app,
      `/v1.0/me/mailFolders/inbox/messages?$filter=${encodeURIComponent("subject eq 'O''Brien'")}`,
      token,
    );
    expect(escaped.res.status).toBe(200);
    expect((escaped.body.value as Array<Record<string, any>>).map((message) => message.subject)).toEqual(["O'Brien"]);

    const conjunction = await getJson(
      app,
      `/v1.0/me/mailFolders/inbox/messages?$filter=${encodeURIComponent("subject eq 'O''Brien' and isRead eq false")}`,
      token,
    );
    expect(conjunction.res.status).toBe(200);
    expect(conjunction.body.value).toHaveLength(1);

    for (const filter of ["subject eq 'O'Brien", "subject eq 'O''", "subject eq 'O''Brien' extra"]) {
      const invalid = await getJson(
        app,
        `/v1.0/me/mailFolders/inbox/messages?$filter=${encodeURIComponent(filter)}`,
        token,
      );
      expect(invalid.res.status).toBe(400);
      expect((invalid.body.error as Record<string, any>).code).toBe("BadRequest");
    }
  });

  it("strips Bcc from recipient copies and takes From from the authenticated mailbox", async () => {
    const token = await accessTokenFor(app, "testuser@example.com");
    const sent = await sendMail(app, token, {
      subject: "Blind copy",
      from: { emailAddress: { name: "Spoofed Boss", address: "boss@example.com" } },
      body: { contentType: "text", content: "hidden" },
      toRecipients: selfRecipient("other@example.com"),
      bccRecipients: selfRecipient("testuser@example.com"),
    });
    expect(sent.status).toBe(202);

    const sentItems = await getJson(app, "/v1.0/me/mailFolders/sentitems/messages", token);
    const sentCopy = (sentItems.body.value as Array<Record<string, any>>)[0];
    expect(sentCopy.bccRecipients.map((recipient: any) => recipient.emailAddress.address)).toEqual([
      "testuser@example.com",
    ]);
    expect(sentCopy.from.emailAddress.address).toBe("testuser@example.com");

    const inbox = await getJson(app, "/v1.0/me/mailFolders/inbox/messages", token);
    const received = inbox.body.value as Array<Record<string, any>>;
    expect(received).toHaveLength(1);
    expect(received[0].bccRecipients).toEqual([]);
    expect(received[0].from.emailAddress.address).toBe("testuser@example.com");
  });

  it("caps the streaming body and validates attachments strictly", async () => {
    const token = await accessTokenFor(app, "testuser@example.com");
    const message = (extra: Record<string, unknown> = {}) => ({
      subject: "Attachments",
      body: { contentType: "text", content: "body" },
      toRecipients: selfRecipient(),
      ...extra,
    });

    const huge = await app.request(`${base}/v1.0/me/sendMail`, {
      method: "POST",
      headers: authHeaders(token, true),
      body: JSON.stringify({
        message: message({ body: { contentType: "text", content: "a".repeat(10 * 1024 * 1024 + 1) } }),
      }),
    });
    expect(huge.status).toBe(413);

    const invalidAttachmentSets: unknown[] = [
      [{ name: "bad.txt", contentType: "text/plain", contentBytes: "not base64!!" }],
      [{ name: "bad.txt", contentType: "text/plain", contentBytes: "aGVsbG8" }],
      [{ name: "bad.txt", contentType: "text/plain; charset=utf-8", contentBytes: "aGVsbG8=" }],
      Array.from({ length: 21 }, (_, index) => ({
        name: `${index}.txt`,
        contentType: "text/plain",
        contentBytes: "aGVsbG8=",
      })),
      [
        {
          name: "big.bin",
          contentType: "application/octet-stream",
          contentBytes: Buffer.alloc(MAX_ATTACHMENT_BYTES + 1).toString("base64"),
        },
      ],
    ];

    for (const attachments of invalidAttachmentSets) {
      const res = await app.request(`${base}/v1.0/me/sendMail`, {
        method: "POST",
        headers: authHeaders(token, true),
        body: JSON.stringify({ message: message({ attachments }) }),
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as Record<string, any>).error.code).toBe("BadRequest");
    }
  });

  it("writes RFC-safe MIME headers and parameters", async () => {
    const token = await accessTokenFor(app, "testuser@example.com");
    const sent = await sendMail(app, token, {
      subject: "Report\r\nBcc: evil@example.com",
      body: { contentType: "text", content: "body" },
      toRecipients: selfRecipient(),
      attachments: [
        {
          name: "naïve report.txt",
          contentType: "text/plain",
          contentBytes: Buffer.from("hi").toString("base64"),
        },
        {
          name: 'semi;colon "quote".txt',
          contentType: "application/octet-stream",
          contentBytes: Buffer.from("ok").toString("base64"),
        },
      ],
    });
    expect(sent.status).toBe(202);

    const odd = await sendMail(app, token, {
      subject: "Odd attachment",
      body: { contentType: "text", content: "odd" },
      toRecipients: selfRecipient(),
      attachments: [
        {
          name: "bad\uD800name.txt",
          contentType: "text/plain",
          contentBytes: Buffer.from("hi").toString("base64"),
        },
      ],
    });
    expect(odd.status).toBe(202);

    const inbox = await getJson(app, "/v1.0/me/mailFolders/inbox/messages", token);
    const messages = inbox.body.value as Array<Record<string, any>>;
    const report = messages.find((message) => message.subject?.startsWith("Report"));
    const oddMessage = messages.find((message) => message.subject === "Odd attachment");
    expect(report).toBeDefined();
    expect(oddMessage).toBeDefined();

    const raw = await app.request(`${base}/v1.0/me/messages/${report!.id}/$value`, { headers: authHeaders(token) });
    expect(raw.status).toBe(200);
    const text = await raw.text();
    const headerBlock = text.slice(0, text.indexOf("\r\n\r\n"));
    const headerLines = headerBlock.split("\r\n");
    expect(headerLines.some((line) => /^bcc:/i.test(line))).toBe(false);
    expect(headerLines.filter((line) => /^subject:/i.test(line))).toHaveLength(1);
    expect(headerLines.find((line) => /^subject:/i.test(line))).toBe("Subject: Report Bcc: evil@example.com");
    expect(text).toContain("filename=\"na_ve report.txt\"; filename*=UTF-8''na%C3%AFve%20report.txt");
    expect(text).toContain('filename="semi;colon _quote_.txt"');

    const oddRaw = await app.request(`${base}/v1.0/me/messages/${oddMessage!.id}/$value`, {
      headers: authHeaders(token),
    });
    expect(oddRaw.status).toBe(200);
    const oddText = await oddRaw.text();
    expect(oddText).toContain("filename*=UTF-8''bad%EF%BF%BDname.txt");
  });
});

describe("Microsoft Graph mail body previews", () => {
  it("strips markup, skips style and script content, and decodes entities", () => {
    expect(previewBody("text", "  Plain   text\n body  ")).toBe("Plain text body");
    expect(previewBody("html", "<p>Hello <b>world</b></p>")).toBe("Hello world");
    expect(previewBody("html", "<style>p{color:red}</style><script>alert(1)</script><p>Visible</p>")).toBe("Visible");
    expect(previewBody("html", "<p>Fish &amp; chips &#38; more&nbsp;text</p>")).toBe("Fish & chips & more text");
    expect(previewBody("html", "a < b and 3 < 4")).toBe("a < b and 3 < 4");
    expect(previewBody("html", `<p>${"x".repeat(400)}</p>`)).toHaveLength(255);
    const words = previewBody("html", `<p>${"word ".repeat(200)}</p>`);
    expect(words.length).toBeLessThanOrEqual(255);
    expect(words.endsWith(" ")).toBe(false);
    const astral = previewBody("html", "x".repeat(254) + "😀 rest");
    expect(astral).toBe("x".repeat(254));
    expect(previewBody("html", `<SCRIPT>var x = 1 < 2;</SCRIPT>After`)).toBe("After");
    expect(previewBody("html", `<script type="text/javascript">alert(1)</script>Visible`)).toBe("Visible");
    expect(previewBody("html", `<script/>Visible`)).toBe("Visible");
  });

  it("builds a preview for pathological unclosed markup without quadratic work", () => {
    const body = "<a ".repeat(100_000);

    const started = process.cpuUsage();
    const preview = previewBody("html", body);
    const cpu = process.cpuUsage(started);
    const elapsedCpuMs = (cpu.user + cpu.system) / 1000;

    expect(preview).toBe("");
    expect(previewBody("html", `${"<a ".repeat(30_000)}>visible`)).toBe("");
    expect(elapsedCpuMs).toBeLessThan(50);
  });
});
