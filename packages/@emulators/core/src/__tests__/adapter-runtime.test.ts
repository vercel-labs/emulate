import { describe, expect, it, vi } from "vitest";
import { createAdapterRuntime } from "../adapter-runtime.js";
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
