import { describe, expect, it } from "vitest";
import { createAdapterRuntime } from "../adapter-runtime.js";
import type { AuthFallback } from "../middleware/auth.js";
import type { PersistenceAdapter } from "../persistence.js";
import type { ServicePlugin } from "../plugin.js";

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
