# @emulators/microsoft

Microsoft Entra ID (Azure AD) v2.0 OAuth 2.0 and OpenID Connect emulation with authorization code flow, PKCE, client credentials, client-bound refresh tokens, RS256 ID tokens, OIDC discovery, and Microsoft Graph user, mail folder, message, and delta sync endpoints.

Part of [emulate](https://github.com/vercel-labs/emulate) — local drop-in replacement services for CI and no-network sandboxes.

## Install

```bash
npm install @emulators/microsoft
```

## Endpoints

- `GET /.well-known/openid-configuration` — OIDC discovery document
- `GET /:tenant/v2.0/.well-known/openid-configuration` — tenant-scoped OIDC discovery
- `GET /discovery/v2.0/keys` — JSON Web Key Set (JWKS)
- `GET /oauth2/v2.0/authorize` — authorization endpoint (shows user picker)
- `POST /oauth2/v2.0/token` — token exchange (authorization code, refresh token, client credentials)
- `GET /oidc/userinfo` — OpenID Connect user info
- `GET /v1.0/me` — Microsoft Graph user profile
- `GET /v1.0/users/:id` — Microsoft Graph user by ID
- `GET /v1.0/organization` - the caller's tenant, with `verifiedDomains`
- `GET /v1.0/me/mailFolders` - list mail folders
- `GET /v1.0/me/mailFolders/:folderId` - mail folder by ID or well-known name
- `GET /v1.0/me/mailFolders/:folderId/childFolders` - list child folders
- `POST /v1.0/me/mailFolders` - create a mail folder
- `GET /v1.0/me/mailFolders/:folderId/messages` - list messages in a folder
- `GET /v1.0/me/mailFolders/:folderId/messages/delta` - sync messages with a delta cursor
- `GET /v1.0/me/messages` - list messages in every folder
- `GET /v1.0/me/messages/:messageId` - message with `changeKey` and `@odata.etag`
- `GET /v1.0/me/messages/:messageId/$value` - raw `message/rfc822` message
- `POST /v1.0/me/messages` - create a draft
- `POST /v1.0/me/messages/:messageId/createReply` - create a reply draft
- `POST /v1.0/me/messages/:messageId/send` - send a draft
- `POST /v1.0/me/sendMail` - send mail
- `PATCH /v1.0/me/messages/:messageId` - update a message
- `DELETE /v1.0/me/messages/:messageId` - move a message to Deleted Items
- `GET /oauth2/v2.0/logout` — end session / logout
- `POST /oauth2/v2.0/revoke` — token revocation

## Auth

OIDC authorization code flow with PKCE support. Also supports client credentials grants. When OAuth clients are configured, refresh tokens can only be used with the client that received them and valid client credentials. Legacy refresh records without a stored client binding remain supported. Microsoft Graph `/v1.0/me` available.

## Mail

Each seeded user gets a mailbox with `inbox`, `drafts`, `sentitems`, `deleteditems`, `archive`, `junkemail`, and `outbox`. Mail routes work under `/v1.0/me/...` and `/v1.0/users/:userId/...` and require a bearer token the emulator issued. A delegated token reaches only its own mailbox and needs `Mail.Read` or `Mail.ReadWrite` to read, `Mail.ReadWrite` to write or delete, and `Mail.Send` to send. A client credentials token reaches any mailbox by user ID once its client is registered with mail app roles (`app_roles: [Mail.ReadWrite, Mail.Send]`). Delivered copies drop `bccRecipients`, and `from` always comes from the signed-in mailbox.

`GET /v1.0/me/mailFolders/:folderId/messages/delta` returns the folder contents plus an `@odata.deltaLink`. Poll that link to receive only the messages added, updated, or removed since the cursor. Pages read from a frozen snapshot, so deleting a message from an earlier page does not shift the rest, and a cursor that predates evicted change history returns `410 SyncStateNotFound`. `GET /v1.0/me/messages/:messageId/$value` returns the raw MIME message, including base64 attachment parts in a `multipart/mixed` body.

Message lists accept `$filter`, `$orderby`, `$select`, `$top`, and `$skip`. As in Graph, a query with both `$filter` and `$orderby` must filter on the sorted property first or it returns `400 InefficientFilter`. Drafts and `sendMail` accept up to five custom `x-` headers in `internetMessageHeaders`, and `internetMessageHeaders` is returned only when `$select` names it.

`POST /v1.0/me/messages/:messageId/createReply` creates a reply draft addressed to the original's `replyTo` or sender, with an `RE:` subject and the `comment` above the quoted original. Sent replies carry `In-Reply-To` and `References`, delivered copies keep the sender's `internetMessageId`, and a reply joins the recipient's existing conversation.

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
  organizations:
    - display_name: Contoso
      verified_domains:
        - contoso.com
```

`organizations` sets the tenant returned by `GET /v1.0/organization`, keyed by `tenant_id` (the default tenant when left out). A tenant without one is named `Default Directory`, and its verified domains are its users' email domains.

## Links

- [Full documentation](https://emulate.dev/microsoft)
- [GitHub](https://github.com/vercel-labs/emulate)
