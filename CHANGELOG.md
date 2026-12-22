# Changelog

## 0.16.0

<!-- release:start -->

### New Features

- Added the **Expo Push Service emulator** (`@emulators/expo`) (#480)
- Added the **WebAuthn emulator** (`@emulators/webauthn`) with a virtual authenticator, a relying party service, CLI registration, and a browser inspector with a try-it page (#474, #475, #476)
- Added the **Shopify Storefront API emulator** (`@emulators/shopify`) (#466)
- Added **Anthropic `count_tokens` and Message Batches** endpoints to `@emulators/ai` (#459)
- Added **OpenRouter API key management and lookup** to `@emulators/ai` (#469)
- Added **portable shell steps** to `@emulators/ai` seeds: a `run` reply event calls the shell tool the request declares, so one seed fits clients that name that tool differently (#552)
- Added **`onResult` branches** to `@emulators/ai` rules, which reply by the tool result's `status`, `exit`, or `outputContains` (#552)
- Added **built-in answers** to `@emulators/ai` for the session title and permission requests a client makes for itself, with `ai.harness` overrides (#552)
- Added the **Responses WebSocket** at `/v1/responses` to `@emulators/ai`, with one `response.create` frame per turn, and WebSocket upgrades to core (#553)
- Added **Codex tool types** to `/v1/responses` in `@emulators/ai`: `custom` tools, `additional_tools` input items, and the hosted `web_search` and `tool_search` declarations (#553)
- Added a **`reasoningField` rule option** to `@emulators/ai` that sets which Chat Completions field carries reasoning text (#526)
- Added **GitHub** Actions secrets public key endpoints, Actions variables for repositories and organizations, SSH signing key endpoints, and repository tarball and zipball archive endpoints (#454, #460, #473, #492)
- Added **Google Calendar** single-event GET, PATCH, and PUT, client IDs, strict scopes, incremental synchronization, and watch channels (#524, #530, #532)
- Added **Gmail `users.getProfile`** for mailbox sync (#491)
- Added **Outlook** mail folders, delta sync, `changeKey`, and raw MIME to the Microsoft emulator, and the optional `xms_edov` claim in ID tokens (#494, #462)
- Added **Slack** Events API app subscriptions, `bots.info` metadata, `response_url_base`, `usergroups.*` endpoints, `users.conversations`, `search.messages`, and `search.all` (#493, #527, #528)
- Added **S3 conditional request headers and byte ranges** to the AWS emulator (#465)
- Added **Twilio available phone number search** (#470)
- Added a **concurrent stdio transport** and 2026-07-28 protocol support to the MCP server (#468)
- Added a **WebAuthn playground** to the docs site (#481)

### Improvements

- Included documented **Responses API** fields and deterministic obfuscation in `@emulators/ai` replies (#523)
- Streamed **Gemini** replies with a terminal frame, usage details, and `thoughtSignature` (#525)
- Accepted a form-encoded **Slack** token at the shared auth boundary (#522)
- Included organization repositories in **GitHub** `GET /user/repos`, and pull requests in the issues list (#429)
- Rewrote the **AI emulator docs** into tables and lists (#420)

### Bug Fixes

- Fixed `/v1/responses` in `@emulators/ai` to accept the **`namespace` tools** that Codex sends (#457)
- Fixed `/v1/messages` in `@emulators/ai` to accept the **`role: "system"` turns** that Claude Code sends (#458)
- Bounded **Message Batch results** by bytes in `@emulators/ai` (#471)
- Fixed **Stripe webhook bodies** to be Event objects (#456)
- Fixed **Slack Web API methods** to accept GET requests (#455)
- Fixed **Slack** `parent_user_id`, attachment block actions, `alt_txt` uploads, and members paging (#467)
- Fixed **Slack conversation history and replies** to honor `oldest`, `latest`, and `inclusive` (#521)
- Pinned resolved **Slack event receiver addresses** and redacted nested message file shares (#498)
- Fixed **core adapter state** to persist after any request that changes it (#472)
- Fixed **HEAD requests** in core to omit response bodies (#520)
- Fixed **GitHub App webhook delivery IDs** to use a GUID (#464)
- Bounded **GitHub archive** path metadata, generated directories, and tree writer paths (#497)
- Fixed **Linear entity webhook payloads** to include `actor.type` (#463)
- Fixed **Twilio Messaging Service** `fallbackUrl` persistence and single-service number uniqueness (#513)
- Fixed **Twilio Messaging Service sends** without `From` to return accepted (#519)
- Fixed **Twilio callback signing** to strip the `#fragment`, and delivered status callbacks asynchronously (#514)
- Fixed **Expo push recipients** to be counted before messages are expanded (#496)
- Bounded **Shopify storefront** scalar inputs and enforced incremental response budgets (#499)
- Bounded retained **Microsoft mail delta snapshots** globally and per mailbox (#500)
- Fixed **Microsoft mail previews** to skip a tag's attributes in one step (#554)

### Contributors

- @Railly
- @lahfir
- @ctate

<!-- release:end -->

## 0.15.0

### New Features

- Added **OpenAI and xAI image generation** to `@emulators/ai` (`images/generations` and `images/edits`) with deterministic PNG, JPEG, WebP, GIF, and SVG output, streamed partial images, multipart and JSON edits, and task-based rule matching (#423)
- Added **OpenAI and ElevenLabs audio** to `@emulators/ai`, covering OpenAI speech (file and SSE), transcriptions, translations, Chat Completions audio input and output, and ElevenLabs text to speech and speech to text (#424)
- Added **OpenAI, xAI, and Veo video jobs** (Gemini API and Vertex AI) to `@emulators/ai` with a deterministic poll state machine, H.264 MP4 output, and `video` and `video_error` rule events (#425)
- Added **decision models** to `@emulators/ai` for OpenAI, Gemini, TypeSafe (including zstd request bodies), OpenRouter, and Perplexity, with deterministic probabilities and scripted decision rules (#426)
- Added **Gemini `generateContent` and `streamGenerateContent`** to `@emulators/ai` with text, function calling, structured output, thoughts, and `IMAGE` and `AUDIO` response modalities (#427)
- Added the **AI Gateway protocol** (`/v4/ai` across language, image, speech, transcription, video, and decisions) and **Chat Completions image output** (`message.images`) to `@emulators/ai` (#434)
- Added an **in-browser emulator playground** at `/playground` running all emulators in a service worker with request consoles and five interactive flows, plus a combined Next.js example app in `examples/playground` (#412)

### Improvements

- Added **`fallbackUser`** to framework adapter entries so embedded emulators can map unknown bearer tokens to a default user (#412)
- Updated the **docs site** with the Vercel Labs header lockup and OG card generator using content-hashed image URLs (#440, #441, #442, #443)

### Bug Fixes

- Sandboxed **uploaded files** served by Vercel Blob, S3, Google Drive, and Slack via `c.file`, setting `X-Content-Type-Options: nosniff` and `Content-Security-Policy: sandbox` for HTML, XML, XSL, RDF, SVG, and untyped responses (#412)
- Validated **OAuth callback redirect URIs** against registered clients in Apple, GitHub, Google, Slack, and Vercel, and restricted `form_post` actions and Stripe checkout cancel links to `http` and `https` URLs (#412)
- Fixed **multipart field parsing** in `@emulators/ai` to append repeated fields in place instead of copying on each repeat (#439)

### Contributors

- @lahfir
- @ctate

## 0.14.0

### New Features

- Added the **AI emulator** (`@emulators/ai`) with an engine, SSE writer, seeded rules, attachment decoding, and Chat Completions, Responses, and Anthropic Messages codecs, so the OpenAI and Anthropic SDKs run against deterministic local endpoints (#339, #340, #341, #345)
- Registered the **ai service** with data and control routes, an inspector, startup hints, and contract tests that drive the OpenAI and AI SDKs (#342)
- Added an **external backend** option so the AWS emulator forwards S3, SQS, IAM, STS, and KMS to an AWS-compatible endpoint while Cognito and the inspector stay local (#411)
- Added **STS web identity and KMS encryption** to the AWS emulator (#398)
- Added **opt-in Stripe API key checks** (#390)
- Matched **GitHub** visibility, OAuth revocation, and token handling to the real API (#388)
- Matched **Okta** sign-in, session revocation, and token handling to the real API (#389)
- Matched **Linear** webhook deliveries and the Agent Interaction API (#394)
- Refused **Twilio** messages and calls from inactive accounts (#392)

### Improvements

- Added **opt-in service settings** to core so plugins can opt out of rate limiting, abort on client disconnect, and render their own error bodies; rate limits, auth errors, and unmatched routes now share one renderer (#338)
- Rejected unknown **Slack** tokens in strict mode, added `auth.revoke`, and accepted `markdown_text` in chat writes (#391, #407)
- Added a **MongoDB Atlas agent skill** (#395)
- Improved **docs accessibility** and the chat input's `field-sizing` behavior (#356)
- Type-checked with **tsc-ts** (#355)

### Bug Fixes

- Fixed **core route patterns** so trailing and inner `*` match as wildcards while a star inside a segment stays literal (#408)
- Fixed **default base URLs** to advertise the listening host instead of localhost when a specific address is bound (#409)
- Fixed **busy port detection** so an emulator no longer starts on a port it does not own (#410)
- Redacted **AWS backend credentials** from the inspector and client-facing errors, and rejected URL userinfo at startup (#414)

### Contributors

- @lahfir
- @ctate
- @Railly

## 0.13.1

### Improvements

- Upgraded the build to **TypeScript 7**, with `tsc` emitting package declarations and `rolldown-plugin-dts` bundling the `emulate` API types. `@emulators/*` packages now ship one `.d.ts` file per module instead of a single bundled file; the `types` entry points and exported types are unchanged (#346)
- Kept **declarations current in watch mode** so `dev` builds re-emit types when type-only source files change (#352)

### Contributors

- @ctate

## 0.13.0

### New Features

- Added **local MCP server** with `npx emulate mcp` so agents can list services, create configurations, and start or stop emulators through shared CLI tools (#331)

### Improvements

- Centralized **CLI commands and startup lifecycle** to keep options, startup readiness, and shutdown behavior consistent across CLI and MCP entry points (#332)

### Contributors

- @lahfir

## 0.12.3

### New Features

- Added **AWS Cognito** User Pools, signed tokens, local OAuth flows, and Identity Pool credentials with SDK coverage
- Added **Slack interactivity** with signed button and modal callbacks, response URLs, and modal acknowledgements
- Added **Slack lifecycle and event simulation** for app uninstall, event retries, Slack Connect fixtures, channel privacy changes, and app-mention callbacks (#307)
- Added **Resend recipient restrictions** with persisted send attempts while preserving idempotency and batch behavior

### Improvements

- Added **Google OAuth credential validation** with opt-in token and scope checks that preserve permissive defaults
- Added **SQS JSON protocol** support for current AWS SDK clients (#305)
- Improved **Slack event payloads** with routing fields, bot identity, and bot departure events
- Added **GitHub check-run pagination** (#308)

### Bug Fixes

- Fixed **GitHub check App identity** preservation (#306)
- Fixed **Vercel Blob direct HTTP behavior** for uploads, listings, deletes, and multipart requests (#304)
- Protected **Resend authentication cookies** in the magic-link example and documented authentication rate limiting (#303)

### Contributors

- @ctate
- @scotttrinh
- @ikatkov
- @marcusschiesser
- @aneiasovbb

## 0.12.2

### Improvements

- **Vercel Blob route organization** splits uploads, listings, deletes, content delivery, and shared helpers into focused modules while preserving existing behavior (#299)

### Testing

- Expanded **Vercel Blob coverage** for multipart uploads, browser tokens, private stores, content delivery, authentication, and legacy compatibility, with expected failures documenting unsupported behavior (#278)

### Contributors

- @scotttrinh

## 0.12.1

### Bug Fixes

- Fixed **emulator network exposure** by binding built-in and custom HTTP listeners to IPv4 loopback (`127.0.0.1`) by default. Container and remote workflows can opt into network access with `--host 0.0.0.0` or `hostname: '0.0.0.0'` (#276)

## 0.12.0

### New Features

- **Custom stateful HTTP APIs** let projects define typed emulators with seeds, reset, snapshots, and optional persistence, then reuse the same definitions in tests and Next.js or Nuxt adapters (#268)
- **Custom API development workflow** adds `npx emulate init --custom inventory`, TypeScript and JavaScript configuration, watch mode, and request, route, and state inspection alongside built-in services (#268)

### Improvements

- **Slack event signatures** use the configured `slack.signing_secret` to send Slack-compatible timestamp and signature headers (#266)
- **Slack event envelopes** include the installation team, unique event ID, and event timestamp for routing and deduplication (#267)

### Contributors

- @ctate
- @K-Mistele
- @Railly

## 0.11.2

### New Features

- **GitHub raw media negotiation** adds Accept-based binary responses for Contents and README endpoints (#237)
- **Google Calendar discovery** adds an unauthenticated Calendar v3 discovery document for local clients (#238)
- **GitHub organization membership seeding** adds `orgs[].members` configuration with member and admin roles (#240)
- **Resend idempotency keys** make email and batch sends replayable without duplicate records or webhooks (#239)

### Improvements

- **Slack message limits** enforce Slack's 40,000-character limit with safe truncation and warning metadata (#244)
- **Google OIDC verification** issues RS256-signed ID tokens and exposes the matching JWKS endpoint (#247)
- **Configuration examples and service docs** now reflect the current emulator registry and CLI options (#248)

### Bug Fixes

- Fixed **GitHub Checks** list endpoints for slash-containing branch and tag refs (#246)
- Fixed **GitHub App installation writes** to authenticate as the App bot for organization installations (#242)
- Fixed **AWS S3** uploads, copies, and downloads to preserve arbitrary binary payloads (#241, #245)
- Fixed **Microsoft refresh tokens** to remain bound to the OAuth client that issued them (#243)

## 0.11.1

### Improvements

- **Vercel v7 deployment listing** adds authenticated `GET /v7/deployments` with commit-SHA filtering across projects, team scoping, and pagination (#234)

## 0.11.0

### New Features

- **Persistent adapter runtime** shares state handling across the Next.js and Nuxt adapters, including atomic initialization and generated GitHub App key persistence across cold starts
- **Linear issue priority labels** expose the derived `priorityLabel` alongside numeric issue priority in queries and mutations
- **GitHub installation-token inspection** exposes secret-free metadata for minted App installation tokens, including permissions, repository access, expiry, and lifecycle status

### Contributors

- @ctate
- @Railly

## 0.10.0

### New Features

- **Expanded GitHub repository APIs** add stateful contents, README, commits, comparisons, raw file downloads, Git Data shapes, branch isolation, and commit-producing file writes (#191)
- **Generated GitHub App keys** let `createEmulator` generate RSA private keys for GitHub Apps that omit `private_key`, expose generated material through `generatedSecrets`, and preserve it across resets (#200)

### Bug Fixes

- Fixed **Stripe webhook signatures** to send Stripe-compatible `Stripe-Signature` headers over the raw request body (#198)
- Fixed **GitHub App JWT verification** for documented PKCS#1 keys and PKCS#8 keys by deriving public key material before verification (#199)

### Contributors

- @ctate
- @EfeDurmaz16
- @Railly
- @sidpalas

## 0.9.0

### New Features

- **Nuxt emulator adapter** — new `@emulators/adapter-nuxt` package for embedding emulators in Nuxt apps, with Nuxt server route handling, persistence, response rewriting, and Nitro tracing support (#188)
- **Nuxt embedded example** — added `examples/nuxt-embedded` demonstrating same-origin OAuth flows (GitHub + Google), a catch-all emulate server route, and cookie-based sessions (#188)

### Improvements

- **Nuxt docs and agent guidance** — documented Nuxt setup across the README, docs site, and agent skills (#188)

### Contributors

- @ctate

## 0.8.0

### New Features

- **Twilio emulator** — local Twilio API emulation with accounts, phone numbers, messages, calls, conversations, messaging services, Verify flows, simulator endpoints, SDK conformance tests, and inspector support (#185)
- **Twilio SMS verification example** — working Next.js example for SMS verification with the Twilio emulator and local session handling (#186)

### Improvements

- **Twilio docs and agent guidance** — added README, docs site, and skill coverage for local Twilio development (#185, #186)

### Contributors

- @ctate

## 0.7.0

### New Features

- **Linear emulator** — stateful Linear GraphQL API emulation with seeded organizations, users, teams, workflow states, issues, comments, labels, projects, cycles, OAuth apps, tokens, webhooks, agent sessions, and local inspector support (#180)

### Improvements

- **Linear docs and agent guidance** — added README, docs site, programmatic API, and skill coverage for Linear API, OAuth, and webhook testing (#180)

### Contributors

- @ctate

## 0.6.1

### New Features

- **Vercel Blob emulator** — local emulation for Vercel Blob store operations, including uploads, downloads, listings, deletes, copy support, and inspector visibility (#175)

### Improvements

- **Vercel Blob examples** — added and hardened an example app that exercises upload sharing URL handling

### Contributors

- @ctate

## 0.6.0

### New Features

- **Expanded Slack emulator support** — stateful Slack writes for rich chat messages, updates, deletes, permalinks, ephemeral and scheduled messages, conversations and DMs, OAuth installs and scopes, user profiles and presence, modern file uploads, pins and bookmarks, App Home views, modals, inspector tabs, event delivery visibility, docs, and coverage matrix (#152-#164)

### Improvements

- **Slack SDK coverage** — added Slack WebClient conformance tests and route coverage for the supported Slack Web API surface (#152-#164)
- **Slack docs** — audited README, package docs, web docs, skill guidance, CLI seed output, strict scope notes, and unsupported Slack families against the implemented surface (#164)

### Contributors

- @ctate

## 0.5.0

### New Features

- **Clerk emulator** — local emulation of Clerk authentication and session management (#38)
- **Portless integration** — embed emulators directly in your app without dedicated ports, with base URL override support (#78)
- **Google `hd` claim** — hosted domain claim in ID tokens and userinfo for Google OAuth (#73)
- **Stripe Checkout example** — full working example of Stripe Checkout with the Stripe emulator (#82)
- **Resend magic link example** — working example of Resend magic link authentication flow (#51)
- **Docs landing page** — new landing page for the docs site (#81)

### Improvements

- **Unified UI design system** — all emulator UIs now share a consistent design system with CI quality checks (#50)
- **Stripe** — added customer sessions and payment methods API (#47)

### Bug Fixes

- Fixed **AWS S3** emulator compatibility with the official AWS SDK wire format (#65, #69)
- Fixed **Resend** email inbox links not being clickable in preview (#80)

### Contributors

- @ctate
- @disintegrator
- @jlucaso1
- @Railly
- @tmm

## 0.4.1

### Bug Fixes

- Include README in all `@emulators/*` npm packages

## 0.4.0

### New Features

- **Next.js adapter** — embed emulators directly in your Next.js app via `@emulators/adapter-next`, solving the Vercel preview deployment problem where OAuth callback URLs change with every deployment (#43)
- **MongoDB Atlas emulator** — local emulation of MongoDB Atlas with Data API support (#18)
- **Stripe emulator** — local emulation of Stripe billing and payment APIs (#4)
- **Resend emulator** — local emulation of the Resend email API (#7)
- **Okta emulator** — local emulation of Okta authentication and OIDC flows (#32)

### Improvements

- **Microsoft Entra ID** — added v1 OAuth token endpoint and Microsoft Graph `/users/{id}` route (#30)

### Bug Fixes

- Fixed multiple bugs, security hardening, and quality improvements across all emulators (#37)

### Contributors

- @AmorosoDavid12
- @ctate
- @jk4235
- @mvanhorn
