import { describe, expect, it, vi } from "vitest";
import { createServer } from "../server.js";
import { requireAppAuth, requireAuth } from "../middleware/auth.js";
import { ApiError } from "../middleware/error-handler.js";
import type { ServicePlugin } from "../plugin.js";

const docsUrl = "https://emulate.dev/test";

function testPlugin(overrides: Partial<ServicePlugin> = {}): ServicePlugin {
  return {
    name: "test",
    register(app) {
      app.get("/ping", (c) => c.json({ ok: true }));
    },
    ...overrides,
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : "Internal Server Error";
}

describe("createServer error formatting", () => {
  it("renders a thrown error with its status through formatError", async () => {
    const server = createServer(
      testPlugin({
        register(app) {
          app.get("/teapot", () => {
            throw Object.assign(new Error("short and stout"), { status: 418 });
          });
        },
        formatError: (error, c, status) => c.json({ error: messageOf(error), status }, status),
      }),
      { docsUrl },
    );

    const response = await server.app.request("/teapot");

    expect(response.status).toBe(418);
    expect(await response.json()).toEqual({ error: "short and stout", status: 418 });
  });

  it("renders errors through an async formatError", async () => {
    const server = createServer(
      testPlugin({
        register(app) {
          app.get("/teapot", () => {
            throw Object.assign(new Error("short and stout"), { status: 418 });
          });
        },
        formatError: async (error, c, status) => c.json({ error: messageOf(error), status }, status),
      }),
      { docsUrl },
    );

    const response = await server.app.request("/teapot");

    expect(response.status).toBe(418);
    expect(await response.json()).toEqual({ error: "short and stout", status: 418 });
  });

  it("falls back to the default body with the original status when formatError throws or rejects", async () => {
    for (const formatError of [
      () => {
        throw new Error("formatter broke");
      },
      async () => {
        throw new Error("formatter broke");
      },
    ]) {
      const server = createServer(testPlugin({ formatError }), {
        docsUrl,
      });

      const response = await server.app.request("/missing");

      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ message: "Not Found", documentation_url: docsUrl });
    }
  });

  it("falls back to the default body when formatError returns something that is not a Response", async () => {
    for (const result of [undefined, null, {}, "x"]) {
      const server = createServer(testPlugin({ formatError: (() => result) as never }), { docsUrl });

      const response = await server.app.request("/missing");

      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ message: "Not Found", documentation_url: docsUrl });
    }
  });

  it("renders unmatched routes through formatError", async () => {
    const server = createServer(
      testPlugin({
        formatError: (error, c, status) => c.json({ error: messageOf(error), status }, status),
      }),
      { docsUrl },
    );

    const response = await server.app.request("/missing");

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Not Found", status: 404 });
  });

  it("renders auth rejections through formatError", async () => {
    const server = createServer(
      testPlugin({
        register(app) {
          app.get("/protected", requireAuth(), (c) => c.json({ user: c.get("authUser") }));
          app.get("/app", requireAppAuth(), (c) => c.json({ app: c.get("authApp") }));
        },
        formatError: (error, c, status) => c.json({ error: messageOf(error), status }, status),
      }),
      { docsUrl },
    );

    const protectedResponse = await server.app.request("/protected");
    expect(protectedResponse.status).toBe(401);
    expect(await protectedResponse.json()).toEqual({ error: "Requires authentication", status: 401 });

    const appResponse = await server.app.request("/app");
    expect(appResponse.status).toBe(401);
    expect(await appResponse.json()).toEqual({ error: "A JSON web token could not be decoded", status: 401 });
  });

  it("renders the rate limit failure through formatError and keeps the headers", async () => {
    const server = createServer(
      testPlugin({
        formatError: (error, c, status) => c.json({ error: messageOf(error), status }, status),
      }),
      { docsUrl },
    );

    let response: Response | undefined;
    for (let i = 0; i < 5000; i++) {
      response = await server.app.request("/ping");
    }

    expect(response?.status).toBe(403);
    expect(await response!.json()).toEqual({ error: "API rate limit exceeded", status: 403 });
    expect(response!.headers.get("X-RateLimit-Limit")).toBe("5000");
    expect(response!.headers.get("X-RateLimit-Remaining")).toBe("0");
    expect(response!.headers.get("X-RateLimit-Reset")).not.toBeNull();
  });

  it("keeps the GitHub shaped bodies when formatError is absent", async () => {
    const server = createServer(
      testPlugin({
        register(app) {
          app.get("/ping", (c) => c.json({ ok: true }));
          app.get("/protected", requireAuth(), (c) => c.json({ user: c.get("authUser") }));
          app.get("/app", requireAppAuth(), (c) => c.json({ app: c.get("authApp") }));
        },
      }),
      { docsUrl },
    );

    const missing = await server.app.request("/missing");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ message: "Not Found", documentation_url: docsUrl });

    const protectedResponse = await server.app.request("/protected");
    expect(protectedResponse.status).toBe(401);
    expect(await protectedResponse.json()).toEqual({
      message: "Requires authentication",
      documentation_url: docsUrl,
    });

    const appResponse = await server.app.request("/app");
    expect(appResponse.status).toBe(401);
    expect(await appResponse.json()).toEqual({
      message: "A JSON web token could not be decoded",
      documentation_url: docsUrl,
    });

    let limited: Response | undefined;
    for (let i = 0; i < 5000; i++) {
      limited = await server.app.request("/ping");
    }
    expect(limited?.status).toBe(403);
    expect(await limited!.json()).toEqual({ message: "API rate limit exceeded", documentation_url: docsUrl });
  });

  it("skips the rate limiter when rateLimit is false", async () => {
    const server = createServer(testPlugin({ rateLimit: false }), { docsUrl });

    const first = await server.app.request("/ping");
    expect(first.status).toBe(200);
    expect(first.headers.has("X-RateLimit-Limit")).toBe(false);

    let last: Response | undefined;
    for (let i = 0; i < 5001; i++) {
      last = await server.app.request("/ping");
    }
    expect(last?.status).toBe(200);
    expect(last!.headers.has("X-RateLimit-Limit")).toBe(false);
  });
});

