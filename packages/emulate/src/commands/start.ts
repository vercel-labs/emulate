import {
  assertPortFree,
  createServer,
  serve,
  type AppKeyResolver,
  type ListeningServer,
  type Store,
  type TlsOptions,
} from "@emulators/core";
import { SERVICE_REGISTRY, SERVICE_NAMES, type ServiceName } from "../registry.js";
import { readFileSync, existsSync } from "fs";
import { resolve } from "path";
import { parse as parseYaml } from "yaml";
import pc from "picocolors";
import {
  ensurePortless,
  registerAlias,
  removeAlias,
  removeAliases,
  portlessAliasName,
  portlessBaseUrl,
  validatePortlessOptions,
  type PortlessAlias,
} from "../portless.js";
import { resolveBaseUrl } from "../base-url.js";
import { loadTlsOptions } from "../tls.js";
import { aiNetworkWarning, isLoopbackHost } from "../ai-network.js";
import {
  preflightGeneratedSecretsFile,
  publishGeneratedSecretsFile,
  type GeneratedSecretRecord,
  type GeneratedSecretsFileTarget,
  type PublishedGeneratedSecretsFile,
} from "../generated-secrets-file.js";

declare const PKG_VERSION: string;
const pkg = { version: PKG_VERSION };

export interface StartOptions {
  port: number;
  host?: string;
  service?: string;
  seed?: string;
  baseUrl?: string;
  portless?: boolean;
  slug?: string;
  generatedSecretsFile?: string;
  tlsCert?: string;
  tlsKey?: string;
}

interface SeedConfig {
  tokens?: Record<string, { login: string; scopes?: string[] }>;
  [service: string]: unknown;
}

interface LoadResult {
  config: SeedConfig;
  source: string;
}

export interface PreparedService {
  svc: ServiceName;
  entry: (typeof SERVICE_REGISTRY)[ServiceName];
  loadedSvc: Awaited<ReturnType<(typeof SERVICE_REGISTRY)[ServiceName]["load"]>>;
  svcSeedConfig: Record<string, unknown> | undefined;
  port: number;
  baseUrl: string;
}

type Tokens = Record<string, { login: string; id: number; scopes?: string[] }>;

function loadSeedConfig(seedPath?: string): LoadResult | null {
  if (seedPath) {
    const fullPath = resolve(seedPath);
    if (!existsSync(fullPath)) {
      console.error(`Seed file not found: ${fullPath}`);
      process.exit(1);
    }
    const content = readFileSync(fullPath, "utf-8");
    try {
      const config = fullPath.endsWith(".json") ? JSON.parse(content) : parseYaml(content);
      return { config, source: seedPath };
    } catch (err) {
      console.error(`Failed to parse ${seedPath}: ${err instanceof Error ? err.message : err}`);
      process.exit(1);
    }
  }

  const autoFiles = [
    "emulate.config.yaml",
    "emulate.config.yml",
    "emulate.config.json",
    "service-emulator.config.yaml",
    "service-emulator.config.yml",
    "service-emulator.config.json",
  ];

  for (const file of autoFiles) {
    const fullPath = resolve(file);
    if (existsSync(fullPath)) {
      const content = readFileSync(fullPath, "utf-8");
      try {
        const config = fullPath.endsWith(".json") ? JSON.parse(content) : parseYaml(content);
        return { config, source: file };
      } catch (err) {
        console.error(`Failed to parse ${file}: ${err instanceof Error ? err.message : err}`);
        process.exit(1);
      }
    }
  }

  return null;
}

function inferServicesFromConfig(config: SeedConfig): ServiceName[] | null {
  const found = SERVICE_NAMES.filter((k) => k in config);
  return found.length > 0 ? [...found] : null;
}

