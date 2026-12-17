import { beforeEach, describe, expect, it } from "vitest";
import { Hono } from "@emulators/core";
import { decodeJwt, decodeProtectedHeader, importJWK, jwtVerify, type JWK } from "jose";
import {
  Store,
  WebhookDispatcher,
  authMiddleware,
  createApiErrorHandler,
  createErrorHandler,
  type TokenMap,
} from "@emulators/core";
import { googlePlugin, seedFromConfig } from "../index.js";
import { buildRawMessage } from "../helpers.js";

const base = "http://localhost:4000";

function createTestApp() {
  const store = new Store();
  const webhooks = new WebhookDispatcher();
  const tokenMap: TokenMap = new Map();
  tokenMap.set("test-token", {
    login: "testuser@example.com",
    id: 1,
    scopes: ["openid", "email", "profile"],
  });

  const app = new Hono();
  app.onError(createApiErrorHandler());
  app.use("*", createErrorHandler());
  app.use("*", authMiddleware(tokenMap));
  googlePlugin.register(app as any, store, webhooks, base, tokenMap);
  googlePlugin.seed?.(store, base);
  seedFromConfig(store, base, {
    users: [
      { email: "testuser@example.com", name: "Test User" },
      { email: "consumer@gmail.com", name: "Consumer User" },
      { email: "workspaceuser@example.com", name: "Workspace User", hd: "override.io" },
    ],
    oauth_clients: [
      {
        client_id: "emu_google_client_id",
        client_secret: "emu_google_client_secret",
        name: "Inbox Zero",
        redirect_uris: ["http://localhost:3000/api/auth/callback/google"],
      },
    ],
    labels: [
      {
        id: "Label_ops",
        user_email: "testuser@example.com",
        name: "Ops/Review",
        color_background: "#DDEEFF",
        color_text: "#111111",
      },
    ],
    messages: [
      {
        id: "msg_support_1",
        thread_id: "thread_support",
        user_email: "testuser@example.com",
        from: "Support <support@example.com>",
        to: "testuser@example.com",
        subject: "Your support ticket has been updated",
        body_text: "We have an update on your ticket.",
        label_ids: ["INBOX", "UNREAD", "Label_ops"],
        date: "2025-01-04T10:00:00.000Z",
      },
      {
        id: "msg_support_2",
        thread_id: "thread_support",
        user_email: "testuser@example.com",
        from: "testuser@example.com",
        to: "Support <support@example.com>",
        subject: "Re: Your support ticket has been updated",
        body_text: "Thanks for the update.",
        label_ids: ["SENT"],
        date: "2025-01-04T11:00:00.000Z",
        references: "<msg_support_1@emulate.google.local>",
        in_reply_to: "<msg_support_1@emulate.google.local>",
      },
      {
        id: "msg_invoice",
        thread_id: "thread_billing",
        user_email: "testuser@example.com",
        from: "Billing <billing@example.com>",
        to: "testuser@example.com",
        subject: "Invoice ready for review",
        body_text: "Your January invoice is ready to review.",
        label_ids: ["INBOX", "CATEGORY_UPDATES"],
        date: "2025-01-03T10:00:00.000Z",
      },
      {
        id: "msg_release",
        thread_id: "thread_release",
        user_email: "testuser@example.com",
        from: "Releases <release@example.com>",
        to: "testuser@example.com",
        subject: "Release notes available",
        body_html: "<p>The latest release is ready.</p>",
        label_ids: ["INBOX", "UNREAD", "CATEGORY_UPDATES"],
        date: "2025-01-02T10:00:00.000Z",
      },
      {
        id: "msg_draft",
        thread_id: "thread_draft",
        user_email: "testuser@example.com",
        from: "testuser@example.com",
        to: "partner@example.com",
        subject: "Draft follow-up",
        body_text: "This draft should only appear when not filtered.",
        label_ids: ["DRAFT"],
        date: "2025-01-01T10:00:00.000Z",
      },
    ],
    calendars: [
      {
        id: "primary",
        user_email: "testuser@example.com",
        summary: "testuser@example.com",
        primary: true,
        selected: true,
        time_zone: "UTC",
      },
      {
        id: "cal_team",
        user_email: "testuser@example.com",
        summary: "Team Calendar",
        description: "Shared engineering schedule",
        selected: true,
        time_zone: "UTC",
      },
    ],
    calendar_events: [
      {
        id: "evt_kickoff",
        user_email: "testuser@example.com",
        calendar_id: "primary",
        summary: "Project Kickoff",
        description: "Align on the Q1 plan.",
        start_date_time: "2025-01-10T09:00:00.000Z",
        end_date_time: "2025-01-10T09:30:00.000Z",
        attendees: [
          { email: "testuser@example.com", display_name: "Test User" },
          { email: "teammate@example.com", display_name: "Teammate" },
        ],
        conference_entry_points: [
          {
            entry_point_type: "video",
            uri: "https://meet.google.com/project-kickoff",
            label: "Google Meet",
          },
        ],
        hangout_link: "https://meet.google.com/project-kickoff",
      },
    ],
    drive_items: [
      {
        id: "drv_docs",
        user_email: "testuser@example.com",
        name: "Docs",
        mime_type: "application/vnd.google-apps.folder",
        parent_ids: ["root"],
      },
      {
        id: "drv_handbook",
        user_email: "testuser@example.com",
        name: "Handbook.pdf",
        mime_type: "application/pdf",
        parent_ids: ["drv_docs"],
        data: "pdf-handbook-data",
      },
    ],
  });

  return { app };
}

function authHeaders(extra?: Record<string, string>): Record<string, string> {
  return { Authorization: "Bearer test-token", ...extra };
}

async function jsonRequest(
  app: Hono,
  path: string,
  init?: Omit<RequestInit, "body" | "headers"> & { body?: unknown; headers?: Record<string, string> },
) {
  const headers = authHeaders({ "Content-Type": "application/json", ...(init?.headers ?? {}) });
  const body =
    init?.body === undefined || typeof init.body === "string"
      ? (init?.body as string | undefined)
      : JSON.stringify(init.body);

  return app.request(`${base}${path}`, {
    ...init,
    headers,
    body,
  });
}

async function formRequest(app: Hono, path: string, body: Record<string, string>, init?: RequestInit) {
  return app.request(`${base}${path}`, {
    ...init,
    method: init?.method ?? "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      ...(init?.headers ?? {}),
    },
    body: new URLSearchParams(body).toString(),
  });
}

