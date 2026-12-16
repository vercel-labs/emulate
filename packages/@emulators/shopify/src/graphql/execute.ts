import {
  execute,
  getNamedType,
  getNullableType,
  isInterfaceType,
  isListType,
  isObjectType,
  Kind,
  parse,
  SchemaMetaFieldDef,
  TypeInfo,
  TypeMetaFieldDef,
  validate,
  visit,
  visitWithTypeInfo,
  type ArgumentNode,
  type DocumentNode,
  type FieldNode,
  type FormattedExecutionResult,
  type FragmentDefinitionNode,
  type GraphQLNamedType,
  type GraphQLSchema,
  type OperationDefinitionNode,
  type SelectionSetNode,
} from "graphql";
import { getRuntimeSettings } from "../store/collections.js";
import type { ExecutionTrackerContext } from "./attach-resolvers.js";
import { extractInContextDirective, selectOperation, type ExtractedInContext } from "./in-context.js";
import {
  MAX_LIST_ARGUMENT_LENGTH,
  scanVariableListSizes,
  walkAst,
  type ListMeasure,
  type ScanBudget,
} from "./list-limits.js";
import { MAX_RESPONSE_BYTES, RESPONSE_BUDGET_MESSAGE } from "./response-budget.js";

const MAX_CACHED_DOCUMENTS = 256;
const MAX_CACHED_QUERY_BYTES = 65_536;
const MAX_PARSE_TOKENS = 4_000;
const MAX_RAW_DEPTH = 20;
const MAX_RAW_FIELDS = 500;
const MAX_RAW_DEFINITIONS = 100;
const MAX_EXPANDED_DEPTH = 20;
const MAX_EXPANDED_FIELDS = 1_500;
const MAX_EXPANDED_COST = 50_000;
const MAX_CARDINALITY = 250;

const validatedDocumentCache = new Map<string, DocumentNode>();

/**
 * Cheap whole-document syntactic guard executed BEFORE validate() so oversized documents
 * with repeated fields or excessive definitions cannot trigger quadratic validation work.
 */
function checkRawDocumentLimits(document: DocumentNode): string | null {
  if (document.definitions.length > MAX_RAW_DEFINITIONS) {
    return `Query document defines ${document.definitions.length} definitions, exceeding maximum of ${MAX_RAW_DEFINITIONS}.`;
  }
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

  if (maxDepth > MAX_RAW_DEPTH) {
    return `Query selection depth ${maxDepth} exceeds maximum allowed depth of ${MAX_RAW_DEPTH}.`;
  }
  if (fieldCount > MAX_RAW_FIELDS) {
    return `Query document selects ${fieldCount} fields, exceeding maximum allowed limit of ${MAX_RAW_FIELDS}.`;
  }
  return null;
}

interface SelectionStats {
  maxDepth: number;
  expandedFields: number;
  expandedCost: number;
}

function clampAdd(a: number, b: number, cap: number): number {
  const sum = a + b;
  return sum > cap ? cap : sum;
}

function clampMul(a: number, b: number, cap: number): number {
  const prod = a * b;
  return prod > cap ? cap : prod;
}

function resolveIntArg(
  args: readonly ArgumentNode[] | undefined,
  names: readonly string[],
  operation: OperationDefinitionNode,
  variables?: Record<string, unknown>,
): number | null {
  if (!args) return null;
  for (const name of names) {
    const arg = args.find((a) => a.name.value === name);
    if (!arg) continue;
    if (arg.value.kind === Kind.INT) {
      const n = Number.parseInt(arg.value.value, 10);
      if (Number.isFinite(n) && n >= 0) return n;
    } else if (arg.value.kind === Kind.VARIABLE) {
      const varName = arg.value.name.value;
      if (variables && Object.prototype.hasOwnProperty.call(variables, varName)) {
        const raw = variables[varName];
        if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) return Math.floor(raw);
      } else {
        const varDef = operation.variableDefinitions?.find((v) => v.variable.name.value === varName);
        if (varDef?.defaultValue?.kind === Kind.INT) {
          const n = Number.parseInt(varDef.defaultValue.value, 10);
          if (Number.isFinite(n) && n >= 0) return n;
        }
      }
    }
  }
  return null;
}

