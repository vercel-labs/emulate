import {
  assertPortFree,
  createServer,
  serve,
  createCustomRuntime,
  restoreTokenMap,
  serializeTokenMap,
  type AppKeyResolver,
  type StoreSnapshot,
  type TokenEntry,
  type EmulatorDefinition,
  type CustomRuntime,
  type CustomRuntimeOptions,
} from "@emulators/core";
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
export {
  defineEmulator,
  type EmulatorDefinition,
  type EmulatorContext,
  type EmulatorSnapshot,
  type InspectorOptions,
  filePersistence,
  type PersistenceAdapter,
} from "@emulators/core";
export { defineConfig, type EmulateConfig, type ServiceConfig } from "./config.js";
import { SERVICE_REGISTRY } from "./registry.js";
export type { ServiceName } from "./registry.js";
import type { ServiceName } from "./registry.js";
import { resolveBaseUrl } from "./base-url.js";
import { aiNetworkWarning, isLoopbackHost } from "./ai-network.js";

export interface SeedConfig {
  tokens?: Record<string, { login: string; scopes?: string[] }>;
  [service: string]: unknown;
}

export interface EmulatorOptions {
  service: ServiceName;
  port?: number;
  /** Listening address. Defaults to IPv4 loopback (127.0.0.1). */
  hostname?: string;
  seed?: SeedConfig;
  baseUrl?: string;
}

export interface GeneratedSecret {
  readonly service: ServiceName;
  readonly kind: string;
  readonly id: string;
  readonly label: string;
  readonly value: string;
}

/**
 * A built-in emulator's state: its store and its token map, which includes tokens
 * minted at run time. JSON-compatible, so it can be saved and restored later.
 */
export interface BuiltinEmulatorSnapshot {
  formatVersion: 1;
  service: ServiceName;
  store: StoreSnapshot;
  tokens: TokenEntry[];
}

export interface Emulator {
  url: string;
  readonly generatedSecrets: readonly GeneratedSecret[];
  reset(): void;
  /** A deep copy of the current state. Webhook subscriptions held by the dispatcher are not included. */
  snapshot(): BuiltinEmulatorSnapshot;
  /** Replaces the current state with a snapshot taken from the same service. */
  restore(snapshot: BuiltinEmulatorSnapshot): void;
  close(): Promise<void>;
}

export interface CustomEmulatorOptions<State extends object> extends CustomRuntimeOptions<NoInfer<State>> {
  service: EmulatorDefinition<State>;
  port?: number;
  /** Listening address. Defaults to IPv4 loopback (127.0.0.1). */
  hostname?: string;
  listen?: boolean;
}

export type CustomEmulator<State extends object> = CustomRuntime<State> & {
  readonly generatedSecrets: readonly GeneratedSecret[];
};

export function createEmulator(options: EmulatorOptions): Promise<Emulator>;
export function createEmulator<State extends object>(
  options: CustomEmulatorOptions<State> & { listen: false },
): Promise<CustomEmulator<State>>;
export function createEmulator<State extends object>(
  options: CustomEmulatorOptions<State> & { listen?: true },
): Promise<CustomEmulator<State> & { url: string }>;
export async function createEmulator(
  options: EmulatorOptions | CustomEmulatorOptions<any>,
): Promise<Emulator | CustomEmulator<any>> {
  if (typeof options.service === "string") return createBuiltinEmulator(options as EmulatorOptions);
  const opts = options as CustomEmulatorOptions<any>;
  if (opts.listen === false)
    return { ...(await createCustomRuntime(opts.service, opts)), generatedSecrets: Object.freeze([]) };
  let runtime: CustomRuntime | undefined;
  await assertPortFree(opts.hostname, opts.port ?? 4000);
  const server = serve({
    fetch: (request) => (runtime ? runtime.fetch(request) : Response.json({ error: "Starting" }, { status: 503 })),
    port: opts.port ?? 4000,
    hostname: opts.hostname,
  });
  try {
    await waitForListening(server);
    const address = server.address();
    const port = address && typeof address === "object" ? address.port : (opts.port ?? 4000);
    const baseUrl = resolveBaseUrl({
      service: opts.service.name,
      port,
      baseUrl: opts.baseUrl,
      hostname: opts.hostname,
    });
    runtime = await createCustomRuntime(opts.service, { ...opts, baseUrl });
    let closing: Promise<void> | undefined;
    return {
      ...runtime,
      url: baseUrl,
      generatedSecrets: Object.freeze([]),
      close() {
        return (closing ??= (async () => {
          const stopping = closeHttpServer(server);
          const results = await Promise.allSettled([runtime!.close(), stopping]);
          const failures = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
          if (failures.length)
            throw new AggregateError(
              failures.map((r) => r.reason),
              "Could not close emulator",
            );
        })());
      },
    };
  } catch (error) {
    await closeHttpServer(server);
    throw error;
  }
}

export function waitForListening(server: Server): Promise<void> {
  if (server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const ready = () => {
      server.off("error", fail);
      resolve();
    };
    const fail = (error: Error) => {
      server.off("listening", ready);
      reject(error);
    };
    server.once("listening", ready);
    server.once("error", fail);
  });
}

export function closeHttpServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error && (error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING") reject(error);
      else resolve();
    });
    server.closeAllConnections();
  });
}

