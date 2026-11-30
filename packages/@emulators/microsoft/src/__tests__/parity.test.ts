import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { Hono, Store, WebhookDispatcher, authMiddleware, serve, type TokenMap } from "@emulators/core";
import { microsoftPlugin, seedFromConfig } from "../index.js";
import {
  captureResponse,
  upstreamParityContract,
  type ParityScenario,
  type ParityTarget,
  type StepCapture,
} from "../../../../../tests/contracts/upstream-parity.js";

const packageJsonPath = resolve(import.meta.dirname, "../../package.json");
const snapshotPath = resolve(import.meta.dirname, "parity-snapshot.json");

const USER_NULLABLE_FIELDS = [
  "givenName",
  "jobTitle",
  "mail",
  "mobilePhone",
  "officeLocation",
  "preferredLanguage",
  "surname",
];

async function createLocalMicrosoftTarget() {
  const store = new Store();
  const webhooks = new WebhookDispatcher();
  const tokenMap: TokenMap = new Map();
  const app = new Hono();
  app.use("*", authMiddleware(tokenMap));

  const server = serve({ fetch: (req) => app.fetch(req), port: 0, hostname: "127.0.0.1" });
  await new Promise<void>((resolveReady, rejectReady) => {
    server.once("listening", () => resolveReady());
    server.once("error", rejectReady);
  });
  const close = () => new Promise<void>((done, fail) => server.close((err) => (err ? fail(err) : done())));

  try {
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    microsoftPlugin.register(app as any, store, webhooks, baseUrl, tokenMap);
    microsoftPlugin.seed?.(store, baseUrl);
    seedFromConfig(store, baseUrl, {
      users: [{ email: "bob@contoso.com", name: "Bob" }],
    });

    const authRes = await fetch(`${baseUrl}/oauth2/v2.0/authorize/callback`, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      signal: AbortSignal.timeout(5_000),
      body: new URLSearchParams({
        email: "testuser@outlook.com",
        redirect_uri: "http://localhost:3000/callback",
        scope:
          "openid User.Read User.Read.All Team.ReadBasic.All Channel.Create ChannelMessage.Send ChannelMessage.ReadWrite Chat.ReadWrite",
        state: "s",
        nonce: "",
        client_id: "parity-client",
        response_mode: "query",
        code_challenge: "",
        code_challenge_method: "",
      }).toString(),
    });
    const code = new URL(authRes.headers.get("location")!).searchParams.get("code")!;
    const tokRes = await fetch(`${baseUrl}/oauth2/v2.0/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      signal: AbortSignal.timeout(5_000),
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: "parity-client",
        client_secret: "parity-secret",
        redirect_uri: "http://localhost:3000/callback",
      }).toString(),
    });
    const { access_token } = (await tokRes.json()) as { access_token: string };

    return {
      baseUrl,
      version: "v1.0",
      live: false,
      headers: { Authorization: `Bearer ${access_token}` },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

function apiUrl(target: ParityTarget, path: string): string {
  return `${target.baseUrl}/${target.version}${path}`;
}

async function graphFetch(target: ParityTarget, path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(apiUrl(target, path), {
    ...init,
    signal: init.signal ?? target.signal,
    headers: {
      ...target.headers,
      ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(init.headers as Record<string, string> | undefined),
    },
  });
}

function requireLiveWriteEnv(envName: string): string {
  if (process.env.EMULATE_PARITY_ALLOW_LIVE_WRITES !== "1") {
    throw new Error(
      `Live parity writes require EMULATE_PARITY_ALLOW_LIVE_WRITES=1 and dedicated sandbox IDs (${envName}).`,
    );
  }
  const value = process.env[envName];
  if (!value) {
    throw new Error(`Live parity requires explicit ${envName} pointing to a dedicated sandbox test identity.`);
  }
  return value;
}

const scenarios: ParityScenario[] = [
  {
    name: "profile and users",
    async run(target) {
      const steps: Record<string, StepCapture> = {};

      const me = await captureResponse(await graphFetch(target, "/me"));
      steps.me = {
        status: me.status,
        headers: me.headers,
        shape: me.shape,
        nullable: USER_NULLABLE_FIELDS,
      };

      const users = await captureResponse(await graphFetch(target, "/users?$top=2"));
      const userList = (users.body as { value?: Array<{ id: string }> } | null)?.value ?? [];
      steps.listUsers = {
        status: users.status,
        headers: users.headers,
        shape: users.shape,
        nullable: USER_NULLABLE_FIELDS.map((field) => `value[].${field}`),
        invariant: { nonEmpty: userList.length > 0 },
      };

      const unknownUser = await captureResponse(
        await graphFetch(target, "/users/00000000-0000-0000-0000-000000000000"),
      );
      steps.unknownUser = {
        status: unknownUser.status,
        headers: unknownUser.headers,
        shape: unknownUser.shape,
      };

      return steps;
    },
  },
  {
    name: "channels messages and replies ordering",
    async run(target) {
      const steps: Record<string, StepCapture> = {};
      const joined = await captureResponse(await graphFetch(target, "/me/joinedTeams"));
      steps.joinedTeams = { status: joined.status, headers: joined.headers, shape: joined.shape };

      const joinedTeams = (joined.body as { value?: Array<{ id: string }> } | null)?.value ?? [];
      const teamId = target.live ? requireLiveWriteEnv("MICROSOFT_GRAPH_TEAM_ID") : joinedTeams[0]?.id;
      if (!teamId) {
        throw new Error("No local joined team available.");
      }

      const channelName = `parity-${Date.now().toString(36)}`;
      const createdChannel = await captureResponse(
        await graphFetch(target, `/teams/${encodeURIComponent(teamId)}/channels`, {
          method: "POST",
          body: JSON.stringify({ displayName: channelName, description: "Parity test channel" }),
        }),
      );
      steps.createChannel = {
        status: createdChannel.status,
        headers: createdChannel.headers,
        shape: createdChannel.shape,
      };
      const channelId = (createdChannel.body as { id: string }).id;
      const msgPath = `/teams/${encodeURIComponent(teamId)}/channels/${encodeURIComponent(channelId)}/messages`;
      const createdMessageIds: string[] = [];
      const createdReplies: Array<{ parentId: string; replyId: string }> = [];

      try {
        const m1 = await captureResponse(
          await graphFetch(target, msgPath, {
            method: "POST",
            body: JSON.stringify({ body: { contentType: "text", content: "parity-first" } }),
          }),
        );
        steps.postMessage = { status: m1.status, headers: m1.headers, shape: m1.shape };
        const m1Id = (m1.body as { id: string }).id;
        createdMessageIds.push(m1Id);

        const m2 = await captureResponse(
          await graphFetch(target, msgPath, {
            method: "POST",
            body: JSON.stringify({ body: { contentType: "text", content: "parity-second" } }),
          }),
        );
        const m2Id = (m2.body as { id: string }).id;
        createdMessageIds.push(m2Id);

        const topBeforeEdit = await captureResponse(await graphFetch(target, `${msgPath}?$top=1`));
        const topBeforeId = (topBeforeEdit.body as { value?: Array<{ id?: string }> })?.value?.[0]?.id;
        steps.listMessagesTop1 = {
          status: topBeforeEdit.status,
          headers: topBeforeEdit.headers,
          shape: topBeforeEdit.shape,
          invariant: {
            count: (topBeforeEdit.body as { value?: unknown[] })?.value?.length,
            topIsSecond: topBeforeId === m2Id,
          },
        };

        const edited = await captureResponse(
          await graphFetch(target, `${msgPath}/${encodeURIComponent(m1Id)}`, {
            method: "PATCH",
            body: JSON.stringify({ body: { contentType: "text", content: "parity-first-edited" } }),
          }),
        );
        steps.patchMessage = { status: edited.status, shape: edited.shape };

        const topAfterEdit = await captureResponse(await graphFetch(target, `${msgPath}?$top=1`));
        const topAfterEditId = (topAfterEdit.body as { value?: Array<{ id?: string }> })?.value?.[0]?.id;
        steps.listMessagesAfterEdit = {
          status: topAfterEdit.status,
          headers: topAfterEdit.headers,
          shape: topAfterEdit.shape,
          invariant: { topIsEditedFirst: topAfterEditId === m1Id },
        };

        const r1 = await captureResponse(
          await graphFetch(target, `${msgPath}/${encodeURIComponent(m1Id)}/replies`, {
            method: "POST",
            body: JSON.stringify({ body: { contentType: "text", content: "reply-1" } }),
          }),
        );
        steps.postReply = { status: r1.status, headers: r1.headers, shape: r1.shape };
        const r1Id = (r1.body as { id: string }).id;
        createdReplies.push({ parentId: m1Id, replyId: r1Id });

        const r2 = await captureResponse(
          await graphFetch(target, `${msgPath}/${encodeURIComponent(m1Id)}/replies`, {
            method: "POST",
            body: JSON.stringify({ body: { contentType: "text", content: "reply-2" } }),
          }),
        );
        const r2Id = (r2.body as { id: string }).id;
        createdReplies.push({ parentId: m1Id, replyId: r2Id });

        const topReply = await captureResponse(
          await graphFetch(target, `${msgPath}/${encodeURIComponent(m1Id)}/replies?$top=1`),
        );
        const topReplyId = (topReply.body as { value?: Array<{ id?: string }> })?.value?.[0]?.id;
        steps.listRepliesTop1 = {
          status: topReply.status,
          headers: topReply.headers,
          shape: topReply.shape,
          invariant: { topIsSecondReply: topReplyId === r2Id },
        };

        const softDel = await captureResponse(
          await graphFetch(target, `${msgPath}/${encodeURIComponent(m1Id)}/softDelete`, { method: "POST" }),
        );
        steps.softDeleteMessage = { status: softDel.status, shape: softDel.shape };
      } finally {
        for (const { parentId, replyId } of createdReplies) {
          await graphFetch(
            target,
            `${msgPath}/${encodeURIComponent(parentId)}/replies/${encodeURIComponent(replyId)}/softDelete`,
            { method: "POST" },
          ).catch(() => {});
        }
        for (const msgId of createdMessageIds) {
          await graphFetch(target, `${msgPath}/${encodeURIComponent(msgId)}/softDelete`, { method: "POST" }).catch(
            () => {},
          );
        }
        const delChannel = await captureResponse(
          await graphFetch(target, `/teams/${encodeURIComponent(teamId)}/channels/${encodeURIComponent(channelId)}`, {
            method: "DELETE",
          }),
        );
        steps.deleteChannel = { status: delChannel.status, shape: delChannel.shape };
      }

      return steps;
    },
  },
  {
    name: "chats and message ordering",
    async run(target) {
      const steps: Record<string, StepCapture> = {};
      const me = (await (await graphFetch(target, "/me")).json()) as { id: string };
      let peerId: string | undefined;
      if (target.live) {
        peerId = requireLiveWriteEnv("MICROSOFT_GRAPH_PEER_USER_ID");
      } else {
        const users =
          ((await (await graphFetch(target, "/users?$top=10")).json()) as { value?: Array<{ id: string }> }).value ??
          [];
        peerId = users.find((u) => u.id !== me.id)?.id;
      }
      if (!peerId) {
        throw new Error("At least two local users are required for chat parity.");
      }

      const payload = JSON.stringify({
        chatType: "oneOnOne",
        members: [
          {
            "@odata.type": "#microsoft.graph.aadUserConversationMember",
            roles: ["owner"],
            "user@odata.bind": `https://graph.microsoft.com/v1.0/users('${me.id}')`,
          },
          {
            "@odata.type": "#microsoft.graph.aadUserConversationMember",
            roles: ["owner"],
            "user@odata.bind": `https://graph.microsoft.com/v1.0/users('${peerId}')`,
          },
        ],
      });

      const chat1 = await captureResponse(await graphFetch(target, "/chats", { method: "POST", body: payload }));
      const chat2 = await captureResponse(await graphFetch(target, "/chats", { method: "POST", body: payload }));
      const chat1Id = (chat1.body as { id: string }).id;
      const chat2Id = (chat2.body as { id: string }).id;
      steps.createOneOnOneChat = {
        status: chat1.status,
        headers: chat1.headers,
        shape: chat1.shape,
        invariant: { deduplicated: chat1Id === chat2Id },
      };

      const msgPath = `/chats/${encodeURIComponent(chat1Id)}/messages`;
      const createdChatMsgIds: string[] = [];

      try {
        const c1 = await captureResponse(
          await graphFetch(target, msgPath, {
            method: "POST",
            body: JSON.stringify({ body: { contentType: "text", content: "chat-parity-1" } }),
          }),
        );
        steps.postChatMessage = { status: c1.status, headers: c1.headers, shape: c1.shape };
        const c1Id = (c1.body as { id: string }).id;
        createdChatMsgIds.push(c1Id);

        const c2 = await captureResponse(
          await graphFetch(target, msgPath, {
            method: "POST",
            body: JSON.stringify({ body: { contentType: "text", content: "chat-parity-2" } }),
          }),
        );
        const c2Id = (c2.body as { id: string }).id;
        createdChatMsgIds.push(c2Id);

        const topChat = await captureResponse(await graphFetch(target, `${msgPath}?$top=1`));
        const topChatId = (topChat.body as { value?: Array<{ id?: string }> })?.value?.[0]?.id;
        steps.listChatMessagesTop1 = {
          status: topChat.status,
          headers: topChat.headers,
          shape: topChat.shape,
          invariant: {
            count: (topChat.body as { value?: unknown[] })?.value?.length,
            topIsSecond: topChatId === c2Id,
          },
        };

        const patchChat = await captureResponse(
          await graphFetch(target, `${msgPath}/${encodeURIComponent(c1Id)}`, {
            method: "PATCH",
            body: JSON.stringify({ body: { contentType: "text", content: "chat-parity-1-edited" } }),
          }),
        );
        steps.patchChatMessage = { status: patchChat.status, shape: patchChat.shape };

        const topChatEdited = await captureResponse(await graphFetch(target, `${msgPath}?$top=1`));
        const topChatEditedId = (topChatEdited.body as { value?: Array<{ id?: string }> })?.value?.[0]?.id;
        steps.listChatMessagesAfterEdit = {
          status: topChatEdited.status,
          headers: topChatEdited.headers,
          shape: topChatEdited.shape,
          invariant: { topIsEditedFirst: topChatEditedId === c1Id },
        };
      } finally {
        for (const msgId of createdChatMsgIds) {
          await graphFetch(target, `${msgPath}/${encodeURIComponent(msgId)}/softDelete`, { method: "POST" }).catch(
            () => {},
          );
        }
      }

      return steps;
    },
  },
  {
    name: "error handling",
    async run(target) {
      const steps: Record<string, StepCapture> = {};

      const nullBody = await captureResponse(await graphFetch(target, "/teams", { method: "POST", body: "null" }));
      steps.nullBodyTeam = {
        status: nullBody.status,
        headers: nullBody.headers,
        shape: nullBody.shape,
      };

      const pctChat = await captureResponse(await graphFetch(target, "/chats/%25"));
      steps.encodedPercentChat = {
        status: pctChat.status,
        headers: pctChat.headers,
        shape: pctChat.shape,
      };

      return steps;
    },
  },
];

upstreamParityContract({
  describe,
  it,
  expect,
  packageJsonPath,
  snapshotPath,
  createLocalTarget: createLocalMicrosoftTarget,
  authHeaders: (token) => ({ Authorization: `Bearer ${token}` }),
  scenarios,
});
