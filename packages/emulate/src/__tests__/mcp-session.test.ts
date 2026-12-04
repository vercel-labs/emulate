import { describe, expect, it } from "vitest";
import {
  DISCOVER_TTL_MS,
  discoverResult,
  ERROR_TOO_MANY_REQUESTS,
  ERROR_UNSUPPORTED_PROTOCOL_VERSION,
  initializeResult,
  LEGACY_PROTOCOL_VERSIONS,
  LIST_TTL_MS,
  META_CLIENT_CAPABILITIES,
  META_PROTOCOL_VERSION,
  META_SERVER_INFO,
  McpSession,
  MODERN_PROTOCOL_VERSION,
  ProtocolError,
  SUPPORTED_PROTOCOL_VERSIONS,
} from "../mcp-session.js";

function modernMeta(version = MODERN_PROTOCOL_VERSION) {
  return { [META_PROTOCOL_VERSION]: version, [META_CLIENT_CAPABILITIES]: { roots: {} } };
}

function initialize(version = "2024-11-05") {
  return { protocolVersion: version, capabilities: { sampling: {} }, clientInfo: { name: "test", version: "1.0.0" } };
}

function protocolError(fn: () => unknown): ProtocolError {
  try {
    fn();
  } catch (error) {
    if (error instanceof ProtocolError) return error;
    throw error;
  }
  throw new Error("Expected a ProtocolError");
}

