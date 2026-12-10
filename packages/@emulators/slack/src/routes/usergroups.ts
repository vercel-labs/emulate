import type { Context, RouteContext } from "@emulators/core";
import type { SlackChannel, SlackUser, SlackUsergroup } from "../entities.js";
import { getSlackStore, type SlackStore } from "../store.js";
import { generateSlackId, parseSlackBody, requireSlackScopes, slackError, slackOk } from "../helpers.js";

const HANDLE_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

export type UsergroupValidationError =
  | "missing_subteam_name"
  | "name_already_exists"
  | "bad_handle"
  | "handle_already_exists"
  | "invalid_channel_provided";

export interface UsergroupFields {
  name: string;
  handle: string;
  channels: string[];
  excludeId?: number;
  checkHandle?: boolean;
}

function isPublicUsergroupDefaultChannel(channel: SlackChannel | undefined): channel is SlackChannel {
  return Boolean(channel && channel.is_channel && !channel.is_private && !channel.is_im && !channel.is_mpim);
}

/** Returns the Slack error code for invalid user group fields, or null when they are valid. */
export function validateUsergroupFields(ss: SlackStore, fields: UsergroupFields): UsergroupValidationError | null {
  if (!fields.name.trim()) return "missing_subteam_name";

  const wanted = fields.name.trim().toLowerCase();
  if (ss.usergroups.all().some((group) => group.id !== fields.excludeId && group.name.toLowerCase() === wanted)) {
    return "name_already_exists";
  }

  if (fields.handle && fields.checkHandle !== false) {
    if (!HANDLE_PATTERN.test(fields.handle)) return "bad_handle";
    const taken =
      ss.usergroups.all().some((group) => group.id !== fields.excludeId && group.handle === fields.handle) ||
      ss.users.all().some((user) => !user.deleted && user.name === fields.handle) ||
      ss.channels.findOneBy("name", fields.handle) !== undefined;
    if (taken) return "handle_already_exists";
  }

  if (
    !fields.channels.every((channelId) =>
      isPublicUsergroupDefaultChannel(ss.channels.findOneBy("channel_id", channelId)),
    )
  ) {
    return "invalid_channel_provided";
  }

  return null;
}

/** Reports whether a user group is disabled rather than active. */
export function isUsergroupDisabled(group: SlackUsergroup): boolean {
  return group.date_delete !== 0;
}

/** Finds a user group that callers may see, treating disabled groups as missing unless requested. */
export function findVisibleUsergroup(ss: SlackStore, id: string, includeDisabled: boolean): SlackUsergroup | undefined {
  const group = id ? ss.usergroups.findOneBy("usergroup_id", id) : undefined;
  return group && (includeDisabled || !isUsergroupDisabled(group)) ? group : undefined;
}

/** Reports whether a user may belong to a user group in the workspace. */
export function isEligibleUsergroupMember(user: SlackUser, teamId?: string): boolean {
  if (user.deleted || user.is_bot) return false;
  if (user.is_restricted || user.is_ultra_restricted || user.is_stranger) return false;
  if (teamId && user.team_id !== teamId) return false;
  return true;
}

/** Adds active user group members to the group's public default channels. */
export function syncUsergroupMembersToDefaultChannels(ss: SlackStore, userIds: string[], channelIds: string[]): void {
  const members = new Set(userIds);
  for (const channelId of new Set(channelIds)) {
    const channel = ss.channels.findOneBy("channel_id", channelId);
    if (!isPublicUsergroupDefaultChannel(channel)) continue;
    const next = [...new Set([...channel.members, ...members])];
    if (next.length === channel.members.length) continue;
    ss.channels.update(channel.id, { members: next, num_members: next.length });
  }
}

