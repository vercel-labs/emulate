import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { createRecordingProxy } from "../recording.js";

type Handler = (request: IncomingMessage, response: ServerResponse) => void;

const servers: Array<{ close(): Promise<void> }> = [];

async function upstream(handler: Handler): Promise<string> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  servers.push({
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  });
  return `http://127.0.0.1:${port}`;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

describe("createRecordingProxy", () => {
  it("decompresses gzip responses and drops stale encoding headers", async () => {
    const payload = { message: "compressed ".repeat(400), ok: true };
    const url = await upstream((_request, response) => {
      const body = gzipSync(Buffer.from(JSON.stringify(payload)));
      response.writeHead(200, {
        "content-type": "application/json",
        "content-encoding": "gzip",
        "content-length": String(body.byteLength),
      });
      response.end(body);
    });

    const proxy = createRecordingProxy({ upstream: url });
    const response = await proxy.fetch(new Request("http://proxy.test/compressed"));

    expect(response.status).toBe(200);
    expect(response.headers.get("content-encoding")).toBeNull();
    expect(response.headers.get("content-length")).toBeNull();
    expect(await response.json()).toEqual(payload);

    await proxy.flush();
    const [exchange] = proxy.recordings();
    expect(exchange.responseBody).toEqual(payload);
    expect(exchange.responseHeaders["content-encoding"]).toBeUndefined();
    expect(exchange.truncated).toBe(false);
  });

  it("returns null bodies for 204, 205, 304, and HEAD responses", async () => {
    const url = await upstream((request, response) => {
      if (request.url === "/no-content") {
        response.writeHead(204);
        response.end();
        return;
      }
      if (request.url === "/reset-content") {
        response.writeHead(205);
        response.end();
        return;
      }
      if (request.url === "/not-modified") {
        response.writeHead(304, { etag: '"v1"' });
        response.end();
        return;
      }
      response.writeHead(200, { "content-type": "text/plain", "content-length": "5" });
      response.end(request.method === "HEAD" ? undefined : "hello");
    });
    const proxy = createRecordingProxy({ upstream: url });

    for (const [path, status] of [
      ["no-content", 204],
      ["reset-content", 205],
      ["not-modified", 304],
    ] as const) {
      const response = await proxy.fetch(new Request(`http://proxy.test/${path}`));
      expect(response.status).toBe(status);
      expect(response.body).toBeNull();
      expect(await response.text()).toBe("");
    }
    const head = await proxy.fetch(new Request("http://proxy.test/head", { method: "HEAD" }));
    expect(head.status).toBe(200);
    expect(head.body).toBeNull();

    await proxy.flush();
    expect(proxy.recordings().map((exchange) => exchange.responseStatus)).toEqual([204, 205, 304, 200]);
  });

  it("passes binary payloads through byte for byte", async () => {
    const bytes = Uint8Array.from({ length: 4096 }, (_, index) => (index * 37 + 0x80) % 256);
    const url = await upstream((_request, response) => {
      response.writeHead(200, { "content-type": "application/octet-stream" });
      response.end(Buffer.from(bytes));
    });
    const proxy = createRecordingProxy({ upstream: url });

    const response = await proxy.fetch(new Request("http://proxy.test/blob"));
    const received = new Uint8Array(await response.arrayBuffer());
    expect(Buffer.from(received).equals(Buffer.from(bytes))).toBe(true);

    await proxy.flush();
    const [exchange] = proxy.recordings();
    expect(exchange.responseBody).toBeUndefined();
    expect(exchange.truncated).toBe(false);
  });

  it("streams request bodies upstream byte for byte", async () => {
    const body = Uint8Array.from({ length: 8192 }, (_, index) => (index * 53 + 7) % 256);
    const url = await upstream(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      response.writeHead(200, { "content-type": "application/octet-stream" });
      response.end(Buffer.concat(chunks));
    });
    const proxy = createRecordingProxy({ upstream: url });

    const response = await proxy.fetch(
      new Request("http://proxy.test/upload", {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body,
      }),
    );
    expect(Buffer.from(await response.arrayBuffer()).equals(Buffer.from(body))).toBe(true);

    await proxy.flush();
    expect(proxy.recordings()[0]).not.toHaveProperty("requestBody");
  });

  it("caps recorded bodies while streaming the full response to the client", async () => {
    const body = "x".repeat(20_000);
    const url = await upstream((_request, response) => {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end(body);
    });
    const proxy = createRecordingProxy({ upstream: url });

    const response = await proxy.fetch(new Request("http://proxy.test/large"));
    expect(await response.text()).toBe(body);

    await proxy.flush();
    const [exchange] = proxy.recordings();
    expect(exchange.truncated).toBe(true);
    expect(exchange.responseBody).toBe("x".repeat(8192));
  });

  it("keeps only the newest exchanges", async () => {
    const url = await upstream((request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ path: request.url }));
    });
    const proxy = createRecordingProxy({ upstream: url, maxRequests: 2 });

    for (const path of ["/one", "/two", "/three"])
      await (await proxy.fetch(new Request(`http://proxy.test${path}`))).text();

    await proxy.flush();
    expect(proxy.recordings().map((exchange) => exchange.path)).toEqual(["/two", "/three"]);
    proxy.clear();
    expect(proxy.recordings()).toEqual([]);
  });

  it("redacts credentials in headers, query strings, cookies, and JSON bodies", async () => {
    const payload = {
      access_token: "response-token",
      client_secret: "response-secret",
      password: "response-password",
      plan: "pro",
    };
    const url = await upstream((_request, response) => {
      response.writeHead(200, { "content-type": "application/json", "set-cookie": "session=upstream-cookie" });
      response.end(JSON.stringify(payload));
    });
    const proxy = createRecordingProxy({
      upstream: url.replace("http://", "http://user:upstream-password@"),
    });

    const response = await proxy.fetch(
      new Request("http://proxy.test/items?token=query-token&client_id=public", {
        headers: {
          authorization: "Bearer header-token",
          cookie: "session=request-cookie",
          "x-request-id": "visible",
        },
      }),
    );
    expect(await response.json()).toEqual(payload);

    await proxy.flush();
    const [exchange] = proxy.recordings();
    expect(exchange.requestHeaders.authorization).toBe("[redacted]");
    expect(exchange.requestHeaders.cookie).toBe("[redacted]");
    expect(exchange.requestHeaders["x-request-id"]).toBe("visible");
    expect(exchange.responseHeaders["set-cookie"]).toBe("[redacted]");
    expect(exchange.path).toContain("token=%5Bredacted%5D");
    expect(exchange.path).toContain("client_id=public");
    expect(exchange.responseBody).toEqual({
      access_token: "[redacted]",
      client_secret: "[redacted]",
      password: "[redacted]",
      plan: "pro",
    });
    expect(proxy.redactedUpstream).toBe(url);
    const recorded = JSON.stringify(exchange);
    for (const secret of [
      "query-token",
      "header-token",
      "request-cookie",
      "upstream-cookie",
      "response-token",
      "response-secret",
      "response-password",
      "upstream-password",
    ])
      expect(recorded).not.toContain(secret);
  });

  it("rejects invalid upstreams and reports failures without leaking credentials", async () => {
    expect(() => createRecordingProxy({ upstream: "ftp://example.test" })).toThrow(/http or https/);
    expect(() => createRecordingProxy({ upstream: "not a url" })).toThrow(/http or https/);
    expect(createRecordingProxy({ upstream: "http://example.test/v1///" }).upstream).toBe("http://example.test/v1");

    const proxy = createRecordingProxy({ upstream: "http://user:upstream-password@127.0.0.1:1" });
    const response = await proxy.fetch(new Request("http://proxy.test/ping"));
    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain("upstream-password");
    expect(proxy.redactedUpstream).toBe("http://127.0.0.1:1");
  });
});
