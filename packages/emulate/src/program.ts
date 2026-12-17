import { Command } from "commander";
import { initCommand } from "./commands/init.js";
import { listCommand } from "./commands/list.js";
import { SERVICE_NAMES } from "./registry.js";
import { projectStartCommand } from "./commands/project-start.js";
import { scaffoldCommand } from "./commands/scaffold.js";

declare const PKG_VERSION: string;

export function createProgram(): Command {
  const defaultPort = process.env.EMULATE_PORT ?? process.env.PORT ?? "4000";
  const program = new Command();

  program
    .name("emulate")
    .description("Local drop-in replacement services for CI and no-network sandboxes")
    .version(PKG_VERSION)
    .exitOverride()
    .configureOutput({ outputError: () => {} })
    .addHelpText(
      "after",
      `
Framework adapters:
  Embed emulators in app routes with @emulators/adapter-next or @emulators/adapter-nuxt.
  Docs: https://emulate.dev/docs/nextjs and https://emulate.dev/docs/nuxt

MCP:
  Run 'npx emulate mcp' for stdio tools backed by CLI commands.
  Supports protocol 2026-07-28 and legacy versions. Stop runs immediately,
  list runs alongside a pending start, and other commands queue in order.

Recording traffic:
  Run 'npx emulate record' to proxy a real API and write a seed config when you press Ctrl+C.
  Pass --service github or stripe and --upstream <url>; the proxy passes each request to that API.
  GitHub extraction keeps users, orgs, and repos, and a repo owner is added as a user or org.
  Stripe extraction keeps customers, products, and prices whose product name it can resolve.
  Recorded bodies keep the first 8 KB; JSON bodies past that cap are skipped, and secrets are redacted.
  The output defaults to emulate.config.yaml and is never overwritten without --force.

Networking:
  Built-in and custom listeners bind to 127.0.0.1 by default.
  Use --host 0.0.0.0 for access from containers or other machines.
  createEmulator accepts hostname for the listening address.
  Use --base-url or baseUrl for advertised URLs reachable by those clients.
  Use --tls-cert with --tls-key to serve HTTPS from your own PEM files.
  --base-url still overrides the advertised URL, for a reverse proxy or custom hostname.
  --portless is a separate HTTPS path and cannot be combined with --tls-cert and --tls-key.
  Use --portless with --slug to namespace portless URLs as <service>.<slug>.emulate.localhost.

Custom emulators:
  Build and share emulators for third-party HTTP APIs alongside the built-in services.
  Run 'npx emulate init --custom inventory' to scaffold an emulator, config, and runnable test.
  Adapt the generated inventory routes, state, and test to the provider your app uses.
  Existing YAML, JSON, TypeScript, and JavaScript configs get a service entry when supported.
  For unusual executable configs, init prints the import and service entry to add manually.
  Init prints the test command; use the service URL and Inspector link printed by start for requests.
  Run 'npx emulate start --watch' to reload local modules and inspect requests at /_emulate.
  Creating a missing local import retries a failed reload, including outside the config directory.
  Import defineEmulator, defineConfig, and createEmulator from 'emulate'.
  Test in process with createEmulator({ service: yourDefinition, listen: false }).
  Custom emulators support seeds, reset, snapshots, restore, and opt-in persistence.
  Streamed responses persist state changes during delivery; reset and close cancel active streams before cleanup.
  Appended Set-Cookie headers retain cookies already on a response.
  Config accepts local TypeScript/JavaScript files and installed packages alongside built-ins.
  Node loads TypeScript with tsconfig aliases and source maps; no extra runtime packages are needed.
  Node 26 requires erasable TypeScript; compile enums and parameter properties to JavaScript first.
  Node 24 also supports native TypeScript transforms.
  Successful watch reloads reset the run to seed; auto-detected config files created later also trigger reloads.
  Reload errors keep the previous runner when possible.
  Structured inspection redacts token and secret fields, including access_token and client_secret.
  Framework adapters keep root-relative custom redirects under the service mount.
  Export OPTIONS from the Next.js handler to forward preflight and custom OPTIONS routes.
  Docs: https://emulate.dev/docs/custom-emulators

GitHub API coverage:
  Includes repository contents, raw downloads, raw media negotiation for file Contents and README responses,
  commit history, commit details, ref comparisons, organization membership seeding with member/admin roles,
  and Checks list-by-ref endpoints for branch and tag refs containing slashes.
  Check-run lists paginate with page/per_page (default 30, maximum 100) and Link headers.
  Ref lists filter before pagination; total_count includes all filtered runs.
  Checks retain the authenticated installation's App in API responses and webhooks.
  Suites are separated by App and commit; latest runs are grouped by App and check name.
  User-token checks return app: null; request-body app_id cannot change attribution.
  Inspect minted installation-token metadata at GET /_emulate/installation-tokens.
  A private repository the caller cannot see returns 404, as on GitHub.
  DELETE /applications/:client_id/token and /grant revoke an OAuth app's token or grant.
  Set github.strict_scopes: true to reject tokens the emulator did not issue with 401 Bad credentials.

Linear API coverage:
  Issue queries and mutations include numeric priority and derived priorityLabel fields.

Vercel API coverage:
  GET /v7/deployments lists deployments by commit SHA across a team's projects, with cursor pagination.

AWS API coverage:
  S3 uploads and downloads preserve arbitrary binary payloads, including raw byte lengths and ETags.
  SQS supports current AWS SDK clients using AWS JSON 1.0 at /sqs, alongside XML Query requests.
  Queue operations also accept the returned QueueUrl as the endpoint.
  Cognito User Pools use /cognito-idp and Identity Pools use /cognito-identity with the AWS SDK v3.
  Seed aws.cognito.user_pools and identity_pools; defaults are us-east-1_emulate and app client emulateclient.
  Sign-up, confirmation, password/reset/refresh flows, new-password challenges, and admin user operations are supported.
  Local confirmation codes default to 123456 and appear at /_inspector?tab=cognito; no email/SMS is sent.
  RS256 tokens, discovery, and JWKS use the issuer BASE_URL/cognito-idp/USER_POOL_ID.
  That issuer serves /oauth2/authorize (local user picker), /oauth2/token (code/refresh + S256 PKCE), and /oauth2/userInfo.
  Identity Pools support GetId and GetCredentialsForIdentity with validated User Pool ID tokens.
  STS AssumeRoleWithWebIdentity accepts unsigned requests for seeded roles; ID token signatures are not verified.
  KMS uses AWS JSON 1.1 at /kms for CreateKey, DescribeKey, ListKeys, Encrypt, and Decrypt with symmetric keys.
  Seed aws.kms.keys with key_id, description, and aliases; the default key is alias/emulate-default.
  SRP, MFA, external federation, pool/client management APIs, and IAM policy/signature evaluation are not simulated.
  aws.backend.url forwards S3, SQS, IAM, STS, and KMS to an AWS-compatible endpoint; Cognito stays local.
  The URL cannot include credentials.

Google Calendar events:
  Single events support GET, partial PATCH updates, and full PUT replacements; PUT requires start and end.
  Creation accepts client IDs of 5 to 1024 base32hex characters, and a duplicate ID in one calendar returns 409.
  Writes advance updated and etag; gzip bodies and POST with X-HTTP-Method-Override: PATCH are accepted.
  Recurring event writes return 400 because recurrence expansion and the instances API are not supported.

Google Calendar synchronization:
  Event lists return updated and a final-page nextSyncToken; syncToken returns only changed events.
  Tokens belong to one user and calendar, reject filter parameters with 400, and expire with 410.
  The change log keeps 1,000 entries and 32 MiB per calendar, and a store reset expires every token.

Google Calendar notifications:
  Watch channels send a sync callback on registration and an exists callback after every committed write.
  Callback addresses are validated and pinned. Remote callbacks need HTTPS, and loopback, private, link-local,
  and metadata receivers are refused unless their exact origin is listed in google.calendar_watch_allowed_origins.
  channels/stop needs the matching id and resourceId, and callback failures never undo an event write.

Google Calendar discovery:
  GET /discovery/v1/apis/calendar/v3/rest returns the public discovery document for the emulated Calendar v3 surface.

Google OIDC:
  Discovery advertises RS256 ID tokens, and GET /oauth2/v3/certs returns the RSA public key used to verify them.
  Set google.strict_scopes: true in seed config to validate issued access tokens, expiry, revocation, and method scopes.
  Strict mode returns Google-style 401/403 errors and limits userinfo claims; bearer-token defaults remain permissive.

Resend API coverage:
  POST /emails and POST /emails/batch support 24-hour Idempotency-Key replay without duplicate emails or webhooks.
  Optional resend.allowlist restricts to/cc/bcc recipients; [] rejects all, and omission accepts all.
  Rejected batches create no emails or webhooks. Validated sends record resend.send_attempts in saved state.
  Idempotency replays and malformed requests do not add attempts; rejected sends can be retried with the same key.

Expo Push API coverage:
  POST /--/api/v2/push/send takes one message or an array, to as a token or an array, gzip and deflate bodies included.
  POST /--/api/v2/push/getReceipts returns receipts by ticket id. Ticket ids repeat for the same expo.seed.
  Failure rules in expo.failures inject ticket, receipt, and whole-request errors; a list of faults cycles
  in a seed-shuffled order. Set EXPO_BASE_URL to the emulator URL before importing expo-server-sdk.
  Sent messages at GET /_expo/messages; rules, devices, and reset at /_expo/*; inbox at /inbox.

AI API coverage:
  Serves OpenAI Responses, Chat Completions, Anthropic Messages, and Gemini generateContent, unary and streamed.
  Rules script text, structured output, tool calls, reasoning, refusals, errors, and stream faults.
  A reply event of type run names a command instead of a tool: the request's own shell tool runs it, with
  arguments built from the schema that tool declares.
  A rule may answer a tool result through onResult branches picked by status, exit status, or output text.
  Session title and permission requests that a harness makes for itself get built-in answers.
  ai.harness overrides or turns them off.
  A text rule's reasoningField names where Chat Completions carries its reasoning text: reasoning_content or reasoning.
  Serves OpenAI and xAI image generations and edits with real, deterministic image files; match.task: image scopes rules.
  Serves OpenAI speech, transcription, translation, and Chat Completions audio, plus ElevenLabs speech and transcription.
  Serves OpenAI, xAI, and Veo video jobs; each status read advances a job from queued to in_progress to completed or failed.
  Serves OpenAI, Gemini, TypeSafe, OpenRouter, and Perplexity decision models with deterministic probabilities.
  Serves the Vercel AI Gateway protocol at /v4/ai for @ai-sdk/gateway: text, images, speech, transcription, video, and decisions.
  Rules may list reply variants; ai.random.seed makes the pick repeat on every run.
  ai.timing.ttftMs delays the first byte of every reply, streamed or not.
  ai.timing.chunkDelayMs accepts a list to vary the gap between frames, and structured output streams between JSON tokens.
  With no matching rule, deterministic defaults echo the latest user text, return schema-valid data,
  or generate a forced tool call.
  Set baseURL to http://localhost:<port>/v1 for the openai SDK, @ai-sdk/openai, and compatible providers,
  and to http://localhost:<port> for @anthropic-ai/sdk.
  Any model id and any API key are accepted; keys are never required, stored, or logged.
  A WebSocket on .../responses answers the Responses frames Codex sends before it falls back to HTTP.
  Control calls, rules, and reset at /_ai/calls, /_ai/rules, and /_ai/reset; inspect at /.
  In a project config with services, the seed goes under services.<name>.seed, not a top-level ai block.
  Docs: https://emulate.dev/docs/ai

WebAuthn coverage:
  Serves passkey registration with POST /register/options and POST /register/verify using "none" attestation.
  Supports ES256 and RS256 credentials and enforces single-use challenges plus origin checks against rp_id.
  Signs in with POST /authenticate/options and POST /authenticate/verify, scoped by username or discoverable with {}.
  Lists stored passkeys at GET /credentials and removes one with DELETE /credentials/:id.
  Inspect and try passkeys in a browser at / (?tab=credentials and ?tab=try).
  Set webauthn.rp_id to a domain such as localhost; IP literals and cross-origin payloads are rejected.
  Use http://localhost:<port>, not 127.0.0.1, because WebAuthn rejects IP relying party IDs.
  Test headless flows with createVirtualAuthenticator from @emulators/webauthn.

Shopify Storefront API coverage:
  Serves the full 2026-10 Shopify Storefront GraphQL schema at POST /api/:version/graphql.json (and /api/graphql.json).
  Supports @inContext localization, products, variants, v1_ encoded variant existence/availability, collections,
  faceted ProductFilter filtering, search, predictiveSearch, cart CRUD and discount codes, menus, pages, blogs,
  articles, sitemap, metafields, metaobjects, deterministic PNG placeholders at /cdn/shop/files/*, and a local
  checkout page at /cart/c/:token that decrements tracked inventory and completes the cart.
  Tokenless access, X-Shopify-Storefront-Access-Token, and Shopify-Storefront-Private-Token are accepted by default;
  set shopify.strict_tokens, shopify.strict_scopes, or shopify.strict_coverage to enforce strict validation.
  Use 'npx emulate --service shopify --portless' for https://shopify.emulate.localhost with SDKs that require HTTPS.
  Docs: https://emulate.dev/docs/shopify

Microsoft OAuth, Outlook mail, Teams, and Bot Framework coverage:
  Refresh tokens are bound to the issuing client and require its client_id and client_secret, or client_secret_basic.
  Legacy refresh records without a stored client binding remain supported.
  Outlook mail covers mailFolders, messages, drafts, sendMail, delta sync, and raw MIME under /v1.0/me and /v1.0/users/:userId.
  Microsoft Graph Teams covers teams, channels, members, channel messages and replies, chats, subscriptions, and inspector.
  Bot Framework v3 covers /v3/conversations, activities, members, incoming webhooks, and /_microsoft/simulate/* endpoints.
  Set microsoft.strict_scopes: true in seed config to enforce issued tokens and Microsoft Graph/Bot Framework scopes.
  Set microsoft.allowed_callback_hosts to allow local or specific hosts for Graph /v1.0/subscriptions and Bot Framework messaging_endpoint callbacks.

Webhook signatures:
  Stripe webhook secrets produce a Stripe-Signature header for raw-body verification.
  Slack signing_secret produces X-Slack-Request-Timestamp and X-Slack-Signature for outbound event callbacks.
  The Slack signature covers v0:<timestamp>:<raw-body>; configure the receiver with the same secret.
  Slack callbacks are unsigned when signing_secret is absent or empty.

Available services:
  ${SERVICE_NAMES.join(", ")}
  Run 'npx emulate list' for endpoint summaries.

Configuration:
  Run 'npx emulate init' to create a starter emulate.config.yaml, or pass --seed <file>.
  GitHub App private keys may be omitted for createEmulator; CLI startup generates omitted keys only with
  --generated-secrets-file <path>.

Twilio API coverage:
  Accounts, API keys, phone numbers, available phone number search, Messaging, Verify, Voice, Conversations, webhooks,
  simulators, and inspector. Search numbers to buy with GET
  /2010-04-01/Accounts/{AccountSid}/AvailablePhoneNumbers/{CountryCode}/{Local|Mobile|TollFree}.json.

Slack interactivity:
  Configure slack.oauth_apps[].interactivity_url and slack.signing_secret for signed button and modal callbacks.
  POST /_slack/simulate/block-actions clicks a stored button; POST /_slack/simulate/view-submission submits a modal.
  Button response URLs support private/public replies and source updates for five uses within 30 minutes.
  Modal acknowledgements can close, clear, update, push, or show errors. Triggers expire in 3 seconds by default;
  slack.view_trigger_ttl_seconds can extend their lifetime for local tests.

Slack app lifecycle:
  POST /api/apps.uninstall accepts client_id, client_secret, and a user token or configured development token.
  It revokes the app's OAuth credentials in that workspace and emits app_uninstalled and tokens_revoked.
  Revoked tokens return token_revoked even with permissive authentication. Granular bot tokens return no_permission.
  A new OAuth installation issues fresh credentials; other apps and workspaces are unaffected.

Slack message limits:
  Slack text fields are limited to 40,000 Unicode characters. Longer text is truncated safely,
  and successful Web API responses include message_truncated warning metadata.

Slack user groups:
  POST /api/usergroups.create, update, disable, enable, users.list, and users.update manage user groups.
  Handles are unique among groups, active members, and channels; bots, guests, and external users cannot join.
  Default channels gain group members automatically. Seed slack.usergroups[] with users and channels by name or ID.

Slack channel privacy:
  POST /api/admin.conversations.convertToPrivate and convertToPublic accept channel_id.
  Use a user token for a seeded admin; bot/test tokens and non-admin users are rejected.
  Strict scopes require admin.conversations:write. Conversions update visibility and emit conversion messages.
  DMs, MPIMs, and repeated conversions are rejected; #general cannot become private.
  Enterprise plan, organization installation, and channel-management policies are not simulated.

Slack Connect fixtures:
  Seed slack.users[].team_id to model an external author; is_stranger is an optional fixture flag.
  Channels with external members report is_ext_shared and is_shared; events include is_ext_shared_channel.
  App mentions carry the external author's user_team/source_team while the envelope keeps the receiving team.
  Seed slack.channels[].is_ext_shared for existing shares. Invitation/approval and workspace unlink flows are not simulated.

Slack event callbacks:
  POST /_slack/simulate/event-retry accepts event_id and optional reason (default http_timeout).
  It resends the latest recorded delivery with increasing retry headers and a fresh Slack signature when configured.
  Retries are explicit, target one original subscription, and require retained in-memory delivery history.
  Event callbacks include token, api_app_id, authorizations, team_id, event_id, and event_time.
  The team comes from the presented token's installation, or affected resource or seeded team
  for development tokens. Incoming webhooks use their webhook or target channel team.
  Each logical event has a distinct ID shared across subscriber deliveries.
  chat.postMessage emits app_mention for installed bots mentioned as <@BOT_USER_ID> in joined channels.
  Subscribe to app_mention and invite the bot with conversations.invite. DMs and MPIMs use message events.
  Mention callbacks include api_app_id and retain message and thread identity.
  Each workspace installation receives its own envelope; shared subscriptions can route by api_app_id.
  Without an installation, api_app_id is A000000001. verification_token defaults to emulate-verification-token.
  Inner events include event_ts; message events identify channel, group, im, or mpim in channel_type.
  Issued or seeded bot tokens add stored bot identity to messages, history, and replies.
  Removing an installed bot emits channel_left or group_left with actor_id and event_ts.
`,
    );

  program
    .command("start", { isDefault: true })
    .description("Start the emulator server")
    .option("-p, --port <port>", "Base port", defaultPort)
    .option("--host <host>", "Listening address (use 0.0.0.0 for network access)", "127.0.0.1")
    .option("-s, --service <services>", "Comma-separated services to enable")
    .option("--seed <file>", "Path to seed config file")
    .option("--config <file>", "Path to TypeScript, JavaScript, YAML, or JSON configuration")
    .option("--watch", "Watch imports and fixtures; successful reloads reset state to seed")
    .option("--base-url <url>", "Override advertised base URL (supports {service} template)")
    .option("--portless", "Serve over HTTPS via portless (auto-registers aliases)")
    .option("--slug <slug>", "Namespace slug for portless URLs: <service>.<slug>.emulate.localhost")
    .option("--tls-cert <path>", "Path to TLS certificate PEM file (requires --tls-key)")
    .option("--tls-key <path>", "Path to TLS private key PEM file (requires --tls-cert)")
    .option(
      "--generated-secrets-file <path>",
      "Write service-generated secrets to a new owner-only JSON file (Linux requires setfacl and getfacl)",
    )
    .action(async (opts) => {
      const port = parseInt(opts.port, 10);
      if (Number.isNaN(port) || port < 1 || port > 65535) throw new Error(`Invalid port: ${opts.port}`);
      await projectStartCommand({
        port,
        host: opts.host,
        service: opts.service,
        seed: opts.seed,
        config: opts.config,
        watch: opts.watch,
        baseUrl: opts.baseUrl,
        portless: opts.portless,
        slug: opts.slug,
        generatedSecretsFile: opts.generatedSecretsFile,
        tlsCert: opts.tlsCert,
        tlsKey: opts.tlsKey,
      });
    });

  program
    .command("init")
    .description("Generate a starter config file")
    .option("-s, --service <service>", "Service to generate config for", "all")
    .option("--custom <name>", "Scaffold a third-party API emulator, config, and test")
    .option("--config <file>", "Existing configuration to update when scaffolding a custom API")
    .action((opts) => {
      if (opts.custom) scaffoldCommand(opts.custom, opts.config);
      else initCommand({ service: opts.service });
    });

  program
    .command("list")
    .alias("list-services")
    .description("List available services")
    .option("--config <file>", "Configuration containing custom services")
    .action(async (opts) => {
      await listCommand(opts.config);
    });

  return program;
}
