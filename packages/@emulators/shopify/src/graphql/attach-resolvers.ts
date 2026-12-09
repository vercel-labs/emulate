import {
  GraphQLError,
  GraphQLInterfaceType,
  GraphQLObjectType,
  GraphQLUnionType,
  isListType,
  isNonNullType,
  isObjectType,
  type GraphQLFieldResolver,
  type GraphQLSchema,
  type GraphQLTypeResolver,
} from "graphql";
import type { Store } from "@emulators/core";
import { getRuntimeSettings, recordCoverageHit } from "../store/collections.js";
import { checkStorefrontFieldAccess, type StorefrontAuthResult } from "../auth/storefront.js";
import { MAX_RESPONSE_BYTES, RESPONSE_BUDGET_MESSAGE } from "./response-budget.js";

export interface ExecutionTrackerContext {
  store: Store;
  auth: StorefrontAuthResult;
  unimplemented: Set<string>;
  resolverCalls: number;
  workUnits: number;
  /** UTF-8 bytes of string leaves already resolved for the current response. */
  responseBytes: number;
  /** Sticky once the incremental response-work ceiling is crossed. */
  responseBudgetExhausted: boolean;
}

const MAX_RUNTIME_RESOLVER_CALLS = 15_000;

export const MAX_RUNTIME_WORK_UNITS = 2_000_000;

export function chargeWork(ctx: ExecutionTrackerContext, units: number): void {
  if (!Number.isFinite(units) || units <= 0) return;
  ctx.workUnits += Math.ceil(units);
  if (ctx.workUnits > MAX_RUNTIME_WORK_UNITS) {
    throw new GraphQLError(`Query execution exceeded maximum work budget of ${MAX_RUNTIME_WORK_UNITS}.`, {
      extensions: { code: "MAX_COMPLEXITY_EXCEEDED" },
    });
  }
}

/**
 * Adds the UTF-8 size of a resolved string or list-of-strings leaf to the incremental execution
 * budget. Once the running total passes the ceiling, the context becomes sticky-exhausted and this
 * throws the shared budget error so the caller stops resolving further output.
 */
export function chargeResponseString(ctx: ExecutionTrackerContext, value: unknown): void {
  ensureResponseBudget(ctx);
  let bytes = 0;
  if (typeof value === "string") {
    bytes = Buffer.byteLength(value, "utf8");
  } else if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string") bytes += Buffer.byteLength(item, "utf8");
    }
  }
  if (bytes <= 0) return;
  ctx.responseBytes = (ctx.responseBytes ?? 0) + bytes;
  if (ctx.responseBytes > MAX_RESPONSE_BYTES) throwResponseBudgetExhausted(ctx);
}

/**
 * Sticky guard for resolver entry. After the ceiling is crossed every later resolver throws before
 * it can touch domain state, so aliased reads and mutation resolvers stop immediately.
 */
export function ensureResponseBudget(ctx: ExecutionTrackerContext): void {
  if (ctx.responseBudgetExhausted || (ctx.responseBytes ?? 0) > MAX_RESPONSE_BYTES) {
    throwResponseBudgetExhausted(ctx);
  }
}

function throwResponseBudgetExhausted(ctx: ExecutionTrackerContext): never {
  ctx.responseBudgetExhausted = true;
  throw new GraphQLError(RESPONSE_BUDGET_MESSAGE, {
    extensions: { code: "MAX_COMPLEXITY_EXCEEDED" },
  });
}

function chargeResolverCall(context: ExecutionTrackerContext): void {
  context.resolverCalls += 1;
  if (context.resolverCalls > MAX_RUNTIME_RESOLVER_CALLS) {
    throw new GraphQLError(`Query execution exceeded maximum resolver call budget of ${MAX_RUNTIME_RESOLVER_CALLS}.`, {
      extensions: { code: "MAX_COMPLEXITY_EXCEEDED" },
    });
  }
}

export type FieldResolverMap<TContext> = Record<string, Record<string, GraphQLFieldResolver<any, TContext, any>>>;

export type TypeResolverMap<TContext> = Record<string, GraphQLTypeResolver<any, TContext>>;

