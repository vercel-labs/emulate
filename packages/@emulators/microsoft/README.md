# @emulators/microsoft

Microsoft Entra ID (Azure AD) v2.0 OAuth 2.0 and OpenID Connect emulation with authorization code flow, PKCE, client credentials, client-bound refresh tokens, RS256 ID tokens, OIDC discovery, Microsoft Graph user, mail folder, message, and delta sync endpoints, Microsoft Graph Teams, and Bot Framework v3, with Teams channels/chats/messages, Graph change notifications, incoming webhooks, activity simulators, and an inspector UI.

Part of [emulate](https://github.com/vercel-labs/emulate): local drop-in replacement services for CI and no-network sandboxes.

## Install

```bash
npm install @emulators/microsoft
```

## Endpoints

- `GET /.well-known/openid-configuration`: OIDC discovery document
- `GET /:tenant/v2.0/.well-known/openid-configuration`: tenant-scoped OIDC discovery
- `GET /v1/.well-known/openidconfiguration` and `GET /botframework/v1/.well-known/openidconfiguration`: Bot Framework OIDC metadata
- `GET /discovery/v2.0/keys` and `GET /v1/.well-known/keys`: JSON Web Key Set (JWKS)
- `GET /oauth2/v2.0/authorize` and `GET /:tenant/oauth2/v2.0/authorize`: authorization endpoint (shows user picker)
- `POST /oauth2/v2.0/token` and `POST /:tenant/oauth2/v2.0/token`: token exchange (authorization code, refresh token, client credentials)
- `GET /oidc/userinfo`: OpenID Connect user info
- `GET /v1.0/me`, `GET /v1.0/users`, `GET /v1.0/users/:id`: Microsoft Graph user profiles
- `GET /v1.0/me/mailFolders`: list mail folders
- `GET /v1.0/me/mailFolders/:folderId`: mail folder by ID or well-known name
- `GET /v1.0/me/mailFolders/:folderId/childFolders`: list child folders
- `POST /v1.0/me/mailFolders`: create a mail folder
- `GET /v1.0/me/mailFolders/:folderId/messages`: list messages in a folder
- `GET /v1.0/me/mailFolders/:folderId/messages/delta`: sync messages with a delta cursor
- `GET /v1.0/me/messages/:messageId`: message with `changeKey` and `@odata.etag`
- `GET /v1.0/me/messages/:messageId/$value`: raw `message/rfc822` message
- `POST /v1.0/me/messages`: create a draft
- `POST /v1.0/me/messages/:messageId/send`: send a draft
- `POST /v1.0/me/sendMail`: send mail
- `PATCH /v1.0/me/messages/:messageId`: update a message
- `DELETE /v1.0/me/messages/:messageId`: move a message to Deleted Items
- `GET/POST /v1.0/teams`, `GET/PATCH /v1.0/teams/:teamId`, `GET /v1.0/me/joinedTeams`, `GET/POST /v1.0/teams/:teamId/channels`, `GET/PATCH/DELETE /v1.0/teams/:teamId/channels/:channelId`: Teams and channels
- `GET/POST /v1.0/teams/:teamId/channels/:channelId/messages`, `GET/PATCH /v1.0/teams/:teamId/channels/:channelId/messages/:messageId`, `GET/POST /v1.0/teams/:teamId/channels/:channelId/messages/:messageId/replies`, `GET/PATCH /v1.0/teams/:teamId/channels/:channelId/messages/:messageId/replies/:replyId`, `POST .../softDelete`: channel messages and thread replies. Message `POST` and `softDelete` are delegated-only; delegated `PATCH` updates content with `204 No Content`, application `PATCH` updates only `policyViolation` with `200 OK`
- `GET/POST /v1.0/chats`, `GET/PATCH /v1.0/chats/:chatId`, `GET /v1.0/me/chats`, `GET/POST /v1.0/chats/:chatId/messages`, `GET/PATCH /v1.0/chats/:chatId/messages/:messageId`: 1:1 and group chats. Chat message `POST` and `softDelete` are delegated-only; `softDelete` is available at `POST /v1.0/chats/:chatId/messages/:messageId/softDelete`, `POST /v1.0/users/:userId/chats/:chatId/messages/:messageId/softDelete`, and `POST /v1.0/me/chats/:chatId/messages/:messageId/softDelete`. Delegated `PATCH` updates content with `204 No Content`, application `PATCH` updates only `policyViolation` with `200 OK`
- `GET/POST /v1.0/subscriptions`, `PATCH/DELETE /v1.0/subscriptions/:id`: Graph change notifications with `validationToken` handshake and the five official `chatMessage` resources (`teams/getAllMessages`, `teams/:teamId/channels/:channelId/messages` for roots and replies, `chats/getAllMessages`, `chats/:chatId/messages`, and `users/:userId/chats/getAllMessages`), `409 Conflict` on duplicates, and required encryption certificate fields when `includeResourceData` is true
- `POST /v3/conversations`, `POST /v3/conversations/:conversationId/activities`, `POST/PUT/DELETE /v3/conversations/:conversationId/activities/:activityId`, `GET /v3/conversations/:conversationId/members`: Bot Framework v3 Connector API
- `POST /webhooks/teams/:webhookId`: channel incoming webhooks
- `POST /_microsoft/simulate/message`, `POST /_microsoft/simulate/invoke`, `POST /_microsoft/simulate/reaction`: inbound Teams activity simulators
- `GET /`: Microsoft Inspector UI
- `GET /oauth2/v2.0/logout`: end session / logout
- `POST /oauth2/v2.0/revoke`: token revocation

## Auth

OIDC authorization code flow with PKCE support and client credentials grants for both OAuth clients and seeded Bots. `grant_type=client_credentials` accepts a single `/.default` scope (`https://graph.microsoft.com/.default`, `https://api.botframework.com/.default`, or `.default`), and Graph application tokens carry the `app_roles` configured on the client. When OAuth clients are configured, refresh tokens can only be used with the client that received them and valid client credentials. Legacy refresh records without a stored client binding remain supported. Set `microsoft.strict_scopes: true` in seed config to enforce issued tokens and Microsoft Graph or Bot Framework scopes.

## Mail

Each seeded user gets a mailbox with `inbox`, `drafts`, `sentitems`, `deleteditems`, `archive`, `junkemail`, and `outbox`. Mail routes work under `/v1.0/me/...` and `/v1.0/users/:userId/...` and require a bearer token the emulator issued. A delegated token reaches only its own mailbox and needs `Mail.Read` or `Mail.ReadWrite` to read, `Mail.ReadWrite` to write or delete, and `Mail.Send` to send. A client credentials token reaches any mailbox by user ID once its client is registered with mail app roles (`app_roles: [Mail.ReadWrite, Mail.Send]`). Delivered copies drop `bccRecipients`, and `from` always comes from the signed-in mailbox.

`GET /v1.0/me/mailFolders/:folderId/messages/delta` returns the folder contents plus an `@odata.deltaLink`. Poll that link to receive only the messages added, updated, or removed since the cursor. Pages read from a frozen snapshot, so deleting a message from an earlier page does not shift the rest, and a cursor that predates evicted change history returns `410 SyncStateNotFound`. `GET /v1.0/me/messages/:messageId/$value` returns the raw MIME message, including base64 attachment parts in a `multipart/mixed` body.

## Refresh Tokens

```bash
curl -X POST http://localhost:4005/oauth2/v2.0/token \
  -H "Content-Type: application/x-www-form-urlencoded" \
  -d "refresh_token=r_microsoft_...&\
client_id=example-client-id&\
client_secret=example-client-secret&\
grant_type=refresh_token"
```

Refresh requests require the `client_id` and `client_secret` of the client that received the refresh token. The token rotates after a successful request. `Authorization: Basic` may be used for the client credentials.

## Seed Configuration

```yaml
microsoft:
  strict_scopes: false
  allowed_callback_hosts:
    - localhost
    - 127.0.0.1
  users:
    - email: testuser@outlook.com
      name: Test User
  oauth_clients:
    - client_id: example-client-id
      client_secret: example-client-secret
      name: My Microsoft App
      redirect_uris:
        - http://localhost:3000/api/auth/callback/microsoft-entra-id
      app_roles:
        - Mail.ReadWrite
        - Mail.Send
  teams:
    - display_name: Engineering
      description: Engineering team
      channels:
        - display_name: General
          description: General channel
  bots:
    - app_id: bot-app-id
      app_secret: bot-app-secret
      name: My Teams Bot
      messaging_endpoint: http://localhost:3000/api/messages
```

## Teams, Bot Framework, and Inspector

`POST /v3/conversations` creates a 1:1 bot DM, or targets a Teams channel when `channelData.channel.id` is set (returning `<channelId>;messageid=<activityId>` with an initial `activity`, or `<channelId>` without one). Proactive group chat creation returns `400 BadRequest`; seed `bot_app_id` on an existing group chat to emulate a bot installed there. Incoming webhooks are opt-in via `microsoft.incoming_webhooks` or channel `incoming_webhooks` (omitting `id` generates a random `wh_<32 hex>` capability ID). The `POST /_microsoft/simulate/*` routes resolve or create a persisted conversation whose `conversation_id` works with `/v3/conversations/...`; non-bot OAuth client application tokens require `Emulate.Simulator.Write` in `app_roles` (and delegated tokens require the `Emulate.Simulator.Write` scope when `strict_scopes` is enabled).

Delegated tokens reach only chats they belong to on `/v1.0/me/chats`, `/v1.0/users/:userId/chats`, and chat resource routes; application tokens retain cross-user access. Deleting a channel removes its messages, replies, members, incoming webhooks, and subscriptions.

Set `microsoft.allowed_callback_hosts` to allow local or specific hosts for Graph `/v1.0/subscriptions` and Bot Framework `messaging_endpoint` callbacks. Callback response bodies are capped at 64 KiB.

The inspector at `GET /` is public and read-only. It redacts incoming webhook IDs and URLs, URL credentials and query strings, and Graph subscription `clientState` values.

## Links

- [Full documentation](https://emulate.dev/microsoft)
- [GitHub](https://github.com/vercel-labs/emulate)
