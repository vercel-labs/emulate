import type { ConsoleService, ConsoleVariable } from "./types";

const headers = { "Content-Type": "application/json", Authorization: "Bot discord_bot_token" };
const GUILD = "100000000000000100";
const CHANNEL = "100000000000000101";

function json(body: unknown): string {
  return JSON.stringify(body, null, 2);
}

const variables: ConsoleVariable[] = [
  {
    name: "message_id",
    label: "Message id",
    hint: "Filled in when you run Send a message. Used to fetch, edit, and delete it.",
  },
  {
    name: "channel_id",
    label: "Channel id",
    hint: "Filled in when you run Create a channel.",
  },
];

/** Discord REST requests for the request console: the bot user, guilds, channels, messages, members, and roles. */
export const discord: ConsoleService = {
  name: "discord",
  label: "Discord",
  description: "Discord REST API v10 for bots and OAuth apps: guilds, channels, messages, members, and roles.",
  variables,
  groups: [
    {
      title: "Users",
      presets: [
        {
          label: "Get the current user",
          description: "Returns the seeded bot user for the default bot token.",
          method: "GET",
          path: "/api/v10/users/@me",
          headers,
        },
        {
          label: "List my guilds",
          description: "Lists the guilds the bot user belongs to.",
          method: "GET",
          path: "/api/v10/users/@me/guilds",
          headers,
        },
      ],
    },
    {
      title: "Guilds and channels",
      presets: [
        {
          label: "Get the seeded guild",
          method: "GET",
          path: `/api/v10/guilds/${GUILD}`,
          headers,
        },
        {
          label: "List guild channels",
          method: "GET",
          path: `/api/v10/guilds/${GUILD}/channels`,
          headers,
        },
        {
          label: "Create a channel",
          description: "Creates a text channel in the seeded guild and captures its id.",
          method: "POST",
          path: `/api/v10/guilds/${GUILD}/channels`,
          headers,
          body: json({ name: "releases", topic: "Release announcements" }),
          captures: { channel_id: "id" },
        },
        {
          label: "Get the created channel",
          method: "GET",
          path: "/api/v10/channels/{{channel_id}}",
          headers,
        },
      ],
    },
    {
      title: "Messages",
      presets: [
        {
          label: "Send a message",
          description: "Posts a message with an embed to #general and captures its id.",
          method: "POST",
          path: `/api/v10/channels/${CHANNEL}/messages`,
          headers,
          body: json({
            content: "Deploy finished",
            embeds: [{ title: "my-app", description: "Production is live." }],
          }),
          captures: { message_id: "id" },
        },
        {
          label: "List messages",
          method: "GET",
          path: `/api/v10/channels/${CHANNEL}/messages`,
          headers,
        },
        {
          label: "Edit the message",
          method: "PATCH",
          path: `/api/v10/channels/${CHANNEL}/messages/{{message_id}}`,
          headers,
          body: json({ content: "Deploy finished (edited)" }),
        },
        {
          label: "Delete the message",
          method: "DELETE",
          path: `/api/v10/channels/${CHANNEL}/messages/{{message_id}}`,
          headers,
        },
      ],
    },
    {
      title: "Members and roles",
      presets: [
        {
          label: "List guild members",
          method: "GET",
          path: `/api/v10/guilds/${GUILD}/members`,
          headers,
        },
        {
          label: "List guild roles",
          method: "GET",
          path: `/api/v10/guilds/${GUILD}/roles`,
          headers,
        },
        {
          label: "Create a role",
          method: "POST",
          path: `/api/v10/guilds/${GUILD}/roles`,
          headers,
          body: json({ name: "moderator", color: 3447003, mentionable: true }),
        },
      ],
    },
  ],
};
