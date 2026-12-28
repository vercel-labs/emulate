import type { ServicePlugin, Store, AppKeyResolver, AuthFallback, WebhookDispatcher } from "@emulators/core";

export interface PreparedServiceSeed {
  config: Record<string, unknown>;
  generatedSecrets: Array<{
    kind: string;
    id: string;
    label: string;
    value: string;
  }>;
}

export interface LoadedService {
  plugin: ServicePlugin;
  seedFromConfig?(store: Store, baseUrl: string, config: unknown, webhooks?: WebhookDispatcher): void;
  createAppKeyResolver?(store: Store): AppKeyResolver;
  prepareSeed?(config: Record<string, unknown>): Promise<PreparedServiceSeed>;
}

export interface ServiceEntry {
  label: string;
  endpoints: string;
  load(): Promise<LoadedService>;
  defaultFallback(svcSeedConfig?: Record<string, unknown>): AuthFallback;
  initConfig: Record<string, unknown>;
}

const SERVICE_NAME_LIST = [
  "vercel",
  "github",
  "google",
  "slack",
  "apple",
  "microsoft",
  "okta",
  "aws",
  "resend",
  "stripe",
  "mongoatlas",
  "clerk",
  "linear",
  "twilio",
  "auth0",
  "ai",
  "expo",
  "webauthn",
  "shopify",
] as const;
export type ServiceName = (typeof SERVICE_NAME_LIST)[number];
export const SERVICE_NAMES: readonly ServiceName[] = SERVICE_NAME_LIST;

