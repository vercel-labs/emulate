---
name: clerk
description: Emulated Clerk API for local development and testing. Use when the user needs to manage users and organizations locally, test Clerk auth flows, implement OAuth/OIDC sign-in, manage sessions and JWTs, test invitation workflows, or work with the Clerk Backend API without hitting the real Clerk API. Triggers include "Clerk API", "emulate Clerk", "Clerk auth", "Clerk OAuth", "Clerk users", "CLERK_API_URL", or any task requiring a local auth/identity API.
allowed-tools: Bash(npx emulate:*), Bash(curl:*)
---

# Clerk API Emulator

Fully stateful Clerk Backend API emulation with users, email addresses, organizations, memberships, invitations, sessions, and OAuth/OIDC. The OAuth 2.0 authorization server supports PKCE and signs RS256 JWTs with a key published at `/v1/jwks`.

## Start

```bash
# Clerk only
npx emulate --service clerk

# Default port when run alone
# http://localhost:4000
```

Local listeners bind to `127.0.0.1` by default. Pass `--host 0.0.0.0` for access from containers or other machines.

Or programmatically:

```typescript
import { createEmulator } from 'emulate'

const clerk = await createEmulator({ service: 'clerk', port: 4000 })
// clerk.url === 'http://localhost:4000'
```

## Default Seed Data

These records are created before any seed config runs, so they exist even when you pass one. Seed config records are added alongside them.

- User `Test User`: first name `Test`, last name `User`, email `test@example.com` verified and primary, password `test_password`. The user belongs to no organization and holds no admin role.
- OAuth application `Emulate App`: `client_id` `clerk_emulate_client`, `client_secret` `clerk_emulate_secret`, redirect URI `http://localhost:3000/api/auth/callback/clerk`, scopes `openid profile email`, confidential (`public: false`).

No organization is seeded by default. Create one through the API or a seed config.

## Auth

Backend API routes require `Authorization: Bearer <token>`.

- Tokens starting with `sk_test_` or `sk_live_` are accepted.
- Any other non-empty bearer token maps to the default user, so a placeholder key works.
- A request with no token returns `401 UNAUTHORIZED`.
- In the embedded Next.js adapter, an unknown token is rejected unless the service entry sets `fallbackUser`. See the adapter example below.

```bash
curl http://localhost:4000/v1/users \
  -H "Authorization: Bearer sk_test_emulate"
```

## Pointing Your App at the Emulator

### Clerk SDK

`@clerk/backend` expects `apiUrl` to be the emulator origin without a `/v1` suffix, since the SDK appends the API version path itself. Note that `@clerk/backend` parses JSON only when `Content-Type` is exact `application/json`, while the emulator emits `application/json; charset=UTF-8`; use `fetch` directly against `/v1/*` if your SDK version returns raw JSON strings:

```typescript
import { createClerkClient } from '@clerk/backend'

const clerk = createClerkClient({
  secretKey: 'sk_test_emulate',
  apiUrl: 'http://localhost:4000',
})
```

The same options from the environment:

```bash
export CLERK_SECRET_KEY=sk_test_emulate
export CLERK_API_URL=http://localhost:4000
```

```typescript
import { createClerkClient } from '@clerk/backend'

const clerk = createClerkClient({
  secretKey: process.env.CLERK_SECRET_KEY,
  apiUrl: process.env.CLERK_API_URL,
})
```

### Embedded in Next.js (adapter-next)

`withEmulate` wraps the Next.js config you pass and returns it with the emulator font tracing entry added:

```typescript
// next.config.ts
import type { NextConfig } from 'next'
import { withEmulate } from '@emulators/adapter-next'

const nextConfig: NextConfig = {}

export default withEmulate(nextConfig)
```

Keep `CLERK_SECRET_KEY` and `CLERK_API_URL` in `.env.local` or the server runtime environment and read them only from server code. Do not put `CLERK_SECRET_KEY` in `nextConfig.env`, because Next.js inlines those values into browser bundles even without a `NEXT_PUBLIC_` prefix:

```bash
# .env.local
CLERK_API_URL=http://localhost:3000/emulate/clerk
CLERK_SECRET_KEY=sk_test_emulate
```