describe("Google plugin integration", () => {
  let app: Hono;

  beforeEach(() => {
    app = createTestApp().app;
  });

  it("returns Google OIDC discovery metadata for RS256 tokens", async () => {
    const res = await app.request(`${base}/.well-known/openid-configuration`);
    expect(res.status).toBe(200);

    const body = (await res.json()) as Record<string, unknown>;
    expect(body.issuer).toBe(base);
    expect(body.jwks_uri).toBe(`${base}/oauth2/v3/certs`);
    expect(body.id_token_signing_alg_values_supported).toEqual(["RS256"]);
  });

  it("returns the RSA public key used to sign ID tokens", async () => {
    const res = await app.request(`${base}/oauth2/v3/certs`);
    expect(res.status).toBe(200);

    const body = (await res.json()) as { keys: Array<Record<string, unknown>> };
    expect(body.keys).toHaveLength(1);
    const key = body.keys[0];
    expect(key.kty).toBe("RSA");
    expect(key.kid).toBe("emulate-google-1");
    expect(key.use).toBe("sig");
    expect(key.alg).toBe("RS256");
    expect(key.n).toBeDefined();
    expect(key.e).toBe("AQAB");
  });

  it("returns user info for a valid token", async () => {
    const res = await app.request(`${base}/oauth2/v2/userinfo`, { headers: authHeaders() });
    expect(res.status).toBe(200);

    const body = (await res.json()) as {
      sub: string;
      email: string;
      email_verified: boolean;
      name: string;
    };

    expect(body.sub).toBeDefined();
    expect(body.email).toBe("testuser@example.com");
    expect(body.email_verified).toBe(true);
    expect(body.name).toBe("Test User");
  });

  it("lists paginated messages with Gmail-style filters", async () => {
    const res = await app.request(
      `${base}/gmail/v1/users/me/messages?maxResults=2&q=${encodeURIComponent("-label:DRAFT in:inbox")}`,
      { headers: authHeaders() },
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      messages: Array<{ id: string; threadId: string }>;
      nextPageToken?: string;
      resultSizeEstimate: number;
    };

    expect(body.messages).toEqual([
      { id: "msg_support_1", threadId: "thread_support" },
      { id: "msg_invoice", threadId: "thread_billing" },
    ]);
    expect(body.nextPageToken).toBe("2");
    expect(body.resultSizeEstimate).toBe(3);
  });

  it("searches messages with Gmail's OR, braces, groups, negation and quoted values", async () => {
    const search = async (query: string) => {
      const res = await app.request(`${base}/gmail/v1/users/me/messages?q=${encodeURIComponent(query)}`, {
        headers: authHeaders(),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { messages?: Array<{ id: string }> };
      return (body.messages ?? []).map((message) => message.id).sort();
    };

    expect(await search("{from:billing from:release}")).toEqual(["msg_invoice", "msg_release"]);
    expect(await search("from:billing OR from:release")).toEqual(["msg_invoice", "msg_release"]);
    expect(await search('subject:"support ticket" -from:testuser')).toEqual(["msg_support_1"]);
    expect(await search("(from:billing OR from:release) is:unread")).toEqual(["msg_release"]);
    expect(await search("-{from:billing from:support} in:inbox")).toEqual(["msg_release"]);
    expect(await search("-(from:billing OR from:support) label:INBOX")).toEqual(["msg_release"]);
  });

  it("returns message payloads in metadata and raw formats", async () => {
    const metadataRes = await app.request(
      `${base}/gmail/v1/users/me/messages/msg_release?format=metadata&metadataHeaders=Subject&metadataHeaders=From`,
      { headers: authHeaders() },
    );

    expect(metadataRes.status).toBe(200);
    const metadataBody = (await metadataRes.json()) as {
      payload: { headers: Array<{ name: string; value: string }>; body: { size: number } };
    };

    expect(metadataBody.payload.headers).toEqual([
      { name: "From", value: "Releases <release@example.com>" },
      { name: "Subject", value: "Release notes available" },
    ]);
    expect(metadataBody.payload.body.size).toBe(0);

    const rawRes = await app.request(`${base}/gmail/v1/users/me/messages/msg_release?format=raw`, {
      headers: authHeaders(),
    });
    const rawBody = (await rawRes.json()) as { raw?: string };
    expect(rawBody.raw).toBeDefined();
  });

  it("returns attachment parts and serves attachment bodies", async () => {
    const raw = buildRawMessage({
      from: "Contracts <contracts@example.com>",
      to: "testuser@example.com",
      subject: "Signed contract attached",
      body_text: "Please review the attached contract.",
      body_html: "<p>Please review the attached contract.</p>",
      attachments: [
        {
          filename: "contract.pdf",
          mime_type: "application/pdf",
          content: "fake-pdf-data",
        },
      ],
    });

    const importRes = await jsonRequest(app, "/gmail/v1/users/me/messages/import", {
      method: "POST",
      body: {
        raw,
        labelIds: ["INBOX"],
      },
    });

    expect(importRes.status).toBe(200);
    const imported = (await importRes.json()) as { id: string };

    const messageRes = await app.request(`${base}/gmail/v1/users/me/messages/${imported.id}`, {
      headers: authHeaders(),
    });
    expect(messageRes.status).toBe(200);

    const message = (await messageRes.json()) as {
      payload: {
        mimeType: string;
        parts?: Array<{
          filename?: string;
          body?: { attachmentId?: string; size?: number };
        }>;
      };
    };

    expect(message.payload.mimeType).toBe("multipart/mixed");
    const attachmentPart = message.payload.parts?.find((part) => part.filename === "contract.pdf");
    expect(attachmentPart?.body?.attachmentId).toBeDefined();
    expect(attachmentPart?.body?.size).toBe(Buffer.byteLength("fake-pdf-data", "utf8"));

    const attachmentRes = await app.request(
      `${base}/gmail/v1/users/me/messages/${imported.id}/attachments/${attachmentPart!.body!.attachmentId}`,
      { headers: authHeaders() },
    );
    expect(attachmentRes.status).toBe(200);

    const attachment = (await attachmentRes.json()) as { data: string; size: number };
    expect(Buffer.from(attachment.data, "base64url").toString("utf8")).toBe("fake-pdf-data");
    expect(attachment.size).toBe(Buffer.byteLength("fake-pdf-data", "utf8"));

    const listRes = await app.request(`${base}/gmail/v1/users/me/messages?q=${encodeURIComponent("has:attachment")}`, {
      headers: authHeaders(),
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      messages: Array<{ id: string }>;
    };
    expect(listBody.messages.some((entry) => entry.id === imported.id)).toBe(true);
  });

  it("creates, updates, lists, sends, and deletes drafts", async () => {
    const createRaw = buildRawMessage({
      from: "testuser@example.com",
      to: "partner@example.com",
      subject: "Draft review",
      body_html: "<p>First draft body</p>",
    });

    const createRes = await jsonRequest(app, "/gmail/v1/users/me/drafts", {
      method: "POST",
      body: {
        message: {
          threadId: "thread_support",
          raw: createRaw,
        },
      },
    });

    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as {
      id: string;
      message: {
        id: string;
        threadId: string;
        labelIds: string[];
        payload: { headers: Array<{ name: string; value: string }> };
      };
    };

    expect(created.id).toMatch(/^r-\d+$/);
    expect(created.message.threadId).toBe("thread_support");
    expect(created.message.labelIds).toContain("DRAFT");
    expect(created.message.payload.headers.find((header) => header.name === "Subject")?.value).toBe("Draft review");

    const listRes = await app.request(`${base}/gmail/v1/users/me/drafts?maxResults=20`, {
      headers: authHeaders(),
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      drafts: Array<{ id: string; message?: { id: string; threadId: string } }>;
    };
    expect(listBody.drafts.some((draft) => draft.id === created.id && draft.message?.id === created.message.id)).toBe(
      true,
    );

    const getRes = await app.request(`${base}/gmail/v1/users/me/drafts/${created.id}?format=full`, {
      headers: authHeaders(),
    });
    expect(getRes.status).toBe(200);

    const updateRaw = buildRawMessage({
      from: "testuser@example.com",
      to: "partner@example.com",
      subject: "Draft review updated",
      body_html: "<p>Updated draft body</p>",
    });

    const updateRes = await jsonRequest(app, `/gmail/v1/users/me/drafts/${created.id}`, {
      method: "PUT",
      body: {
        message: {
          raw: updateRaw,
        },
      },
    });
    expect(updateRes.status).toBe(200);
    const updated = (await updateRes.json()) as {
      id: string;
      message: { id: string; labelIds: string[]; payload: { headers: Array<{ name: string; value: string }> } };
    };
    expect(updated.id).toBe(created.id);
    expect(updated.message.id).toBe(created.message.id);
    expect(updated.message.labelIds).toContain("DRAFT");
    expect(updated.message.payload.headers.find((header) => header.name === "Subject")?.value).toBe(
      "Draft review updated",
    );

    const sendRes = await jsonRequest(app, "/gmail/v1/users/me/drafts/send", {
      method: "POST",
      body: { id: created.id },
    });
    expect(sendRes.status).toBe(200);
    const sent = (await sendRes.json()) as { id: string; threadId: string; labelIds: string[] };
    expect(sent.id).toBe(created.message.id);
    expect(sent.threadId).toBe("thread_support");
    expect(sent.labelIds).toContain("SENT");
    expect(sent.labelIds).not.toContain("DRAFT");

    const missingDraftRes = await app.request(`${base}/gmail/v1/users/me/drafts/${created.id}`, {
      headers: authHeaders(),
    });
    expect(missingDraftRes.status).toBe(404);

    const deleteRaw = buildRawMessage({
      from: "testuser@example.com",
      to: "delete@example.com",
      subject: "Delete me",
      body_text: "Disposable draft",
    });
    const secondCreateRes = await jsonRequest(app, "/gmail/v1/users/me/drafts", {
      method: "POST",
      body: {
        message: { raw: deleteRaw },
      },
    });
    const secondDraft = (await secondCreateRes.json()) as { id: string; message: { id: string } };

    const deleteRes = await app.request(`${base}/gmail/v1/users/me/drafts/${secondDraft.id}`, {
      method: "DELETE",
      headers: authHeaders(),
    });
    expect(deleteRes.status).toBe(204);

    const deletedMessageRes = await app.request(`${base}/gmail/v1/users/me/messages/${secondDraft.message.id}`, {
      headers: authHeaders(),
    });
    expect(deletedMessageRes.status).toBe(404);
  });

  it("tracks history entries after watch registration", async () => {
    const watchRes = await jsonRequest(app, "/gmail/v1/users/me/watch", {
      method: "POST",
      body: {
        topicName: "projects/emulate-local/topics/gmail",
        labelIds: ["INBOX", "SENT"],
        labelFilterBehavior: "include",
      },
    });
    expect(watchRes.status).toBe(200);

    const watch = (await watchRes.json()) as { historyId: string; expiration: string };
    expect(BigInt(watch.historyId)).toBeGreaterThan(0n);
    expect(BigInt(watch.expiration)).toBeGreaterThan(BigInt(Date.now()));

    const importRaw = buildRawMessage({
      from: "Alerts <alerts@example.com>",
      to: "testuser@example.com",
      subject: "Deployment notification",
      body_text: "A deployment has finished successfully.",
    });
    const importRes = await jsonRequest(app, "/gmail/v1/users/me/messages/import", {
      method: "POST",
      body: {
        raw: importRaw,
        labelIds: ["INBOX", "UNREAD"],
      },
    });
    expect(importRes.status).toBe(200);

    const imported = (await importRes.json()) as { id: string };

    const modifyRes = await jsonRequest(app, `/gmail/v1/users/me/messages/${imported.id}/modify`, {
      method: "POST",
      body: {
        addLabelIds: ["STARRED"],
        removeLabelIds: ["UNREAD"],
      },
    });
    expect(modifyRes.status).toBe(200);

    const historyRes = await app.request(
      `${base}/gmail/v1/users/me/history?startHistoryId=${watch.historyId}&historyTypes=messageAdded&historyTypes=labelAdded&historyTypes=labelRemoved`,
      { headers: authHeaders() },
    );
    expect(historyRes.status).toBe(200);

    const historyBody = (await historyRes.json()) as {
      historyId: string;
      history: Array<{
        id: string;
        messagesAdded?: Array<{ message: { id: string; threadId: string } }>;
        labelsAdded?: Array<{ message: { id: string; threadId: string }; labelIds: string[] }>;
        labelsRemoved?: Array<{ message: { id: string; threadId: string }; labelIds: string[] }>;
      }>;
    };

    expect(BigInt(historyBody.historyId)).toBeGreaterThan(BigInt(watch.historyId));
    expect(
      historyBody.history.some((entry) => entry.messagesAdded?.some((item) => item.message.id === imported.id)),
    ).toBe(true);
    expect(
      historyBody.history.some((entry) =>
        entry.labelsAdded?.some((item) => item.message.id === imported.id && item.labelIds.includes("STARRED")),
      ),
    ).toBe(true);
    expect(
      historyBody.history.some((entry) =>
        entry.labelsRemoved?.some((item) => item.message.id === imported.id && item.labelIds.includes("UNREAD")),
      ),
    ).toBe(true);

    const stopRes = await app.request(`${base}/gmail/v1/users/me/stop`, {
      method: "POST",
      headers: authHeaders(),
    });
    expect(stopRes.status).toBe(200);
  });

  it("returns the mailbox profile for me and for an explicit email address", async () => {
    const meRes = await app.request(`${base}/gmail/v1/users/me/profile`, { headers: authHeaders() });
    expect(meRes.status).toBe(200);

    const me = (await meRes.json()) as {
      emailAddress: string;
      messagesTotal: number;
      threadsTotal: number;
      historyId: string;
    };
    expect(me).toEqual({
      emailAddress: "testuser@example.com",
      messagesTotal: 4,
      threadsTotal: 3,
      historyId: expect.any(String),
    });
    expect(BigInt(me.historyId)).toBeGreaterThan(0n);

    const explicitRes = await app.request(`${base}/gmail/v1/users/testuser@example.com/profile`, {
      headers: authHeaders(),
    });
    expect(explicitRes.status).toBe(200);
    expect(await explicitRes.json()).toEqual(me);
  });

  it("rejects unauthenticated and cross-user profile requests", async () => {
    const unauthenticated = await app.request(`${base}/gmail/v1/users/me/profile`);
    expect(unauthenticated.status).toBe(401);
    expect(await unauthenticated.json()).toMatchObject({
      error: { code: 401, status: "UNAUTHENTICATED", errors: [{ reason: "authError" }] },
    });

    for (const userId of ["consumer@gmail.com", "missing@example.com"]) {
      const res = await app.request(`${base}/gmail/v1/users/${userId}/profile`, { headers: authHeaders() });
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ error: { code: 404, status: "NOT_FOUND" } });
    }
  });

  it("tracks mailbox totals and historyId as messages change", async () => {
    const readProfile = async () => {
      const res = await app.request(`${base}/gmail/v1/users/me/profile`, { headers: authHeaders() });
      expect(res.status).toBe(200);
      return (await res.json()) as {
        emailAddress: string;
        messagesTotal: number;
        threadsTotal: number;
        historyId: string;
      };
    };
    const readHistory = async (startHistoryId: string) => {
      const res = await app.request(`${base}/gmail/v1/users/me/history?startHistoryId=${startHistoryId}`, {
        headers: authHeaders(),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as {
        historyId: string;
        history: Array<{ messagesAdded?: Array<{ message: { id: string } }> }>;
      };
    };

    const initial = await readProfile();

    const sendRes = await jsonRequest(app, "/gmail/v1/users/me/messages/send", {
      method: "POST",
      body: { to: "teammate@example.com", subject: "Status update", body_text: "The sync finished." },
    });
    expect(sendRes.status).toBe(200);
    const sent = (await sendRes.json()) as { id: string };

    const afterSend = await readProfile();
    expect(afterSend.messagesTotal).toBe(initial.messagesTotal + 1);
    expect(afterSend.threadsTotal).toBe(initial.threadsTotal + 1);
    expect(BigInt(afterSend.historyId)).toBeGreaterThan(BigInt(initial.historyId));

    const history = await readHistory(initial.historyId);
    expect(history.historyId).toBe(afterSend.historyId);
    expect(history.history.some((entry) => entry.messagesAdded?.some((item) => item.message.id === sent.id))).toBe(
      true,
    );

    const caughtUp = await readHistory(afterSend.historyId);
    expect(caughtUp.historyId).toBe(afterSend.historyId);
    expect(caughtUp.history).toEqual([]);

    const insertRes = await jsonRequest(app, "/gmail/v1/users/me/messages", {
      method: "POST",
      body: {
        threadId: "thread_support",
        from: "Support <support@example.com>",
        to: "testuser@example.com",
        subject: "Re: Your support ticket has been updated",
        body_text: "One more update on your ticket.",
      },
    });
    expect(insertRes.status).toBe(200);

    const afterInsert = await readProfile();
    expect(afterInsert.messagesTotal).toBe(afterSend.messagesTotal + 1);
    expect(afterInsert.threadsTotal).toBe(afterSend.threadsTotal);
    expect(BigInt(afterInsert.historyId)).toBeGreaterThan(BigInt(afterSend.historyId));

    const trashRes = await app.request(`${base}/gmail/v1/users/me/messages/msg_invoice/trash`, {
      method: "POST",
      headers: authHeaders(),
    });
    expect(trashRes.status).toBe(200);

    const afterTrash = await readProfile();
    expect(afterTrash.messagesTotal).toBe(afterInsert.messagesTotal - 1);
    expect(afterTrash.threadsTotal).toBe(afterInsert.threadsTotal - 1);
    expect(BigInt(afterTrash.historyId)).toBeGreaterThan(BigInt(afterInsert.historyId));
  });

  it("lists settings resources and applies Gmail filters to matching messages", async () => {
    const sendAsRes = await app.request(`${base}/gmail/v1/users/me/settings/sendAs`, {
      headers: authHeaders(),
    });
    expect(sendAsRes.status).toBe(200);
    const sendAsBody = (await sendAsRes.json()) as {
      sendAs: Array<{ sendAsEmail: string; displayName?: string; isDefault: boolean }>;
    };
    expect(sendAsBody.sendAs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sendAsEmail: "testuser@example.com",
          displayName: "Test User",
          isDefault: true,
        }),
      ]),
    );

    const forwardingRes = await app.request(`${base}/gmail/v1/users/me/settings/forwardingAddresses`, {
      headers: authHeaders(),
    });
    expect(forwardingRes.status).toBe(200);
    const forwardingBody = (await forwardingRes.json()) as {
      forwardingAddresses: Array<{ forwardingEmail: string }>;
    };
    expect(forwardingBody.forwardingAddresses).toEqual([]);

    const createFilterRes = await jsonRequest(app, "/gmail/v1/users/me/settings/filters", {
      method: "POST",
      body: {
        criteria: { from: "billing@example.com" },
        action: { addLabelIds: ["Label_ops"], removeLabelIds: ["INBOX"] },
      },
    });
    expect(createFilterRes.status).toBe(200);
    const filter = (await createFilterRes.json()) as {
      id: string;
      criteria: { from: string };
      action: { addLabelIds: string[]; removeLabelIds: string[] };
    };
    expect(filter.criteria.from).toBe("billing@example.com");
    expect(filter.action.addLabelIds).toContain("Label_ops");
    expect(filter.action.removeLabelIds).toContain("INBOX");

    const duplicateFilterRes = await jsonRequest(app, "/gmail/v1/users/me/settings/filters", {
      method: "POST",
      body: {
        criteria: { from: "billing@example.com" },
        action: { addLabelIds: ["Label_ops"], removeLabelIds: ["INBOX"] },
      },
    });
    expect(duplicateFilterRes.status).toBe(400);
    const duplicateError = (await duplicateFilterRes.json()) as { error: { message: string } };
    expect(duplicateError.error.message).toBe("Filter already exists");

    const listFiltersRes = await app.request(`${base}/gmail/v1/users/me/settings/filters`, {
      headers: authHeaders(),
    });
    expect(listFiltersRes.status).toBe(200);
    const listedFilters = (await listFiltersRes.json()) as {
      filter: Array<{ id: string }>;
    };
    expect(listedFilters.filter).toEqual(expect.arrayContaining([expect.objectContaining({ id: filter.id })]));

    const filteredRaw = buildRawMessage({
      from: "Billing <billing@example.com>",
      to: "testuser@example.com",
      subject: "Filtered invoice",
      body_text: "This should be relabeled by the emulator filter.",
    });
    const filteredImportRes = await jsonRequest(app, "/gmail/v1/users/me/messages/import", {
      method: "POST",
      body: {
        raw: filteredRaw,
        labelIds: ["INBOX", "UNREAD"],
      },
    });
    expect(filteredImportRes.status).toBe(200);
    const filteredMessage = (await filteredImportRes.json()) as { id: string };

    const filteredMessageRes = await app.request(`${base}/gmail/v1/users/me/messages/${filteredMessage.id}`, {
      headers: authHeaders(),
    });
    expect(filteredMessageRes.status).toBe(200);
    const filteredBody = (await filteredMessageRes.json()) as { labelIds: string[] };
    expect(filteredBody.labelIds).toContain("Label_ops");
    expect(filteredBody.labelIds).toContain("UNREAD");
    expect(filteredBody.labelIds).not.toContain("INBOX");

    const deleteFilterRes = await app.request(`${base}/gmail/v1/users/me/settings/filters/${filter.id}`, {
      method: "DELETE",
      headers: authHeaders(),
    });
    expect(deleteFilterRes.status).toBe(204);

    const afterDeleteRes = await app.request(`${base}/gmail/v1/users/me/settings/filters`, {
      headers: authHeaders(),
    });
    expect(afterDeleteRes.status).toBe(200);
    const afterDelete = (await afterDeleteRes.json()) as {
      filter: Array<{ id: string }>;
    };
    expect(afterDelete.filter).toEqual([]);
  });

  it("creates sent messages and appends them to existing threads", async () => {
    const raw = buildRawMessage({
      from: "testuser@example.com",
      to: "Support <support@example.com>",
      subject: "Re: Your support ticket has been updated",
      body_text: "Closing the loop from the emulator.",
      message_id: "<outbound-1@example.com>",
      in_reply_to: "<msg_support_1@emulate.google.local>",
      references: "<msg_support_1@emulate.google.local>",
    });

    const sendRes = await jsonRequest(app, "/gmail/v1/users/me/messages/send", {
      method: "POST",
      body: {
        threadId: "thread_support",
        raw,
      },
    });

    expect(sendRes.status).toBe(200);
    const sent = (await sendRes.json()) as {
      id: string;
      threadId: string;
      labelIds: string[];
    };

    expect(sent.threadId).toBe("thread_support");
    expect(sent.labelIds).toContain("SENT");

    const threadRes = await app.request(`${base}/gmail/v1/users/me/threads/thread_support`, {
      headers: authHeaders(),
    });
    expect(threadRes.status).toBe(200);
    const thread = (await threadRes.json()) as {
      messages: Array<{ id: string }>;
    };
    expect(thread.messages).toHaveLength(3);
  });

  it("modifies, batches, trashes, and deletes messages", async () => {
    const labelRes = await jsonRequest(app, "/gmail/v1/users/me/labels", {
      method: "POST",
      body: { name: "Projects/Alpha" },
    });
    const label = (await labelRes.json()) as { id: string };

    const modifyRes = await jsonRequest(app, "/gmail/v1/users/me/messages/msg_invoice/modify", {
      method: "POST",
      body: { addLabelIds: [label.id], removeLabelIds: ["INBOX"] },
    });
    expect(modifyRes.status).toBe(200);
    const modified = (await modifyRes.json()) as { labelIds: string[] };
    expect(modified.labelIds).toContain(label.id);
    expect(modified.labelIds).not.toContain("INBOX");

    const batchModifyRes = await jsonRequest(app, "/gmail/v1/users/me/messages/batchModify", {
      method: "POST",
      body: { ids: ["msg_support_1", "msg_release"], addLabelIds: ["STARRED"], removeLabelIds: ["UNREAD"] },
    });
    expect(batchModifyRes.status).toBe(204);

    const supportRes = await app.request(`${base}/gmail/v1/users/me/messages/msg_support_1`, {
      headers: authHeaders(),
    });
    const support = (await supportRes.json()) as { labelIds: string[] };
    expect(support.labelIds).toContain("STARRED");
    expect(support.labelIds).not.toContain("UNREAD");

    const trashRes = await jsonRequest(app, "/gmail/v1/users/me/messages/msg_release/trash", {
      method: "POST",
    });
    const trashed = (await trashRes.json()) as { labelIds: string[] };
    expect(trashed.labelIds).toContain("TRASH");
    expect(trashed.labelIds).not.toContain("INBOX");

    const untrashRes = await jsonRequest(app, "/gmail/v1/users/me/messages/msg_release/untrash", {
      method: "POST",
    });
    const untrashed = (await untrashRes.json()) as { labelIds: string[] };
    expect(untrashed.labelIds).toContain("INBOX");
    expect(untrashed.labelIds).not.toContain("TRASH");

    const batchDeleteRes = await jsonRequest(app, "/gmail/v1/users/me/messages/batchDelete", {
      method: "POST",
      body: { ids: ["msg_draft"] },
    });
    expect(batchDeleteRes.status).toBe(204);

    const deletedRes = await app.request(`${base}/gmail/v1/users/me/messages/msg_draft`, {
      headers: authHeaders(),
    });
    expect(deletedRes.status).toBe(404);
  });

  it("lists, gets, and mutates threads", async () => {
    const listRes = await app.request(
      `${base}/gmail/v1/users/me/threads?maxResults=10&q=${encodeURIComponent("-label:DRAFT")}`,
      { headers: authHeaders() },
    );
    expect(listRes.status).toBe(200);

    const listBody = (await listRes.json()) as {
      threads: Array<{ id: string; snippet: string; historyId: string }>;
    };
    expect(listBody.threads.map((thread) => thread.id)).toEqual(["thread_support", "thread_billing", "thread_release"]);

    const modifyRes = await jsonRequest(app, "/gmail/v1/users/me/threads/thread_support/modify", {
      method: "POST",
      body: { addLabelIds: ["IMPORTANT"], removeLabelIds: ["UNREAD"] },
    });
    expect(modifyRes.status).toBe(200);

    const thread = (await modifyRes.json()) as {
      messages: Array<{ labelIds: string[] }>;
    };
    expect(thread.messages.every((message) => message.labelIds.includes("IMPORTANT"))).toBe(true);
    expect(thread.messages.some((message) => message.labelIds.includes("UNREAD"))).toBe(false);

    const trashRes = await jsonRequest(app, "/gmail/v1/users/me/threads/thread_support/trash", {
      method: "POST",
    });
    expect(trashRes.status).toBe(200);

    const hiddenListRes = await app.request(`${base}/gmail/v1/users/me/threads`, {
      headers: authHeaders(),
    });
    const hiddenList = (await hiddenListRes.json()) as { threads: Array<{ id: string }> };
    expect(hiddenList.threads.some((threadItem) => threadItem.id === "thread_support")).toBe(false);

    const untrashRes = await jsonRequest(app, "/gmail/v1/users/me/threads/thread_support/untrash", {
      method: "POST",
    });
    expect(untrashRes.status).toBe(200);

    const deleteRes = await app.request(`${base}/gmail/v1/users/me/threads/thread_billing`, {
      method: "DELETE",
      headers: authHeaders(),
    });
    expect(deleteRes.status).toBe(204);
  });

  it("creates, updates, and deletes user labels", async () => {
    const createRes = await jsonRequest(app, "/gmail/v1/users/me/labels", {
      method: "POST",
      body: {
        name: "Inbox Zero/Follow Up",
        messageListVisibility: "show",
        labelListVisibility: "labelShow",
        color: {
          backgroundColor: "#ABCDEF",
          textColor: "#123456",
        },
      },
    });

    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as { id: string; name: string; color?: { backgroundColor?: string } };
    expect(created.name).toBe("Inbox Zero/Follow Up");
    expect(created.color?.backgroundColor).toBe("#ABCDEF");

    await jsonRequest(app, "/gmail/v1/users/me/messages/msg_invoice/modify", {
      method: "POST",
      body: { addLabelIds: [created.id] },
    });

    const patchRes = await jsonRequest(app, `/gmail/v1/users/me/labels/${created.id}`, {
      method: "PATCH",
      body: {
        name: "Inbox Zero/Done",
        color: {
          backgroundColor: "#FEDCBA",
          textColor: "#654321",
        },
      },
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { name: string; color?: { backgroundColor?: string } };
    expect(patched.name).toBe("Inbox Zero/Done");
    expect(patched.color?.backgroundColor).toBe("#FEDCBA");

    const getRes = await app.request(`${base}/gmail/v1/users/me/labels/${created.id}`, {
      headers: authHeaders(),
    });
    const fetched = (await getRes.json()) as { messagesTotal: number };
    expect(fetched.messagesTotal).toBe(1);

    const deleteRes = await app.request(`${base}/gmail/v1/users/me/labels/${created.id}`, {
      method: "DELETE",
      headers: authHeaders(),
    });
    expect(deleteRes.status).toBe(204);

    const messageRes = await app.request(`${base}/gmail/v1/users/me/messages/msg_invoice`, {
      headers: authHeaders(),
    });
    const message = (await messageRes.json()) as { labelIds: string[] };
    expect(message.labelIds).not.toContain(created.id);
  });

  it("exchanges auth codes for refresh tokens and refreshes access tokens", async () => {
    const authorizeRes = await formRequest(app, "/o/oauth2/v2/auth/callback", {
      email: "testuser@example.com",
      redirect_uri: "http://localhost:3000/api/auth/callback/google",
      scope: "openid email profile https://www.googleapis.com/auth/calendar.readonly",
      client_id: "emu_google_client_id",
    });

    expect(authorizeRes.status).toBe(302);
    const redirectLocation = authorizeRes.headers.get("Location");
    expect(redirectLocation).toBeTruthy();

    const redirectUrl = new URL(redirectLocation!);
    const code = redirectUrl.searchParams.get("code");
    expect(code).toBeTruthy();

    const tokenRes = await formRequest(app, "/oauth2/token", {
      code: code!,
      grant_type: "authorization_code",
      redirect_uri: "http://localhost:3000/api/auth/callback/google",
      client_id: "emu_google_client_id",
      client_secret: "emu_google_client_secret",
    });

    expect(tokenRes.status).toBe(200);
    const tokenBody = (await tokenRes.json()) as {
      access_token: string;
      refresh_token: string;
      id_token: string;
      scope: string;
    };
    expect(tokenBody.access_token).toMatch(/^google_/);
    expect(tokenBody.refresh_token).toMatch(/^google_refresh_/);
    expect(tokenBody.id_token).toBeDefined();

    const header = decodeProtectedHeader(tokenBody.id_token);
    expect(header).toMatchObject({ alg: "RS256", kid: "emulate-google-1", typ: "JWT" });

    const jwksRes = await app.request(`${base}/oauth2/v3/certs`);
    const jwksBody = (await jwksRes.json()) as { keys: JWK[] };
    const { payload } = await jwtVerify(tokenBody.id_token, await importJWK(jwksBody.keys[0], "RS256"), {
      issuer: base,
      audience: "emu_google_client_id",
    });
    expect(payload.email).toBe("testuser@example.com");
    expect(payload.hd).toBe("example.com");

    const refreshRes = await formRequest(app, "/oauth2/token", {
      grant_type: "refresh_token",
      refresh_token: tokenBody.refresh_token,
      client_id: "emu_google_client_id",
      client_secret: "emu_google_client_secret",
    });

    expect(refreshRes.status).toBe(200);
    const refreshBody = (await refreshRes.json()) as {
      access_token: string;
      scope: string;
    };
    expect(refreshBody.access_token).toMatch(/^google_/);
    expect(refreshBody.access_token).not.toBe(tokenBody.access_token);
    expect(refreshBody.scope).toBe(tokenBody.scope);
  });

  it("derives, overrides, and omits the hd claim based on user config", async () => {
    async function getIdTokenClaims(email: string) {
      const authorize = await formRequest(app, "/o/oauth2/v2/auth/callback", {
        email,
        redirect_uri: "http://localhost:3000/api/auth/callback/google",
        scope: "openid email profile",
        client_id: "emu_google_client_id",
      });
      const code = new URL(authorize.headers.get("Location")!).searchParams.get("code")!;
      const tokenRes = await formRequest(app, "/oauth2/token", {
        code,
        grant_type: "authorization_code",
        redirect_uri: "http://localhost:3000/api/auth/callback/google",
        client_id: "emu_google_client_id",
        client_secret: "emu_google_client_secret",
      });
      const body = (await tokenRes.json()) as { id_token: string; access_token: string };
      return { claims: decodeJwt(body.id_token) as { hd?: string }, accessToken: body.access_token };
    }

    const derived = await getIdTokenClaims("testuser@example.com");
    expect(derived.claims.hd).toBe("example.com");

    const overridden = await getIdTokenClaims("workspaceuser@example.com");
    expect(overridden.claims.hd).toBe("override.io");

    const consumer = await getIdTokenClaims("consumer@gmail.com");
    expect(consumer.claims.hd).toBeUndefined();

    const userinfoRes = await app.request(`${base}/oauth2/v2/userinfo`, {
      headers: { Authorization: `Bearer ${overridden.accessToken}` },
    });
    expect(userinfoRes.status).toBe(200);
    expect(((await userinfoRes.json()) as { hd?: string }).hd).toBe("override.io");
  });

  it("returns the Calendar v3 discovery document without authentication", async () => {
    const res = await app.request(`${base}/discovery/v1/apis/calendar/v3/rest`);
    expect(res.status).toBe(200);

    const body = (await res.json()) as {
      kind: string;
      discoveryVersion: string;
      id: string;
      name: string;
      version: string;
      protocol: string;
      rootUrl: string;
      baseUrl: string;
      servicePath: string;
      basePath: string;
      parameters: Record<string, { location: string }>;
      auth: { oauth2: { scopes: Record<string, { description: string }> } };
      resources: {
        calendarList: {
          methods: {
            list: {
              path: string;
              httpMethod: string;
              parameters: Record<string, unknown>;
            };
          };
        };
        events: {
          methods: {
            list: { path: string; httpMethod: string; scopes: string[]; parameters: Record<string, unknown> };
            get: { path: string; httpMethod: string; scopes: string[] };
            insert: { path: string; httpMethod: string };
            patch: { path: string; httpMethod: string };
            update: { path: string; httpMethod: string };
            delete: { path: string; httpMethod: string };
            watch: {
              path: string;
              httpMethod: string;
              scopes: string[];
              request: { $ref: string };
              response: { $ref: string };
            };
          };
        };
        channels: { methods: { stop: { path: string; httpMethod: string; scopes: string[] } } };
        freebusy: { methods: { query: { path: string; httpMethod: string; scopes: string[] } } };
      };
      schemas: {
        Event: { properties: Record<string, unknown> };
        Events: { properties: Record<string, unknown> };
        Channel: { properties: Record<string, unknown> };
      };
    };

    expect(body).toMatchObject({
      kind: "discovery#restDescription",
      discoveryVersion: "v1",
      id: "calendar:v3",
      name: "calendar",
      version: "v3",
      protocol: "rest",
      rootUrl: `${base}/`,
      baseUrl: `${base}/calendar/v3/`,
      servicePath: "calendar/v3/",
      basePath: "/calendar/v3/",
    });
    expect(body.parameters).toHaveProperty("prettyPrint");
    expect(body.parameters).toHaveProperty("fields");
    expect(body.auth.oauth2.scopes["https://www.googleapis.com/auth/calendar"]).toEqual({
      description: expect.any(String),
    });
    expect(body.resources.calendarList.methods.list.parameters).not.toHaveProperty("maxResults");
    expect(body.resources.calendarList.methods.list.parameters).not.toHaveProperty("pageToken");
    expect(body.resources.events.methods.list.scopes).toContain(
      "https://www.googleapis.com/auth/calendar.events.readonly",
    );
    expect(body.resources.events.methods.list.scopes).not.toContain(
      "https://www.googleapis.com/auth/calendar.events.freebusy",
    );
    expect(body.resources.events.methods.list.parameters).toMatchObject({
      syncToken: { type: "string", location: "query" },
      showDeleted: { type: "boolean", location: "query" },
      maxResults: { minimum: "1", maximum: "2500" },
    });
    expect(body.schemas.Events.properties).toMatchObject({
      updated: { format: "date-time" },
      nextSyncToken: { type: "string" },
    });

    expect({
      calendarListList: {
        path: body.resources.calendarList.methods.list.path,
        httpMethod: body.resources.calendarList.methods.list.httpMethod,
      },
      eventsList: {
        path: body.resources.events.methods.list.path,
        httpMethod: body.resources.events.methods.list.httpMethod,
      },
      eventsInsert: {
        path: body.resources.events.methods.insert.path,
        httpMethod: body.resources.events.methods.insert.httpMethod,
      },
      eventsGet: {
        path: body.resources.events.methods.get.path,
        httpMethod: body.resources.events.methods.get.httpMethod,
      },
      eventsPatch: {
        path: body.resources.events.methods.patch.path,
        httpMethod: body.resources.events.methods.patch.httpMethod,
      },
      eventsUpdate: {
        path: body.resources.events.methods.update.path,
        httpMethod: body.resources.events.methods.update.httpMethod,
      },
      eventsDelete: {
        path: body.resources.events.methods.delete.path,
        httpMethod: body.resources.events.methods.delete.httpMethod,
      },
      freebusyQuery: {
        path: body.resources.freebusy.methods.query.path,
        httpMethod: body.resources.freebusy.methods.query.httpMethod,
      },
    }).toEqual({
      calendarListList: { path: "users/{userId}/calendarList", httpMethod: "GET" },
      eventsList: { path: "calendars/{calendarId}/events", httpMethod: "GET" },
      eventsInsert: { path: "calendars/{calendarId}/events", httpMethod: "POST" },
      eventsGet: { path: "calendars/{calendarId}/events/{eventId}", httpMethod: "GET" },
      eventsPatch: { path: "calendars/{calendarId}/events/{eventId}", httpMethod: "PATCH" },
      eventsUpdate: { path: "calendars/{calendarId}/events/{eventId}", httpMethod: "PUT" },
      eventsDelete: { path: "calendars/{calendarId}/events/{eventId}", httpMethod: "DELETE" },
      freebusyQuery: { path: "freeBusy", httpMethod: "POST" },
    });
    expect(body.resources.events.methods.get.scopes).toContain(
      "https://www.googleapis.com/auth/calendar.events.readonly",
    );
    expect(body.resources.events.methods.get.scopes).not.toContain(
      "https://www.googleapis.com/auth/calendar.events.freebusy",
    );
    expect(body.resources.freebusy.methods.query.scopes).toContain(
      "https://www.googleapis.com/auth/calendar.events.freebusy",
    );
    expect(body.schemas.Event.properties).toHaveProperty("organizer");
    expect(body.schemas.Event.properties).toHaveProperty("transparency");
    expect(body.resources.events.methods.watch).toMatchObject({
      path: "calendars/{calendarId}/events/watch",
      httpMethod: "POST",
      request: { $ref: "Channel" },
      response: { $ref: "Channel" },
    });
    expect(body.resources.events.methods.watch.scopes).toEqual(
      [...body.resources.events.methods.list.scopes, "https://www.googleapis.com/auth/calendar.events.freebusy"].sort(),
    );
    expect(body.resources.channels.methods.stop).toMatchObject({
      path: "channels/stop",
      httpMethod: "POST",
      request: { $ref: "Channel" },
    });
    expect(body.resources.channels.methods.stop.scopes).toEqual(body.resources.events.methods.watch.scopes);
    expect(body.schemas.Channel.properties).toMatchObject({
      kind: { type: "string" },
      id: { type: "string" },
      resourceId: { type: "string" },
      resourceUri: { type: "string" },
      address: { type: "string" },
      token: { type: "string" },
      type: { type: "string" },
      payload: { type: "boolean" },
      expiration: { type: "string", format: "int64" },
    });
  });

  it("reads a single calendar event and scopes the lookup to the calendar", async () => {
    const response = await app.request(`${base}/calendar/v3/calendars/primary/events/evt_kickoff`, {
      headers: authHeaders(),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      kind: "calendar#event",
      id: "evt_kickoff",
      summary: "Project Kickoff",
      organizer: { email: "testuser@example.com", displayName: "testuser@example.com", self: true },
      start: { dateTime: "2025-01-10T09:00:00.000Z" },
      attendees: [{ email: "testuser@example.com" }, { email: "teammate@example.com" }],
    });

    for (const path of [
      "/calendar/v3/calendars/cal_team/events/evt_kickoff",
      "/calendar/v3/calendars/primary/events/missing",
    ]) {
      const missing = await app.request(`${base}${path}`, { headers: authHeaders() });
      expect(missing.status).toBe(404);
      expect(await missing.json()).toMatchObject({ error: { code: 404 } });
    }
  });

  it("patches a single calendar event without clearing omitted fields", async () => {
    const eventPath = "/calendar/v3/calendars/primary/events/evt_kickoff";
    const before = (await (await app.request(`${base}${eventPath}`, { headers: authHeaders() })).json()) as {
      updated: string;
      etag: string;
    };

    const patched = await jsonRequest(app, eventPath, {
      method: "PATCH",
      body: { end: { dateTime: "2025-01-10T09:15:00.000Z" } },
    });
    expect(patched.status).toBe(200);

    const body = (await patched.json()) as { updated: string; etag: string };
    expect(body).toMatchObject({
      summary: "Project Kickoff",
      description: "Align on the Q1 plan.",
      start: { dateTime: "2025-01-10T09:00:00.000Z" },
      end: { dateTime: "2025-01-10T09:15:00.000Z" },
      attendees: [{ email: "testuser@example.com" }, { email: "teammate@example.com" }],
    });
    expect(Date.parse(body.updated)).toBeGreaterThan(Date.parse(before.updated));
    expect(body.etag).not.toBe(before.etag);
  });

  it("lists calendar resources, creates events, queries freebusy, and deletes events", async () => {
    const calendarListRes = await app.request(`${base}/calendar/v3/users/me/calendarList`, {
      headers: authHeaders(),
    });
    expect(calendarListRes.status).toBe(200);

    const calendarList = (await calendarListRes.json()) as {
      items: Array<{ id: string; summary: string; primary?: boolean }>;
    };
    expect(calendarList.items.map((calendar) => calendar.id)).toEqual(["primary", "cal_team"]);

    const eventListRes = await app.request(
      `${base}/calendar/v3/calendars/primary/events?timeMin=2025-01-10T08:00:00.000Z&timeMax=2025-01-10T10:00:00.000Z&singleEvents=true&orderBy=startTime&q=${encodeURIComponent("kickoff")}`,
      { headers: authHeaders() },
    );
    expect(eventListRes.status).toBe(200);

    const eventList = (await eventListRes.json()) as {
      items: Array<{ id: string; summary: string; hangoutLink?: string }>;
    };
    expect(eventList.items).toHaveLength(1);
    expect(eventList.items[0]).toMatchObject({
      id: "evt_kickoff",
      summary: "Project Kickoff",
      hangoutLink: "https://meet.google.com/project-kickoff",
    });

    const createEventRes = await jsonRequest(app, "/calendar/v3/calendars/primary/events", {
      method: "POST",
      body: {
        summary: "Focus Time",
        description: "Block time for implementation.",
        start: { dateTime: "2025-01-10T12:00:00.000Z" },
        end: { dateTime: "2025-01-10T13:00:00.000Z" },
        attendees: [{ email: "teammate@example.com", displayName: "Teammate" }],
        conferenceData: {
          entryPoints: [{ entryPointType: "video", uri: "https://meet.google.com/focus-time" }],
        },
      },
    });
    expect(createEventRes.status).toBe(200);
    const createdEvent = (await createEventRes.json()) as { id: string; summary: string };
    expect(createdEvent.summary).toBe("Focus Time");

    const freeBusyRes = await jsonRequest(app, "/calendar/v3/freeBusy", {
      method: "POST",
      body: {
        timeMin: "2025-01-10T11:00:00.000Z",
        timeMax: "2025-01-10T14:00:00.000Z",
        items: [{ id: "primary" }],
      },
    });
    expect(freeBusyRes.status).toBe(200);
    const freeBusyBody = (await freeBusyRes.json()) as {
      calendars: Record<string, { busy: Array<{ start: string; end: string }> }>;
    };
    expect(freeBusyBody.calendars.primary.busy).toEqual([
      {
        start: "2025-01-10T12:00:00.000Z",
        end: "2025-01-10T13:00:00.000Z",
      },
    ]);

    const deleteEventRes = await app.request(`${base}/calendar/v3/calendars/primary/events/${createdEvent.id}`, {
      method: "DELETE",
      headers: authHeaders(),
    });
    expect(deleteEventRes.status).toBe(204);

    const afterDeleteRes = await app.request(
      `${base}/calendar/v3/calendars/primary/events?timeMin=2025-01-10T11:00:00.000Z&timeMax=2025-01-10T14:00:00.000Z&q=${encodeURIComponent("Focus Time")}`,
      { headers: authHeaders() },
    );
    expect(afterDeleteRes.status).toBe(200);
    const afterDelete = (await afterDeleteRes.json()) as { items: Array<{ id: string }> };
    expect(afterDelete.items).toEqual([]);
  });

  it("lists drive files, uploads media, downloads content, and moves files", async () => {
    const listRootFoldersRes = await app.request(
      `${base}/drive/v3/files?q=${encodeURIComponent("'root' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false")}`,
      { headers: authHeaders() },
    );
    expect(listRootFoldersRes.status).toBe(200);
    const rootFolders = (await listRootFoldersRes.json()) as {
      files: Array<{ id: string; name: string; mimeType: string }>;
    };
    expect(rootFolders.files).toHaveLength(1);
    expect(rootFolders.files[0]).toMatchObject({
      id: "drv_docs",
      name: "Docs",
      mimeType: "application/vnd.google-apps.folder",
    });

    const fileRes = await app.request(`${base}/drive/v3/files/drv_handbook?fields=id,name,parents`, {
      headers: authHeaders(),
    });
    expect(fileRes.status).toBe(200);
    const fileBody = (await fileRes.json()) as { id: string; parents: string[] };
    expect(fileBody.id).toBe("drv_handbook");
    expect(fileBody.parents).toEqual(["drv_docs"]);

    const mediaRes = await app.request(`${base}/drive/v3/files/drv_handbook?alt=media`, {
      headers: authHeaders(),
    });
    expect(mediaRes.status).toBe(200);
    expect(Buffer.from(await mediaRes.arrayBuffer()).toString("utf8")).toBe("pdf-handbook-data");

    const createFolderRes = await jsonRequest(app, "/drive/v3/files", {
      method: "POST",
      body: {
        name: "Reports",
        mimeType: "application/vnd.google-apps.folder",
        parents: ["root"],
      },
    });
    expect(createFolderRes.status).toBe(200);
    const folder = (await createFolderRes.json()) as { id: string; mimeType: string };
    expect(folder.mimeType).toBe("application/vnd.google-apps.folder");

    const boundary = "drive-upload-boundary";
    const uploadedContent = "  fake pdf bytes \nsecond line\n";
    const multipartBody = [
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({
        name: "Quarterly Report.pdf",
        parents: ["root"],
      })}\r\n`,
      `--${boundary}\r\nContent-Type: application/pdf\r\n\r\n${uploadedContent}\r\n`,
      `--${boundary}--\r\n`,
    ].join("");

    const uploadRes = await app.request(`${base}/upload/drive/v3/files?uploadType=multipart`, {
      method: "POST",
      headers: authHeaders({
        "Content-Type": `multipart/related; boundary=${boundary}`,
      }),
      body: multipartBody,
    });
    expect(uploadRes.status).toBe(200);
    const uploaded = (await uploadRes.json()) as { id: string; parents: string[] };
    expect(uploaded.parents).toEqual(["root"]);

    const moveRes = await jsonRequest(
      app,
      `/drive/v3/files/${uploaded.id}?addParents=${folder.id}&removeParents=root&fields=id,parents`,
      {
        method: "PATCH",
        body: {},
      },
    );
    expect(moveRes.status).toBe(200);
    const moved = (await moveRes.json()) as { parents: string[] };
    expect(moved.parents).toEqual([folder.id]);

    const movedListRes = await app.request(
      `${base}/drive/v3/files?q=${encodeURIComponent(`'${folder.id}' in parents and (mimeType = 'application/pdf') and trashed = false`)}`,
      { headers: authHeaders() },
    );
    expect(movedListRes.status).toBe(200);
    const movedList = (await movedListRes.json()) as { files: Array<{ id: string }> };
    expect(movedList.files.map((file) => file.id)).toEqual([uploaded.id]);

    const uploadedMediaRes = await app.request(`${base}/drive/v3/files/${uploaded.id}?alt=media`, {
      headers: authHeaders(),
    });
    expect(uploadedMediaRes.status).toBe(200);
    expect(Buffer.from(await uploadedMediaRes.arrayBuffer()).toString("utf8")).toBe(uploadedContent);
  });
});
