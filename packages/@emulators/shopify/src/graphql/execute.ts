import {
  execute,
  parse,
  TypeInfo,
  validate,
  visit,
  visitWithTypeInfo,
  type DocumentNode,
  type FormattedExecutionResult,
  type GraphQLSchema,
} from "graphql";
import { getRuntimeSettings } from "../store/collections.js";
import type { ExecutionTrackerContext } from "./attach-resolvers.js";
import { extractInContextDirective, selectOperation, type ExtractedInContext } from "./in-context.js";

const MAX_CACHED_DOCUMENTS = 256;
const MAX_CACHED_QUERY_BYTES = 65_536;
const MAX_SELECTION_DEPTH = 20;
const MAX_FIELD_SELECTIONS = 500;

const validatedDocumentCache = new Map<string, DocumentNode>();

function checkDocumentComplexity(document: DocumentNode): string | null {
  let maxDepth = 0;
  let currentDepth = 0;
  let fieldCount = 0;

  visit(document, {
    SelectionSet: {
      enter() {
        currentDepth++;
        if (currentDepth > maxDepth) maxDepth = currentDepth;
      },
      leave() {
        currentDepth--;
      },
    },
    Field() {
      fieldCount++;
    },
  });

  if (maxDepth > MAX_SELECTION_DEPTH) {
    return `Query selection depth ${maxDepth} exceeds maximum allowed depth of ${MAX_SELECTION_DEPTH}.`;
  }
  if (fieldCount > MAX_FIELD_SELECTIONS) {
    return `Query selects ${fieldCount} fields, exceeding maximum allowed limit of ${MAX_FIELD_SELECTIONS}.`;
  }
  return null;
}

export interface GraphQLRequestPayload {
  query: string;
  variables?: Record<string, unknown>;
  operationName?: string | null;
}

export interface ExecuteGraphQLOptions<TContext extends ExecutionTrackerContext> {
  schema: GraphQLSchema;
  payload: GraphQLRequestPayload;
  buildContext: (inContext: ExtractedInContext) => TContext;
  implementedFieldsByType?: Map<string, Set<string>>;
}

export async function executeShopifyGraphQL<TContext extends ExecutionTrackerContext>(
  options: ExecuteGraphQLOptions<TContext>,
): Promise<FormattedExecutionResult> {
  const { schema, payload, buildContext, implementedFieldsByType } = options;

  let document = validatedDocumentCache.get(payload.query);
  if (!document) {
    try {
      document = parse(payload.query);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        errors: [
          {
            message,
            extensions: { code: "PARSE_ERROR" },
          },
        ],
      };
    }

    const complexityErr = checkDocumentComplexity(document);
    if (complexityErr) {
      return {
        errors: [
          {
            message: complexityErr,
            extensions: { code: "MAX_COMPLEXITY_EXCEEDED" },
          },
        ],
      };
    }

    const validationErrors = validate(schema, document);
    if (validationErrors.length > 0) {
      return {
        errors: validationErrors.map((err) => ({
          message: err.message,
          ...(err.locations ? { locations: err.locations } : {}),
          extensions: { code: "VALIDATION_ERROR" },
        })),
      };
    }

    if (Buffer.byteLength(payload.query, "utf8") <= MAX_CACHED_QUERY_BYTES) {
      if (validatedDocumentCache.size >= MAX_CACHED_DOCUMENTS) {
        const oldestKey = validatedDocumentCache.keys().next().value;
        if (oldestKey !== undefined) validatedDocumentCache.delete(oldestKey);
      }
      validatedDocumentCache.set(payload.query, document);
    }
  }

  const operation = selectOperation(document, payload.operationName);
  const inContext = extractInContextDirective(operation, payload.variables);
  const contextValue = buildContext(inContext);

  // In strictCoverage mode, statically verify every selected field on resolved domain types
  // so unimplemented fields inside null parents or empty connections are caught deterministically.
  if (implementedFieldsByType && getRuntimeSettings(contextValue.store).strictCoverage) {
    const typeInfo = new TypeInfo(schema);
    const missing: string[] = [];
    visit(
      document,
      visitWithTypeInfo(typeInfo, {
        Field(node) {
          const fieldName = node.name.value;
          if (fieldName.startsWith("__")) return;
          const parentType = typeInfo.getParentType();
          if (!parentType) return;
          const allowed = implementedFieldsByType.get(parentType.name);
          if (!allowed) return;
          if (!allowed.has(fieldName)) {
            missing.push(`${parentType.name}.${fieldName}`);
          }
        },
      }),
    );
    if (missing.length > 0) {
      const unique = Array.from(new Set(missing)).sort();
      return {
        errors: unique.map((coord) => ({
          message: `Field '${coord}' is not implemented by the Shopify emulator.`,
          extensions: { code: "NOT_IMPLEMENTED", field: coord },
        })),
        extensions: {
          emulate: { unimplemented: unique },
        },
      };
    }
  }

  const result = await execute({
    schema,
    document,
    contextValue,
    variableValues: payload.variables,
    operationName: payload.operationName ?? undefined,
  });

  const formatted: FormattedExecutionResult = {};
  if (result.data !== undefined) {
    formatted.data = result.data;
  }
  if (result.errors && result.errors.length > 0) {
    formatted.errors = result.errors.map((err) => ({
      message: err.message,
      ...(err.locations ? { locations: err.locations } : {}),
      ...(err.path ? { path: err.path } : {}),
      ...(err.extensions && Object.keys(err.extensions).length > 0 ? { extensions: err.extensions } : {}),
    }));
  }
  if (contextValue.unimplemented.size > 0) {
    formatted.extensions = {
      emulate: {
        unimplemented: Array.from(contextValue.unimplemented).sort(),
      },
    };
  }

  return formatted;
}