The catch-all route handler must export all six methods, including `OPTIONS`, so preflight requests reach the emulator:

```typescript
// app/emulate/[...path]/route.ts
import { createEmulateHandler } from '@emulators/adapter-next'
import * as clerk from '@emulators/clerk'

export const { GET, POST, PUT, PATCH, DELETE, OPTIONS } = createEmulateHandler({
  services: {
    clerk: {
      emulator: clerk,
      fallbackUser: { login: 'test@example.com', id: 1, scopes: [] },
      seed: {
        organizations: [
          {
            name: 'Acme Corp',
            slug: 'acme',
            members: [{ email: 'test@example.com', role: 'org:admin' }],
          },
        ],
      },
    },
  },
})
```

## Seed Config

```yaml
clerk:
  users:
    - email_addresses:
        - admin@example.com
      first_name: Admin
      last_name: User
      username: admin
      password: test123
    - email_addresses:
        - dev@example.com
      first_name: Developer
      last_name: One
  organizations:
    - name: Acme Corp
      slug: acme
      members:
        - email: admin@example.com
          role: org:admin
        - email: dev@example.com
          role: org:member
  oauth_applications:
    - client_id: clerk_emulate_client
      client_secret: clerk_emulate_secret
      name: Emulate App
      redirect_uris:
        - http://localhost:3000/api/auth/callback/clerk
      scopes:
        - openid
        - profile
        - email
      public: false
```

Seed fields:

- `users`: `email_addresses` (first entry becomes the primary, all are verified), plus optional `username`, `password`, `external_id`, `clerk_id`, `public_metadata`, `private_metadata`, `unsafe_metadata`.
- `organizations`: `name`, optional `slug` (derived from the name when omitted), `max_allowed_memberships`, metadata, and `members`. A member's `email` must belong to a user that already exists, either a user in this seed config or the default user. A role without the `org:` prefix is normalized.
- `oauth_applications`: `client_id`, `redirect_uris`, `name`, optional `client_secret`, `scopes` (defaults to `openid profile email`), and `public` (defaults to `false`).

The application above repeats the default one. An entry whose `client_id` already exists is skipped, so seeding `clerk_emulate_client` keeps the default application unchanged. Use a different `client_id` to register a second application.

## API Endpoints

```bash
TOKEN="sk_test_emulate"
BASE="http://localhost:4000"
```

Paginated list routes take `limit` (default 10, maximum 500) and `offset` (default 0), and answer with `data`, `total_count`, and `has_more`.

### Users

```bash
# Create user
curl -X POST $BASE/v1/users \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"email_address": ["user@example.com"], "first_name": "Jane", "last_name": "Doe"}'

# List users
curl "$BASE/v1/users" -H "Authorization: Bearer $TOKEN"

# List users filtered by email, newest first, first page
curl "$BASE/v1/users?email_address=jane@example.com&email_address=user@example.com&order_by=-created_at&limit=10&offset=0" \
  -H "Authorization: Bearer $TOKEN"

# Count users
curl $BASE/v1/users/count \
  -H "Authorization: Bearer $TOKEN"

# Get user
curl "$BASE/v1/users/<userId>" \
  -H "Authorization: Bearer $TOKEN"

# Update user
curl -X PATCH "$BASE/v1/users/<userId>" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"first_name": "Updated"}'

# Merge metadata
curl -X PATCH "$BASE/v1/users/<userId>/metadata" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"public_metadata": {"role": "admin"}}'

# Verify a password
curl -X POST "$BASE/v1/users/<userId>/verify_password" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"password": "test_password"}'

# Ban, unban, lock, unlock
curl -X POST "$BASE/v1/users/<userId>/ban" -H "Authorization: Bearer $TOKEN"
curl -X POST "$BASE/v1/users/<userId>/unban" -H "Authorization: Bearer $TOKEN"
curl -X POST "$BASE/v1/users/<userId>/lock" -H "Authorization: Bearer $TOKEN"
curl -X POST "$BASE/v1/users/<userId>/unlock" -H "Authorization: Bearer $TOKEN"

# Delete user, with its email addresses, memberships, and sessions
curl -X DELETE "$BASE/v1/users/<userId>" \
  -H "Authorization: Bearer $TOKEN"
```