/**
 * Computes expanded depth, field count, and list-weighted execution cost for the selected
 * operation while following fragment spreads via O(AST) memoized DAG DP.
 */
function checkOperationComplexity(
  schema: GraphQLSchema,
  document: DocumentNode,
  operation: OperationDefinitionNode,
  variables: Record<string, unknown> | undefined,
  varInfo: Map<string, ListMeasure>,
): string | null {
  const fragments = new Map<string, FragmentDefinitionNode>();
  for (const def of document.definitions) {
    if (def.kind === Kind.FRAGMENT_DEFINITION) {
      fragments.set(def.name.value, def);
    }
  }

  const rootType =
    operation.operation === "mutation"
      ? schema.getMutationType()
      : operation.operation === "subscription"
        ? schema.getSubscriptionType()
        : schema.getQueryType();
  if (!rootType) return null;

  const memo = new Map<string, SelectionStats>();
  const visiting = new Set<string>();
  const fieldCap = MAX_EXPANDED_FIELDS + 1;
  const costCap = MAX_EXPANDED_COST + 1;
  const depthCap = MAX_EXPANDED_DEPTH + 1;
  const budget: ScanBudget = { visited: 0 };
  let listError: string | null = null;

  function fieldMultiplier(
    parentType: GraphQLNamedType | undefined,
    fieldNode: FieldNode,
    fieldReturnType: ReturnType<typeof getNullableType> | undefined,
    hasConnectionArgs: boolean,
    resultLength: number | null,
  ): number {
    if (!fieldNode.selectionSet) return 1;
    if (hasConnectionArgs) {
      const explicit = resolveIntArg(fieldNode.arguments, ["first", "last"], operation, variables);
      return Math.max(1, Math.min(explicit ?? 10, MAX_CARDINALITY));
    }
    if (fieldReturnType && isListType(fieldReturnType)) {
      if (parentType && parentType.name.endsWith("Connection")) {
        return 1;
      }
      return resultLength !== null ? Math.max(1, Math.min(resultLength, MAX_LIST_ARGUMENT_LENGTH)) : 5;
    }
    return 1;
  }

  function analyzeSelectionSet(
    selectionSet: SelectionSetNode,
    parentType: GraphQLNamedType | undefined,
  ): SelectionStats {
    let maxDepth = 0;
    let expandedFields = 0;
    let expandedCost = 0;

    const fieldMap =
      parentType && (isObjectType(parentType) || isInterfaceType(parentType)) ? parentType.getFields() : undefined;

    for (const sel of selectionSet.selections) {
      if (sel.kind === Kind.FIELD) {
        const fieldName = sel.name.value;
        const fieldDef =
          fieldName === "__schema" && parentType === schema.getQueryType()
            ? SchemaMetaFieldDef
            : fieldName === "__type" && parentType === schema.getQueryType()
              ? TypeMetaFieldDef
              : fieldMap?.[fieldName];
        const unwrapped = fieldDef ? getNullableType(fieldDef.type) : undefined;
        const childNamedType = fieldDef ? getNamedType(fieldDef.type) : undefined;
        const hasConnectionArgs = Boolean(fieldDef?.args.some((a) => a.name === "first" || a.name === "last"));

        let argWeight = 0;
        let resultLength: number | null = null;
        if (fieldDef) {
          for (const arg of sel.arguments ?? []) {
            const argDef = fieldDef.args.find((a) => a.name === arg.name.value);
            if (!argDef) continue;
            const measure = walkAst(argDef.type, arg.value, varInfo, budget);
            if (measure.error) {
              listError = measure.error;
              return { maxDepth: depthCap, expandedFields: fieldCap, expandedCost: costCap };
            }
            argWeight = clampAdd(argWeight, measure.weight, costCap);
            if (arg.name.value === "ids" || arg.name.value === "identifiers") {
              resultLength = measure.length;
            }
          }
        }

        let child: SelectionStats = { maxDepth: 0, expandedFields: 0, expandedCost: 0 };
        if (sel.selectionSet) {
          child = analyzeSelectionSet(sel.selectionSet, childNamedType);
          if (listError) return { maxDepth: depthCap, expandedFields: fieldCap, expandedCost: costCap };
        }

        const mult = fieldMultiplier(parentType, sel, unwrapped, hasConnectionArgs, resultLength);
        const depth = Math.min(depthCap, 1 + child.maxDepth);
        if (depth > maxDepth) maxDepth = depth;
        expandedFields = clampAdd(expandedFields, clampAdd(1, child.expandedFields, fieldCap), fieldCap);
        const weighted = clampMul(mult, child.expandedCost, costCap);
        expandedCost = clampAdd(expandedCost, clampAdd(1 + argWeight, weighted, costCap), costCap);
      } else if (sel.kind === Kind.INLINE_FRAGMENT) {
        const targetType = sel.typeCondition ? schema.getType(sel.typeCondition.name.value) : parentType;
        const child = analyzeSelectionSet(sel.selectionSet, targetType);
        if (child.maxDepth > maxDepth) maxDepth = child.maxDepth;
        expandedFields = clampAdd(expandedFields, child.expandedFields, fieldCap);
        expandedCost = clampAdd(expandedCost, child.expandedCost, costCap);
      } else if (sel.kind === Kind.FRAGMENT_SPREAD) {
        const fragName = sel.name.value;
        let child = memo.get(fragName);
        if (!child) {
          if (visiting.has(fragName)) {
            return { maxDepth: depthCap, expandedFields: fieldCap, expandedCost: costCap };
          }
          const frag = fragments.get(fragName);
          if (!frag) continue;
          visiting.add(fragName);
          const fragType = schema.getType(frag.typeCondition.name.value);
          child = analyzeSelectionSet(frag.selectionSet, fragType);
          visiting.delete(fragName);
          memo.set(fragName, child);
        }
        if (child.maxDepth > maxDepth) maxDepth = child.maxDepth;
        expandedFields = clampAdd(expandedFields, child.expandedFields, fieldCap);
        expandedCost = clampAdd(expandedCost, child.expandedCost, costCap);
      }
    }

    return { maxDepth, expandedFields, expandedCost };
  }

  const stats = analyzeSelectionSet(operation.selectionSet, rootType);

  if (listError) {
    return listError;
  }
  if (stats.maxDepth > MAX_EXPANDED_DEPTH) {
    return `Expanded query depth exceeds maximum allowed depth of ${MAX_EXPANDED_DEPTH}.`;
  }
  if (stats.expandedFields > MAX_EXPANDED_FIELDS) {
    return `Expanded query field count exceeds maximum allowed limit of ${MAX_EXPANDED_FIELDS}.`;
  }
  if (stats.expandedCost > MAX_EXPANDED_COST) {
    return `Expanded query cost exceeds maximum allowed budget of ${MAX_EXPANDED_COST}.`;
  }
  return null;
}