describe("protocol constants", () => {
  it("lists the modern version first, then legacy versions", () => {
    expect(MODERN_PROTOCOL_VERSION).toBe("2026-07-28");
    expect(LEGACY_PROTOCOL_VERSIONS).toEqual(["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]);
    expect(SUPPORTED_PROTOCOL_VERSIONS).toEqual([MODERN_PROTOCOL_VERSION, ...LEGACY_PROTOCOL_VERSIONS]);
    expect(DISCOVER_TTL_MS).toBe(3_600_000);
    expect(LIST_TTL_MS).toBe(300_000);
    expect(ERROR_UNSUPPORTED_PROTOCOL_VERSION).toBe(-32022);
    expect(ERROR_TOO_MANY_REQUESTS).toBe(-32000);
  });
});

describe("legacy lifecycle", () => {
  it("negotiates a legacy version and ignores modern metadata on initialize", () => {
    const session = new McpSession();
    const context = session.resolve("initialize", {
      ...initialize("2025-06-18"),
      _meta: modernMeta(),
    });
    expect(context).toEqual({
      era: "legacy",
      protocolVersion: "2025-06-18",
      clientCapabilities: { sampling: {} },
    });
    expect(session.lifecycle).toBe("initialized");
    expect(session.modernSeen).toBe(false);
  });

  it("downgrades a modern or unknown version requested through initialize", () => {
    const session = new McpSession();
    expect(session.resolve("initialize", initialize(MODERN_PROTOCOL_VERSION))).toMatchObject({
      protocolVersion: "2025-11-25",
    });
    expect(session.resolve("ping")).toMatchObject({ protocolVersion: "2025-11-25" });
    expect(new McpSession().resolve("initialize", initialize("1999-01-01"))).toMatchObject({
      protocolVersion: "2025-11-25",
    });
  });

  it("rejects malformed initialize payloads without leaving the new state", () => {
    const session = new McpSession();
    for (const params of [
      undefined,
      {},
      { protocolVersion: 1, capabilities: {}, clientInfo: { name: "a", version: "1" } },
      { protocolVersion: "2024-11-05", capabilities: [], clientInfo: { name: "a", version: "1" } },
      { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "a" } },
    ])
      expect(protocolError(() => session.resolve("initialize", params))).toMatchObject({ code: -32602 });
    expect(session.lifecycle).toBe("new");
    expect(session.resolve("initialize", initialize()).era).toBe("legacy");
  });

  it("rejects a second initialize", () => {
    const session = new McpSession();
    session.resolve("initialize", initialize());
    expect(protocolError(() => session.resolve("initialize", initialize()))).toMatchObject({
      code: -32600,
      message: "Server already initialized",
    });
  });

  it("uses the negotiated version and capabilities once ready", () => {
    const session = new McpSession();
    session.resolve("initialize", initialize("2025-03-26"));
    session.markReady();
    expect(session.lifecycle).toBe("ready");
    expect(session.resolve("tools/list")).toMatchObject({
      era: "legacy",
      protocolVersion: "2025-03-26",
      clientCapabilities: { sampling: {} },
    });
    session.markReady();
    expect(session.lifecycle).toBe("ready");
  });

  it("defaults metadata-free requests before initialize", () => {
    const session = new McpSession();
    for (const method of ["ping", "tools/list", "tools/call"])
      expect(session.resolve(method, { name: "list" })).toMatchObject({
        era: "legacy",
        protocolVersion: "2025-11-25",
        clientCapabilities: {},
      });
  });
});

describe("modern requests", () => {
  it("accepts server/discover with modern metadata", () => {
    const session = new McpSession();
    expect(session.resolve("server/discover", { _meta: modernMeta() })).toEqual({
      era: "modern",
      protocolVersion: MODERN_PROTOCOL_VERSION,
      clientCapabilities: { roots: {} },
    });
    expect(session.modernSeen).toBe(true);
    expect(session.lifecycle).toBe("new");
  });

  it("treats modern metadata on any method as the modern path", () => {
    const session = new McpSession();
    const context = session.resolve("tools/list", { _meta: modernMeta() });
    expect(context).toMatchObject({ era: "modern", protocolVersion: MODERN_PROTOCOL_VERSION });
    expect(session.modernSeen).toBe(true);
    expect(
      protocolError(() => new McpSession().resolve("tools/list", { _meta: { [META_CLIENT_CAPABILITIES]: {} } })),
    ).toMatchObject({ code: -32602, message: `Missing required _meta field: ${META_PROTOCOL_VERSION}` });
  });

  it("requires metadata and capabilities for modern requests", () => {
    const session = new McpSession();
    expect(protocolError(() => session.resolve("server/discover", {}))).toMatchObject({
      code: -32602,
      message: `Missing required _meta field: ${META_PROTOCOL_VERSION}`,
    });
    expect(protocolError(() => session.resolve("server/discover", { _meta: {} }))).toMatchObject({ code: -32602 });
    expect(
      protocolError(() =>
        session.resolve("tools/list", { _meta: { [META_PROTOCOL_VERSION]: MODERN_PROTOCOL_VERSION } }),
      ),
    ).toMatchObject({ code: -32602, message: `Missing required _meta field: ${META_CLIENT_CAPABILITIES}` });
    expect(session.modernSeen).toBe(false);
  });

  it("rejects other protocol versions with the supported list", () => {
    const session = new McpSession();
    for (const version of LEGACY_PROTOCOL_VERSIONS) {
      expect(protocolError(() => session.resolve("server/discover", { _meta: modernMeta(version) }))).toMatchObject({
        code: ERROR_UNSUPPORTED_PROTOCOL_VERSION,
        message: `Unsupported protocol version: ${version}`,
        data: { supported: [...SUPPORTED_PROTOCOL_VERSIONS], requested: version },
      });
    }
    expect(session.modernSeen).toBe(false);
  });

  it("rejects metadata-free requests after a modern request", () => {
    const session = new McpSession();
    session.resolve("server/discover", { _meta: modernMeta() });
    expect(protocolError(() => session.resolve("tools/list"))).toMatchObject({
      code: -32602,
      message: `Missing required _meta field: ${META_PROTOCOL_VERSION}; send initialize first to use a legacy protocol version`,
    });
    expect(session.resolve("ping")).toMatchObject({ era: "legacy", protocolVersion: "2025-11-25" });
  });
});

describe("progress tokens", () => {
  it("reads strings and safe integers from params._meta", () => {
    const session = new McpSession();
    session.resolve("initialize", initialize());
    expect(session.resolve("tools/call", { _meta: { progressToken: "abc" } })).toMatchObject({
      progressToken: "abc",
    });
    expect(session.resolve("tools/call", { _meta: { progressToken: 0 } })).toMatchObject({ progressToken: 0 });
    expect(session.resolve("tools/call", { _meta: { progressToken: 12 } })).toMatchObject({ progressToken: 12 });
    for (const token of [1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, {}, null, true])
      expect(session.resolve("tools/call", { _meta: { progressToken: token } })).not.toHaveProperty("progressToken");
  });

  it("ignores a top-level progressToken", () => {
    const session = new McpSession();
    session.resolve("initialize", initialize());
    expect(session.resolve("tools/call", { progressToken: "abc" })).not.toHaveProperty("progressToken");
  });

  it("reads tokens from params._meta in the modern era", () => {
    const session = new McpSession();
    expect(session.resolve("tools/call", { _meta: { ...modernMeta(), progressToken: 0 } })).toMatchObject({
      era: "modern",
      progressToken: 0,
    });
    expect(session.resolve("tools/call", { _meta: { ...modernMeta(), progressToken: "modern" } })).toMatchObject({
      progressToken: "modern",
    });
  });
});

describe("results", () => {
  it("leaves legacy results unchanged", () => {
    const session = new McpSession();
    const context = session.resolve("initialize", initialize());
    const value = { tools: [] };
    expect(session.wrapResult(context, value)).toBe(value);
  });

  it("adds result type and server info to modern results", () => {
    const session = new McpSession();
    const context = session.resolve("server/discover", { _meta: modernMeta() });
    expect(session.wrapResult(context, { supportedVersions: [], _meta: { extra: true } })).toEqual({
      supportedVersions: [],
      resultType: "complete",
      _meta: { extra: true, [META_SERVER_INFO]: { name: "emulate", version: "0.0.0-test" } },
    });
    expect(session.wrapResult(context, { resultType: "partial" })).toMatchObject({ resultType: "partial" });
  });

  it("builds initialize and discover payloads", () => {
    const session = new McpSession();
    const context = session.resolve("initialize", initialize());
    expect(initializeResult(context, "instructions")).toEqual({
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "emulate", version: "0.0.0-test" },
      instructions: "instructions",
    });
    expect(discoverResult("instructions")).toEqual({
      resultType: "complete",
      supportedVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
      capabilities: { tools: {} },
      instructions: "instructions",
      ttlMs: DISCOVER_TTL_MS,
      cacheScope: "public",
      _meta: { [META_SERVER_INFO]: { name: "emulate", version: "0.0.0-test" } },
    });
  });
});
