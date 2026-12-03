---
name: microsoft
description: Emulated Microsoft Entra ID (Azure AD) OAuth 2.0 / OpenID Connect, Microsoft Graph Teams, and Bot Framework v3 for local development and testing. Use when the user needs to test Microsoft sign-in locally, emulate Entra ID OIDC discovery, handle Microsoft token exchange, work with Microsoft Graph /me or Teams channels, chats, messages, subscriptions, incoming webhooks, or Bot Framework v3 activities without hitting real Microsoft APIs. Triggers include "Microsoft OAuth", "Entra ID", "Azure AD", "Microsoft Teams", "Teams bot", "Bot Framework", "Graph Teams", "emulate Microsoft", "emulate Teams", "mock Microsoft login", "local Microsoft auth", or any task requiring a local Microsoft Entra ID or Teams API.
allowed-tools: Bash(npx emulate:*), Bash(curl:*)
---

# Microsoft Entra ID and Teams Emulator

Microsoft Entra ID (Azure AD) v2.0 OAuth 2.0, OpenID Connect, Microsoft Graph Teams, and Bot Framework v3 emulation with authorization code flow, PKCE, client credentials, RS256 ID tokens, OIDC discovery, Microsoft Graph `/v1.0/me`, `/v1.0/users`, Teams, channels, chats, messages, replies, subscriptions, Bot Framework v3 Connector routes, incoming webhooks, activity simulators, and an inspector UI.

## Start

Local listeners bind to `127.0.0.1` by default. For access from containers or other machines, pass `--host 0.0.0.0` to the CLI or `hostname: '0.0.0.0'` to `createEmulator`. Configure `--base-url` or `baseUrl` for advertised URLs reachable by those clients.

```bash
# Microsoft only
npx emulate --service microsoft

# Default port (when run alone)
# http://localhost:4000
```

Or programmatically:

```typescript
import { createEmulator } from 'emulate'

const microsoft = await createEmulator({ service: 'microsoft', port: 4005 })
// microsoft.url === 'http://localhost:4005'
```

## Pointing Your App at the Emulator

### Environment Variable

```bash
MICROSOFT_EMULATOR_URL=http://localhost:4005
```

### URL Mapping

| Real Microsoft URL | Emulator URL |
|--------------------|-------------|
| `https://login.microsoftonline.com/{tenant}/v2.0/.well-known/openid-configuration` | `$MICROSOFT_EMULATOR_URL/{tenant}/v2.0/.well-known/openid-configuration` |
| `https://login.microsoftonline.com/.well-known/openid-configuration` | `$MICROSOFT_EMULATOR_URL/.well-known/openid-configuration` |
| `https://login.microsoftonline.com/common/oauth2/v2.0/authorize` | `$MICROSOFT_EMULATOR_URL/oauth2/v2.0/authorize` |
| `https://login.microsoftonline.com/common/oauth2/v2.0/token` | `$MICROSOFT_EMULATOR_URL/oauth2/v2.0/token` |
| `https://login.microsoftonline.com/common/discovery/v2.0/keys` | `$MICROSOFT_EMULATOR_URL/discovery/v2.0/keys` |
| `https://login.botframework.com/v1/.well-known/openidconfiguration` | `$MICROSOFT_EMULATOR_URL/v1/.well-known/openidconfiguration` |
| `https://login.botframework.com/v1/.well-known/keys` | `$MICROSOFT_EMULATOR_URL/v1/.well-known/keys` |
| `https://graph.microsoft.com/oidc/userinfo` | `$MICROSOFT_EMULATOR_URL/oidc/userinfo` |
| `https://graph.microsoft.com/v1.0/me` | `$MICROSOFT_EMULATOR_URL/v1.0/me` |
| `https://graph.microsoft.com/v1.0/teams/...` | `$MICROSOFT_EMULATOR_URL/v1.0/teams/...` |
| `https://graph.microsoft.com/v1.0/chats/...` | `$MICROSOFT_EMULATOR_URL/v1.0/chats/...` |
| `https://smba.trafficmanager.net/teams/v3/conversations/...` | `$MICROSOFT_EMULATOR_URL/v3/conversations/...` |

### Auth.js / NextAuth.js

```typescript
import MicrosoftEntraId from '@auth/core/providers/microsoft-entra-id'

MicrosoftEntraId({
  clientId: process.env.MICROSOFT_CLIENT_ID,
  clientSecret: process.env.MICROSOFT_CLIENT_SECRET,
  authorization: {
    url: `${process.env.MICROSOFT_EMULATOR_URL}/oauth2/v2.0/authorize`,
    params: { scope: 'openid email profile User.Read' },
  },
  token: {
    url: `${process.env.MICROSOFT_EMULATOR_URL}/oauth2/v2.0/token`,
  },
  userinfo: {
    url: `${process.env.MICROSOFT_EMULATOR_URL}/oidc/userinfo`,
  },
  issuer: process.env.MICROSOFT_EMULATOR_URL,
})
```