describe("createServer request logging", () => {
  it("logs a normal 2xx response", async () => {
    const server = createServer(testPlugin(), { docsUrl });

    const response = await server.app.request("/ping");

    expect(response.status).toBe(200);
    expect(server.requestLog).toHaveLength(1);
    expect(server.requestLog[0]).toMatchObject({
      method: "GET",
      path: "/ping",
      status: 200,
    });
  });

  it("logs a non-200 success status such as 201", async () => {
    const server = createServer(
      testPlugin({
        register(app) {
          app.post("/items", (c) => c.json({ id: 1 }, 201));
        },
      }),
      { docsUrl },
    );

    const response = await server.app.request("/items", { method: "POST" });

    expect(response.status).toBe(201);
    expect(server.requestLog).toHaveLength(1);
    expect(server.requestLog[0]).toMatchObject({
      method: "POST",
      path: "/items",
      status: 201,
    });
  });

  it("logs a thrown ApiError with its status and preserves headers and body", async () => {
    const server = createServer(
      testPlugin({
        register(app) {
          app.post("/invalid", () => {
            throw new ApiError(422, "Validation Failed");
          });
          app.get("/protected", requireAuth(), (c) => c.json({ user: c.get("authUser") }));
        },
      }),
      { docsUrl },
    );

    const invalid = await server.app.request("/invalid", { method: "POST" });
    expect(invalid.status).toBe(422);
    expect(await invalid.json()).toEqual({ message: "Validation Failed", documentation_url: docsUrl });
    expect(invalid.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(invalid.headers.get("X-RateLimit-Limit")).toBe("5000");

    const unauth = await server.app.request("/protected");
    expect(unauth.status).toBe(401);
    expect(await unauth.json()).toEqual({ message: "Requires authentication", documentation_url: docsUrl });
    expect(unauth.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(unauth.headers.get("X-RateLimit-Limit")).toBe("5000");

    expect(server.requestLog).toHaveLength(2);
    expect(server.requestLog[0]).toMatchObject({ method: "POST", path: "/invalid", status: 422 });
    expect(server.requestLog[1]).toMatchObject({ method: "GET", path: "/protected", status: 401 });
  });

  it("logs a thrown plain Error as 500 and preserves headers and body", async () => {
    const server = createServer(
      testPlugin({
        register(app) {
          app.get("/boom", () => {
            throw new Error("unexpected failure");
          });
        },
      }),
      { docsUrl },
    );

    const response = await server.app.request("/boom");

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ message: "unexpected failure", documentation_url: docsUrl });
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(response.headers.get("X-RateLimit-Limit")).toBe("5000");
    expect(server.requestLog).toHaveLength(1);
    expect(server.requestLog[0]).toMatchObject({
      method: "GET",
      path: "/boom",
      status: 500,
    });
  });

  it("logs an unmatched route as 404 and preserves headers and body", async () => {
    const server = createServer(testPlugin(), { docsUrl });

    const response = await server.app.request("/missing");

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ message: "Not Found", documentation_url: docsUrl });
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(response.headers.get("X-RateLimit-Limit")).toBe("5000");
    expect(server.requestLog).toHaveLength(1);
    expect(server.requestLog[0]).toMatchObject({
      method: "GET",
      path: "/missing",
      status: 404,
    });
  });

  it("logs the status produced by formatError and calls formatError once per error", async () => {
    const formatError = vi.fn((error: unknown, c: Parameters<NonNullable<ServicePlugin["formatError"]>>[1]) =>
      c.json({ ok: false, error: messageOf(error) }, 200),
    );
    const server = createServer(
      testPlugin({
        register(app) {
          app.get("/teapot", () => {
            throw new ApiError(418, "short and stout");
          });
        },
        formatError,
      }),
      { docsUrl },
    );

    const thrown = await server.app.request("/teapot");
    expect(thrown.status).toBe(200);
    expect(await thrown.json()).toEqual({ ok: false, error: "short and stout" });
    expect(thrown.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(thrown.headers.get("X-RateLimit-Limit")).toBe("5000");
    expect(formatError).toHaveBeenCalledTimes(1);

    const missing = await server.app.request("/missing");
    expect(missing.status).toBe(200);
    expect(await missing.json()).toEqual({ ok: false, error: "Not Found" });
    expect(missing.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(missing.headers.get("X-RateLimit-Limit")).toBe("5000");
    expect(formatError).toHaveBeenCalledTimes(2);

    expect(server.requestLog).toHaveLength(2);
    expect(server.requestLog[0]).toMatchObject({ method: "GET", path: "/teapot", status: 200 });
    expect(server.requestLog[1]).toMatchObject({ method: "GET", path: "/missing", status: 200 });
  });

  it("logs rate limited requests with their rendered status and preserves rate limit headers", async () => {
    const formatError = vi.fn((error: unknown, c: Parameters<NonNullable<ServicePlugin["formatError"]>>[1]) =>
      c.json({ error: messageOf(error) }, 429),
    );
    const server = createServer(testPlugin({ formatError }), { docsUrl });

    let response: Response | undefined;
    for (let i = 0; i < 5000; i++) {
      response = await server.app.request("/ping");
    }

    expect(response?.status).toBe(429);
    expect(await response!.json()).toEqual({ error: "API rate limit exceeded" });
    expect(response!.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(response!.headers.get("X-RateLimit-Limit")).toBe("5000");
    expect(response!.headers.get("X-RateLimit-Remaining")).toBe("0");
    expect(response!.headers.get("X-RateLimit-Reset")).not.toBeNull();
    expect(formatError).toHaveBeenCalledTimes(1);
    expect(server.requestLog.at(-1)).toMatchObject({
      method: "GET",
      path: "/ping",
      status: 429,
    });
  });

  it("records exactly one entry per request across mixed outcomes", async () => {
    const server = createServer(
      testPlugin({
        register(app) {
          app.get("/ping", (c) => c.json({ ok: true }));
          app.post("/items", (c) => c.json({ id: 1 }, 201));
          app.get("/bad", () => {
            throw new ApiError(400, "Bad Request");
          });
          app.get("/boom", () => {
            throw new Error("boom");
          });
        },
      }),
      { docsUrl },
    );

    await server.app.request("/ping");
    await server.app.request("/items", { method: "POST" });
    await server.app.request("/bad");
    await server.app.request("/boom");
    await server.app.request("/missing");

    expect(server.requestLog).toHaveLength(5);
    expect(server.requestLog.map((entry) => [entry.method, entry.path, entry.status])).toEqual([
      ["GET", "/ping", 200],
      ["POST", "/items", 201],
      ["GET", "/bad", 400],
      ["GET", "/boom", 500],
      ["GET", "/missing", 404],
    ]);
  });

  it("does not log requests under /_emulate/", async () => {
    const server = createServer(testPlugin(), { docsUrl });

    const ping = await server.app.request("/ping");
    expect(ping.status).toBe(200);

    const list = await server.app.request("/_emulate/requests");
    expect(list.status).toBe(200);
    expect(await list.json()).toHaveLength(1);

    const favicon = await server.app.request("/_emulate/favicon.ico");
    expect(favicon.status).toBe(200);

    const missingInternal = await server.app.request("/_emulate/missing");
    expect(missingInternal.status).toBe(404);

    expect(server.requestLog).toHaveLength(1);
    expect(server.requestLog[0]).toMatchObject({ method: "GET", path: "/ping", status: 200 });

    const cleared = await server.app.request("/_emulate/requests", { method: "DELETE" });
    expect(cleared.status).toBe(200);
    expect(server.requestLog).toHaveLength(0);
  });
});
