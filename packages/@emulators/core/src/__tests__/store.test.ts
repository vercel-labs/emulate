import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Collection, Store, type Entity, type StoreSnapshot } from "../store.js";

interface User extends Entity {
  name: string;
  status?: string;
}

describe("Collection", () => {
  describe("CRUD", () => {
    let col: Collection<User>;

    beforeEach(() => {
      col = new Collection<User>();
    });

    it("insert returns item with auto-id and timestamps; get retrieves by id", () => {
      const item = col.insert({ name: "alice" });
      expect(item.id).toBe(1);
      expect(item.created_at).toBe(item.updated_at);
      expect(new Date(item.created_at).toString()).not.toBe("Invalid Date");

      const got = col.get(1);
      expect(got).toEqual(item);
    });

    it("update merges data and updates updated_at; delete removes item", () => {
      vi.useFakeTimers();
      const base = new Date("2020-01-01T00:00:00.000Z");
      vi.setSystemTime(base);
      const inserted = col.insert({ name: "bob" });
      const createdAt = inserted.created_at;

      vi.setSystemTime(new Date("2020-01-02T00:00:00.000Z"));
      const updated = col.update(1, { name: "robert", status: "active" });
      expect(updated).toBeDefined();
      expect(updated!.name).toBe("robert");
      expect(updated!.status).toBe("active");
      expect(updated!.id).toBe(1);
      expect(updated!.created_at).toBe(createdAt);
      expect(updated!.updated_at).not.toBe(createdAt);

      expect(col.delete(1)).toBe(true);
      expect(col.get(1)).toBeUndefined();
      vi.useRealTimers();
    });
  });

  describe("auto-incrementing IDs", () => {
    it("assigns sequential ids for successive inserts", () => {
      const col = new Collection<User>();
      expect(col.insert({ name: "a" }).id).toBe(1);
      expect(col.insert({ name: "b" }).id).toBe(2);
      expect(col.insert({ name: "c" }).id).toBe(3);
    });

    it("advances the counter when an explicit id is used", () => {
      const col = new Collection<User>();
      expect(col.insert({ id: 100, name: "x" }).id).toBe(100);
      expect(col.insert({ name: "y" }).id).toBe(101);
    });
  });

  describe("index lookups", () => {
    it("findBy uses indexes when indexFields are provided", () => {
      const col = new Collection<User>(["name"]);
      col.insert({ name: "dup", status: "a" });
      col.insert({ name: "dup", status: "b" });
      col.insert({ name: "other" });

      const matches = col.findBy("name", "dup");
      expect(matches).toHaveLength(2);
      expect(matches.map((m) => m.status).sort()).toEqual(["a", "b"]);
    });

    it("findOneBy returns the first match", () => {
      const col = new Collection<User>(["name"]);
      col.insert({ name: "same" });
      col.insert({ name: "same" });

      const one = col.findOneBy("name", "same");
      expect(one).toBeDefined();
      expect(one!.id).toBe(1);
    });
  });

  describe("findBy without index", () => {
    it("falls back to a linear scan for fields not in indexFields", () => {
      const col = new Collection<User>(["status"]);
      col.insert({ name: "first", status: "ok" });
      col.insert({ name: "second", status: "ok" });

      const byName = col.findBy("name", "second");
      expect(byName).toHaveLength(1);
      expect(byName[0]!.name).toBe("second");
    });
  });

  describe("pagination", () => {
    let col: Collection<User>;

    beforeEach(() => {
      col = new Collection<User>();
      for (let i = 1; i <= 35; i++) {
        col.insert({ name: `user-${i}` });
      }
    });

    it("uses default page 1 and per_page 30", () => {
      const r = col.query();
      expect(r.page).toBe(1);
      expect(r.per_page).toBe(30);
      expect(r.items).toHaveLength(30);
      expect(r.total_count).toBe(35);
    });

    it("computes has_next and has_prev across pages", () => {
      const p1 = col.query({ page: 1, per_page: 30 });
      expect(p1.has_prev).toBe(false);
      expect(p1.has_next).toBe(true);

      const p2 = col.query({ page: 2, per_page: 30 });
      expect(p2.has_prev).toBe(true);
      expect(p2.has_next).toBe(false);
      expect(p2.items).toHaveLength(5);
    });

    it("caps per_page at 100", () => {
      const col2 = new Collection<User>();
      for (let i = 0; i < 150; i++) {
        col2.insert({ name: `n-${i}` });
      }
      const r = col2.query({ page: 1, per_page: 200 });
      expect(r.per_page).toBe(100);
      expect(r.items).toHaveLength(100);
    });
  });

  describe("filter and sort", () => {
    it("applies filter, sort, or both in query", () => {
      const col = new Collection<User>();
      col.insert({ name: "a", status: "x" });
      col.insert({ name: "b", status: "y" });
      col.insert({ name: "c", status: "y" });

      const filtered = col.query({
        filter: (u) => u.status === "y",
      });
      expect(filtered.total_count).toBe(2);

      const sorted = col.query({
        sort: (a, b) => b.name.localeCompare(a.name),
      });
      expect(sorted.items[0]!.name).toBe("c");

      const both = col.query({
        filter: (u) => u.name !== "b",
        sort: (a, b) => a.name.localeCompare(b.name),
      });
      expect(both.items.map((u) => u.name)).toEqual(["a", "c"]);
    });
  });

  describe("count", () => {
    it("returns total size without a filter and filtered count with a filter", () => {
      const col = new Collection<User>();
      col.insert({ name: "a" });
      col.insert({ name: "b" });
      col.insert({ name: "c" });

      expect(col.count()).toBe(3);
      expect(col.count((u) => u.id > 1)).toBe(2);
    });
  });

  describe("clear", () => {
    it("resets items, indexes, and the auto-id counter", () => {
      const col = new Collection<User>(["name"]);
      col.insert({ name: "x" });
      col.insert({ id: 50, name: "y" });
      expect(col.findBy("name", "x")).toHaveLength(1);

      col.clear();
      expect(col.all()).toHaveLength(0);
      expect(col.findBy("name", "x")).toHaveLength(0);
      expect(col.insert({ name: "z" }).id).toBe(1);
    });
  });

  describe("trim", () => {
    it("deletes the oldest items beyond the cap and keeps the newest", () => {
      const col = new Collection<User>(["name"]);
      for (let index = 0; index < 6; index += 1) col.insert({ name: `user-${index}` });

      expect(col.trim(4)).toBe(2);
      expect(col.all().map((user) => user.name)).toEqual(["user-2", "user-3", "user-4", "user-5"]);
      expect(col.findBy("name", "user-0")).toHaveLength(0);
      expect(col.findBy("name", "user-5")).toHaveLength(1);
      expect(col.trim(10)).toBe(0);
    });

    it("rejects a negative cap", () => {
      const col = new Collection<User>();
      expect(() => col.trim(-1)).toThrow(RangeError);
    });

    it("counts trims that delete items as writes", () => {
      const store = new Store();
      const col = store.collection<User>("users", ["name"]);
      for (let index = 0; index < 5; index += 1) col.insert({ name: `user-${index}` });
      const before = store.writes;

      expect(col.trim(10)).toBe(0);
      expect(store.writes).toBe(before);
      expect(col.trim(3)).toBe(2);
      expect(store.writes).toBe(before + 1);
    });
  });
});

