import type { Context, RouteContext } from "@emulators/core";
import { authenticateStorefrontRequest } from "../auth/storefront.js";
import { resolveLocaleContext } from "../domain/shop.js";
import { executeShopifyGraphQL } from "../graphql/execute.js";
import {
  MAX_RESPONSE_BYTES,
  RESPONSE_BUDGET_MESSAGE,
  RESPONSE_SERIALIZATION_MESSAGE,
  UnsupportedResponseValueError,
  measureJsonBytesWithinBudget,
} from "../graphql/response-budget.js";
import { getImplementedStorefrontFields, getStorefrontSchema } from "../storefront/schema.js";
import { STOREFRONT_SCHEMA_VERSION } from "../storefront/schema.generated.js";
import { isValidShopifyVersion, resolveServedApiVersion } from "./version.js";

const MAX_BODY_BYTES = 1_048_576;

interface ParsedBody {
  query: string;
  variables?: Record<string, unknown>;
  operationName?: string | null;
}

async function readBoundedText(
  c: Context,
): Promise<{ ok: true; text: string } | { ok: false; status: 413; message: string }> {
  const contentLength = c.req.header("Content-Length");
  if (contentLength) {
    const declared = Number.parseInt(contentLength, 10);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      return { ok: false, status: 413, message: `Request body exceeds maximum size of ${MAX_BODY_BYTES} bytes.` };
    }
  }

  const stream = c.req.raw.body;
  if (stream) {
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > MAX_BODY_BYTES) {
          await reader.cancel();
          return {
            ok: false,
            status: 413,
            message: `Request body exceeds maximum size of ${MAX_BODY_BYTES} bytes.`,
          };
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const decoder = new TextDecoder("utf-8");
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { ok: true, text: decoder.decode(merged) };
  }

  const text = await c.req.text();
  if (Buffer.byteLength(text, "utf8") > MAX_BODY_BYTES) {
    return { ok: false, status: 413, message: `Request body exceeds maximum size of ${MAX_BODY_BYTES} bytes.` };
  }
  return { ok: true, text };
}

async function parseGraphQLBody(
  c: Context,
): Promise<{ ok: true; body: ParsedBody } | { ok: false; status: 400 | 413; message: string }> {
  const bounded = await readBoundedText(c);
  if (!bounded.ok) return bounded;

  const contentType = (c.req.header("Content-Type") ?? "").toLowerCase();

  if (contentType.includes("application/graphql")) {
    const query = bounded.text.trim();
    if (!query) return { ok: false, status: 400, message: "GraphQL query body must not be empty." };
    return { ok: true, body: { query } };
  }

  let raw: unknown;
  try {
    if (!bounded.text.trim()) return { ok: false, status: 400, message: "Request body must not be empty." };
    raw = JSON.parse(bounded.text);
  } catch {
    return { ok: false, status: 400, message: "Invalid JSON body." };
  }

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, status: 400, message: "GraphQL request body must be a JSON object." };
  }

  const record = raw as Record<string, unknown>;
  if (typeof record.query !== "string" || !record.query.trim()) {
    return { ok: false, status: 400, message: "Missing required 'query' string." };
  }

  let variables: Record<string, unknown> | undefined;
  if (record.variables !== undefined && record.variables !== null) {
    if (typeof record.variables === "string") {
      try {
        const parsed = JSON.parse(record.variables);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          variables = parsed as Record<string, unknown>;
        } else {
          return { ok: false, status: 400, message: "'variables' must be a JSON object." };
        }
      } catch {
        return { ok: false, status: 400, message: "Invalid JSON in 'variables'." };
      }
    } else if (typeof record.variables === "object" && !Array.isArray(record.variables)) {
      variables = record.variables as Record<string, unknown>;
    } else {
      return { ok: false, status: 400, message: "'variables' must be a JSON object." };
    }
  }

  let operationName: string | null = null;
  if (record.operationName !== undefined && record.operationName !== null) {
    if (typeof record.operationName !== "string") {
      return { ok: false, status: 400, message: "'operationName' must be a string." };
    }
    operationName = record.operationName;
  }

  return { ok: true, body: { query: record.query, variables, operationName } };
}

export function storefrontRoutes({ app, store, baseUrl }: RouteContext): void {
  const schema = getStorefrontSchema();
  const implementedFieldsByType = getImplementedStorefrontFields();

  const handleRequest = async (c: Context, requestedVersion: string) => {
    if (!isValidShopifyVersion(requestedVersion)) {
      return c.json({ errors: `Not Found: invalid Shopify API version '${requestedVersion}'.` }, 404);
    }

    const servedVersion = resolveServedApiVersion(requestedVersion);
    c.header("X-Shopify-API-Version", servedVersion);

    const auth = authenticateStorefrontRequest(c, store);
    if (!auth.ok) {
      return c.json({ errors: auth.message }, auth.status);
    }

    const parsed = await parseGraphQLBody(c);
    if (!parsed.ok) {
      return c.json(
        {
          errors: [
            {
              message: parsed.message,
              extensions: { code: parsed.status === 413 ? "PAYLOAD_TOO_LARGE" : "BAD_REQUEST" },
            },
          ],
        },
        parsed.status,
      );
    }

    const result = await executeShopifyGraphQL({
      schema,
      payload: parsed.body,
      implementedFieldsByType,
      buildContext: (inContext) => ({
        store,
        baseUrl,
        apiVersion: servedVersion,
        locale: resolveLocaleContext(store, {
          country: inContext.country,
          language: inContext.language,
        }),
        auth,
        unimplemented: new Set<string>(),
        resolverCalls: 0,
        workUnits: 0,
        responseBytes: 0,
        responseBudgetExhausted: false,
      }),
    });

    // Measure the formatted result before serializing it. The walk stops at the budget, so an
    // oversized payload is never materialized as one JSON string.
    let measured: number | null;
    try {
      measured = measureJsonBytesWithinBudget(result, MAX_RESPONSE_BYTES);
    } catch (error) {
      if (error instanceof UnsupportedResponseValueError) {
        return c.json(
          {
            errors: [
              {
                message: RESPONSE_SERIALIZATION_MESSAGE,
                extensions: { code: "INTERNAL_SERVER_ERROR" },
              },
            ],
          },
          500,
        );
      }
      throw error;
    }

    if (measured === null) {
      return c.json(
        {
          errors: [
            {
              message: RESPONSE_BUDGET_MESSAGE,
              extensions: { code: "MAX_COMPLEXITY_EXCEEDED" },
            },
          ],
        },
        200,
      );
    }

    const serialized = JSON.stringify(result);
    return new Response(serialized, {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "X-Shopify-API-Version": servedVersion,
      },
    });
  };

  app.post("/api/:version/graphql.json", (c) => handleRequest(c, c.req.param("version")));
  app.post("/api/graphql.json", (c) => handleRequest(c, STOREFRONT_SCHEMA_VERSION));
}