List parameters:

- `query` matches first name, last name, username, or email.
- `email_address` is repeated for each address to match: `?email_address=a@example.com&email_address=b@example.com`.
- `order_by` accepts `created_at` and `updated_at`. Prefix with `-` for newest first. The default is `-created_at`.

`verify_password` compares the stored password as a plain string and returns `{"object": "verification", "verified": true}` on a match or `{"object": "verification", "verified": false}` on a mismatch.

### Email Addresses

```bash
# Add an email address to a user
curl -X POST $BASE/v1/email_addresses \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"user_id": "user_xxx", "email_address": "alt@example.com", "verified": true, "primary": true}'

# Get email address
curl "$BASE/v1/email_addresses/<emailId>" \
  -H "Authorization: Bearer $TOKEN"

# Mark verified or primary
curl -X PATCH "$BASE/v1/email_addresses/<emailId>" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"verified": true}'

# Delete email address
curl -X DELETE "$BASE/v1/email_addresses/<emailId>" \
  -H "Authorization: Bearer $TOKEN"
```

`verified` defaults to `false` and `primary` defaults to `false`. Making an address primary clears the flag on the user's other addresses, and deleting the primary address promotes one of the remaining addresses.

### Organizations

```bash
# Create organization, adding the creator as org:admin
curl -X POST $BASE/v1/organizations \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name": "New Org", "slug": "new-org", "created_by": "user_xxx"}'

# List organizations
curl "$BASE/v1/organizations?query=acme" \
  -H "Authorization: Bearer $TOKEN"

# Get organization by id or slug
curl $BASE/v1/organizations/org_xxx \
  -H "Authorization: Bearer $TOKEN"
curl $BASE/v1/organizations/acme \
  -H "Authorization: Bearer $TOKEN"

# Update organization
curl -X PATCH "$BASE/v1/organizations/<orgId>" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name": "Updated Org"}'

# Merge organization metadata
curl -X PATCH "$BASE/v1/organizations/<orgId>/metadata" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"public_metadata": {"plan": "enterprise"}}'

# Delete organization with its memberships and invitations
curl -X DELETE "$BASE/v1/organizations/<orgId>" \
  -H "Authorization: Bearer $TOKEN"
```

`GET /v1/organizations/:orgId` accepts an `org_` ID or a slug. Every other organization route requires the `org_` ID. `created_by` adds that user as `org:admin` and sets `members_count` to 1, so do not add the same membership again.

### Organization Memberships

```bash
# List memberships, optionally filtered by role
curl "$BASE/v1/organizations/<orgId>/memberships?role=org:admin" \
  -H "Authorization: Bearer $TOKEN"

# Add member
curl -X POST "$BASE/v1/organizations/<orgId>/memberships" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"user_id": "user_xxx", "role": "org:member"}'

# Change role
curl -X PATCH "$BASE/v1/organizations/<orgId>/memberships/<userId>" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"role": "org:admin"}'

# Merge membership metadata
curl -X PATCH "$BASE/v1/organizations/<orgId>/memberships/<userId>/metadata" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"public_metadata": {"team": "engineering"}}'

# Remove member
curl -X DELETE "$BASE/v1/organizations/<orgId>/memberships/<userId>" \
  -H "Authorization: Bearer $TOKEN"
```

`role` defaults to `org:member`. Adding a user who is already a member returns `422 DUPLICATE_RECORD`. Creating or updating a membership through the API sets its permissions from the role:

- `org:admin`: `org:sys_profile:manage`, `org:sys_profile:delete`, `org:sys_memberships:read`, `org:sys_memberships:manage`, `org:sys_domains:read`, `org:sys_domains:manage`
- `org:member`: `org:sys_memberships:read`

### Organization Invitations