describe("Store", () => {
  let store: Store;

  beforeEach(() => {
    store = new Store();
  });

  it("collection returns the same Collection for the same name", () => {
    const a = store.collection<User>("users");
    const b = store.collection<User>("users");
    expect(a).toBe(b);
  });

  it("collection returns different collections for different names", () => {
    const users = store.collection<User>("users");
    const posts = store.collection<User>("posts");
    expect(users).not.toBe(posts);
  });

  it("reset clears all collections", () => {
    const u = store.collection<User>("users");
    const p = store.collection<User>("posts");
    u.insert({ name: "u" });
    p.insert({ name: "p" });

    store.reset();
    expect(u.all()).toHaveLength(0);
    expect(p.all()).toHaveLength(0);
  });

  it("getData/setData stores arbitrary values and reset clears them", () => {
    store.setData("session", { token: "abc" });
    expect(store.getData<{ token: string }>("session")).toEqual({ token: "abc" });

    store.reset();
    expect(store.getData("session")).toBeUndefined();
  });
});

describe("Store generation", () => {
  it("starts at zero, increments on reset and restore, and stays out of snapshots", () => {
    const store = new Store();
    expect(store.generation).toBe(0);

    store.reset();
    expect(store.generation).toBe(1);

    const snapshot = store.snapshot();
    store.restore(snapshot);
    expect(store.generation).toBe(2);

    expect(Object.keys(snapshot)).not.toContain("generation");
    expect("generation" in store.snapshot()).toBe(false);
  });

  it("increments even when restore throws after it starts mutating", () => {
    const store = new Store();
    store.collection<User>("users");
    const malformed = {
      collections: { users: { items: undefined, autoId: 1, indexFields: [] } },
      data: {},
    } as unknown as StoreSnapshot;

    expect(() => store.restore(malformed)).toThrow();
    expect(store.generation).toBe(1);
  });
});

describe("Store reset listeners", () => {
  it("runs after reset and restore, including a restore that throws, until removed", () => {
    const store = new Store();
    const users = store.collection<User>("users");
    users.insert({ name: "alice" });
    const seen: Array<{ generation: number; users: number }> = [];
    const remove = store.onReset(() => {
      let count = -1;
      try {
        count = users.all().length;
      } catch {
        // A malformed snapshot can leave the collection unreadable.
      }
      seen.push({ generation: store.generation, users: count });
    });

    store.reset();
    users.insert({ name: "bob" });
    store.restore(store.snapshot());
    const malformed = {
      collections: { users: { items: undefined, autoId: 1, indexFields: [] } },
      data: {},
    } as unknown as StoreSnapshot;
    expect(() => store.restore(malformed)).toThrow();
    // Listeners run once the state is replaced: empty after reset, the restored record after restore.
    expect(seen.slice(0, 2)).toEqual([
      { generation: 1, users: 0 },
      { generation: 2, users: 1 },
    ]);
    expect(seen[2]?.generation).toBe(3);

    remove();
    store.reset();
    expect(seen).toHaveLength(3);
  });
});