### Passport.js

```typescript
import { OIDCStrategy } from 'passport-azure-ad'

const MICROSOFT_URL = process.env.MICROSOFT_EMULATOR_URL ?? 'https://login.microsoftonline.com'

new OIDCStrategy({
  identityMetadata: `${MICROSOFT_URL}/.well-known/openid-configuration`,
  clientID: process.env.MICROSOFT_CLIENT_ID,
  clientSecret: process.env.MICROSOFT_CLIENT_SECRET,
  redirectUrl: 'http://localhost:3000/api/auth/callback/microsoft-entra-id',
  responseType: 'code',
  responseMode: 'query',
  scope: ['openid', 'email', 'profile'],
}, verifyCallback)
```

### MSAL.js

```typescript
import { ConfidentialClientApplication } from '@azure/msal-node'

const msalConfig = {
  auth: {
    clientId: process.env.MICROSOFT_CLIENT_ID,
    clientSecret: process.env.MICROSOFT_CLIENT_SECRET,
    authority: process.env.MICROSOFT_EMULATOR_URL,
    knownAuthorities: [process.env.MICROSOFT_EMULATOR_URL],
  },
}

const cca = new ConfidentialClientApplication(msalConfig)
```

## Seed Config

```yaml
microsoft:
  strict_scopes: false
  allowed_callback_hosts:
    - localhost
    - 127.0.0.1
  users:
    - email: testuser@outlook.com
      name: Test User
      given_name: Test
      family_name: User
      tenant_id: 9188040d-6c67-4c5b-b112-36a304b66dad
  oauth_clients:
    - client_id: example-client-id
      client_secret: example-client-secret
      name: My Microsoft App
      redirect_uris:
        - http://localhost:3000/api/auth/callback/microsoft-entra-id
      tenant_id: 9188040d-6c67-4c5b-b112-36a304b66dad
  teams:
    - display_name: Engineering
      description: Engineering team
      channels:
        - display_name: General
          description: General channel
          incoming_webhooks:
            - id: wh_eng
              name: Deploy Alerts
  chats:
    - chat_type: group
      topic: Launch Room
      members:
        - testuser@outlook.com
  bots:
    - app_id: bot-app-id
      app_secret: bot-app-secret
      name: OpsBot
      messaging_endpoint: http://localhost:3000/api/messages
```

When no OAuth clients are configured, the emulator accepts any `client_id`. With clients configured, strict validation is enforced for `client_id`, `client_secret`, and `redirect_uri`. Set `microsoft.strict_scopes: true` to reject unissued or revoked tokens with `401` and enforce Microsoft Graph or Bot Framework scopes (`403 Authorization_RequestDenied`). Set `microsoft.allowed_callback_hosts` to explicitly allowlist local or specific hosts for Graph `/v1.0/subscriptions` callbacks (loopback and private IPs are blocked by default, and redirects are disallowed).

## API Endpoints

### OIDC Discovery

```bash
# Default tenant
curl http://localhost:4005/.well-known/openid-configuration

# Tenant-scoped (common, organizations, consumers, or specific tenant ID)
curl http://localhost:4005/common/v2.0/.well-known/openid-configuration

# Bot Framework OpenID metadata and JWKS
curl http://localhost:4005/v1/.well-known/openidconfiguration
curl http://localhost:4005/v1/.well-known/keys
```

### JWKS

```bash
curl http://localhost:4005/discovery/v2.0/keys
```

Returns an RSA public key (`kid`: `emulate-microsoft-1`) for verifying `id_token` and Bot Framework JWT signatures.

### Authorization and Tokens

Supports `GET /oauth2/v2.0/authorize`, `GET /:tenant/oauth2/v2.0/authorize`, `POST /oauth2/v2.0/token`, `POST /:tenant/oauth2/v2.0/token`, and legacy `POST /:tenant/oauth2/token` across `authorization_code` (with optional PKCE and `form_post`), rotated client-bound `refresh_token`, and `client_credentials` (including seeded bot credentials).

### User Info and Graph Users

- `GET /oidc/userinfo`
- `GET /v1.0/me`
- `GET /v1.0/users`
- `GET /v1.0/users/:id`

### Microsoft Teams Graph API

Default seed creates the `Engineering` team (`00000000-0000-4000-8000-000000000001`), `General` (`19:general@thread.tacv2`) and `Random` (`19:random@thread.tacv2`) channels, and incoming webhook `/webhooks/teams/wh_default`.