```bash
# Create invitation
curl -X POST "$BASE/v1/organizations/<orgId>/invitations" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"email_address": "invite@example.com", "role": "org:member", "expires_in_days": 7}'

# Bulk create invitations
curl -X POST "$BASE/v1/organizations/<orgId>/invitations/bulk" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"email_addresses": ["a@example.com", "b@example.com"], "role": "org:member"}'

# List invitations, optionally filtered by status
curl "$BASE/v1/organizations/<orgId>/invitations?status=pending" \
  -H "Authorization: Bearer $TOKEN"

# Get invitation
curl "$BASE/v1/organizations/<orgId>/invitations/<invitationId>" \
  -H "Authorization: Bearer $TOKEN"

# Revoke invitation
curl -X POST "$BASE/v1/organizations/<orgId>/invitations/<invitationId>/revoke" \
  -H "Authorization: Bearer $TOKEN"
```

`role` defaults to `org:member` and `expires_in_days` defaults to 30. New invitations start as `pending` and count toward `pending_invitations_count`. Only pending invitations can be revoked; anything else returns `422 INVALID_REQUEST_BODY`.

### Sessions

```bash
# Create session
curl -X POST $BASE/v1/sessions \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"user_id": "user_xxx"}'

# List sessions for a user
curl "$BASE/v1/sessions?user_id=user_xxx" \
  -H "Authorization: Bearer $TOKEN"

# Get session
curl "$BASE/v1/sessions/<sessionId>" \
  -H "Authorization: Bearer $TOKEN"

# Issue a session token
curl -X POST "$BASE/v1/sessions/<sessionId>/tokens" \
  -H "Authorization: Bearer $TOKEN"

# Issue a session token from a template name
curl -X POST "$BASE/v1/sessions/<sessionId>/tokens/default" \
  -H "Authorization: Bearer $TOKEN"

# Revoke session
curl -X POST "$BASE/v1/sessions/<sessionId>/revoke" \
  -H "Authorization: Bearer $TOKEN"
```

Creating a session requires `user_id` and defaults `client_id` to `client_emulate`. Sessions start `active` and carry `expire_at` one day after creation and `abandon_at` seven days after creation. Both token routes check the session status and not those timestamps, so an `active` session still returns new tokens after either one. They answer `{"object": "token", "jwt": "..."}` and fail with `422 SESSION_NOT_ACTIVE` for a revoked session.

Session tokens are RS256 JWTs with these claims:

- `iss`: the emulator base URL
- `sub`: the user ID (`user_...`)
- `iat`, `nbf`: issue time
- `exp`: one hour after issue time
- `sid`: the session ID
- `org_id`, `org_role`, `org_slug`, `org_permissions`: present when the user belongs to an organization. `/tokens` uses the user's first membership.
- `metadata`: present when the user has public metadata

`POST /v1/sessions/:sessionId/tokens/:template` ignores the template name, so any name returns the same session token. That route reads no membership and omits the organization claims.

### OAuth / OIDC

```bash
# Discovery document
curl $BASE/.well-known/openid-configuration

# Signing keys
curl $BASE/v1/jwks

# Token exchange, form encoded
curl -X POST $BASE/oauth/token \
  -d "grant_type=authorization_code" \
  -d "code=<code_from_redirect>" \
  -d "redirect_uri=http://localhost:3000/api/auth/callback/clerk" \
  -d "client_id=clerk_emulate_client" \
  -d "client_secret=clerk_emulate_secret"

# User info for an access token issued by the token endpoint
curl $BASE/oauth/userinfo \
  -H "Authorization: Bearer <access_token>"
```

The authorization server details:

- `GET /oauth/authorize` requires `response_type=code` and a `redirect_uri` registered on the client. Matching ignores a trailing slash and the query string. It renders a user selection page that lists every user in the store.
- Selecting a user posts to `/oauth/authorize/callback` and redirects to `redirect_uri` with `code` and, when one was supplied, `state`.
- Authorization codes expire after 10 minutes and are deleted once exchanged sequentially.
- `POST /oauth/token` accepts `application/x-www-form-urlencoded` or JSON, and client credentials in the body or an `Authorization: Basic` header.
- PKCE is supported with both `S256` and `plain` code challenge methods. A challenge sent without a method is treated as `plain`. A code whose challenge fails verification returns `400 invalid_grant`.
- A confidential application, including the default one, requires the matching `client_secret`. An unregistered `client_id`, or a wrong `client_secret` on a confidential application, returns `401 invalid_client`. The token exchange does not compare the `client_id` it receives with the one that issued the code.
- The token response contains `token_type`, `expires_in` (3600), `access_token`, `id_token`, and `scope`. Send the `access_token` to `/oauth/userinfo`. The `id_token` carries `sub`, `sid`, `email`, `email_verified`, and `name`.
- The `issuer` field in the discovery document and the `iss` claim in issued tokens match the emulator's advertised base URL. It is `http://localhost:4000` when the CLI runs Clerk alone on the default port. Pass `--base-url` when clients reach the emulator on another origin.

