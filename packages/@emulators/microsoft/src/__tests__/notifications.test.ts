import { createServer as createHttpServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Store } from "@emulators/core";
import { seedFromConfig, type MicrosoftSeedConfig } from "../index.js";
import { getMicrosoftStore } from "../store.js";
import {
  dispatchGraphChangeNotifications,
  postValidatedCallback,
} from "../notifications.js";

const dnsLookupMock = vi.hoisted(() => vi.fn());

vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns/promises")>();
  return {
    ...actual,
    lookup: (...args: Parameters<typeof actual.lookup>) =>
      dnsLookupMock.getMockImplementation()
        ? dnsLookupMock(...args)
        : actual.lookup(...args),
  };
});

const base = "http://localhost:4005";

const activeServers: Array<{ close: () => Promise<void> }> = [];

afterEach(async () => {
  dnsLookupMock.mockReset();
  while (activeServers.length > 0) {
    await activeServers.pop()!.close();
  }
});

async function startReceiver(
  handler: (req: {
    method: string;
    url: string;
    headers: Record<string, string | string[] | undefined>;
    body: string;
  }) => {
    status?: number;
    headers?: Record<string, string>;
    body?: string;
  },
  host = "127.0.0.1",
) {
  const received: Array<{
    method: string;
    url: string;
    headers: Record<string, string | string[] | undefined>;
    body: string;
  }> = [];
  const server = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => {
      chunks.push(c);
    });
    req.on("end", () => {
      const entry = {
        method: req.method ?? "GET",
        url: req.url ?? "/",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      received.push(entry);
      const out = handler(entry);
      res.writeHead(
        out.status ?? 200,
        out.headers ?? { "Content-Type": "application/json" },
      );
      res.end(out.body ?? "{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  const port = (server.address() as { port: number }).port;
  activeServers.push({
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  });
  const formattedHost = host.includes(":") ? `[${host}]` : host;
  return { url: `http://${formattedHost}:${port}`, port, received };
}

function createStore(seedConfig?: MicrosoftSeedConfig) {
  const store = new Store();
  seedFromConfig(store, base, seedConfig ?? {});
  return store;
}

describe("Microsoft Graph notifications", () => {
  it("rejects private, metadata, and rebinding callback destinations", async () => {
    const privateStore = createStore({
      allowed_callback_hosts: ["10.0.0.5", "169.254.169.254"],
    });
    const privateResult = await postValidatedCallback(
      privateStore,
      "http://10.0.0.5:8080/hook",
      {
        headers: {},
        timeoutMs: 50,
      },
    );
    expect(privateResult.ok).toBe(false);
    if (!privateResult.ok) {
      expect(privateResult.kind).toBe("request");
    }

    const metadataResult = await postValidatedCallback(
      privateStore,
      "http://169.254.169.254/latest/meta-data",
      {
        headers: {},
        timeoutMs: 50,
      },
    );
    expect(metadataResult.ok).toBe(false);
    if (!metadataResult.ok) {
      expect(metadataResult.kind).toBe("validation");
    }

    const rebindTrap = await startReceiver((req) => {
      const vt = new URL(req.url, "http://127.0.0.1").searchParams.get(
        "validationToken",
      );
      return vt
        ? { status: 200, headers: { "Content-Type": "text/plain" }, body: vt }
        : { status: 202, body: "" };
    });
    const unallowlisted = createStore();
    dnsLookupMock
      .mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }])
      .mockResolvedValueOnce([{ address: "127.0.0.1", family: 4 }]);
    const rebindResult = await postValidatedCallback(
      unallowlisted,
      `http://rebind.test:${rebindTrap.port}/hook`,
      { headers: {}, timeoutMs: 100 },
    );
    expect(rebindResult.ok).toBe(false);
    expect(dnsLookupMock).toHaveBeenCalledTimes(1);
    expect(rebindTrap.received).toHaveLength(0);
  });

  it("rejects redirects from callback receivers", async () => {
    const redirectServer = await startReceiver(() => ({
      status: 302,
      headers: { Location: "http://127.0.0.1:1/private" },
      body: "",
    }));
    const store = createStore({ allowed_callback_hosts: ["127.0.0.1"] });
    const result = await postValidatedCallback(
      store,
      `${redirectServer.url}/redir`,
      {
        headers: {},
        timeoutMs: 500,
      },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe("request");
      expect(result.error).toBe("Redirects are not allowed.");
    }
  });

  it("allows allowlisted IPv6 callback destinations", async () => {
    const receiver = await startReceiver((req) => {
      const vt = new URL(req.url, "http://[::1]").searchParams.get(
        "validationToken",
      );
      return vt
        ? {
            status: 200,
            headers: { "Content-Type": "text/plain" },
            body: vt,
          }
        : { status: 202, body: "" };
    }, "::1");

    const blocked = await postValidatedCallback(
      createStore(),
      `${receiver.url}/hook`,
      {
        headers: {},
        timeoutMs: 500,
      },
    );
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.kind).toBe("validation");
    }

    const store = createStore({
      allowed_callback_hosts: [`[::1]:${receiver.port}`],
    });
    const allowed = await postValidatedCallback(store, `${receiver.url}/hook`, {
      headers: {},
      timeoutMs: 500,
    });
    expect(allowed.ok).toBe(true);
    if (allowed.ok) {
      expect(allowed.status).toBe(202);
    }
  });

  it("delivers Graph change notifications for matching subscriptions", async () => {
    const receiver = await startReceiver(() => ({ status: 202, body: "" }));
    const store = createStore({
      allowed_callback_hosts: [`127.0.0.1:${receiver.port}`],
    });
    const ms = getMicrosoftStore(store);
    ms.subscriptions.insert({
      subscription_id: "sub-1",
      resource: "teams/team-1/channels/19:general@thread.tacv2/messages",
      change_type: "created",
      notification_url: `${receiver.url}/notify`,
      client_state: "secret-state",
      expiration_date_time: new Date(Date.now() + 3600_000).toISOString(),
      tenant_id: "9188040d-6c67-4c5b-b112-36a304b66dad",
    });
    const message = ms.teamsMessages.insert({
      message_id: "msg-1",
      scope_type: "channel",
      team_id: "team-1",
      channel_id: "19:general@thread.tacv2",
      reply_to_id: null,
      message_type: "message",
      subject: null,
      body: { contentType: "text", content: "Notify me" },
      from_user_oid: "user-1",
      from_display_name: "Alice",
      attachments: [],
      mentions: [],
      reactions: [],
      deleted: false,
      last_modified_at: null,
      last_edited_at: null,
      etag: '"msg-1"',
    });

    dispatchGraphChangeNotifications(store, message, "created");

    await vi.waitFor(() => {
      expect(ms.deliveries.all()).toHaveLength(1);
    });
    expect(receiver.received).toHaveLength(1);
    const payload = JSON.parse(receiver.received[0]!.body) as {
      value: Array<{
        subscriptionId: string;
        changeType: string;
        clientState: string;
        resource: string;
        resourceData: { "@odata.id": string; id: string };
      }>;
    };
    expect(payload.value[0]!.subscriptionId).toBe("sub-1");
    expect(payload.value[0]!.changeType).toBe("created");
    expect(payload.value[0]!.clientState).toBe("secret-state");
    expect(payload.value[0]!.resource).toBe(
      "teams('team-1')/channels('19:general@thread.tacv2')/messages('msg-1')",
    );
    expect(payload.value[0]!.resourceData["@odata.id"]).toBe(
      payload.value[0]!.resource,
    );
    expect(payload.value[0]!.resourceData.id).toBe("msg-1");

    const delivery = ms.deliveries.all()[0]!;
    expect(delivery.kind).toBe("graph_notification");
    expect(delivery.success).toBe(true);
    expect(delivery.status_code).toBe(202);
  });
});