export function usergroupsRoutes(ctx: RouteContext): void {
  const { app, store } = ctx;
  const ss = () => getSlackStore(store);
  const getAuthUserId = (authUser: { login: string }) =>
    (ss().users.findOneBy("user_id", authUser.login) ?? ss().users.findOneBy("name", authUser.login))?.user_id ??
    authUser.login;

  app.post("/api/usergroups.list", async (c) => {
    const authUser = c.get("authUser");
    if (!authUser) return slackError(c, "not_authed");
    const scopeError = requireSlackScopes(c, store, ["usergroups:read"]);
    if (scopeError) return scopeError;

    const body = await parseSlackBody(c);
    const includeDisabled = booleanField(body.include_disabled);
    const options = { includeCount: booleanField(body.include_count), includeUsers: booleanField(body.include_users) };
    const usergroups = ss()
      .usergroups.all()
      .filter((group) => includeDisabled || !isUsergroupDisabled(group))
      .map((group) => formatUsergroup(group, options));

    return slackOk(c, { usergroups });
  });

  app.post("/api/usergroups.create", async (c) => {
    const authUser = c.get("authUser");
    if (!authUser) return slackError(c, "not_authed");
    const scopeError = requireSlackScopes(c, store, ["usergroups:write"]);
    if (scopeError) return scopeError;

    const body = await parseSlackBody(c);
    const name = stringField(body.name).trim();
    const handle = stringField(body.handle).trim();
    let channels: string[] = [];
    if (Object.prototype.hasOwnProperty.call(body, "channels")) {
      const parsed = parseChannelsField(body.channels);
      if (!parsed) return slackError(c, "invalid_arguments");
      channels = parsed;
    }
    const validationError = validateUsergroupFields(ss(), { name, handle, channels });
    if (validationError) return slackError(c, validationError);

    const now = Math.floor(Date.now() / 1000);
    const authUserId = getAuthUserId(authUser);
    const team = ss().teams.all()[0];
    const group = ss().usergroups.insert({
      usergroup_id: generateSlackId("S"),
      team_id: team?.team_id ?? "T000000001",
      name,
      handle,
      description: stringField(body.description),
      channels,
      users: [],
      date_create: now,
      date_update: now,
      date_delete: 0,
      created_by: authUserId,
      updated_by: authUserId,
      deleted_by: null,
    });

    return usergroupResponse(c, group, body);
  });

  app.post("/api/usergroups.update", async (c) => {
    const authUser = c.get("authUser");
    if (!authUser) return slackError(c, "not_authed");
    const scopeError = requireSlackScopes(c, store, ["usergroups:write"]);
    if (scopeError) return scopeError;

    const body = await parseSlackBody(c);
    const group = findVisibleUsergroup(ss(), stringField(body.usergroup), false);
    if (!group) return slackError(c, "no_such_subteam");

    const name = stringField(body.name).trim();
    const handle = stringField(body.handle).trim();
    const hasChannels = Object.prototype.hasOwnProperty.call(body, "channels");
    let channels = group.channels;
    if (hasChannels) {
      const parsed = parseChannelsField(body.channels);
      if (!parsed) return slackError(c, "invalid_arguments");
      channels = parsed;
    }
    const nextName = name && name !== group.name ? name : group.name;
    const handleChanged = handle !== "" && handle.toLowerCase() !== group.handle.toLowerCase();
    const nextHandle = handleChanged ? handle : group.handle;

    const validationError = validateUsergroupFields(ss(), {
      name: nextName,
      handle: nextHandle,
      channels,
      excludeId: group.id,
      checkHandle: handleChanged,
    });
    if (validationError) return slackError(c, validationError);

    const updates: Partial<SlackUsergroup> = {};
    if (nextName !== group.name) updates.name = nextName;
    if (handleChanged) updates.handle = handle;
    if (Object.prototype.hasOwnProperty.call(body, "description")) {
      updates.description = stringField(body.description);
    }
    if (hasChannels) updates.channels = channels;

    const updated = touch(group, authUser, updates);
    if (hasChannels) {
      const previousChannels = new Set(group.channels);
      const addedChannels = updated.channels.filter((channelId) => !previousChannels.has(channelId));
      syncUsergroupMembersToDefaultChannels(ss(), updated.users, addedChannels);
    }
    return usergroupResponse(c, updated, body);
  });

  app.post("/api/usergroups.disable", async (c) => {
    const authUser = c.get("authUser");
    if (!authUser) return slackError(c, "not_authed");
    const scopeError = requireSlackScopes(c, store, ["usergroups:write"]);
    if (scopeError) return scopeError;

    const body = await parseSlackBody(c);
    const group = findUsergroup(stringField(body.usergroup));
    if (!group) return slackError(c, "no_such_subteam");

    const now = Math.floor(Date.now() / 1000);
    const updated = touch(group, authUser, { date_delete: now, deleted_by: getAuthUserId(authUser) }, now);
    return usergroupResponse(c, updated, body);
  });

  app.post("/api/usergroups.enable", async (c) => {
    const authUser = c.get("authUser");
    if (!authUser) return slackError(c, "not_authed");
    const scopeError = requireSlackScopes(c, store, ["usergroups:write"]);
    if (scopeError) return scopeError;

    const body = await parseSlackBody(c);
    const group = findUsergroup(stringField(body.usergroup));
    if (!group) return slackError(c, "no_such_subteam");

    return usergroupResponse(c, touch(group, authUser, { date_delete: 0, deleted_by: null }), body);
  });

  app.post("/api/usergroups.users.list", async (c) => {
    const authUser = c.get("authUser");
    if (!authUser) return slackError(c, "not_authed");
    const scopeError = requireSlackScopes(c, store, ["usergroups:read"]);
    if (scopeError) return scopeError;

    const body = await parseSlackBody(c);
    const group = findVisibleUsergroup(ss(), stringField(body.usergroup), booleanField(body.include_disabled));
    if (!group) return slackError(c, "no_such_subteam");

    return slackOk(c, { users: [...group.users] });
  });

  app.post("/api/usergroups.users.update", async (c) => {
    const authUser = c.get("authUser");
    if (!authUser) return slackError(c, "not_authed");
    const scopeError = requireSlackScopes(c, store, ["usergroups:write"]);
    if (scopeError) return scopeError;

    const body = await parseSlackBody(c);
    const group = findVisibleUsergroup(ss(), stringField(body.usergroup), false);
    if (!group) return slackError(c, "no_such_subteam");

    const users = listField(body.users);
    if (users.length === 0) return slackError(c, "no_users_provided");
    const resolved: SlackUser[] = [];
    for (const userId of users) {
      const user = ss().users.findOneBy("user_id", userId);
      if (!user || user.deleted) return slackError(c, "invalid_users");
      resolved.push(user);
    }
    const teamId = ss().teams.all()[0]?.team_id ?? "T000000001";
    if (resolved.some((user) => !isEligibleUsergroupMember(user, teamId))) return slackError(c, "invalid_user");

    const previousUsers = new Set(group.users);
    const nextUsers = [...new Set(resolved.map((user) => user.user_id))];
    const updated = touch(group, authUser, { users: nextUsers });
    const addedUsers = nextUsers.filter((userId) => !previousUsers.has(userId));
    syncUsergroupMembersToDefaultChannels(ss(), addedUsers, updated.channels);
    return usergroupResponse(c, updated, body);
  });

  function findUsergroup(id: string): SlackUsergroup | undefined {
    return id ? ss().usergroups.findOneBy("usergroup_id", id) : undefined;
  }

  function usergroupResponse(c: Context, group: SlackUsergroup, body: Record<string, unknown>) {
    return slackOk(c, {
      usergroup: formatUsergroup(group, { includeCount: booleanField(body.include_count), includeUsers: true }),
    });
  }

  function touch(
    group: SlackUsergroup,
    authUser: { login: string },
    updates: Partial<SlackUsergroup>,
    now = Math.floor(Date.now() / 1000),
  ): SlackUsergroup {
    return ss().usergroups.update(group.id, { ...updates, date_update: now, updated_by: getAuthUserId(authUser) })!;
  }
}

function formatUsergroup(
  group: SlackUsergroup,
  { includeCount, includeUsers }: { includeCount: boolean; includeUsers: boolean },
) {
  return {
    id: group.usergroup_id,
    team_id: group.team_id,
    is_usergroup: true,
    name: group.name,
    description: group.description,
    handle: group.handle,
    is_external: false,
    date_create: group.date_create,
    date_update: group.date_update,
    date_delete: group.date_delete,
    auto_type: null,
    created_by: group.created_by,
    updated_by: group.updated_by,
    deleted_by: group.deleted_by,
    prefs: { channels: [...group.channels], groups: [] },
    ...(includeUsers ? { users: [...group.users] } : {}),
    ...(includeCount ? { user_count: group.users.length } : {}),
  };
}

function stringField(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function booleanField(value: unknown): boolean {
  if (value === true || value === 1) return true;
  if (typeof value !== "string") return false;
  const normalized = value.toLowerCase();
  return normalized === "true" || normalized === "1";
}

function listField(value: unknown): string[] {
  const items = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  return [...new Set(items.map((item) => String(item).trim()).filter(Boolean))];
}

function parseChannelsField(value: unknown): string[] | undefined {
  if (typeof value === "string") return listField(value);
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) return listField(value);
  return undefined;
}