## Common Patterns

### OAuth PKCE Flow

```bash
BASE="http://localhost:4000"
REDIRECT="http://localhost:3000/api/auth/callback/clerk"

# 1. Build a PKCE verifier and challenge
CODE_VERIFIER=$(openssl rand -base64 32 | tr '/+' '_-' | tr -d '=' | head -c 43)
CODE_CHALLENGE=$(printf '%s' "$CODE_VERIFIER" | openssl dgst -sha256 -binary | base64 | tr -d '=' | tr '/+' '_-')

# 2. Open the authorize URL, then pick the seeded Test User
open "$BASE/oauth/authorize?client_id=clerk_emulate_client&redirect_uri=$REDIRECT&response_type=code&scope=openid+profile+email&code_challenge=$CODE_CHALLENGE&code_challenge_method=S256&state=local"

# 3. Copy the code from the redirect, then exchange it for tokens
curl -X POST $BASE/oauth/token \
  -d "grant_type=authorization_code" \
  -d "code=<code_from_redirect>" \
  -d "redirect_uri=$REDIRECT" \
  -d "client_id=clerk_emulate_client" \
  -d "client_secret=clerk_emulate_secret" \
  -d "code_verifier=$CODE_VERIFIER"
```

For `plain`, send `code_challenge_method=plain` and use the verifier itself as `code_challenge`.

### Create a User and an Organization

```typescript
import { createEmulator } from 'emulate'

const emu = await createEmulator({ service: 'clerk', port: 4000 })
const headers = {
  Authorization: 'Bearer sk_test_emulate',
  'Content-Type': 'application/json',
}

try {
  const userRes = await fetch(`${emu.url}/v1/users`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ email_address: ['jane@example.com'], first_name: 'Jane' }),
  })
  const user = (await userRes.json()) as { id: string }

  const orgRes = await fetch(`${emu.url}/v1/organizations`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: 'Engineering', created_by: user.id }),
  })
  const org = (await orgRes.json()) as { id: string; slug: string }

  console.log(org.slug)
} finally {
  await emu.close()
}
```

`created_by` adds that user as an `org:admin` of the new organization. Posting the same membership again returns `422 DUPLICATE_RECORD`.

### Inspect a Session Token in a Test

```typescript
import { createEmulator } from 'emulate'

const emu = await createEmulator({ service: 'clerk', port: 4000 })
const headers = {
  Authorization: 'Bearer sk_test_emulate',
  'Content-Type': 'application/json',
}

try {
  const usersRes = await fetch(`${emu.url}/v1/users`, { headers })
  const { data: users } = (await usersRes.json()) as { data: Array<{ id: string }> }
  const userId = users[0].id

  const sessionRes = await fetch(`${emu.url}/v1/sessions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ user_id: userId }),
  })
  const session = (await sessionRes.json()) as { id: string }

  const tokenRes = await fetch(`${emu.url}/v1/sessions/${session.id}/tokens`, {
    method: 'POST',
    headers,
  })
  const { jwt } = (await tokenRes.json()) as { object: string; jwt: string }
  const claims = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString())

  console.log(claims.sub, claims.sid, claims.org_id)
} finally {
  await emu.close()
}
```

## Custom emulators alongside built-ins

Use `npx emulate init --custom inventory` to scaffold a third-party API emulator and test. Register it in `emulate.config.ts` with `defineConfig` from `emulate`, alongside built-in entries such as `{ emulator: "clerk" }`. Run `npx emulate start --watch` to reload imports and inspect custom state at the printed `/_emulate` URL. Successful reloads reset the run to seed. Existing flat seed configs still work; `--config` selects an explicit file. For authoring and testing third-party API emulators, see https://emulate.dev/docs/custom-emulators.