export interface AttachResolversOptions<TContext extends ExecutionTrackerContext> {
  resolvers: FieldResolverMap<TContext>;
  typeResolvers: TypeResolverMap<TContext>;
}

const EMPTY_CONNECTION = {
  edges: [],
  nodes: [],
  pageInfo: {
    hasNextPage: false,
    hasPreviousPage: false,
    startCursor: null,
    endCursor: null,
  },
};

export function attachResolvers<TContext extends ExecutionTrackerContext>(
  schema: GraphQLSchema,
  options: AttachResolversOptions<TContext>,
): void {
  const { resolvers, typeResolvers } = options;
  const typeMap = schema.getTypeMap();
  const mutationTypeName = schema.getMutationType()?.name ?? "Mutation";

  for (const [typeName, type] of Object.entries(typeMap)) {
    if (typeName.startsWith("__")) continue;

    if (type instanceof GraphQLUnionType || type instanceof GraphQLInterfaceType) {
      const resolveType = typeResolvers[typeName];
      if (resolveType) {
        type.resolveType = resolveType;
      }
      continue;
    }

    if (!(type instanceof GraphQLObjectType)) continue;
    const typeResolversForObj = resolvers[typeName] ?? {};
    const fields = type.getFields();

    for (const [fieldName, field] of Object.entries(fields)) {
      const coordinate = `${typeName}.${fieldName}`;
      const explicit = typeResolversForObj[fieldName];

      if (explicit) {
        field.resolve = (source, args, context, info) => {
          ensureResponseBudget(context);
          chargeResolverCall(context);
          const denied = checkStorefrontFieldAccess(context.auth, context.store, coordinate);
          if (denied) {
            throw new GraphQLError(denied, {
              extensions: { code: "ACCESS_DENIED" },
            });
          }
          const value = explicit(source, args, context, info);
          chargeResponseString(context, value);
          return value;
        };
        continue;
      }

      if (typeName === mutationTypeName) {
        field.resolve = (_source, _args, context) => {
          ensureResponseBudget(context);
          chargeResolverCall(context);
          context.unimplemented.add(coordinate);
          recordCoverageHit(context.store, coordinate, "not_implemented_error");
          throw new GraphQLError(`Mutation '${coordinate}' is not implemented by the Shopify emulator.`, {
            extensions: { code: "NOT_IMPLEMENTED", field: coordinate },
          });
        };
        continue;
      }

      field.resolve = (source, _args, context) => {
        ensureResponseBudget(context);
        chargeResolverCall(context);
        const denied = checkStorefrontFieldAccess(context.auth, context.store, coordinate);
        if (denied) {
          throw new GraphQLError(denied, {
            extensions: { code: "ACCESS_DENIED" },
          });
        }

        if (source !== null && source !== undefined && typeof source === "object") {
          if (Object.prototype.hasOwnProperty.call(source, fieldName)) {
            const value = (source as Record<string, unknown>)[fieldName];
            chargeResponseString(context, value);
            return value;
          }
        }

        const settings = getRuntimeSettings(context.store);
        context.unimplemented.add(coordinate);

        if (settings.strictCoverage) {
          recordCoverageHit(context.store, coordinate, "not_implemented_error");
          throw new GraphQLError(`Field '${coordinate}' is not implemented by the Shopify emulator.`, {
            extensions: { code: "NOT_IMPLEMENTED", field: coordinate },
          });
        }

        const returnType = field.type;
        if (!isNonNullType(returnType)) {
          recordCoverageHit(context.store, coordinate, "unimplemented_nullable");
          return null;
        }

        const inner = returnType.ofType;
        if (isListType(inner)) {
          recordCoverageHit(context.store, coordinate, "unimplemented_list");
          return [];
        }

        if (isObjectType(inner) && inner.name.endsWith("Connection")) {
          recordCoverageHit(context.store, coordinate, "unimplemented_list");
          return EMPTY_CONNECTION;
        }

        recordCoverageHit(context.store, coordinate, "not_implemented_error");
        throw new GraphQLError(`Non-null field '${coordinate}' is not implemented by the Shopify emulator.`, {
          extensions: { code: "NOT_IMPLEMENTED", field: coordinate },
        });
      };
    }
  }
}
