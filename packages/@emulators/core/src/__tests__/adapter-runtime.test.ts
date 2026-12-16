import { describe, expect, it, vi } from "vitest";
import { createAdapterRuntime } from "../adapter-runtime.js";
import { defineEmulator } from "../custom.js";
import type { AuthFallback } from "../middleware/auth.js";
import type { PersistenceAdapter } from "../persistence.js";
import type { ServicePlugin } from "../plugin.js";
import { Store, type Entity } from "../store.js";

const plugin: ServicePlugin = {
  name: "who",
  register(app) {
    app.get("/me", (c) => c.json({ user: c.get("authUser") ?? null }));
  },
};

async function whoAmI(fallbackUser?: AuthFallback): Promise<{ status: number; user: { login: string } | null }> {
  const runtime = createAdapterRuntime(
    { services: { who: { emulator: { plugin }, fallbackUser } } },
    (mount, service) => `${mount}/${service}`,
  );
  const response = await runtime.handle(
    new Request("http://localhost:3000/emulate/who/me", { headers: { Authorization: "Bearer anything" } }),
    ["who", "me"],
    "/emulate",
  );
  const body = (await response.json().catch(() => ({}))) as { user?: { login: string } | null };
  return { status: response.status, user: body.user ?? null };
}

describe("adapter runtime fallback user", () => {
  it("maps an unknown bearer token to the configured fallback user", async () => {
    const { status, user } = await whoAmI({ login: "admin", id: 1, scopes: [] });
    expect(status).toBe(200);
    expect(user).toMatchObject({ login: "admin", id: 1 });
  });

  it("gives an unknown bearer token no user when no fallback is configured", async () => {
    expect((await whoAmI()).user).toBeNull();
  });
});

const counterPlugin: ServicePlugin = {
  name: "counter",
  register(app, store) {
    const count = () => store.getData<number>("count") ?? 0;
    app.get("/read", (c) => c.json({ count: count() }));
    app.get("/increment", (c) => {
      store.setData("count", count() + 1);
      return c.json({ count: count() });
    });
  },
};

function memoryPersistence() {
  let stored: string | null = null;
  let failure: Error | null = null;
  let failures = 0;
  let saves = 0;
  return {
    adapter: {
      async load() {
        return stored;
      },
      async save(data: string) {
        if (failure) {
          const error = failure;
          failure = null;
          failures++;
          throw error;
        }
        saves++;
        stored = data;
      },
    } satisfies PersistenceAdapter,
    get stored() {
      return stored;
    },
    get saves() {
      return saves;
    },
    get failures() {
      return failures;
    },
    failNextSave() {
      failure = new Error("save failed");
    },
  };
}

function createCounterRuntime(persistence: PersistenceAdapter) {
  return createAdapterRuntime(
    { services: { counter: { emulator: { plugin: counterPlugin } } }, persistence },
    (mount, service) => `${mount}/${service}`,
  );
}

function counterRequest(runtime: ReturnType<typeof createAdapterRuntime>, path: string) {
  return runtime.handle(new Request(`http://localhost:3000/emulate/counter/${path}`), ["counter", path], "/emulate");
}

describe("adapter runtime persistence", () => {
  it("saves a GET that changes state and restores it on a cold start", async () => {
    const persistence = memoryPersistence();
    const first = createCounterRuntime(persistence.adapter);
    try {
      const response = await counterRequest(first, "increment");
      expect(await response.json()).toEqual({ count: 1 });
    } finally {
      await first.close();
    }
    const second = createCounterRuntime(persistence.adapter);
    try {
      expect(await (await counterRequest(second, "read")).json()).toEqual({ count: 1 });
    } finally {
      await second.close();
    }
  });

  it("does not save read-only requests, including the first read after a cold start", async () => {
    const persistence = memoryPersistence();
    const first = createCounterRuntime(persistence.adapter);
    try {
      await counterRequest(first, "read");
    } finally {
      await first.close();
    }
    const seededSaves = persistence.saves;
    expect(seededSaves).toBe(1);
    const second = createCounterRuntime(persistence.adapter);
    try {
      const savesBeforeRead = persistence.saves;
      await counterRequest(second, "read");
      expect(persistence.saves).toBe(savesBeforeRead);
    } finally {
      await second.close();
    }
    expect(persistence.saves).toBe(seededSaves);
  });

  it("retries a failed save on the next request", async () => {
    const persistence = memoryPersistence();
    const runtime = createCounterRuntime(persistence.adapter);
    try {
      await counterRequest(runtime, "read");
      persistence.failNextSave();
      await counterRequest(runtime, "increment");
      await counterRequest(runtime, "read");
      await runtime.close();
      expect(persistence.failures).toBe(1);
      const snapshot = JSON.parse(persistence.stored!) as { store: { data: Record<string, unknown> } };
      expect(snapshot.store.data["counter:count"]).toBe(1);
    } finally {
      await runtime.close();
    }
  });
});