export async function prepareStartServices(
  services: ServiceName[],
  seedConfig: SeedConfig | null,
  options: Pick<StartOptions, "port" | "host" | "baseUrl" | "portless" | "slug"> & { protocol?: "http" | "https" },
  materializeGeneratedSecrets: boolean,
): Promise<{
  prepared: PreparedService[];
  portlessAliases: PortlessAlias[];
  generatedSecrets: GeneratedSecretRecord[];
}> {
  const portlessAliases: PortlessAlias[] = [];
  const prepared: PreparedService[] = [];
  const generatedSecrets: GeneratedSecretRecord[] = [];

  for (let i = 0; i < services.length; i++) {
    const svc = services[i];
    const entry = SERVICE_REGISTRY[svc];
    const loadedSvc = await entry.load();

    const inputSvcSeedConfig = seedConfig?.[svc] as Record<string, unknown> | undefined;
    const preparedSeed =
      materializeGeneratedSecrets && inputSvcSeedConfig && loadedSvc.prepareSeed
        ? await loadedSvc.prepareSeed(inputSvcSeedConfig)
        : undefined;
    const svcSeedConfig = preparedSeed?.config ?? inputSvcSeedConfig;
    if (preparedSeed) {
      generatedSecrets.push(...preparedSeed.generatedSecrets.map((secret) => ({ service: svc, ...secret })));
    }
    const port = (svcSeedConfig?.port as number | undefined) ?? options.port + i;

    if (options.portless) {
      portlessAliases.push({ name: portlessAliasName(svc, options.slug), port });
    }

    const seedBaseUrl =
      typeof svcSeedConfig?.baseUrl === "string" && svcSeedConfig.baseUrl.length > 0
        ? svcSeedConfig.baseUrl
        : undefined;
    const effectiveBaseUrl = options.portless ? portlessBaseUrl(svc, options.slug) : options.baseUrl;
    const baseUrl = resolveBaseUrl({
      service: svc,
      port,
      baseUrl: effectiveBaseUrl,
      seedBaseUrl,
      hostname: options.host,
      protocol: options.protocol,
    });

    prepared.push({ svc, entry, loadedSvc, svcSeedConfig, port, baseUrl });
  }

  return { prepared, portlessAliases, generatedSecrets };
}

export function createPreparedServiceServer(preparedService: PreparedService, tokens: Tokens) {
  const { entry, loadedSvc, svcSeedConfig, port, baseUrl } = preparedService;
  let cachedResolver: AppKeyResolver | undefined = undefined;
  const appKeyResolver: AppKeyResolver | undefined = loadedSvc.createAppKeyResolver
    ? (appId) => cachedResolver!(appId)
    : undefined;
  const fallbackUser = entry.defaultFallback(svcSeedConfig);
  const server = createServer(loadedSvc.plugin, {
    port,
    baseUrl,
    tokens,
    appKeyResolver,
    fallbackUser,
  });
  cachedResolver = loadedSvc.createAppKeyResolver?.(server.store);
  return server;
}

export function seedPreparedService(
  preparedService: PreparedService,
  store: Store,
  webhooks: ReturnType<typeof createServer>["webhooks"],
): void {
  const { loadedSvc, svcSeedConfig, baseUrl } = preparedService;
  loadedSvc.plugin.seed?.(store, baseUrl);
  if (svcSeedConfig && loadedSvc.seedFromConfig) {
    loadedSvc.seedFromConfig(store, baseUrl, svcSeedConfig, webhooks);
  }
}

function waitForServerListening(server: ListeningServer): Promise<void> {
  if (server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    server.once("listening", onListening);
    server.once("error", onError);
  });
}

function closeServer(server: ListeningServer): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (!error || (error as NodeJS.ErrnoException).code === "ERR_SERVER_NOT_RUNNING") {
        resolve();
        return;
      }
      reject(error);
    });
    server.closeAllConnections();
  });
}

