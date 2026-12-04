declare const PKG_VERSION: string;

export const MODERN_PROTOCOL_VERSION = "2026-07-28";
export const LEGACY_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"] as const;
export const SUPPORTED_PROTOCOL_VERSIONS = [MODERN_PROTOCOL_VERSION, ...LEGACY_PROTOCOL_VERSIONS] as const;

export const META_PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion";
export const META_CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
export const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";

export const DISCOVER_TTL_MS = 3_600_000;
export const LIST_TTL_MS = 300_000;

export const ERROR_UNSUPPORTED_PROTOCOL_VERSION = -32022;
export const ERROR_TOO_MANY_REQUESTS = -32000;

const DEFAULT_PROTOCOL_VERSION: string = LEGACY_PROTOCOL_VERSIONS[0];
const MISSING_META = `Missing required _meta field: ${META_PROTOCOL_VERSION}`;

export type ProtocolEra = "legacy" | "modern";
export type Lifecycle = "new" | "initialized" | "ready";
export type RequestContext = {
  era: ProtocolEra;
  protocolVersion: string;
  clientCapabilities: Record<string, unknown>;
  progressToken?: string | number;
};

export class ProtocolError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "ProtocolError";
    this.code = code;
    this.data = data;
  }
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function serverInfo() {
  return { name: "emulate", version: typeof PKG_VERSION === "string" ? PKG_VERSION : "0.0.0" };
}

function progressToken(params: Record<string, unknown> | undefined): string | number | undefined {
  const token = params && isObject(params._meta) ? params._meta.progressToken : undefined;
  if (typeof token === "string") return token;
  if (typeof token === "number" && Number.isSafeInteger(token)) return token;
  return undefined;
}

function legacyContext(
  params: Record<string, unknown> | undefined,
  protocolVersion: string,
  clientCapabilities: Record<string, unknown>,
): RequestContext {
  const token = progressToken(params);
  return {
    era: "legacy",
    protocolVersion,
    clientCapabilities,
    ...(token === undefined ? {} : { progressToken: token }),
  };
}

function initializeContext(params: Record<string, unknown> | undefined): {
  protocolVersion: string;
  capabilities: Record<string, unknown>;
} {
  if (
    !params ||
    typeof params.protocolVersion !== "string" ||
    !isObject(params.capabilities) ||
    !isObject(params.clientInfo) ||
    typeof params.clientInfo.name !== "string" ||
    typeof params.clientInfo.version !== "string"
  )
    throw new ProtocolError(-32602, "initialize requires protocolVersion, capabilities, and clientInfo");
  const versions: readonly string[] = LEGACY_PROTOCOL_VERSIONS;
  return {
    protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : DEFAULT_PROTOCOL_VERSION,
    capabilities: params.capabilities,
  };
}

export class McpSession {
  #lifecycle: Lifecycle = "new";
  #modernSeen = false;
  #protocolVersion: string = DEFAULT_PROTOCOL_VERSION;
  #clientCapabilities: Record<string, unknown> = {};

  get lifecycle(): Lifecycle {
    return this.#lifecycle;
  }

  get modernSeen(): boolean {
    return this.#modernSeen;
  }

  markReady(): void {
    if (this.#lifecycle === "initialized") this.#lifecycle = "ready";
  }

  resolve(method: string, params?: unknown): RequestContext {
    const values = isObject(params) ? params : undefined;
    const meta = values && isObject(values._meta) ? values._meta : undefined;

    if (method === "initialize") {
      if (this.#lifecycle !== "new") throw new ProtocolError(-32600, "Server already initialized");
      const negotiated = initializeContext(values);
      this.#lifecycle = "initialized";
      this.#protocolVersion = negotiated.protocolVersion;
      this.#clientCapabilities = negotiated.capabilities;
      return legacyContext(values, negotiated.protocolVersion, negotiated.capabilities);
    }

    if (
      method === "server/discover" ||
      (meta && (Object.hasOwn(meta, META_PROTOCOL_VERSION) || Object.hasOwn(meta, META_CLIENT_CAPABILITIES)))
    ) {
      const requested = meta?.[META_PROTOCOL_VERSION];
      if (!meta || typeof requested !== "string") throw new ProtocolError(-32602, MISSING_META);
      if (requested !== MODERN_PROTOCOL_VERSION)
        throw new ProtocolError(ERROR_UNSUPPORTED_PROTOCOL_VERSION, `Unsupported protocol version: ${requested}`, {
          supported: [...SUPPORTED_PROTOCOL_VERSIONS],
          requested,
        });
      const capabilities = meta[META_CLIENT_CAPABILITIES];
      if (!isObject(capabilities))
        throw new ProtocolError(-32602, `Missing required _meta field: ${META_CLIENT_CAPABILITIES}`);
      this.#modernSeen = true;
      const token = progressToken(values);
      return {
        era: "modern",
        protocolVersion: MODERN_PROTOCOL_VERSION,
        clientCapabilities: capabilities,
        ...(token === undefined ? {} : { progressToken: token }),
      };
    }

    if (this.#lifecycle === "initialized" || this.#lifecycle === "ready")
      return legacyContext(values, this.#protocolVersion, this.#clientCapabilities);
    if (method === "ping") return legacyContext(values, DEFAULT_PROTOCOL_VERSION, {});
    if (this.#modernSeen)
      throw new ProtocolError(-32602, `${MISSING_META}; send initialize first to use a legacy protocol version`);
    return legacyContext(values, DEFAULT_PROTOCOL_VERSION, {});
  }

  wrapResult(context: RequestContext, result: Record<string, unknown>): Record<string, unknown> {
    if (context.era === "legacy") return result;
    return {
      ...result,
      resultType: result.resultType ?? "complete",
      _meta: { ...(isObject(result._meta) ? result._meta : {}), [META_SERVER_INFO]: serverInfo() },
    };
  }
}

export function initializeResult(context: RequestContext, instructions: string) {
  return {
    protocolVersion: context.protocolVersion,
    capabilities: { tools: {} },
    serverInfo: serverInfo(),
    instructions,
  };
}

export function discoverResult(instructions: string) {
  return {
    resultType: "complete",
    supportedVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
    capabilities: { tools: {} },
    instructions,
    ttlMs: DISCOVER_TTL_MS,
    cacheScope: "public",
    _meta: { [META_SERVER_INFO]: serverInfo() },
  };
}