interface Row extends Entity {
  value: string;
}

const channelsPlugin: ServicePlugin = {
  name: "channels",
  register(app, store, _webhooks, _baseUrl, tokenMap) {
    const rows = store.collection<Row>("rows");
    app.get("/insert", (c) => {
      rows.insert({ value: "added" });
      return c.json({ ok: true });
    });
    app.get("/edit-set", (c) => {
      store.getData<Set<string>>("values")!.add("x");
      return c.json({ ok: true });
    });
    app.get("/add-token", (c) => {
      tokenMap!.set("tok", { login: "agent", id: 1, scopes: [] });
      return c.json({ ok: true });
    });
    app.post("/edit-row", (c) => {
      rows.all()[0]!.value = "edited";
      return c.json({ ok: true });
    });
    app.get("/state", (c) =>
      c.json({
        rows: rows.all().map((row) => row.value),
        values: [...(store.getData<Set<string>>("values") ?? [])],
        tokens: [...(tokenMap?.keys() ?? [])],
      }),
    );
  },
  seed(store) {
    store.setData("values", new Set());
    store.collection<Row>("rows").insert({ value: "before" });
  },
};

function createChannelsRuntime(persistence: PersistenceAdapter) {
  return createAdapterRuntime(
    { services: { channels: { emulator: { plugin: channelsPlugin } } }, persistence },
    (mount, service) => `${mount}/${service}`,
  );
}

function channelsRequest(runtime: ReturnType<typeof createAdapterRuntime>, path: string, method = "GET") {
  return runtime.handle(
    new Request(`http://localhost:3000/emulate/channels/${path}`, { method }),
    ["channels", path],
    "/emulate",
  );
}

describe("adapter runtime change markers", () => {
  it.each([
    ["a collection insert", "insert", { rows: ["before", "added"] }],
    ["an in-place Set edit", "edit-set", { values: ["x"] }],
    ["a token map set", "add-token", { tokens: ["tok"] }],
  ])("saves a GET that changes state through %s", async (_channel, path, expected) => {
    const persistence = memoryPersistence();
    const first = createChannelsRuntime(persistence.adapter);
    try {
      await channelsRequest(first, path);
    } finally {
      await first.close();
    }
    const second = createChannelsRuntime(persistence.adapter);
    try {
      expect(await (await channelsRequest(second, "state")).json()).toMatchObject(expected);
    } finally {
      await second.close();
    }
  });

  it("does not serialize the store for read-only requests", async () => {
    const persistence = memoryPersistence();
    const runtime = createChannelsRuntime(persistence.adapter);
    const spy = vi.spyOn(Store.prototype, "snapshot");
    let snapshotCalls = 0;
    try {
      await runtime.handle(new Request("http://localhost:3000/emulate/missing"), ["missing"], "/emulate");
      spy.mockClear();
      for (let i = 0; i < 5; i += 1) await channelsRequest(runtime, "state");
    } finally {
      await runtime.close();
      snapshotCalls = spy.mock.calls.length;
      spy.mockRestore();
    }
    expect(snapshotCalls).toBe(0);
  });

  it("queues no further save for reads that arrive while a save is in flight", async () => {
    const persistence = memoryPersistence();
    let saves = 0;
    let release = () => {};
    const slow: PersistenceAdapter = {
      load: persistence.adapter.load,
      async save(data) {
        saves += 1;
        if (saves === 2) await new Promise<void>((resolve) => (release = resolve));
        await persistence.adapter.save(data);
      },
    };
    const runtime = createChannelsRuntime(slow);
    try {
      await channelsRequest(runtime, "state");
      await channelsRequest(runtime, "insert");
      for (let i = 0; i < 3; i += 1) await channelsRequest(runtime, "state");
      await vi.waitFor(() => expect(saves).toBe(2));
      release();
    } finally {
      await runtime.close();
    }
    expect(saves).toBe(2);
  });

  it("saves a POST whose handler edits a row in place", async () => {
    const persistence = memoryPersistence();
    const first = createChannelsRuntime(persistence.adapter);
    try {
      await channelsRequest(first, "edit-row", "POST");
    } finally {
      await first.close();
    }
    const second = createChannelsRuntime(persistence.adapter);
    try {
      expect(await (await channelsRequest(second, "state")).json()).toMatchObject({ rows: ["edited"] });
    } finally {
      await second.close();
    }
  });

  it("retries a failed save of an in-place row edit on the next read", async () => {
    const persistence = memoryPersistence();
    const first = createChannelsRuntime(persistence.adapter);
    try {
      await channelsRequest(first, "state");
      persistence.failNextSave();
      await channelsRequest(first, "edit-row", "POST");
      await channelsRequest(first, "state");
    } finally {
      await first.close();
    }
    expect(persistence.failures).toBe(1);
    const second = createChannelsRuntime(persistence.adapter);
    try {
      expect(await (await channelsRequest(second, "state")).json()).toMatchObject({ rows: ["edited"] });
    } finally {
      await second.close();
    }
  });
});