async function createBuiltinEmulator(options: EmulatorOptions): Promise<Emulator> {
  const { service, port = 4000, seed: seedConfig } = options;

  const entry = SERVICE_REGISTRY[service];
  if (!entry) {
    throw new Error(`Unknown service: ${service}`);
  }

  const loaded = await entry.load();

  let handler: ((request: Request) => Response | Promise<Response>) | undefined;
  let upgrade: ((request: IncomingMessage, socket: Duplex, head: Buffer) => void) | undefined;
  await assertPortFree(options.hostname, port);
  const httpServer = serve({
    fetch: (request) => (handler ? handler(request) : new Response("Starting", { status: 503 })),
    port,
    hostname: options.hostname,
    abortOnClose: loaded.plugin.abortOnClose,
    upgrade: (request, socket, head) => upgrade?.(request, socket, head),
  });
  try {
    await waitForListening(httpServer);
    const address = httpServer.address();
    const actualPort = address && typeof address === "object" ? address.port : port;
    const boundAddress = address && typeof address === "object" ? address.address : undefined;

    const tokens: Record<string, { login: string; id: number; scopes?: string[] }> = {};
    if (seedConfig?.tokens) {
      let tokenId = 100;
      for (const [token, user] of Object.entries(seedConfig.tokens)) {
        tokens[token] = { login: user.login, id: tokenId++, scopes: user.scopes };
      }
    } else {
      tokens["test_token_admin"] = { login: "admin", id: 2, scopes: ["repo", "user", "admin:org", "admin:repo_hook"] };
    }

    const inputSvcSeedConfig = seedConfig?.[service] as Record<string, unknown> | undefined;
    const preparedSeed =
      inputSvcSeedConfig && loaded.prepareSeed ? await loaded.prepareSeed(inputSvcSeedConfig) : undefined;
    const svcSeedConfig = preparedSeed?.config ?? inputSvcSeedConfig;
    const generatedSecrets: readonly GeneratedSecret[] = Object.freeze(
      (preparedSeed?.generatedSecrets ?? []).map((secret) => Object.freeze({ service, ...secret })),
    );
    const seedBaseUrl =
      typeof svcSeedConfig?.baseUrl === "string" && svcSeedConfig.baseUrl.length > 0
        ? svcSeedConfig.baseUrl
        : undefined;
    const baseUrl = resolveBaseUrl({
      service,
      port: actualPort,
      baseUrl: options.baseUrl,
      seedBaseUrl,
      hostname: options.hostname,
    });

    // eslint-disable-next-line prefer-const
    let cachedResolver: AppKeyResolver | undefined;
    const appKeyResolver: AppKeyResolver | undefined = loaded.createAppKeyResolver
      ? (appId) => cachedResolver!(appId)
      : undefined;

    const fallbackUser = entry.defaultFallback(svcSeedConfig);

    const {
      app,
      store,
      webhooks,
      tokenMap,
      upgrade: serveUpgrade,
    } = createServer(loaded.plugin, {
      port,
      baseUrl,
      tokens,
      appKeyResolver,
      fallbackUser,
    });
    upgrade = serveUpgrade;
    cachedResolver = loaded.createAppKeyResolver?.(store);
    const startupTokens = structuredClone(serializeTokenMap(tokenMap));

    const seed = () => {
      loaded.plugin.seed?.(store, baseUrl);
      if (svcSeedConfig && loaded.seedFromConfig) {
        loaded.seedFromConfig(store, baseUrl, svcSeedConfig, webhooks);
      }
    };
    seed();

    handler = app.fetch;
    if (service === "ai" && boundAddress !== undefined && !isLoopbackHost(boundAddress)) {
      console.warn(`Warning: ${aiNetworkWarning(boundAddress)}`);
    }
    let closing: Promise<void> | undefined;

    return {
      url: baseUrl,
      generatedSecrets,
      reset() {
        // Tokens issued or revoked at runtime belong to the store state being wiped, so go back to the startup tokens.
        restoreTokenMap(tokenMap, structuredClone(startupTokens));
        store.reset();
        webhooks.clear();
        seed();
      },
      snapshot() {
        return copyJson<BuiltinEmulatorSnapshot>({
          formatVersion: 1,
          service,
          store: store.snapshot(),
          tokens: serializeTokenMap(tokenMap),
        });
      },
      restore(snapshot) {
        if (snapshot?.formatVersion !== 1 || snapshot.service !== service) {
          throw new Error(`Incompatible snapshot for ${service}. Restore a snapshot taken from a ${service} emulator.`);
        }
        const copy = copyJson(snapshot);
        store.restore(copy.store);
        restoreTokenMap(tokenMap, copy.tokens);
      },
      close(): Promise<void> {
        return (closing ??= (async () => {
          // Stop new requests and drain plugin background work (such as queued Twilio status
          // callbacks) concurrently, then surface any teardown failure.
          const results = await Promise.allSettled([closeHttpServer(httpServer), loaded.plugin.close?.(store)]);
          const failures = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
          if (failures.length)
            throw new AggregateError(
              failures.map((failure) => failure.reason),
              "Could not close emulator",
            );
        })());
      },
    };
  } catch (error) {
    await closeHttpServer(httpServer);
    throw error;
  }
}

// Snapshots hold live store entities, so both directions copy: a saved snapshot
// never changes with the store, and a restored one is never aliased by the caller.
function copyJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