```bash
# List joined teams
curl http://localhost:4005/v1.0/me/joinedTeams \
  -H "Authorization: Bearer microsoft_..."

# List channels in a team
curl http://localhost:4005/v1.0/teams/00000000-0000-4000-8000-000000000001/channels \
  -H "Authorization: Bearer microsoft_..."

# Post a channel message
curl -X POST http://localhost:4005/v1.0/teams/00000000-0000-4000-8000-000000000001/channels/19:general@thread.tacv2/messages \
  -H "Authorization: Bearer microsoft_..." \
  -H "Content-Type: application/json" \
  -d '{"body": {"contentType": "text", "content": "Hello Teams!"}}'

# Reply to a channel message
curl -X POST http://localhost:4005/v1.0/teams/00000000-0000-4000-8000-000000000001/channels/19:general@thread.tacv2/messages/<messageId>/replies \
  -H "Authorization: Bearer microsoft_..." \
  -H "Content-Type: application/json" \
  -d '{"body": {"contentType": "text", "content": "Thread reply"}}'

# Create a 1:1 or group chat and post a message
curl -X POST http://localhost:4005/v1.0/chats \
  -H "Authorization: Bearer microsoft_..." \
  -H "Content-Type: application/json" \
  -d '{"chatType": "group", "topic": "Incident", "members": [{"userId": "testuser@outlook.com"}]}'
```

Also supports `POST /v1.0/teams` (`202 Accepted` with pollable `Location` operation URL), `GET /v1.0/teams/:teamId/operations/:operationId`, `PATCH /v1.0/teams/:teamId`, `GET/POST/DELETE /v1.0/teams/:teamId/members`, `GET/POST/PATCH/DELETE /v1.0/teams/:teamId/channels`, `.../members` (for private/shared channels), `PATCH` and `POST .../softDelete` on messages and replies, OData `('id')` resource paths, `GET /v1.0/me/chats`, `GET /v1.0/users/:userId/chats`, `GET/PATCH /v1.0/chats/:chatId`, `.../members`, `.../messages`, and `GET/POST/PATCH/DELETE /v1.0/subscriptions` (with the `?validationToken=` handshake).

### Bot Framework v3, Incoming Webhooks, and Simulators

```bash
# Post to a channel incoming webhook (returns "1")
curl -X POST http://localhost:4005/webhooks/teams/wh_default \
  -H "Content-Type: application/json" \
  -d '{"title": "Deploy", "text": "Production deploy finished"}'

# Simulate an inbound user message (dispatches signed Activity JWT to bot messaging_endpoint)
curl -X POST http://localhost:4005/_microsoft/simulate/message \
  -H "Authorization: Bearer microsoft_..." \
  -H "Content-Type: application/json" \
  -d '{"bot": "bot-app-id", "channel": "19:general@thread.tacv2", "text": "status", "mention_bot": true}'

# Reply as a bot via Bot Framework Connector v3 (supports ;messageid= thread suffix)
curl -X POST http://localhost:4005/v3/conversations/19%3Ageneral%40thread.tacv2%3Bmessageid%3D<messageId>/activities \
  -H "Authorization: Bearer microsoft_..." \
  -H "Content-Type: application/json" \
  -d '{"type": "message", "text": "All checks passed"}'

# Simulate an Adaptive Card Action.Submit / Action.Execute invoke
curl -X POST http://localhost:4005/_microsoft/simulate/invoke \
  -H "Authorization: Bearer microsoft_..." \
  -H "Content-Type: application/json" \
  -d '{"bot": "bot-app-id", "message_id": "<messageId>", "name": "adaptiveCard/action", "value": {"verb": "approve"}}'

# Simulate a message reaction
curl -X POST http://localhost:4005/_microsoft/simulate/reaction \
  -H "Authorization: Bearer microsoft_..." \
  -H "Content-Type: application/json" \
  -d '{"bot": "bot-app-id", "message_id": "<messageId>", "reaction_type": "like", "action": "add"}'
```

### Inspector

Open `GET /` on the Microsoft emulator to inspect Teams messages, teams and channels, chats, users and OAuth clients, bots and incoming webhooks, and outbound webhook deliveries.

## Custom emulators alongside built-ins

Use `npx emulate init --custom inventory` to scaffold a third-party API emulator and test. Register it in `emulate.config.ts` with `defineConfig` from `emulate`, alongside built-in entries such as `{ emulator: "microsoft" }`. Run `npx emulate start --watch` to reload imports and inspect custom state at the printed `/_emulate` URL. Successful reloads reset the run to seed. Existing flat seed configs still work; `--config` selects an explicit file. For authoring and testing third-party API emulators, see https://emulate.dev/docs/custom-emulators.
