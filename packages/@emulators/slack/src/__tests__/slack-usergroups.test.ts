import { beforeEach, describe, expect, it } from "vitest";
import { Store } from "@emulators/core";
import { getSlackStore, seedFromConfig, slackPlugin } from "../index.js";
import type { SlackUser } from "../entities.js";
import { createSlackTestApp, slackTestBaseUrl as base, slackTestToken, type SlackTestApp } from "./helpers.js";

type CallOptions = {
  httpMethod?: "GET" | "POST";
  form?: boolean;
  token?: string | null;
};

function addUser(store: Store, userId: string, name: string, overrides: Partial<SlackUser> = {}) {
  getSlackStore(store).users.insert({
    user_id: userId,
    team_id: "T000000001",
    name,
    real_name: name,
    email: `${name}@emulate.dev`,
    is_admin: false,
    is_bot: false,
    deleted: false,
    profile: { display_name: name, real_name: name, email: `${name}@emulate.dev`, image_48: "", image_192: "" },
    ...overrides,
  });
}

async function call(
  app: SlackTestApp["app"],
  method: string,
  body: Record<string, unknown> = {},
  options: CallOptions = {},
) {
  const headers: Record<string, string> = {};
  const token = options.token === undefined ? slackTestToken : options.token;
  if (token) headers.Authorization = `Bearer ${token}`;

  let response: Response;
  if (options.httpMethod === "GET") {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(body)) query.set(key, String(value));
    response = await app.request(`${base}/api/${method}?${query.toString()}`, { method: "GET", headers });
  } else if (options.form) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    const form = new URLSearchParams();
    for (const [key, value] of Object.entries(body)) form.set(key, String(value));
    response = await app.request(`${base}/api/${method}`, { method: "POST", headers, body: form.toString() });
  } else {
    headers["Content-Type"] = "application/json";
    response = await app.request(`${base}/api/${method}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
  }

  expect(response.status).toBe(200);
  return (await response.json()) as any;
}

describe("Slack plugin - usergroups", () => {
  let app: SlackTestApp["app"];
  let store: Store;

  beforeEach(() => {
    ({ app, store } = createSlackTestApp());
    addUser(store, "U000000002", "carol");
    addUser(store, "U000000003", "dave");
    addUser(store, "U000000004", "gone", { deleted: true });
    addUser(store, "U000000005", "botty", { is_bot: true });
    addUser(store, "U000000006", "guest", { is_restricted: true });
    addUser(store, "U000000007", "partner", { is_stranger: true, team_id: "T_PARTNER" });
  });

  async function createGroup(fields: Record<string, unknown> = {}) {
    const body = await call(app, "usergroups.create", { name: "On-call", handle: "oncall", ...fields });
    expect(body.ok).toBe(true);
    return body.usergroup;
  }

  it("creates a group in Slack's shape with an integer user count", async () => {
    const group = await createGroup({
      description: "Pager rotation",
      channels: "C000000001",
      include_count: true,
    });

    expect(group).toMatchObject({
      team_id: "T000000001",
      is_usergroup: true,
      name: "On-call",
      handle: "oncall",
      description: "Pager rotation",
      is_external: false,
      date_delete: 0,
      auto_type: null,
      created_by: "U000000001",
      updated_by: "U000000001",
      deleted_by: null,
      prefs: { channels: ["C000000001"], groups: [] },
      users: [],
      user_count: 0,
    });
    expect(group.id).toMatch(/^S/);

    const listed = await call(app, "usergroups.list", { include_count: true });
    expect(typeof listed.usergroups[0].user_count).toBe("number");
  });

  it("rejects a missing name, duplicate names, bad or taken handles, and bad channels", async () => {
    await createGroup();

    expect((await call(app, "usergroups.create", { handle: "x" })).error).toBe("missing_subteam_name");
    expect((await call(app, "usergroups.create", { name: "ON-CALL" })).error).toBe("name_already_exists");
    expect((await call(app, "usergroups.create", { name: "Bad", handle: "Bad Handle" })).error).toBe("bad_handle");
    for (const [name, handle] of [
      ["Group clash", "oncall"],
      ["User clash", "carol"],
      ["Channel clash", "general"],
    ] as const) {
      expect((await call(app, "usergroups.create", { name, handle })).error).toBe("handle_already_exists");
    }
    expect((await call(app, "usergroups.create", { name: "Channel", channels: "C999" })).error).toBe(
      "invalid_channel_provided",
    );
  });

  it("lists groups with optional users and counts over POST and GET", async () => {
    const group = await createGroup();
    await call(app, "usergroups.users.update", { usergroup: group.id, users: "U000000002,U000000003" });

    const plain = await call(app, "usergroups.list", {});
    expect(plain.usergroups[0].users).toBeUndefined();
    expect(plain.usergroups[0].user_count).toBeUndefined();

    const full = await call(app, "usergroups.list", { include_users: "true", include_count: "1" });
    expect(full.usergroups[0].users).toEqual(["U000000002", "U000000003"]);
    expect(full.usergroups[0].user_count).toBe(2);

    const get = await call(
      app,
      "usergroups.list",
      { include_users: "true", include_count: "true" },
      { httpMethod: "GET" },
    );
    expect(get.usergroups[0].users).toEqual(["U000000002", "U000000003"]);
    expect(get.usergroups[0].user_count).toBe(2);
  });

  it("replaces members from JSON and form bodies and validates them", async () => {
    const group = await createGroup();

    const first = await call(
      app,
      "usergroups.users.update",
      { usergroup: group.id, users: "U000000002,U000000003,U000000002" },
      { form: true },
    );
    expect(first.usergroup.users).toEqual(["U000000002", "U000000003"]);

    const second = await call(app, "usergroups.users.update", { usergroup: group.id, users: ["U000000003"] });
    expect(second.usergroup.users).toEqual(["U000000003"]);

    expect((await call(app, "usergroups.users.list", { usergroup: group.id })).users).toEqual(["U000000003"]);
    expect((await call(app, "usergroups.users.list", { usergroup: group.id }, { httpMethod: "GET" })).users).toEqual([
      "U000000003",
    ]);

    expect((await call(app, "usergroups.users.update", { usergroup: group.id, users: "" })).error).toBe(
      "no_users_provided",
    );
    for (const users of ["U999", "U000000004"]) {
      expect((await call(app, "usergroups.users.update", { usergroup: group.id, users })).error).toBe("invalid_users");
    }
    expect((await call(app, "usergroups.users.update", { usergroup: "S999", users: "U000000002" })).error).toBe(
      "no_such_subteam",
    );
  });

  it("rejects bots, guests, strangers, and inactive members without changing membership", async () => {
    const group = await createGroup();
    await call(app, "usergroups.users.update", { usergroup: group.id, users: "U000000002,U000000003" });

    for (const user of ["U000000005", "U000000006", "U000000007"]) {
      expect(
        (await call(app, "usergroups.users.update", { usergroup: group.id, users: `U000000002,${user}` })).error,
      ).toBe("invalid_user");
      expect((await call(app, "usergroups.users.list", { usergroup: group.id })).users).toEqual([
        "U000000002",
        "U000000003",
      ]);
    }

    expect((await call(app, "usergroups.users.update", { usergroup: group.id, users: "U999" })).error).toBe(
      "invalid_users",
    );
    expect((await call(app, "usergroups.users.update", { usergroup: group.id, users: "U000000004" })).error).toBe(
      "invalid_users",
    );
  });

  it("adds group members to default channels", async () => {
    const group = await createGroup({ channels: "C000000001" });
    await call(app, "usergroups.users.update", { usergroup: group.id, users: "U000000002,U000000003" });

    const general = await call(app, "conversations.members", { channel: "C000000001" });
    expect(general.members).toEqual(expect.arrayContaining(["U000000002", "U000000003"]));

    const platform = await createGroup({ name: "Platform", handle: "platform" });
    await call(app, "usergroups.users.update", { usergroup: platform.id, users: "U000000003" });
    await call(app, "usergroups.update", { usergroup: platform.id, channels: "C000000002" });

    const random = await call(app, "conversations.members", { channel: "C000000002" });
    expect(random.members).toContain("U000000003");

    const channel = getSlackStore(store).channels.findOneBy("channel_id", "C000000001")!;
    expect(channel.num_members).toBe(channel.members.length);
  });

  it("rejects malformed channels instead of clearing defaults", async () => {
    const group = await createGroup({ channels: "C000000001" });

    for (const channels of [false, 123, [123], {}]) {
      expect((await call(app, "usergroups.update", { usergroup: group.id, channels })).error).toBe("invalid_arguments");
    }
    expect((await call(app, "usergroups.list", {})).usergroups[0].prefs.channels).toEqual(["C000000001"]);
    expect((await call(app, "usergroups.create", { name: "Malformed", channels: false })).error).toBe(
      "invalid_arguments",
    );

    const cleared = await call(app, "usergroups.update", { usergroup: group.id, channels: "" });
    expect(cleared.usergroup.prefs.channels).toEqual([]);
  });

  it("does not revalidate an unchanged handle on metadata updates", async () => {
    const group = await createGroup();
    const ss = getSlackStore(store);
    const now = Math.floor(Date.now() / 1000);
    ss.channels.insert({
      channel_id: "C000000099",
      team_id: "T000000001",
      name: "oncall",
      is_channel: true,
      is_private: false,
      is_archived: false,
      topic: { value: "", creator: "U000000001", last_set: now },
      purpose: { value: "", creator: "U000000001", last_set: now },
      members: ["U000000001"],
      creator: "U000000001",
      num_members: 1,
    });

    const body = await call(app, "usergroups.update", { usergroup: group.id, description: "Still fine" });
    expect(body.ok).toBe(true);
    expect(body.usergroup).toMatchObject({ handle: "oncall", description: "Still fine" });
    expect((await call(app, "usergroups.update", { usergroup: group.id, handle: "oncall" })).ok).toBe(true);
    expect((await call(app, "usergroups.update", { usergroup: group.id, handle: "oncall-primary" })).ok).toBe(true);
  });

  it("updates metadata without touching members and keeps its own name and handle valid", async () => {
    const group = await createGroup();
    await call(app, "usergroups.users.update", { usergroup: group.id, users: "U000000002" });
    await createGroup({ name: "Platform", handle: "platform" });

    const body = await call(app, "usergroups.update", {
      usergroup: group.id,
      name: "On-call",
      handle: "oncall-primary",
      description: "Primary pager",
      channels: "C000000002",
    });
    expect(body.usergroup).toMatchObject({
      name: "On-call",
      handle: "oncall-primary",
      description: "Primary pager",
      prefs: { channels: ["C000000002"], groups: [] },
      users: ["U000000002"],
    });

    expect((await call(app, "usergroups.update", { usergroup: group.id, name: "platform" })).error).toBe(
      "name_already_exists",
    );
    expect((await call(app, "usergroups.update", { usergroup: group.id, handle: "platform" })).error).toBe(
      "handle_already_exists",
    );
    expect((await call(app, "usergroups.update", { usergroup: "S999", name: "x" })).error).toBe("no_such_subteam");
  });

  it("disables and enables a group and hides it from reads and member writes while disabled", async () => {
    const group = await createGroup();
    await call(app, "usergroups.users.update", { usergroup: group.id, users: "U000000002" });

    const disabled = await call(app, "usergroups.disable", { usergroup: group.id });
    expect(disabled.usergroup.date_delete).toBeGreaterThan(0);
    expect(disabled.usergroup.deleted_by).toBe("U000000001");

    expect((await call(app, "usergroups.list", {})).usergroups).toEqual([]);
    expect((await call(app, "usergroups.list", { include_disabled: true })).usergroups).toHaveLength(1);
    expect((await call(app, "usergroups.users.list", { usergroup: group.id })).error).toBe("no_such_subteam");
    expect((await call(app, "usergroups.users.list", { usergroup: group.id, include_disabled: true })).users).toEqual([
      "U000000002",
    ]);
    expect((await call(app, "usergroups.users.update", { usergroup: group.id, users: "U000000003" })).error).toBe(
      "no_such_subteam",
    );
    expect((await call(app, "usergroups.update", { usergroup: group.id, description: "Hidden" })).error).toBe(
      "no_such_subteam",
    );
    expect((await call(app, "usergroups.disable", { usergroup: group.id })).ok).toBe(true);

    const enabled = await call(app, "usergroups.enable", { usergroup: group.id });
    expect(enabled.usergroup.date_delete).toBe(0);
    expect(enabled.usergroup.deleted_by).toBeNull();
    expect((await call(app, "usergroups.enable", { usergroup: group.id })).ok).toBe(true);
    expect((await call(app, "usergroups.list", {})).usergroups).toHaveLength(1);
  });

  it("requires a token and enforces usergroups scopes in strict mode", async () => {
    expect((await call(app, "usergroups.list", {}, { token: null })).error).toBe("not_authed");

    store.setData("slack.strict_scopes", true);
    const read = await call(app, "usergroups.list", {});
    expect(read).toMatchObject({ ok: false, error: "missing_scope", needed: "usergroups:read" });
    const write = await call(app, "usergroups.create", { name: "Strict" });
    expect(write).toMatchObject({ ok: false, error: "missing_scope", needed: "usergroups:write" });
  });

  it("gives seeded tokens without explicit scopes the usergroups defaults", () => {
    const seedStore = new Store();
    slackPlugin.seed?.(seedStore, base);
    seedFromConfig(seedStore, base, { tokens: [{ token: "xoxp-default", type: "user", user: "admin" }] });

    const token = getSlackStore(seedStore).tokens.findOneBy("token", "xoxp-default");
    expect(token?.scopes).toEqual(expect.arrayContaining(["usergroups:read", "usergroups:write"]));
  });
});

describe("Slack plugin - seedFromConfig usergroups", () => {
  function seededApp() {
    const setup = createSlackTestApp();
    seedFromConfig(setup.store, base, {
      users: [{ name: "designer" }, { name: "reviewer" }],
      channels: [{ name: "design-team" }],
    });
    const ss = getSlackStore(setup.store);
    const channel = ss.channels.findOneBy("name", "design-team")!;
    ss.channels.update(channel.id, { members: ["U000000001"], num_members: 1 });
    seedFromConfig(setup.store, base, {
      usergroups: [
        { name: "Design", handle: "design", users: ["U000000001", "designer"], channels: ["design-team"] },
        { name: "Retired", handle: "retired", disabled: true },
      ],
    });
    return setup;
  }

  it("seeds groups with members and channels resolved by name or ID", async () => {
    const { app: seedApp, store: seedStore } = seededApp();
    const ss = getSlackStore(seedStore);
    const design = ss.usergroups.findOneBy("handle", "design")!;
    const designer = ss.users.findOneBy("name", "designer")!;
    const channel = ss.channels.findOneBy("name", "design-team")!;

    expect(design.users).toEqual(["U000000001", designer.user_id]);
    expect(design.channels).toEqual([channel.channel_id]);
    expect(design.date_delete).toBe(0);
    expect(channel.members).toEqual(expect.arrayContaining(["U000000001", designer.user_id]));
    expect(ss.usergroups.findOneBy("handle", "retired")!.date_delete).toBeGreaterThan(0);

    const listed = await call(seedApp, "usergroups.list", {});
    expect(listed.usergroups.map((group: { handle: string }) => group.handle)).toEqual(["design"]);
    expect((await call(seedApp, "usergroups.list", { include_disabled: true })).usergroups).toHaveLength(2);
  });

  it("fails loudly on unknown users and channels", () => {
    const { store: seedStore } = createSlackTestApp();
    expect(() => seedFromConfig(seedStore, base, { usergroups: [{ name: "Typo", users: ["carlo"] }] })).toThrow(
      /unknown user "carlo"/,
    );

    const second = createSlackTestApp();
    expect(() =>
      seedFromConfig(second.store, base, { usergroups: [{ name: "Typo", channels: ["incident"] }] }),
    ).toThrow(/unknown channel "incident"/);

    const third = createSlackTestApp();
    const ss = getSlackStore(third.store);
    ss.users.update(ss.users.findOneBy("name", "admin")!.id, { deleted: true });
    seedFromConfig(third.store, base, { users: [{ name: "active" }] });
    expect(() => seedFromConfig(third.store, base, { usergroups: [{ name: "Inactive", users: ["admin"] }] })).toThrow(
      /inactive user "admin"/,
    );

    for (const overrides of [
      { is_bot: true },
      { is_restricted: true },
      { is_ultra_restricted: true },
      { is_stranger: true, team_id: "T_PARTNER" },
    ]) {
      const setup = createSlackTestApp();
      addUser(setup.store, "U000000099", "outsider", overrides);
      expect(() =>
        seedFromConfig(setup.store, base, { usergroups: [{ name: "Outsiders", users: ["outsider"] }] }),
      ).toThrow(/ineligible user "outsider"/);
    }
  });

  it("fails loudly on duplicate names and handle collisions", () => {
    const duplicateName = createSlackTestApp();
    expect(() =>
      seedFromConfig(duplicateName.store, base, {
        usergroups: [
          { name: "On-call", handle: "oncall" },
          { name: "ON-CALL", handle: "oncall-primary" },
        ],
      }),
    ).toThrow(/name_already_exists/);

    const duplicateHandle = createSlackTestApp();
    expect(() =>
      seedFromConfig(duplicateHandle.store, base, {
        usergroups: [
          { name: "First", handle: "shared" },
          { name: "Second", handle: "shared" },
        ],
      }),
    ).toThrow(/handle_already_exists/);

    for (const handle of ["admin", "general", "Bad Handle"]) {
      const setup = createSlackTestApp();
      expect(() => seedFromConfig(setup.store, base, { usergroups: [{ name: `Group ${handle}`, handle }] })).toThrow(
        /invalid/,
      );
    }
  });

  it("rejects private channels and direct messages as default channels", async () => {
    const { app, store } = createSlackTestApp();
    const ss = getSlackStore(store);
    const now = Math.floor(Date.now() / 1000);
    const privateChannel = ss.channels.insert({
      channel_id: "C000000901",
      team_id: "T000000001",
      name: "secret-ops",
      is_channel: true,
      is_private: true,
      is_archived: false,
      topic: { value: "", creator: "U000000002", last_set: now },
      purpose: { value: "", creator: "U000000002", last_set: now },
      members: ["U000000002"],
      creator: "U000000002",
      num_members: 1,
    });
    const dmChannel = ss.channels.insert({
      channel_id: "D000000902",
      team_id: "T000000001",
      name: "dm-other",
      is_channel: false,
      is_private: true,
      is_im: true,
      is_archived: false,
      topic: { value: "", creator: "U000000002", last_set: now },
      purpose: { value: "", creator: "U000000002", last_set: now },
      members: ["U000000002", "U000000003"],
      creator: "U000000002",
      num_members: 2,
    });

    expect(
      await call(app, "usergroups.create", { name: "Private Default", channels: privateChannel.channel_id }),
    ).toMatchObject({ ok: false, error: "invalid_channel_provided" });
    expect(await call(app, "usergroups.create", { name: "DM Default", channels: dmChannel.channel_id })).toMatchObject({
      ok: false,
      error: "invalid_channel_provided",
    });

    const created = await call(app, "usergroups.create", { name: "Public Only", handle: "public-only" });
    expect(created.ok).toBe(true);
    expect(
      await call(app, "usergroups.update", { usergroup: created.usergroup.id, channels: privateChannel.channel_id }),
    ).toMatchObject({ ok: false, error: "invalid_channel_provided" });
    expect(
      await call(app, "usergroups.update", { usergroup: created.usergroup.id, channels: dmChannel.channel_id }),
    ).toMatchObject({ ok: false, error: "invalid_channel_provided" });

    expect(ss.channels.findOneBy("channel_id", privateChannel.channel_id)!.members).toEqual(["U000000002"]);
    expect(ss.channels.findOneBy("channel_id", dmChannel.channel_id)!.members).toEqual(["U000000002", "U000000003"]);
  });

  it("does not re-add existing group members who previously left a default channel", async () => {
    const { app, store } = createSlackTestApp();
    addUser(store, "U000000002", "alice");
    addUser(store, "U000000003", "bob");
    const ss = getSlackStore(store);
    const general = ss.channels.findOneBy("name", "general")!;

    const created = await call(app, "usergroups.create", {
      name: "Oncall",
      handle: "oncall-leave",
      channels: general.channel_id,
    });
    expect(created.ok).toBe(true);

    expect(
      (await call(app, "usergroups.users.update", { usergroup: created.usergroup.id, users: "U000000002" })).ok,
    ).toBe(true);
    expect(ss.channels.findOneBy("channel_id", general.channel_id)!.members).toContain("U000000002");

    const withoutAlice = ss.channels
      .findOneBy("channel_id", general.channel_id)!
      .members.filter((id) => id !== "U000000002");
    ss.channels.update(general.id, { members: withoutAlice, num_members: withoutAlice.length });

    expect(
      (
        await call(app, "usergroups.users.update", {
          usergroup: created.usergroup.id,
          users: "U000000002,U000000003",
        })
      ).ok,
    ).toBe(true);
    expect(
      (await call(app, "usergroups.update", { usergroup: created.usergroup.id, channels: general.channel_id })).ok,
    ).toBe(true);

    const members = ss.channels.findOneBy("channel_id", general.channel_id)!.members;
    expect(members).toContain("U000000003");
    expect(members).not.toContain("U000000002");
  });
});