export const SERVICE_REGISTRY: Record<ServiceName, ServiceEntry> = {
  vercel: {
    label: "Vercel REST API emulator",
    endpoints:
      "projects, deployments, domains, env vars, users, teams, file uploads, protection bypass, blob storage, OAuth device authorization",
    async load() {
      const mod = await import("@emulators/vercel");
      return { plugin: mod.vercelPlugin, seedFromConfig: mod.seedFromConfig };
    },
    defaultFallback(cfg) {
      const firstLogin = (cfg?.users as Array<{ username?: string }> | undefined)?.[0]?.username ?? "admin";
      return { login: firstLogin, id: 1, scopes: [] };
    },
    initConfig: {
      vercel: {
        users: [{ username: "developer", name: "Developer", email: "dev@example.com" }],
        teams: [{ slug: "my-team", name: "My Team" }],
        projects: [{ name: "my-app", team: "my-team", framework: "nextjs" }],
        integrations: [
          {
            client_id: "oac_example_client_id",
            client_secret: "example_client_secret",
            name: "My Vercel App",
            redirect_uris: ["http://localhost:3000/api/auth/callback/vercel"],
          },
        ],
      },
    },
  },

  github: {
    label: "GitHub REST API emulator",
    endpoints:
      "users, repos, issues, PRs, comments, reviews, labels, milestones, branches, git data, orgs, teams, releases, webhooks, search, actions, checks, rate limit",
    async load() {
      const mod = await import("@emulators/github");
      return {
        plugin: mod.githubPlugin,
        seedFromConfig: mod.seedFromConfig,
        prepareSeed: mod.prepareSeed,
        createAppKeyResolver: mod.createAppKeyResolver,
      };
    },
    defaultFallback(cfg) {
      const firstLogin = (cfg?.users as Array<{ login?: string }> | undefined)?.[0]?.login ?? "admin";
      return { login: firstLogin, id: 1, scopes: ["repo", "user", "admin:org", "admin:repo_hook"] };
    },
    initConfig: {
      github: {
        users: [
          {
            login: "octocat",
            name: "The Octocat",
            email: "octocat@github.com",
            bio: "I am the Octocat",
            company: "GitHub",
            location: "San Francisco",
          },
        ],
        orgs: [
          {
            login: "my-org",
            name: "My Organization",
            description: "A test organization",
            members: [{ login: "octocat", role: "admin" }],
          },
        ],
        repos: [
          {
            owner: "octocat",
            name: "hello-world",
            description: "My first repository",
            language: "JavaScript",
            topics: ["hello", "world"],
            auto_init: true,
          },
          {
            owner: "my-org",
            name: "org-repo",
            description: "An organization repository",
            language: "TypeScript",
            auto_init: true,
          },
        ],
        oauth_apps: [
          {
            client_id: "Iv1.example_client_id",
            client_secret: "example_client_secret",
            name: "My App",
            redirect_uris: ["http://localhost:3000/api/auth/callback/github"],
          },
        ],
      },
    },
  },

  google: {
    label: "Google OAuth 2.0 / OpenID Connect + Gmail, Calendar, and Drive emulator",
    endpoints:
      "OAuth authorize, token exchange, userinfo, RS256 OIDC discovery and JWKS, token revocation, Gmail messages/drafts/threads/labels/history/settings, Calendar discovery/lists/events/freebusy, Drive files/uploads",
    async load() {
      const mod = await import("@emulators/google");
      return { plugin: mod.googlePlugin, seedFromConfig: mod.seedFromConfig };
    },
    defaultFallback(cfg) {
      const firstEmail = (cfg?.users as Array<{ email?: string }> | undefined)?.[0]?.email ?? "testuser@gmail.com";
      return { login: firstEmail, id: 1, scopes: ["openid", "email", "profile"] };
    },
    initConfig: {
      google: {
        users: [
          {
            email: "testuser@example.com",
            name: "Test User",
            picture: "https://lh3.googleusercontent.com/a/default-user",
            email_verified: true,
          },
        ],
        oauth_clients: [
          {
            client_id: "example-client-id.apps.googleusercontent.com",
            client_secret: "GOCSPX-example_secret",
            name: "Code App (Google)",
            redirect_uris: ["http://localhost:3000/api/auth/callback/google"],
          },
        ],
        labels: [
          {
            id: "Label_ops",
            user_email: "testuser@example.com",
            name: "Ops/Review",
            color_background: "#DDEEFF",
            color_text: "#111111",
          },
        ],
        messages: [
          {
            id: "msg_welcome",
            user_email: "testuser@example.com",
            from: "welcome@example.com",
            to: "testuser@example.com",
            subject: "Welcome to the Gmail emulator",
            body_text: "You can now test Gmail, Calendar, and Drive flows locally.",
            label_ids: ["INBOX", "UNREAD", "CATEGORY_UPDATES"],
            date: "2025-01-04T10:00:00.000Z",
          },
        ],
        calendars: [
          {
            id: "primary",
            user_email: "testuser@example.com",
            summary: "testuser@example.com",
            primary: true,
            selected: true,
            time_zone: "UTC",
          },
        ],
        calendar_events: [
          {
            id: "evt_kickoff",
            user_email: "testuser@example.com",
            calendar_id: "primary",
            summary: "Project Kickoff",
            start_date_time: "2025-01-10T09:00:00.000Z",
            end_date_time: "2025-01-10T09:30:00.000Z",
          },
        ],
        drive_items: [
          {
            id: "drv_docs",
            user_email: "testuser@example.com",
            name: "Docs",
            mime_type: "application/vnd.google-apps.folder",
            parent_ids: ["root"],
          },
        ],
      },
    },
  },

  slack: {
    label: "Slack API emulator",
    endpoints:
      "auth, chat, conversations, users, profiles, presence, files, pins, bookmarks, views, search, reactions, team, OAuth, incoming webhooks, inspector",
    async load() {
      const mod = await import("@emulators/slack");
      return { plugin: mod.slackPlugin, seedFromConfig: mod.seedFromConfig };
    },
    defaultFallback() {
      return {
        login: "U000000001",
        id: 1,
        scopes: [],
      };
    },
    initConfig: {
      slack: {
        team: { name: "My Workspace", domain: "my-workspace" },
        users: [
          {
            name: "developer",
            real_name: "Developer",
            email: "dev@example.com",
            profile: {
              title: "Local Developer",
              status_text: "Testing locally",
              status_emoji: ":computer:",
            },
            presence: "active",
          },
        ],
        channels: [
          { name: "general", topic: "General discussion" },
          { name: "random", topic: "Random stuff" },
        ],
        bots: [{ name: "my-bot" }],
        oauth_apps: [
          {
            client_id: "12345.67890",
            client_secret: "example_client_secret",
            app_id: "A000000001",
            name: "My Slack App",
            redirect_uris: ["http://localhost:3000/api/auth/callback/slack"],
            scopes: [
              "chat:write",
              "channels:read",
              "channels:history",
              "channels:join",
              "channels:manage",
              "channels:write",
              "groups:read",
              "groups:history",
              "groups:write",
              "im:read",
              "im:history",
              "im:write",
              "mpim:read",
              "mpim:history",
              "mpim:write",
              "users:read",
              "users:read.email",
              "users.profile:read",
              "users.profile:write",
              "users:write",
              "files:read",
              "files:write",
              "pins:read",
              "pins:write",
              "bookmarks:read",
              "bookmarks:write",
              "reactions:read",
              "reactions:write",
              "team:read",
              "usergroups:read",
              "usergroups:write",
            ],
            user_scopes: ["users:read", "users.profile:read", "search:read"],
            bot_name: "my-bot",
          },
        ],
        strict_scopes: false,
      },
    },
  },

  apple: {
    label: "Apple Sign In / OAuth emulator",
    endpoints: "OAuth authorize, token exchange, JWKS",
    async load() {
      const mod = await import("@emulators/apple");
      return { plugin: mod.applePlugin, seedFromConfig: mod.seedFromConfig };
    },
    defaultFallback(cfg) {
      const firstEmail = (cfg?.users as Array<{ email?: string }> | undefined)?.[0]?.email ?? "testuser@icloud.com";
      return { login: firstEmail, id: 1, scopes: ["openid", "email", "name"] };
    },
    initConfig: {
      apple: {
        users: [{ email: "testuser@icloud.com", name: "Test User" }],
        oauth_clients: [
          {
            client_id: "com.example.app",
            team_id: "TEAM001",
            name: "My Apple App",
            redirect_uris: ["http://localhost:3000/api/auth/callback/apple"],
          },
        ],
      },
    },
  },

  microsoft: {
    label: "Microsoft Entra ID OAuth 2.0 / OpenID Connect + Outlook mail, Teams Graph, and Bot Framework emulator",
    endpoints:
      "OAuth authorize, token exchange, userinfo, OIDC discovery, Graph /me, /users, Outlook mail folders, messages, drafts, sendMail, delta sync, raw MIME, Teams, channels, chats, messages, subscriptions, Bot Framework v3, incoming webhooks, simulators, inspector",
    async load() {
      const mod = await import("@emulators/microsoft");
      return { plugin: mod.microsoftPlugin, seedFromConfig: mod.seedFromConfig };
    },
    defaultFallback(cfg) {
      const firstEmail = (cfg?.users as Array<{ email?: string }> | undefined)?.[0]?.email ?? "testuser@outlook.com";
      return { login: firstEmail, id: 1, scopes: ["openid", "email", "profile", "User.Read"] };
    },
    initConfig: {
      microsoft: {
        allowed_callback_hosts: ["localhost", "127.0.0.1"],
        users: [{ email: "testuser@outlook.com", name: "Test User" }],
        oauth_clients: [
          {
            client_id: "example-client-id",
            client_secret: "example-client-secret",
            name: "My Microsoft App",
            redirect_uris: ["http://localhost:3000/api/auth/callback/microsoft-entra-id"],
          },
        ],
        teams: [
          {
            display_name: "Engineering",
            description: "Default engineering team",
            channels: [{ display_name: "General", description: "General team channel" }],
          },
        ],
      },
    },
  },

  okta: {
    label: "Okta OAuth 2.0 / OpenID Connect + management API emulator",
    endpoints:
      "OIDC discovery, JWKS, OAuth authorize/token/userinfo/introspect/revoke/logout, users, groups, apps, authorization servers",
    async load() {
      const mod = await import("@emulators/okta");
      return { plugin: mod.oktaPlugin, seedFromConfig: mod.seedFromConfig };
    },
    defaultFallback(cfg) {
      const firstLogin =
        (cfg?.users as Array<{ login?: string; email?: string }> | undefined)?.[0]?.login ??
        (cfg?.users as Array<{ login?: string; email?: string }> | undefined)?.[0]?.email ??
        "testuser@okta.local";
      return { login: firstLogin, id: 1, scopes: ["openid", "profile", "email", "groups"] };
    },
    initConfig: {
      okta: {
        users: [{ login: "testuser@okta.local", email: "testuser@okta.local", first_name: "Test", last_name: "User" }],
        groups: [{ name: "Everyone", description: "All users", type: "BUILT_IN", okta_id: "00g_everyone" }],
        authorization_servers: [{ id: "default", name: "default", audiences: ["api://default"] }],
        oauth_clients: [
          {
            client_id: "okta-test-client",
            client_secret: "okta-test-secret",
            name: "Sample OIDC Client",
            redirect_uris: ["http://localhost:3000/callback"],
            auth_server_id: "default",
          },
        ],
      },
    },
  },

  aws: {
    label: "AWS cloud service emulator",
    endpoints:
      "S3 (buckets, objects), SQS (queues, messages), Cognito (User Pools, OAuth, JWTs, Identity Pools), IAM (users, roles, access keys), STS (assume role, web identity, caller identity), KMS (keys, encrypt, decrypt)",
    async load() {
      const mod = await import("@emulators/aws");
      return { plugin: mod.awsPlugin, seedFromConfig: mod.seedFromConfig };
    },
    defaultFallback() {
      return { login: "admin", id: 1, scopes: ["s3:*", "sqs:*", "iam:*", "sts:*"] };
    },
    initConfig: {
      aws: {
        region: "us-east-1",
        s3: { buckets: [{ name: "my-app-bucket" }, { name: "my-app-uploads" }] },
        sqs: { queues: [{ name: "my-app-events" }, { name: "my-app-dlq" }] },
        iam: {
          users: [{ user_name: "developer", create_access_key: true }],
          roles: [{ role_name: "lambda-execution-role", description: "Role for Lambda function execution" }],
        },
      },
    },
  },
  resend: {
    label: "Resend email API emulator",
    endpoints: "emails with idempotency, recipient restrictions, send attempts, domains, contacts, API keys, inbox UI",
    async load() {
      const mod = await import("@emulators/resend");
      return { plugin: mod.resendPlugin, seedFromConfig: mod.seedFromConfig };
    },
    defaultFallback() {
      return { login: "re_test_admin", id: 1, scopes: [] };
    },
    initConfig: {
      resend: {
        domains: [{ name: "example.com", region: "us-east-1" }],
        contacts: [{ email: "test@example.com", first_name: "Test", last_name: "User" }],
      },
    },
  },
  stripe: {
    label: "Stripe payments emulator",
    endpoints:
      "customers, payment methods, customer sessions, payment intents, charges, products, prices, checkout sessions, webhooks",
    async load() {
      const mod = await import("@emulators/stripe");
      return { plugin: mod.stripePlugin, seedFromConfig: mod.seedFromConfig };
    },
    defaultFallback() {
      return { login: "sk_test_admin", id: 1, scopes: [] };
    },
    initConfig: {
      stripe: {
        customers: [{ email: "test@example.com", name: "Test Customer" }],
        products: [{ name: "Pro Plan", description: "Monthly pro subscription" }],
        prices: [{ product_name: "Pro Plan", currency: "usd", unit_amount: 2000 }],
      },
    },
  },
  mongoatlas: {
    label: "MongoDB Atlas service emulator",
    endpoints:
      "Atlas Admin API v2 (projects, clusters, database users, databases, collections), Atlas Data API v1 (findOne, find, insertOne, insertMany, updateOne, updateMany, deleteOne, deleteMany, aggregate)",
    async load() {
      const mod = await import("@emulators/mongoatlas");
      return { plugin: mod.mongoatlasPlugin, seedFromConfig: mod.seedFromConfig };
    },
    defaultFallback() {
      return { login: "admin", id: 1, scopes: [] };
    },
    initConfig: {
      mongoatlas: {
        projects: [{ name: "Project0" }],
        clusters: [{ name: "Cluster0", project: "Project0" }],
        database_users: [{ username: "admin", project: "Project0" }],
        databases: [{ cluster: "Cluster0", name: "test", collections: ["items"] }],
      },
    },
  },
  clerk: {
    label: "Clerk authentication and user management emulator",
    endpoints:
      "OIDC discovery, JWKS, OAuth authorize/token/userinfo, users, email addresses, organizations, memberships, invitations, sessions",
    async load() {
      const mod = await import("@emulators/clerk");
      return { plugin: mod.clerkPlugin, seedFromConfig: mod.seedFromConfig };
    },
    defaultFallback(cfg) {
      const firstEmail =
        (cfg?.users as Array<{ email_addresses?: string[] }> | undefined)?.[0]?.email_addresses?.[0] ??
        "test@example.com";
      return { login: firstEmail, id: 1, scopes: [] };
    },
    initConfig: {
      clerk: {
        users: [
          {
            first_name: "Test",
            last_name: "User",
            email_addresses: ["test@example.com"],
            password: "clerk_test_password",
          },
        ],
        organizations: [
          {
            name: "My Company",
            slug: "my-company",
            members: [{ email: "test@example.com", role: "admin" }],
          },
        ],
        oauth_applications: [
          {
            client_id: "clerk_emulate_client",
            client_secret: "clerk_emulate_secret",
            name: "Emulate App",
            redirect_uris: ["http://localhost:3000/api/auth/callback/clerk"],
          },
        ],
      },
    },
  },
  linear: {
    label: "Linear GraphQL API emulator",
    endpoints:
      "GraphQL, OAuth, issues, teams, users, workflow states, comments, labels, projects, cycles, webhooks, agent sessions and activities, inspector",
    async load() {
      const mod = await import("@emulators/linear");
      return { plugin: mod.linearPlugin, seedFromConfig: mod.seedFromConfig };
    },
    defaultFallback(cfg) {
      const firstEmail = (cfg?.users as Array<{ email?: string }> | undefined)?.[0]?.email ?? "admin@linear.local";
      return { login: firstEmail, id: 1, scopes: [] };
    },
    initConfig: {
      linear: {
        organization: { name: "Acme", url_key: "acme" },
        users: [
          { email: "admin@example.com", name: "Admin User", admin: true },
          { email: "dev@example.com", name: "Developer" },
        ],
        teams: [
          {
            key: "ENG",
            name: "Engineering",
            states: [
              { name: "Backlog", type: "backlog" },
              { name: "Todo", type: "unstarted" },
              { name: "In Progress", type: "started" },
              { name: "Done", type: "completed" },
            ],
          },
        ],
        labels: [
          { name: "Bug", color: "#d92d20", team: "ENG" },
          { name: "Feature", color: "#2563eb", team: "ENG" },
        ],
        issues: [
          {
            team: "ENG",
            title: "Fix local checkout test",
            description: "Reproduce and fix the checkout failure.",
            state: "Todo",
            assignee: "dev@example.com",
            labels: ["Bug"],
          },
        ],
        oauth_apps: [
          {
            client_id: "lin_example_client_id",
            client_secret: "example_client_secret",
            name: "My Linear App",
            redirect_uris: ["http://localhost:3000/api/auth/callback/linear"],
            scopes: ["read", "write", "issues:create", "comments:create"],
            actor: "user",
          },
        ],
        tokens: [
          {
            token: "lin_test_admin",
            user: "admin@example.com",
            scopes: ["read", "write", "issues:create", "comments:create", "admin"],
          },
        ],
        strict_scopes: false,
      },
    },
  },

  twilio: {
    label: "Twilio API emulator",
    endpoints:
      "accounts, API keys, phone numbers, available phone number search, Programmable Messaging, Messaging Services, Verify, Voice, webhooks, simulator, inspector",
    async load() {
      const mod = await import("@emulators/twilio");
      return { plugin: mod.twilioPlugin, seedFromConfig: mod.seedFromConfig };
    },
    defaultFallback(cfg) {
      const account = cfg?.account as { sid?: string } | undefined;
      return {
        login: account?.sid ?? "AC00000000000000000000000000000000",
        id: 1,
        scopes: [],
      };
    },
    initConfig: {
      twilio: {
        account: {
          sid: "AC00000000000000000000000000000000",
          auth_token: "twilio_test_auth_token",
          friendly_name: "Local Twilio Account",
        },
        api_keys: [
          {
            sid: "SK00000000000000000000000000000000",
            secret: "twilio_test_api_secret",
            friendly_name: "Local API Key",
          },
        ],
        phone_numbers: [
          {
            phone_number: "+15551234567",
            friendly_name: "Local SMS and Voice Number",
            sms_url: "http://localhost:3000/api/twilio/sms",
            voice_url: "http://localhost:3000/api/twilio/voice",
          },
        ],
        messaging_services: [
          {
            friendly_name: "Local Messaging Service",
            phone_numbers: ["+15551234567"],
          },
        ],
        verify_services: [
          {
            friendly_name: "Local Verify Service",
            code: "123456",
            default_channel: "sms",
          },
        ],
        conversations: {
          services: [{ friendly_name: "Local Conversations" }],
        },
      },
    },
  },
  auth0: {
    label: "Auth0 OAuth 2.0 / OpenID Connect + management API emulator",
    endpoints:
      "OIDC discovery, JWKS, OAuth authorize/token/userinfo/logout, users, roles, applications, organizations, connections",
    async load() {
      const mod = await import("@emulators/auth0");
      return { plugin: mod.auth0Plugin, seedFromConfig: mod.seedFromConfig };
    },
    defaultFallback(cfg) {
      const firstEmail = (cfg?.users as Array<{ email?: string }> | undefined)?.[0]?.email ?? "dev@example.com";
      return { login: firstEmail, id: 1, scopes: ["openid", "profile", "email", "read:users", "update:users"] };
    },
    initConfig: {
      auth0: {
        tenant: "my-tenant",
        applications: [
          {
            client_id: "auth0-test-client",
            client_secret: "auth0-test-secret",
            name: "Sample Auth0 Application",
            callbacks: ["http://localhost:3000/callback"],
            grant_types: ["authorization_code", "refresh_token", "client_credentials"],
          },
        ],
        users: [{ email: "dev@example.com", name: "Developer", password: "pass" }],
        roles: [{ name: "admin" }],
        connections: [{ name: "Username-Password-Authentication", strategy: "auth0" }],
        apis: [{ audience: "https://api.example.test/", name: "Example API" }],
      },
    },
  },

  ai: {
    label: "AI provider emulator for OpenAI, Anthropic, Gemini, and media, video, and decision APIs",
    endpoints:
      "OpenAI Responses, Chat Completions, Anthropic Messages, Gemini generateContent, OpenAI and xAI images, OpenAI and ElevenLabs audio, OpenAI, xAI, and Veo video jobs, decision models, models list, stored responses, call record, live rules, reset, inspector",
    async load() {
      const mod = await import("@emulators/ai");
      return { plugin: mod.aiPlugin, seedFromConfig: mod.seedFromConfig };
    },
    defaultFallback() {
      return { login: "ai_test", id: 1, scopes: [] };
    },
    initConfig: {
      ai: {
        strict: false,
        timing: { ttftMs: 0, chunkDelayMs: 0 },
        models: ["gpt-x"],
        rules: [
          {
            id: "greeting",
            match: { textContains: "hello" },
            reply: [{ type: "text", text: "Hello from the emulate AI service." }],
          },
        ],
      },
    },
  },
  expo: {
    label: "Expo Push Service emulator",
    endpoints:
      "push send (single, batch, gzip), tickets, receipts, injectable failures, seeded variants, sent-message record, inbox",
    async load() {
      const mod = await import("@emulators/expo");
      return { plugin: mod.expoPlugin, seedFromConfig: mod.seedFromConfig };
    },
    defaultFallback() {
      return { login: "expo_test", id: 1, scopes: [] };
    },
    initConfig: {
      expo: {
        seed: 1,
        devices: [{ token: "ExponentPushToken[test-device]", project: "@acme/app", platform: "ios" }],
        failures: [
          {
            id: "gone",
            match: { token: "ExponentPushToken[gone]" },
            fail: { at: "receipt", error: "DeviceNotRegistered" },
          },
        ],
      },
    },
  },

  webauthn: {
    label: "WebAuthn passkey emulator",
    endpoints: "passkey registration, scoped and discoverable authentication, credential management",
    async load() {
      const mod = await import("@emulators/webauthn");
      return { plugin: mod.webauthnPlugin, seedFromConfig: mod.seedFromConfig };
    },
    defaultFallback() {
      return { login: "webauthn_test", id: 1, scopes: [] };
    },
    initConfig: {
      webauthn: {
        rp_id: "localhost",
      },
    },
  },

  shopify: {
    label: "Shopify Storefront GraphQL API emulator",
    endpoints:
      "Storefront GraphQL (/api/:version/graphql.json), @inContext localization, products, variants, encoded variant matrix, collections, filters, search, predictiveSearch, cart mutations, local checkout UI, menus, pages, blogs, articles, sitemap, metafields, metaobjects, PNG placeholder CDN, inspector",
    async load() {
      const mod = await import("@emulators/shopify");
      return { plugin: mod.shopifyPlugin, seedFromConfig: mod.seedFromConfig };
    },
    defaultFallback() {
      return { login: "shopify_storefront", id: 1, scopes: [] };
    },
    initConfig: {
      shopify: {
        shop: {
          name: "My Local Store",
          currency: "USD",
        },
        products: [
          {
            title: "Classic Hoodie",
            handle: "classic-hoodie",
            vendor: "Acme",
            product_type: "Apparel",
            tags: ["hoodie", "apparel"],
            options: [
              { name: "Color", values: ["Black", "Gray"] },
              { name: "Size", values: ["S", "M", "L"] },
            ],
            price: "68.00",
            inventory_quantity: 10,
          },
          {
            title: "Everyday Cap",
            handle: "everyday-cap",
            vendor: "Acme",
            product_type: "Accessories",
            tags: ["hat", "accessories"],
            price: "28.00",
            inventory_quantity: 15,
          },
        ],
        collections: [
          {
            title: "All Products",
            handle: "all",
            product_handles: ["classic-hoodie", "everyday-cap"],
          },
        ],
        discounts: [{ code: "SAVE10", kind: "PERCENTAGE", value: 10 }],
        storefront_tokens: [{ token: "shptka_emulate_public", kind: "sf_public" }],
      },
    },
  },
};

export const DEFAULT_TOKENS = {
  tokens: {
    test_token_admin: {
      login: "admin",
      scopes: ["repo", "user", "admin:org", "admin:repo_hook"],
    },
    test_token_user1: {
      login: "octocat",
      scopes: ["repo", "user"],
    },
  },
};
