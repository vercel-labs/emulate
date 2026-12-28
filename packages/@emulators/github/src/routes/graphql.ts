import type { Context, RouteContext } from "@emulators/core";
import { getGitHubStore } from "../store.js";
import { assertAuthenticatedActor, getActorUser } from "../route-helpers.js";
import { githubSchema } from "../graphql/schema.js";
import { execute, selectOperation, type GraphQLErrorPayload } from "../graphql/executor.js";
import {
  describeFragmentCycle,
  findFragmentCycles,
  GraphQLSyntaxError,
  measureOperation,
  parseDocument,
  validateFragmentSpreads,
} from "../graphql/parser.js";

/** Maximum request body accepted by the endpoint, in bytes. */
export const MAX_GRAPHQL_BODY_BYTES = 1024 * 1024;
/** Maximum selection depth of a single operation. */
export const MAX_GRAPHQL_DEPTH = 12;
/** Maximum number of selected fields in a single operation, which is also its reported cost. */
export const MAX_GRAPHQL_FIELDS = 2000;
/** Maximum number of fragment definitions a single document may declare. */
export const MAX_GRAPHQL_FRAGMENTS = 100;

class RequestBodyTooLarge extends Error {}

/**
 * Reads the body chunk by chunk so an oversized streamed request is cancelled at the cap instead of being buffered
 * whole in memory.
 */
async function readBodyWithLimit(request: Request): Promise<string> {
  const body = request.body;
  if (!body) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_GRAPHQL_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new RequestBodyTooLarge();
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // The reader is already released when the stream was cancelled.
    }
  }
  return Buffer.concat(chunks).toString("utf8");
}

function badCredentials(c: Context) {
  return c.json({ message: "Bad credentials" }, 401);
}

/**
 * The 1 MiB body cap answers HTTP 413. The body carries the GraphQL `errors[]` entry every other limit returns, and
 * keeps the top-level `message` the REST API uses for the same status.
 */
function bodyTooLarge(c: Context) {
  const message = "Request body is too large";
  const errors: GraphQLErrorPayload[] = [{ message, type: "UNKNOWN" }];
  return c.json({ message, data: null, errors }, 413);
}

function errorResponse(c: Context, message: string, status = 200) {
  const errors: GraphQLErrorPayload[] = [{ message, type: "UNKNOWN" }];
  return c.json({ data: null, errors }, status as 200);
}

export function graphqlRoutes({ app, store, webhooks, baseUrl }: RouteContext): void {
  const gh = getGitHubStore(store);

  app.post("/graphql", async (c: Context) => {
    const authUser = c.get("authUser");
    if (!authUser) return badCredentials(c);

    const contentLength = Number(c.req.header("content-length"));
    if (Number.isFinite(contentLength) && contentLength > MAX_GRAPHQL_BODY_BYTES) {
      return bodyTooLarge(c);
    }

    let raw: string;
    try {
      raw = await readBodyWithLimit(c.req.raw);
    } catch (error) {
      if (error instanceof RequestBodyTooLarge) {
        return bodyTooLarge(c);
      }
      return c.json({ message: "Problems parsing JSON" }, 400);
    }

    let body: unknown;
    try {
      body = raw.length > 0 ? JSON.parse(raw) : null;
    } catch {
      return c.json({ message: "Problems parsing JSON" }, 400);
    }

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ message: "A query attribute must be specified and must be a string." }, 400);
    }

    const request = body as Record<string, unknown>;
    if (typeof request.query !== "string" || request.query.trim().length === 0) {
      return c.json({ message: "A query attribute must be specified and must be a string." }, 400);
    }

    const operationName = typeof request.operationName === "string" ? request.operationName : undefined;
    const variables =
      request.variables && typeof request.variables === "object" && !Array.isArray(request.variables)
        ? (request.variables as Record<string, unknown>)
        : {};

    let document;
    try {
      document = parseDocument(request.query);
    } catch (error) {
      if (error instanceof GraphQLSyntaxError) {
        return c.json(
          {
            data: null,
            errors: [
              {
                message: `Syntax Error: ${error.message}`,
                type: "UNKNOWN",
                locations: [{ line: error.location.line, column: error.location.column }],
              },
            ],
          },
          200,
        );
      }
      throw error;
    }

    if (document.fragments.size > MAX_GRAPHQL_FRAGMENTS) {
      return errorResponse(
        c,
        `Query defines ${document.fragments.size} fragments, which exceeds the maximum allowed fragment count of ${MAX_GRAPHQL_FRAGMENTS}.`,
      );
    }

    const cycles = findFragmentCycles(document);
    if (cycles.length > 0) {
      return c.json({
        data: null,
        errors: cycles.map((cycle) => ({ message: describeFragmentCycle(cycle), type: "UNKNOWN" })),
      });
    }

    // Fragment spreads are validated once per definition here, instead of once per call site during execution, so a
    // document that reuses fragments in a large DAG cannot multiply its validation work or its error list.
    const spreadErrors = validateFragmentSpreads(document);
    if (spreadErrors.length > 0) return c.json({ data: null, errors: spreadErrors });

    let operation;
    try {
      operation = selectOperation(document, operationName);
    } catch (error) {
      return c.json(
        { data: null, errors: [{ message: error instanceof Error ? error.message : String(error), type: "UNKNOWN" }] },
        200,
      );
    }

    const metrics = measureOperation(document, operation, MAX_GRAPHQL_FIELDS);
    if (metrics.depth > MAX_GRAPHQL_DEPTH) {
      return errorResponse(
        c,
        `Query has a depth of ${metrics.depth}, which exceeds the maximum allowed depth of ${MAX_GRAPHQL_DEPTH}.`,
      );
    }
    if (metrics.fieldCount > MAX_GRAPHQL_FIELDS) {
      return errorResponse(
        c,
        `Query selects ${metrics.fieldCount} fields, which exceeds the maximum allowed complexity of ${MAX_GRAPHQL_FIELDS}.`,
      );
    }

    let actor = null;
    try {
      actor = authUser.installation ? assertAuthenticatedActor(gh, authUser) : (getActorUser(gh, authUser) ?? null);
    } catch {
      actor = null;
    }

    const result = await execute({
      schema: githubSchema,
      document,
      operationName,
      ctx: {
        gh,
        store,
        webhooks,
        baseUrl,
        authUser,
        actor,
        variables,
        cost: metrics.fieldCount,
      },
    });

    if (result.errors.length > 0) return c.json({ data: result.data, errors: result.errors });
    return c.json({ data: result.data });
  });
}
