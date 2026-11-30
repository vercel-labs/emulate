# @emulators/microsoft

Microsoft Entra ID (Azure AD) v2.0 OAuth 2.0, OpenID Connect, Microsoft Graph Teams, and Bot Framework v3 emulation with authorization code flow, PKCE, client credentials, client-bound refresh tokens, RS256 ID tokens, Teams channels/chats/messages, Graph change notifications, incoming webhooks, activity simulators, and an inspector UI.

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
- `GET/POST/PATCH /v1.0/teams`, `GET /v1.0/me/joinedTeams`, `GET/POST/PATCH/DELETE /v1.0/teams/:teamId/channels`: Teams and channels
- `GET/POST/PATCH /v1.0/teams/:teamId/channels/:channelId/messages`, `.../replies`, `.../softDelete`: channel messages and thread replies
- `GET/POST/PATCH /v1.0/chats`, `GET /v1.0/me/chats`, `GET/POST/PATCH /v1.0/chats/:chatId/messages`: 1:1 and group chats
- `GET/POST/PATCH/DELETE /v1.0/subscriptions`: Graph change notifications with `validationToken` handshake
- `POST /v3/conversations`, `POST/PUT/DELETE /v3/conversations/:id/activities/:activityId?`, `GET /v3/conversations/:id/members`: Bot Framework v3 Connector API
- `POST /webhooks/teams/:webhookId`: channel incoming webhooks
- `POST /_microsoft/simulate/message`, `POST /_microsoft/simulate/invoke`, `POST /_microsoft/simulate/reaction`: inbound Teams activity simulators
- `GET /`: Microsoft Inspector UI
- `GET /oauth2/v2.0/logout`: end session / logout
- `POST /oauth2/v2.0/revoke`: token revocation

## Auth

OIDC authorization code flow with PKCE support and client credentials grants for both OAuth clients and seeded Bots. When OAuth clients are configured, refresh tokens can only be used with the client that received them and valid client credentials. Legacy refresh records without a stored client binding remain supported. Set `microsoft.strict_scopes: true` in seed config to enforce issued tokens and Microsoft Graph or Bot Framework scopes.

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

## Links

- [Full documentation](https://emulate.dev/microsoft)
- [GitHub](https://github.com/vercel-labs/emulate)