describe("adapter runtime plugin lifecycle", () => {
  it("stops and drains a plugin's background work when the runtime closes", async () => {
    const events: string[] = [];
    let deliveryAbort: AbortController | undefined;
    let deliveryDrained: (() => void) | undefined;
    const drained = new Promise<void>((resolve) => {
      deliveryDrained = resolve;
    });
    const backgroundPlugin: ServicePlugin = {
      name: "background",
      register(app) {
        app.post("/send", (c) => {
          const controller = new AbortController();
          deliveryAbort = controller;
          controller.signal.addEventListener("abort", () => {
            events.push("aborted");
            // Settle a tick later, so close() has to wait for the drain instead of returning early.
            setTimeout(() => {
              events.push("drained");
              deliveryDrained?.();
            }, 10);
          });
          return c.json({ queued: true });
        });
      },
      async close() {
        deliveryAbort?.abort();
        await drained;
        events.push("close settled");
      },
    };
    const runtime = createAdapterRuntime(
      { services: { background: { emulator: { plugin: backgroundPlugin } } } },
      (mount, service) => `${mount}/${service}`,
    );

    const send = await runtime.handle(
      new Request("http://localhost:3000/emulate/background/send", { method: "POST" }),
      ["background", "send"],
      "/emulate",
    );
    expect(send.status).toBe(200);
    expect(events).toEqual([]);

    // The Next and Nuxt handler runtimes close through this runtime, not serve(), so this is the
    // only place that stops work a plugin queued outside request handling.
    await runtime.close();
    expect(events).toEqual(["aborted", "drained", "close settled"]);
  });

  it("runs later hooks when one throws synchronously and aggregates the failures", async () => {
    const calls: string[] = [];
    const throwingPlugin: ServicePlugin = {
      name: "throwing",
      register(app, store) {
        app.post("/write", (c) => {
          store.setData("written", true);
          return c.json({ ok: true });
        });
      },
      close() {
        calls.push("throwing");
        throw new Error("synchronous close failure");
      },
    };
    const laterPlugin: ServicePlugin = {
      name: "later",
      register(app) {
        app.get("/ping", (c) => c.json({ ok: true }));
      },
      async close() {
        calls.push("later");
        throw new Error("later close failure");
      },
    };
    const persistence = memoryPersistence();
    const runtime = createAdapterRuntime(
      {
        services: {
          throwing: { emulator: { plugin: throwingPlugin } },
          later: { emulator: { plugin: laterPlugin } },
        },
        persistence: persistence.adapter,
      },
      (mount, service) => `${mount}/${service}`,
    );
    await runtime.handle(
      new Request("http://localhost:3000/emulate/throwing/write", { method: "POST" }),
      ["throwing", "write"],
      "/emulate",
    );

    const error: unknown = await runtime.close().catch((caught: unknown) => caught);
    // The synchronous throw must not skip the later hook or the flush that follows the hooks.
    expect(calls).toEqual(["throwing", "later"]);
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors.map((reason) => (reason as Error).message)).toEqual([
      "synchronous close failure",
      "later close failure",
    ]);
    expect(JSON.parse(persistence.stored!).store.data["throwing:written"]).toBe(true);
  });

  it("saves a drained background write that lands after the request's save", async () => {
    const persistence = memoryPersistence();
    const statusPlugin: ServicePlugin = {
      name: "status",
      register(app, store) {
        app.post("/status", (c) => {
          store.setData("status", "sent");
          return c.json({ ok: true });
        });
        app.get("/state", (c) =>
          c.json({ status: store.getData("status") ?? null, delivery: store.getData("delivery") ?? null }),
        );
      },
      async close(store) {
        // The delivery finishes while the runtime drains, after the request's save was stored.
        await Promise.resolve();
        store.setData("delivery", "queued");
      },
    };
    const createRuntime = () =>
      createAdapterRuntime(
        { services: { status: { emulator: { plugin: statusPlugin } } }, persistence: persistence.adapter },
        (mount, service) => `${mount}/${service}`,
      );

    const first = createRuntime();
    await first.handle(
      new Request("http://localhost:3000/emulate/status/status", { method: "POST" }),
      ["status", "status"],
      "/emulate",
    );
    await vi.waitFor(() => expect(JSON.parse(persistence.stored!).store.data["status:status"]).toBe("sent"));
    await first.close();

    // No request follows the close, so reopening reads only what the shutdown flushed.
    const second = createRuntime();
    try {
      const state = await (
        await second.handle(new Request("http://localhost:3000/emulate/status/state"), ["status", "state"], "/emulate")
      ).json();
      expect(state).toEqual({ status: "sent", delivery: "queued" });
    } finally {
      await second.close();
    }
  });

  it("saves a background write once it settles, before any further request or close", async () => {
    const persistence = memoryPersistence();
    let settle = () => {};
    const backgroundPlugin: ServicePlugin = {
      name: "background",
      register(app, store) {
        app.post("/send", (c) => {
          store.setData("status", "sent");
          settle = () => {
            store.setData("delivery", "recorded");
            store.backgroundWriteSettled();
          };
          return c.json({ ok: true });
        });
      },
    };
    const runtime = createAdapterRuntime(
      { services: { background: { emulator: { plugin: backgroundPlugin } } }, persistence: persistence.adapter },
      (mount, service) => `${mount}/${service}`,
    );
    try {
      await runtime.handle(
        new Request("http://localhost:3000/emulate/background/send", { method: "POST" }),
        ["background", "send"],
        "/emulate",
      );
      await vi.waitFor(() => expect(JSON.parse(persistence.stored!).store.data["background:status"]).toBe("sent"));
      expect(JSON.parse(persistence.stored!).store.data["background:delivery"]).toBeUndefined();

      settle();
      await vi.waitFor(() =>
        expect(JSON.parse(persistence.stored!).store.data["background:delivery"]).toBe("recorded"),
      );
    } finally {
      await runtime.close();
    }
  });

  it("starts plugin cleanup and saves its drained writes even when a request in another service never settles", async () => {
    vi.useFakeTimers();
    try {
      const events: string[] = [];
      const persistence = memoryPersistence();
      const hangingPlugin: ServicePlugin = {
        name: "hanging",
        register(app) {
          app.get("/wait", () => new Promise<Response>(() => {}));
        },
      };
      const drainingPlugin: ServicePlugin = {
        name: "draining",
        register(app) {
          app.get("/ping", (c) => c.json({ ok: true }));
        },
        async close(store) {
          events.push("cleanup started");
          await new Promise<void>((resolve) => setTimeout(resolve, 1000));
          store.setData("delivery", "drained");
          events.push("drained");
        },
      };
      const runtime = createAdapterRuntime(
        {
          services: {
            hanging: { emulator: { plugin: hangingPlugin } },
            draining: { emulator: { plugin: drainingPlugin } },
          },
          persistence: persistence.adapter,
        },
        (mount, service) => `${mount}/${service}`,
      );
      // The hanging request is tracked as active and never settles.
      const hanging = runtime.handle(
        new Request("http://localhost:3000/emulate/hanging/wait"),
        ["hanging", "wait"],
        "/emulate",
      );
      await runtime.handle(
        new Request("http://localhost:3000/emulate/draining/ping"),
        ["draining", "ping"],
        "/emulate",
      );

      const closing = runtime.close();
      const outcome = closing.then(
        () => "resolved",
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(0);
      // Cleanup begins without waiting for the unrelated request to settle.
      expect(events).toEqual(["cleanup started"]);
      await vi.advanceTimersByTimeAsync(1000);
      expect(events).toEqual(["cleanup started", "drained"]);
      // The drained write is saved without waiting for the stuck request.
      expect(JSON.parse(persistence.stored!).store.data["draining:delivery"]).toBe("drained");

      // The stuck request still reaches the deadline instead of letting close() resolve.
      await vi.advanceTimersByTimeAsync(9000);
      const error = await outcome;
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(/10000ms/);
      expect(JSON.parse(persistence.stored!).store.data["draining:delivery"]).toBe("drained");
      void hanging;
    } finally {
      vi.useRealTimers();
    }
  });

  it("saves a settled built-in hook without waiting for an unrelated hanging hook and still flushes post-request writes", async () => {
    vi.useFakeTimers();
    try {
      let releaseHangingHook: (() => void) | undefined;
      let releaseRequest: (() => void) | undefined;
      const persistence = memoryPersistence();
      const hangingHookPlugin: ServicePlugin = {
        name: "hanging-hook",
        register(app) {
          app.get("/ping", (c) => c.json({ ok: true }));
        },
        close() {
          return new Promise<void>((resolve) => {
            releaseHangingHook = resolve;
          });
        },
      };
      const drainingPlugin: ServicePlugin = {
        name: "draining",
        register(app, store) {
          app.get("/after-hooks", async (c) => {
            await new Promise<void>((resolve) => {
              releaseRequest = resolve;
            });
            store.setData("postRequest", "saved");
            return c.json({ ok: true });
          });
        },
        async close(store) {
          await new Promise<void>((resolve) => setTimeout(resolve, 50));
          // Intentionally omit backgroundWriteSettled() so early hook flush is exercised.
          store.setData("hookWrite", "flushed");
        },
      };
      const runtime = createAdapterRuntime(
        {
          services: {
            "hanging-hook": { emulator: { plugin: hangingHookPlugin } },
            draining: { emulator: { plugin: drainingPlugin } },
          },
          persistence: persistence.adapter,
        },
        (mount, service) => `${mount}/${service}`,
      );

      const pendingRequest = runtime.handle(
        new Request("http://localhost:3000/emulate/draining/after-hooks"),
        ["draining", "after-hooks"],
        "/emulate",
      );
      await vi.advanceTimersByTimeAsync(0);

      const closing = runtime.close();
      await vi.advanceTimersByTimeAsync(50);
      // Draining hook settled while the unrelated hook is still hanging; its write must be saved now.
      expect(JSON.parse(persistence.stored!).store.data["draining:hookWrite"]).toBe("flushed");

      releaseRequest?.();
      await pendingRequest;
      releaseHangingHook?.();
      await closing;
      expect(JSON.parse(persistence.stored!).store.data["draining:postRequest"]).toBe("saved");
    } finally {
      vi.useRealTimers();
    }
  });

  it("handles failed shared custom-emulator shutdown save without unhandled rejections and runs final save and webhook cleanup", async () => {
    const unhandled: unknown[] = [];
    const handled: Promise<unknown>[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    const onHandled = (promise: Promise<unknown>) => handled.push(promise);
    process.on("unhandledRejection", onUnhandled);
    process.on("rejectionHandled", onHandled);
    try {
      let releaseActive: (() => void) | undefined;
      let capturedWebhooks: { getSubscriptions(): unknown[] } | undefined;
      const persistence = memoryPersistence();
      const customEmulator = defineEmulator({
        name: "custom",
        state: () => ({ count: 0 }),
        setup({ app, state }) {
          app.post("/bump", (c) => {
            state.count += 1;
            return c.json(state);
          });
        },
      });
      const builtInPlugin: ServicePlugin = {
        name: "worker",
        register(app, _store, webhooks) {
          webhooks.register({ url: "http://localhost:9999/hook", events: ["*"], active: true, owner: "acme" });
          capturedWebhooks = webhooks;
          app.get(
            "/slow",
            () =>
              new Promise<Response>((resolve) => {
                releaseActive = () => resolve(new Response("ok"));
              }),
          );
        },
      };
      const runtime = createAdapterRuntime(
        {
          services: {
            custom: { emulator: customEmulator },
            worker: { emulator: { plugin: builtInPlugin } },
          },
          persistence: persistence.adapter,
        },
        (mount, service) => `${mount}/${service}`,
      );

      await runtime.handle(
        new Request("http://localhost:3000/emulate/custom/bump", { method: "POST" }),
        ["custom", "bump"],
        "/emulate",
      );
      const slowRequest = runtime.handle(
        new Request("http://localhost:3000/emulate/worker/slow"),
        ["worker", "slow"],
        "/emulate",
      );
      await vi.waitFor(() => expect(releaseActive).toBeDefined());
      expect(capturedWebhooks!.getSubscriptions()).toHaveLength(1);

      persistence.failNextSave();
      const closeErrorPromise = runtime.close().catch((caught: unknown) => caught);
      // Let cleanup hooks and early flush settle while the active request is still pending.
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(unhandled).toEqual([]);
      expect(handled).toEqual([]);

      releaseActive!();
      await slowRequest;
      const error = await closeErrorPromise;
      expect(error).toBeInstanceOf(AggregateError);
      expect(unhandled).toEqual([]);
      expect(handled).toEqual([]);
      // Final save retried after the one-shot failure and webhook cleanup still ran.
      expect(JSON.parse(persistence.stored!).custom.custom.state.count).toBe(1);
      expect(capturedWebhooks!.getSubscriptions()).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      process.off("rejectionHandled", onHandled);
    }
  });

  it("clears webhooks and aggregates flush and final-save errors when shutdown persistence keeps failing", async () => {
    const unhandled: unknown[] = [];
    const handled: Promise<unknown>[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    const onHandled = (promise: Promise<unknown>) => handled.push(promise);
    process.on("unhandledRejection", onUnhandled);
    process.on("rejectionHandled", onHandled);
    try {
      let failSaves = false;
      let releaseActive: (() => void) | undefined;
      let capturedWebhooks: { getSubscriptions(): unknown[] } | undefined;
      const customEmulator = defineEmulator({
        name: "custom",
        state: () => ({ count: 0 }),
        setup({ app, state }) {
          app.post("/bump", (c) => {
            state.count += 1;
            return c.json(state);
          });
        },
      });
      const builtInPlugin: ServicePlugin = {
        name: "worker",
        register(app, _store, webhooks) {
          webhooks.register({ url: "http://localhost:9999/hook", events: ["*"], active: true, owner: "acme" });
          capturedWebhooks = webhooks;
          app.get(
            "/slow",
            () =>
              new Promise<Response>((resolve) => {
                releaseActive = () => resolve(new Response("ok"));
              }),
          );
        },
      };
      const runtime = createAdapterRuntime(
        {
          services: {
            custom: { emulator: customEmulator },
            worker: { emulator: { plugin: builtInPlugin } },
          },
          persistence: {
            async load() {
              return null;
            },
            async save() {
              if (failSaves) throw new Error("disk full");
            },
          },
        },
        (mount, service) => `${mount}/${service}`,
      );

      await runtime.handle(
        new Request("http://localhost:3000/emulate/custom/bump", { method: "POST" }),
        ["custom", "bump"],
        "/emulate",
      );
      const slowRequest = runtime.handle(
        new Request("http://localhost:3000/emulate/worker/slow"),
        ["worker", "slow"],
        "/emulate",
      );
      await vi.waitFor(() => expect(releaseActive).toBeDefined());

      failSaves = true;
      const closeErrorPromise = runtime.close().catch((caught: unknown) => caught);
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(unhandled).toEqual([]);
      expect(handled).toEqual([]);

      releaseActive!();
      await slowRequest;
      const error = await closeErrorPromise;
      expect(error).toBeInstanceOf(AggregateError);
      expect((error as AggregateError).errors.length).toBeGreaterThanOrEqual(2);
      expect(unhandled).toEqual([]);
      expect(handled).toEqual([]);
      expect(capturedWebhooks!.getSubscriptions()).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      process.off("rejectionHandled", onHandled);
    }
  });
});