export interface GraphQLRequestPayload {
  query: string;
  variables?: Record<string, unknown>;
  operationName?: string | null;
}

/**
 * Context requirements for the transport layer, on top of resolver tracking: the locale that was
 * actually applied to the request, which is what `extensions.context` has to report back.
 */
export interface GraphQLExecutionContext extends ExecutionTrackerContext {
  locale: { country: string; language: string };
}

export interface ExecuteGraphQLOptions<TContext extends GraphQLExecutionContext> {
  schema: GraphQLSchema;
  payload: GraphQLRequestPayload;
  buildContext: (inContext: ExtractedInContext) => TContext;
  implementedFieldsByType?: Map<string, Set<string>>;
}

export async function executeShopifyGraphQL<TContext extends GraphQLExecutionContext>(
  options: ExecuteGraphQLOptions<TContext>,
): Promise<FormattedExecutionResult> {
  const { schema, payload, buildContext, implementedFieldsByType } = options;

  let document = validatedDocumentCache.get(payload.query);
  if (!document) {
    try {
      document = parse(payload.query, { maxTokens: MAX_PARSE_TOKENS });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const isTokenLimit = /Syntax Error: Document contains more that|maxTokens|more than \d+ tokens/i.test(message);
      return {
        errors: [
          {
            message,
            extensions: { code: isTokenLimit ? "MAX_COMPLEXITY_EXCEEDED" : "PARSE_ERROR" },
          },
        ],
      };
    }

    const rawLimitErr = checkRawDocumentLimits(document);
    if (rawLimitErr) {
      return {
        errors: [
          {
            message: rawLimitErr,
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
  if (!operation) {
    return {
      errors: [
        {
          message: payload.operationName
            ? `Unknown operation named "${payload.operationName}".`
            : "Must provide operation name if query contains multiple operations.",
          extensions: { code: "VALIDATION_ERROR" },
        },
      ],
    };
  }

  const variableScan = scanVariableListSizes(schema, operation, payload.variables);
  if (variableScan.error) {
    return {
      errors: [
        {
          message: variableScan.error,
          extensions: { code: "MAX_COMPLEXITY_EXCEEDED" },
        },
      ],
    };
  }

  const complexityErr = checkOperationComplexity(schema, document, operation, payload.variables, variableScan.varInfo);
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

  const inContext = extractInContextDirective(operation, payload.variables);
  const contextValue = buildContext(inContext);

  // Echo the locale the request actually resolved to. A default US/EN shop that never applied a
  // requested DE/FR must report US/EN instead of repeating the request back.
  const contextExtensions =
    inContext.country !== null || inContext.language !== null
      ? { context: { country: contextValue.locale.country, language: contextValue.locale.language } }
      : {};

  // In strictCoverage mode, statically verify every selected field on resolved domain types
  // for the selected operation and its reachable fragments only.
  if (implementedFieldsByType && getRuntimeSettings(contextValue.store).strictCoverage) {
    const fragmentMap = new Map<string, FragmentDefinitionNode>();
    for (const def of document.definitions) {
      if (def.kind === Kind.FRAGMENT_DEFINITION) {
        fragmentMap.set(def.name.value, def);
      }
    }
    const reachable = new Set<string>();
    const collectSpreads = (node: OperationDefinitionNode | FragmentDefinitionNode) => {
      visit(node, {
        FragmentSpread(spread) {
          const name = spread.name.value;
          if (reachable.has(name)) return;
          reachable.add(name);
          const target = fragmentMap.get(name);
          if (target) collectSpreads(target);
        },
      });
    };
    collectSpreads(operation);

    const scopedDocument: DocumentNode = {
      kind: Kind.DOCUMENT,
      definitions: [
        operation,
        ...Array.from(reachable)
          .map((name) => fragmentMap.get(name))
          .filter((def): def is FragmentDefinitionNode => Boolean(def)),
      ],
    };

    const typeInfo = new TypeInfo(schema);
    const missing: string[] = [];
    visit(
      scopedDocument,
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
          ...contextExtensions,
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

  // Resolver accounting is a work ceiling: it stops further resolution and sets a sticky flag once
  // the running string total passes the budget. Map that to the same single budget error the
  // transport uses, discarding any partial result and resolver errors collected meanwhile.
  if (contextValue.responseBudgetExhausted || contextValue.responseBytes > MAX_RESPONSE_BYTES) {
    return {
      errors: [
        {
          message: RESPONSE_BUDGET_MESSAGE,
          extensions: { code: "MAX_COMPLEXITY_EXCEEDED" },
        },
      ],
    };
  }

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
  const extensions: Record<string, unknown> = { ...contextExtensions };
  if (contextValue.unimplemented.size > 0) {
    extensions.emulate = {
      unimplemented: Array.from(contextValue.unimplemented).sort(),
    };
  }
  if (Object.keys(extensions).length > 0) {
    formatted.extensions = extensions;
  }

  return formatted;
}