describe("Store reset listener errors", () => {
  it("runs every listener when one throws, then rethrows the listener error", () => {
    const store = new Store();
    const calls: string[] = [];
    const boom = new Error("listener failed");
    store.onReset(() => {
      calls.push("first");
      throw boom;
    });
    store.onReset(() => {
      calls.push("second");
    });

    expect(() => store.reset()).toThrow(boom);
    expect(calls).toEqual(["first", "second"]);

    calls.length = 0;
    expect(() => store.restore(store.snapshot())).toThrow(boom);
    expect(calls).toEqual(["first", "second"]);
  });

  it("aggregates errors when several listeners throw", () => {
    const store = new Store();
    store.onReset(() => {
      throw new Error("a");
    });
    store.onReset(() => {
      throw new Error("b");
    });
    let caught: unknown;
    try {
      store.reset();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AggregateError);
    expect((caught as AggregateError).errors.map((e: Error) => e.message)).toEqual(["a", "b"]);
  });

  it("keeps the restore error when a listener also throws", () => {
    const store = new Store();
    store.collection<User>("users");
    let laterRan = false;
    store.onReset(() => {
      throw new Error("listener failed");
    });
    store.onReset(() => {
      laterRan = true;
    });
    const malformed = {
      collections: { users: { items: undefined, autoId: 1, indexFields: [] } },
      data: {},
    } as unknown as StoreSnapshot;

    let caught: unknown;
    try {
      store.restore(malformed);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).not.toBe("listener failed");
    expect(laterRan).toBe(true);
  });
});

describe("Store write counter", () => {
  it("counts collection writes and ignores reads", () => {
    const store = new Store();
    const users = store.collection<User>("users", ["name"]);
    const before = store.writes;
    const inserted = users.insert({ name: "alice" });
    expect(store.writes).toBe(before + 1);

    users.get(inserted.id);
    users.findBy("name", "alice");
    users.findOneBy("name", "alice");
    users.all();
    users.query();
    users.count();
    expect(store.writes).toBe(before + 1);

    users.update(inserted.id, { name: "bob" });
    expect(store.writes).toBe(before + 2);
    expect(users.update(999, { name: "missing" })).toBeUndefined();
    expect(users.delete(999)).toBe(false);
    expect(store.writes).toBe(before + 2);

    users.delete(inserted.id);
    expect(store.writes).toBe(before + 3);
    users.clear();
    expect(store.writes).toBe(before + 4);
  });
});

describe("tracked containers", () => {
  it("counts Map and Set changes as store writes and keeps tracking after restore", () => {
    const store = new Store();
    const map = new Map<string, number>([["a", 1]]);
    const set = new Set<string>(["a"]);
    store.setData("map", map);
    store.setData("set", set);
    const base = store.writes;

    map.set("b", 2);
    map.set("b", 2);
    map.set("b", 3);
    map.delete("missing");
    map.delete("b");
    set.add("b");
    set.add("b");
    set.delete("missing");
    set.delete("b");
    set.clear();
    set.clear();
    map.clear();
    map.clear();
    store.setData("map", map);
    store.setData("set", set);
    expect(store.writes).toBe(base + 7);

    expect(store.getData("map")).toBe(map);
    expect(store.getData("set")).toBe(set);
    expect(map).toBeInstanceOf(Map);
    expect(set).toBeInstanceOf(Set);
    expect(map).toEqual(new Map());
    expect(set).toEqual(new Set());

    const restored = new Store();
    restored.restore(store.snapshot());
    const restoredMap = restored.getData<Map<string, number>>("map")!;
    const restoredSet = restored.getData<Set<string>>("set")!;
    const restoredBase = restored.writes;
    restoredMap.set("c", 4);
    restoredSet.add("c");
    expect(restored.writes).toBe(restoredBase + 2);
    expect(restoredMap).toEqual(new Map([["c", 4]]));
    expect(restoredSet).toEqual(new Set(["c"]));
  });
});

describe("InsertInput", () => {
  it("allows insert without an id field", () => {
    const col = new Collection<User>();
    const item = col.insert({ name: "no-id" });
    expect(item.id).toBe(1);
  });

  it("allows insert with an explicit id", () => {
    const col = new Collection<User>();
    const item = col.insert({ id: 42, name: "explicit" });
    expect(item.id).toBe(42);
  });
});

afterEach(() => {
  vi.useRealTimers();
});
