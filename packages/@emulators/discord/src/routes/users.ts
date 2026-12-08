import type { Context } from "@emulators/core";
import type { RouteContext } from "@emulators/core";
import { getDiscordStore } from "../store.js";
import { formatGuild, formatUser, getAuthedUser, requireDiscordAuth } from "../helpers.js";

export function usersRoutes(ctx: RouteContext): void {
  const { app } = ctx;

  app.use("/api/v10/users/*", requireDiscordAuth(ctx));
  app.use("/api/users/*", requireDiscordAuth(ctx));

  const handler = (c: Context) => {
    const user = getAuthedUser(c, ctx) ?? getDiscordStore(ctx.store).users.all()[0];
    if (!user) return c.json({ message: "401: Unauthorized", code: 0 }, 401);
    return c.json(formatUser(user));
  };

  // Guilds the current user belongs to, as Discord serves them to OAuth2
  // tokens with the guilds scope and to bots.
  const guildsHandler = (c: Context) => {
    const ds = getDiscordStore(ctx.store);
    const user = getAuthedUser(c, ctx) ?? ds.users.all()[0];
    if (!user) return c.json({ message: "401: Unauthorized", code: 0 }, 401);
    const memberOf = new Set(ds.members.findBy("user_id", user.user_id).map((m) => m.guild_id));
    const guilds = ds.guilds.all().filter((g) => memberOf.has(g.guild_id) || g.owner_id === user.user_id);
    return c.json(guilds.map(formatGuild));
  };

  app.get("/api/v10/users/@me", handler);
  app.get("/api/users/@me", handler);
  app.get("/api/v10/users/@me/guilds", guildsHandler);
  app.get("/api/users/@me/guilds", guildsHandler);
}