function reportCleanupError(stage: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Warning: startup cleanup failed for ${stage}: ${message}`);
}

function resolveServices(requested: string | undefined, seedConfig: SeedConfig | null): ServiceName[] {
  if (requested) return requested.split(",").map((service) => service.trim()) as ServiceName[];
  if (seedConfig) return inferServicesFromConfig(seedConfig) ?? [...SERVICE_NAMES];
  return [...SERVICE_NAMES];
}

function resolveTokens(seedConfig: SeedConfig | null): Tokens {
  if (!seedConfig?.tokens) {
    return { test_token_admin: { login: "admin", id: 2, scopes: ["repo", "user", "admin:org", "admin:repo_hook"] } };
  }
  const tokens: Tokens = {};
  let tokenId = 100;
  for (const [token, user] of Object.entries(seedConfig.tokens)) {
    tokens[token] = { login: user.login, id: tokenId++, scopes: user.scopes };
  }
  return tokens;
}

export type StartupState = "planned" | "bound" | "aliases_registered" | "running" | "rolled_back" | "stopped";

const startupTransitions: Record<StartupState, readonly StartupState[]> = {
  planned: ["bound", "rolled_back"],
  bound: ["aliases_registered", "rolled_back"],
  aliases_registered: ["running", "rolled_back"],
  running: ["stopped"],
  rolled_back: [],
  stopped: [],
};

function advanceStartup(state: StartupState, next: StartupState): StartupState {
  if (!startupTransitions[state].includes(next)) {
    throw new Error(`Invalid startup transition: ${state} -> ${next}`);
  }
  return next;
}

interface StartupPlan {
  prepared: PreparedService[];
  portlessAliases: PortlessAlias[];
  tokens: Tokens;
  configSource: string | null;
  generatedSecrets: GeneratedSecretRecord[];
  generatedSecretsTarget?: GeneratedSecretsFileTarget;
  tls?: TlsOptions;
}

async function planStartup(options: StartOptions): Promise<StartupPlan> {
  validatePortlessOptions(options);
  const tls = loadTlsOptions(options);

  const loaded = loadSeedConfig(options.seed);
  const seedConfig = loaded?.config ?? null;
  const services = resolveServices(options.service, seedConfig);
  for (const svc of services) {
    if (!SERVICE_REGISTRY[svc]) {
      console.error(`Unknown service: ${svc}`);
      process.exit(1);
    }
  }

  const tokens = resolveTokens(seedConfig);
  const generatedSecretsTarget = options.generatedSecretsFile
    ? await preflightGeneratedSecretsFile(options.generatedSecretsFile)
    : undefined;
  if (options.portless) await ensurePortless({ throwOnFailure: true });

  const { prepared, portlessAliases, generatedSecrets } = await prepareStartServices(
    services,
    seedConfig,
    {
      port: options.port,
      host: options.host,
      baseUrl: options.baseUrl,
      portless: options.portless,
      slug: options.slug,
      protocol: tls ? "https" : "http",
    },
    Boolean(generatedSecretsTarget),
  );

  return {
    prepared,
    portlessAliases,
    tokens,
    configSource: loaded?.source ?? null,
    generatedSecrets,
    generatedSecretsTarget,
    tls,
  };
}

export async function startCommand(options: StartOptions): Promise<void> {
  let state: StartupState = "planned";
  const serviceUrls: Array<{ name: string; url: string }> = [];
  const stores: Store[] = [];
  const httpServers: ListeningServer[] = [];
  const registeredAliases: PortlessAlias[] = [];
  let publishedSecretsFile: PublishedGeneratedSecretsFile | undefined;
  let publishing: Promise<PublishedGeneratedSecretsFile> | undefined;
  let interrupting = false;

  async function rollbackToCleanState(): Promise<void> {
    if (state === "running" || state === "rolled_back" || state === "stopped") return;
    state = advanceStartup(state, "rolled_back");
    for (const server of [...httpServers].reverse()) {
      try {
        await closeServer(server);
      } catch (error) {
        reportCleanupError("listener", error);
      }
    }
    for (const store of [...stores].reverse()) {
      try {
        store.reset();
      } catch (error) {
        reportCleanupError("store", error);
      }
    }
    for (const alias of [...registeredAliases].reverse()) {
      try {
        removeAlias(alias);
      } catch (error) {
        reportCleanupError("portless alias", error);
      }
    }
    try {
      publishedSecretsFile = (await publishing?.catch(() => undefined)) ?? publishedSecretsFile;
      await publishedSecretsFile?.rollback();
    } catch (error) {
      reportCleanupError("generated secrets file", error);
    }
  }

  function stop(): void {
    if (state !== "running") return;
    state = advanceStartup(state, "stopped");
    console.log(`\n${pc.dim("Shutting down...")}`);
    removeAliases(registeredAliases);
    for (const store of stores) store.reset();
    for (const server of httpServers) server.close();
    process.exit(0);
  }

  function onSignal(): void {
    if (interrupting) return;
    interrupting = true;
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    if (state === "running") {
      stop();
      return;
    }
    void rollbackToCleanState()
      .then(() => process.exit(0))
      .catch((error) => {
        console.error(error);
        process.exit(1);
      });
  }

  try {
    const plan = await planStartup(options);
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);

    if (plan.generatedSecretsTarget) {
      publishedSecretsFile = await (publishing = publishGeneratedSecretsFile(plan.generatedSecretsTarget, {
        schemaVersion: 1,
        generatedSecrets: plan.generatedSecrets,
      }));
    }

    for (const preparedService of plan.prepared) {
      const { svc, port, baseUrl } = preparedService;
      serviceUrls.push({ name: svc, url: baseUrl });
      const { app, store, webhooks, upgrade } = createPreparedServiceServer(preparedService, plan.tokens);
      stores.push(store);
      seedPreparedService(preparedService, store, webhooks);
      await assertPortFree(options.host, port);
      const httpServer = serve({
        fetch: app.fetch,
        port,
        hostname: options.host,
        abortOnClose: preparedService.loadedSvc.plugin.abortOnClose,
        upgrade,
        tls: plan.tls,
      });
      httpServers.push(httpServer);
      await waitForServerListening(httpServer);
    }
    state = advanceStartup(state, "bound");

    for (const alias of plan.portlessAliases) {
      registerAlias(alias);
      registeredAliases.push(alias);
    }
    state = advanceStartup(state, "aliases_registered");

    printBanner(serviceUrls, plan.tokens, plan.configSource, options.host);
    state = advanceStartup(state, "running");
  } catch (error) {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await rollbackToCleanState();
    throw error;
  }
}

function printBanner(
  services: Array<{ name: string; url: string }>,
  tokens: Record<string, { login: string; id: number; scopes?: string[] }>,
  configSource: string | null,
  host?: string,
): void {
  const lines: string[] = [];
  lines.push("");
  lines.push(`  ${pc.bold("emulate")} ${pc.dim(`v${pkg.version}`)}`);
  lines.push("");

  const maxNameLen = Math.max(...services.map((s) => s.name.length));
  for (const { name, url } of services) {
    lines.push(`  ${pc.cyan(name.padEnd(maxNameLen + 2))}${pc.bold(url)}`);
  }
  lines.push("");

  const ai = services.filter((service) => service.name === "ai");
  if (ai.length > 0) lines.push(...aiSetupLines(ai, host), "");

  const tokenEntries = Object.entries(tokens);
  if (tokenEntries.length > 0) {
    lines.push(`  ${pc.dim("Tokens")}`);
    for (const [token, user] of tokenEntries) {
      lines.push(`  ${pc.dim(token)} ${pc.dim("->")} ${user.login}`);
    }
    lines.push("");
  }

  if (configSource) {
    lines.push(`  ${pc.dim("Config:")} ${configSource}`);
  } else {
    lines.push(`  ${pc.dim("Config:")} defaults ${pc.dim("(run")} npx emulate init ${pc.dim("to customize)")}`);
  }
  lines.push("");

  console.log(lines.join("\n"));
}

/**
 * Base URL setup lines for each ai service, headed by its name when there is more than one.
 * The non-loopback host warning is added once after all of them.
 */
export function aiSetupLines(services: Array<{ name: string; url: string }>, host?: string): string[] {
  const lines: string[] = [];
  services.forEach(({ name, url }, index) => {
    const baseUrl = `${url}/v1`;
    if (index > 0) lines.push("");
    if (services.length > 1) lines.push(`  ${pc.cyan(name)}`);
    lines.push(
      `  ${pc.dim("AI base URL")} ${pc.bold(baseUrl)}`,
      `  ${pc.dim("OpenAI SDK")} new OpenAI({ baseURL: "${baseUrl}", apiKey: "test" })`,
      `  ${pc.dim("AI SDK")} createOpenAI({ baseURL: "${baseUrl}", apiKey: "test" })`,
      `  ${pc.dim("Anthropic SDK")} new Anthropic({ baseURL: "${url}", apiKey: "test" })`,
      `  ${pc.dim("API key")} any value works`,
    );
  });
  if (host !== undefined && !isLoopbackHost(host)) {
    lines.push(`  ${pc.yellow("Warning:")} ${aiNetworkWarning(host)}`);
  }
  return lines;
}
