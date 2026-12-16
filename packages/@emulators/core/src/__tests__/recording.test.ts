import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { gunzipSync, gzipSync } from "node:zlib";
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

/** A promise paired with its resolver, for gating an in-flight request. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = () => done();
  });
  return { promise, resolve };
}

/** Resolves after `ms` milliseconds. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

  it("drops stale encoding headers when a wrapped native fetch decodes gzip", async () => {
    const payload = { message: "wrapped ".repeat(100), ok: true };
    const url = await upstream((_request, response) => {
      const body = gzipSync(Buffer.from(JSON.stringify(payload)));
      response.writeHead(200, {
        "content-type": "application/json",
        "content-encoding": "gzip",
        "content-length": String(body.byteLength),
      });
      response.end(body);
    });

    const proxy = createRecordingProxy({
      upstream: url,
      fetch: (input, init) => globalThis.fetch(input, init),
    });
    const response = await proxy.fetch(new Request("http://proxy.test/wrapped-gzip"));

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

  it("preserves content-encoding when a supplied fetch returns compressed bytes", async () => {
    const payload = { ok: true };
    const compressed = gzipSync(Buffer.from(JSON.stringify(payload)));
    const proxy = createRecordingProxy({
      upstream: "http://upstream.test",
      fetch: async () =>
        new Response(new Uint8Array(compressed), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "content-encoding": "gzip",
            "content-length": String(compressed.byteLength),
          },
        }),
    });

    const response = await proxy.fetch(new Request("http://proxy.test/compressed"));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-encoding")).toBe("gzip");
    expect(response.headers.get("content-length")).toBe(String(compressed.byteLength));
    const received = Buffer.from(await response.arrayBuffer());
    expect(received.equals(compressed)).toBe(true);
    expect(JSON.parse(gunzipSync(received).toString())).toEqual(payload);

    await proxy.flush();
    const [exchange] = proxy.recordings();
    expect(exchange.responseBody).toBeUndefined();
    expect(exchange.responseHeaders["content-encoding"]).toBe("gzip");
    expect(exchange.truncated).toBe(false);
  });

  it("returns 502 when upstream headers arrive after the timeout", async () => {
    const url = await upstream(() => {});
    const proxy = createRecordingProxy({ upstream: url, timeoutMs: 80 });

    const response = await proxy.fetch(new Request("http://proxy.test/stalled"));

    expect(response.status).toBe(502);
    expect(await response.text()).toBe("Upstream request failed");
    await proxy.flush();
    expect(proxy.recordings()).toEqual([]);
  });

  it("streams response bodies past the header timeout", async () => {
    const parts = ['{"slow":"', 'body"}'];
    const body = parts.join("");
    const url = await upstream(async (_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.flushHeaders();
      response.write(parts[0]);
      await delay(200);
      if (response.destroyed) return;
      response.write(parts[1]);
      await delay(200);
      if (!response.destroyed) response.end();
    });
    const proxy = createRecordingProxy({ upstream: url, timeoutMs: 300 });

    const response = await proxy.fetch(new Request("http://proxy.test/slow"));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(body);

    await proxy.flush();
    const [exchange] = proxy.recordings();
    expect(exchange.responseBody).toEqual({ slow: "body" });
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
    expect(head.headers.get("content-length")).toBe("5");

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
    const body = JSON.stringify({ items: Array.from({ length: 2000 }, (_, index) => `item-${index}`) });
    const url = await upstream((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(body);
    });
    const proxy = createRecordingProxy({ upstream: url });

    const response = await proxy.fetch(new Request("http://proxy.test/large"));
    expect(await response.text()).toBe(body);

    await proxy.flush();
    const [exchange] = proxy.recordings();
    expect(exchange.truncated).toBe(true);
    expect(exchange.responseBody).toBeUndefined();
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
    const proxy = createRecordingProxy({ upstream: url });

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

  it("returns upstream redirects verbatim without following them", async () => {
    let upstreamUrl = "";
    let followed = 0;
    const url = await upstream((request, response) => {
      if (request.url === "/start") {
        response.writeHead(302, {
          location: `${upstreamUrl}/next?X-Amz-Signature=redirect-signature&state=ok`,
        });
        response.end();
        return;
      }
      followed++;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true }));
    });
    upstreamUrl = url;
    const proxy = createRecordingProxy({ upstream: url });

    const response = await proxy.fetch(new Request("http://proxy.test/start"));
    expect(response.status).toBe(302);
    expect(await response.text()).toBe("");
    expect(response.headers.get("location")).toBe(`${url}/next?X-Amz-Signature=redirect-signature&state=ok`);

    await proxy.flush();
    expect(followed).toBe(0);
    const [exchange] = proxy.recordings();
    expect(exchange.responseStatus).toBe(302);
    expect(exchange.responseHeaders.location).toContain("/next?X-Amz-Signature=%5Bredacted%5D&state=ok");
    expect(JSON.stringify(exchange)).not.toContain("redirect-signature");
  });

  it("forwards XML and HTML bodies untouched while omitting them from recordings", async () => {
    const xml = [
      "<AssumeRoleResponse><Credentials>",
      "<SecretAccessKey>aws-secret-key</SecretAccessKey>",
      "<SessionToken>aws-session-token</SessionToken>",
      "</Credentials></AssumeRoleResponse>",
    ].join("");
    const html = '<form method="post"><input type="hidden" name="_token" value="html-form-token"></form>';
    const url = await upstream((request, response) => {
      if (request.url === "/sts") {
        response.writeHead(200, { "content-type": "application/xml" });
        response.end(xml);
        return;
      }
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(html);
    });
    const proxy = createRecordingProxy({ upstream: url });

    for (const [path, body] of [
      ["/sts", xml],
      ["/login", html],
    ] as const)
      expect(await (await proxy.fetch(new Request(`http://proxy.test${path}`))).text()).toBe(body);

    await proxy.flush();
    const recorded = proxy.recordings();
    expect(recorded.map((exchange) => exchange.responseBody)).toEqual([undefined, undefined]);
    const serialized = JSON.stringify(recorded);
    for (const secret of ["aws-secret-key", "aws-session-token", "html-form-token"])
      expect(serialized).not.toContain(secret);
  });

  it("redacts signature and credential values in paths and URL headers", async () => {
    const url = await upstream((_request, response) => {
      response.writeHead(200, {
        "content-type": "application/json",
        link: '<https://cdn.test/object?X-Amz-Signature=link-signature&size=1>; rel="next"',
        location: "https://elsewhere.test/callback?X-Amz-Security-Token=header-session-token",
      });
      response.end(JSON.stringify({ ok: true }));
    });
    const proxy = createRecordingProxy({ upstream: url });

    const response = await proxy.fetch(
      new Request(
        "http://proxy.test/signed?X-Amz-Signature=query-signature&X-Amz-Security-Token=query-session-token" +
          "&X-Amz-Credential=query-credential&X-Amz-Date=20260101T000000Z&keep=1",
        {
          headers: {
            "x-amz-security-token": "header-security-token",
            referer: "https://app.test/page?X-Amz-Signature=referer-signature",
          },
        },
      ),
    );
    expect(await response.json()).toEqual({ ok: true });

    await proxy.flush();
    const [exchange] = proxy.recordings();
    expect(exchange.path).toContain("X-Amz-Signature=%5Bredacted%5D");
    expect(exchange.path).toContain("X-Amz-Security-Token=%5Bredacted%5D");
    expect(exchange.path).toContain("X-Amz-Credential=%5Bredacted%5D");
    expect(exchange.path).toContain("X-Amz-Date=20260101T000000Z");
    expect(exchange.path).toContain("keep=1");
    expect(exchange.requestHeaders["x-amz-security-token"]).toBe("[redacted]");
    expect(exchange.requestHeaders.referer).toContain("app.test");
    expect(exchange.responseHeaders.link).toContain('rel="next"');
    expect(exchange.responseHeaders.link).toContain("X-Amz-Signature=%5Bredacted%5D");
    expect(exchange.responseHeaders.location).toContain("elsewhere.test");
    const recorded = JSON.stringify(exchange);
    for (const secret of [
      "query-signature",
      "query-session-token",
      "query-credential",
      "header-security-token",
      "referer-signature",
      "link-signature",
      "header-session-token",
    ])
      expect(recorded).not.toContain(secret);
  });

  it("strips proxy authorization and connection-listed headers before forwarding", async () => {
    let received: IncomingHttpHeaders = {};
    const url = await upstream((request, response) => {
      received = request.headers;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true }));
    });
    const proxy = createRecordingProxy({ upstream: url });

    const response = await proxy.fetch(
      new Request("http://proxy.test/headers", {
        headers: {
          "proxy-authorization": "Basic proxy-secret",
          connection: "x-drop-me, x-also-drop",
          "x-drop-me": "drop",
          "x-also-drop": "drop-too",
          "x-keep": "keep",
        },
      }),
    );
    expect(await response.json()).toEqual({ ok: true });
    expect(received["proxy-authorization"]).toBeUndefined();
    expect(received["x-drop-me"]).toBeUndefined();
    expect(received["x-also-drop"]).toBeUndefined();
    expect(received["x-keep"]).toBe("keep");

    await proxy.flush();
    expect(proxy.recordings()[0]?.requestHeaders["proxy-authorization"]).toBe("[redacted]");
  });

  it("scrubs URLs and credentials echoed by upstream failures", async () => {
    const authorization = `Basic ${Buffer.from("client:credential").toString("base64")}`;
    const proxy = createRecordingProxy({
      upstream: "http://127.0.0.1:9",
      fetch: async (input, init) => {
        const target = new URL(String(input));
        throw new Error(
          `request ${target.pathname}${target.search} failed with ${new Headers(init?.headers).get("authorization")} and ${new Headers(init?.headers).get("x-api-key")}`,
        );
      },
    });

    const response = await proxy.fetch(
      new Request("http://proxy.test/data?token=query-secret&X-Amz-Signature=signature-secret", {
        headers: { authorization, "x-api-key": "custom-api-key-secret" },
      }),
    );
    expect(response.status).toBe(502);
    const body = await response.text();
    expect(body).toBe("Upstream request failed");
    for (const secret of [
      "query-secret",
      "signature-secret",
      "custom-api-key-secret",
      authorization,
      authorization.slice("Basic ".length),
    ])
      expect(body).not.toContain(secret);
  });

  it("redacts relative URL headers, OAuth redirect codes, and presigned URLs in JSON bodies", async () => {
    const url = await upstream((_request, response) => {
      response.writeHead(302, {
        "content-type": "application/json",
        location: "/callback?access_token=rel-access&code=oauth-auth-code&state=ok",
        link: '</object?X-Amz-Signature=rel-sig&page=2>; rel="next"',
      });
      response.end(
        JSON.stringify({
          code: "REDIRECT_NOTICE",
          downloadUrl: "HTTPS://cdn.example.test/file.zip?X-Amz-Signature=body-sig&keep=1",
        }),
      );
    });
    const proxy = createRecordingProxy({ upstream: url });

    const response = await proxy.fetch(new Request("http://proxy.test/oauth/start?code=query-oauth-code"));
    expect(response.status).toBe(302);
    await response.text();
    await proxy.flush();

    const [exchange] = proxy.recordings();
    expect(exchange.path).toContain("code=%5Bredacted%5D");
    expect(exchange.responseHeaders.location).toBe(
      "/callback?access_token=%5Bredacted%5D&code=%5Bredacted%5D&state=ok",
    );
    expect(exchange.responseHeaders.link).toBe('</object?X-Amz-Signature=%5Bredacted%5D&page=2>; rel="next"');
    expect(exchange.responseBody).toEqual({
      code: "REDIRECT_NOTICE",
      downloadUrl: "https://cdn.example.test/file.zip?X-Amz-Signature=%5Bredacted%5D&keep=1",
    });
    const serialized = JSON.stringify(exchange);
    for (const secret of ["rel-access", "oauth-auth-code", "rel-sig", "body-sig", "query-oauth-code"]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("redacts root-relative URLs in JSON response bodies", async () => {
    const payload = {
      callback: "/callback?access_token=body-access-token&code=body-auth-code&state=ok",
      download: "/download?X-Amz-Signature=body-signature&keep=1",
      notice: "/done#access_token=body-fragment-token",
      profile: "/v1/users",
    };
    const url = await upstream((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(payload));
    });
    const proxy = createRecordingProxy({ upstream: url });

    const response = await proxy.fetch(new Request("http://proxy.test/body"));
    expect(await response.json()).toEqual(payload);

    await proxy.flush();
    const [exchange] = proxy.recordings();
    expect(exchange.responseBody).toEqual({
      callback: "/callback?access_token=%5Bredacted%5D&code=%5Bredacted%5D&state=ok",
      download: "/download?X-Amz-Signature=%5Bredacted%5D&keep=1",
      notice: "/done#access_token=%5Bredacted%5D",
      profile: "/v1/users",
    });
    const serialized = JSON.stringify(exchange);
    for (const secret of ["body-access-token", "body-auth-code", "body-signature", "body-fragment-token"]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("waits for in-flight upstream requests when flushed", async () => {
    const started = deferred();
    const gate = deferred();
    const proxy = createRecordingProxy({
      upstream: "http://127.0.0.1:9",
      fetch: async () => {
        started.resolve();
        await gate.promise;
        return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } });
      },
    });

    const response = proxy.fetch(new Request("http://proxy.test/slow"));
    await started.promise;
    let flushed = false;
    const flushing = proxy.flush().then(() => {
      flushed = true;
    });
    await new Promise<void>((resolve) => setTimeout(() => resolve(), 20));
    expect(flushed).toBe(false);

    gate.resolve();
    await flushing;
    expect(flushed).toBe(true);
    expect((await response).status).toBe(200);
    expect(proxy.recordings()[0]?.responseBody).toEqual({ ok: true });
  });

  it("rejects invalid and credentialed upstreams and reports failures cleanly", async () => {
    expect(() => createRecordingProxy({ upstream: "ftp://example.test" })).toThrow(/http or https/);
    expect(() => createRecordingProxy({ upstream: "not a url" })).toThrow(/http or https/);
    expect(() => createRecordingProxy({ upstream: "http://user:upstream-password@127.0.0.1:1" })).toThrow(
      /embedded credentials/,
    );
    expect(createRecordingProxy({ upstream: "http://example.test/v1///" }).upstream).toBe("http://example.test/v1");

    const proxy = createRecordingProxy({ upstream: "http://127.0.0.1:1" });
    const response = await proxy.fetch(new Request("http://proxy.test/ping"));
    expect(response.status).toBe(502);
    expect(await response.text()).toBe("Upstream request failed");
    expect(proxy.redactedUpstream).toBe("http://127.0.0.1:1");
  });
});
