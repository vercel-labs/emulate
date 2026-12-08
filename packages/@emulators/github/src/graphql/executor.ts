import type { AuthUser, Store, WebhookDispatcher } from "@emulators/core";
import type { GitHubStore } from "../store.js";
import type { GitHubUser } from "../entities.js";
import type {
  ArgumentNode,
  DocumentNode,
  FieldNode,
  OperationDefinitionNode,
  SelectionNode,
  ValueNode,
  VariableDefinitionNode,
} from "./ast.js";
import {
  describeFragmentCycle,
  findFragmentCycles,
  MAX_DOCUMENT_VALIDATION_ERRORS,
  measureOperation,
  truncatedIdentifier,
} from "./parser.js";

export interface ExecutionContext {
  gh: GitHubStore;
  store: Store;
  webhooks: WebhookDispatcher;
  baseUrl: string;
  authUser?: AuthUser;
  /** The authenticated user, or the installation bot user for installation tokens. */
  actor: GitHubUser | null;
  variables: Record<string, unknown>;
  /** Field count of the operation, reported as the cost of the request. */
  cost: number;
  /** Objects resolved so far in this request, used to enforce {@link MAX_RESOLVED_NODES}. */
  resolvedNodes?: number;
  /**
   * Resolver work spent so far in this request, used to enforce {@link MAX_RESOLVER_WORK}. Node identity lookups,
   * pull request candidates, and commit graph visits each charge against it.
   */
  resolverWork?: number;
  /** Serialized response bytes emitted so far in this request, used to enforce {@link MAX_RESPONSE_BYTES}. */
  responseBytes?: number;
  /** Variable definitions of the operation being executed, used to inspect variable defaults. */
  variableDefinitions?: VariableDefinitionNode[];
  /** Variables exactly as the client sent them, before defaults were applied. */
  rawVariables?: Record<string, unknown>;
  /** True when the field currently resolving passed `clientMutationId` as an enum literal. */
  invalidClientMutationIdEnum?: boolean;
  /** Incremented before each root Mutation field so read caches do not return pre-mutation lists. */
  mutationStep?: number;
  /** Field errors collected while the rest of the request continues, following the error propagation rules. */
  errors?: GraphQLErrorPayload[];
}

/** Maximum number of objects a single GraphQL request may resolve. */
export const MAX_RESOLVED_NODES = 5000;

/**
 * Maximum resolver work a single GraphQL request may spend. One unit is charged per distinct node identity lookup,
 * per pull request candidate examined, and per commit visited while walking history, so work that a request cache
 * serves again is never charged twice.
 */
export const MAX_RESOLVER_WORK = 5000;

/** Maximum serialized size of a single GraphQL response, in bytes. */
export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

/** Maximum total bytes of validation diagnostics collected for a single operation. */
export const MAX_VALIDATION_ERROR_BYTES = 16 * 1024;

export type Resolver = (parent: any, args: Record<string, unknown>, ctx: ExecutionContext) => unknown;

export interface FieldArgumentDefinition {
  type: string;
  defaultValue?: unknown;
}

export interface FieldDefinition {
  /** Named type of the field, for example `Repository`, `[IssueEdge]`, or `String!`. */
  type: string;
  args?: Record<string, FieldArgumentDefinition>;
  resolve?: Resolver;
  /** Property to read from the parent when no resolver is given. Defaults to the field name. */
  property?: string;
}

export interface ObjectTypeDefinition {
  kind: "object" | "interface";
  fields: Record<string, FieldDefinition>;
  implements?: string[];
}

export interface UnionTypeDefinition {
  kind: "union";
  possibleTypes: string[];
}

export type TypeDefinition = ObjectTypeDefinition | UnionTypeDefinition;

export interface Schema {
  query: Record<string, FieldDefinition>;
  mutation: Record<string, FieldDefinition>;
  types: Record<string, TypeDefinition>;
}

export class GraphQLExecutionError extends Error {
  constructor(
    message: string,
    public type: string = "UNKNOWN",
    public path?: Array<string | number>,
  ) {
    super(message);
    this.name = "GraphQLExecutionError";
  }
}

export interface GraphQLErrorPayload {
  message: string;
  type?: string;
  path?: Array<string | number>;
}

export interface GraphQLResult {
  data: Record<string, unknown> | null;
  errors: GraphQLErrorPayload[];
}

const SCALAR_TYPES = new Set(["String", "Int", "Float", "Boolean", "ID"]);

function namedTypeOf(type: string): string {
  return type.replace(/[[\]!]/g, "");
}

function isNonNull(type: string): boolean {
  return type.endsWith("!");
}

/** The element type of a list type such as `[IssueEdge!]`, or null for any other type. */
function listItemType(type: string): string | null {
  if (!type.startsWith("[") || !type.endsWith("]")) return null;
  return type.slice(1, -1);
}

/**
 * Errors that describe the request rather than one field: the resolver work, node, and response budgets. They stop the
 * whole request instead of nulling a single position.
 *
 * An `INVALID_ARGUMENT` error is deliberately absent. The executor reports argument and validation problems before any
 * field resolves, so those already fail the request, while a resolver that rejects its own input (for example a
 * `createCommitOnBranch` call whose `expectedHeadOid` is not a 40 character hex OID) describes only that field and
 * follows the field error rules.
 */
const REQUEST_ERROR_TYPES = new Set([
  "MAX_RESOLVER_WORK_EXCEEDED",
  "MAX_NODE_LIMIT_EXCEEDED",
  "MAX_RESPONSE_SIZE_EXCEEDED",
]);

function isRequestError(error: unknown): boolean {
  return error instanceof GraphQLExecutionError && REQUEST_ERROR_TYPES.has(error.type);
}

/**
 * Carries a recorded field error toward the nearest nullable parent. The error is recorded once, where the field
 * failed, and every non-null position it crosses replaces its own value with null without adding the error again.
 */
class NonNullPropagation {
  constructor(readonly payload: GraphQLErrorPayload) {}
}

function typeDefinition(schema: Schema, name: string): TypeDefinition | undefined {
  return Object.hasOwn(schema.types, name) ? schema.types[name] : undefined;
}

/** True when a value of `actualType` satisfies a fragment type condition. */
export function typeConditionMatches(schema: Schema, condition: string, actualType: string): boolean {
  if (condition === actualType) return true;
  const definition = typeDefinition(schema, condition);
  if (!definition) return false;
  if (definition.kind === "union") return definition.possibleTypes.includes(actualType);
  if (definition.kind === "interface") {
    const actual = typeDefinition(schema, actualType);
    return actual?.kind === "object" && actual.implements?.includes(condition) === true;
  }
  return false;
}

/** A map without a prototype, so keys such as `__proto__` and `constructor` stay plain data. */
function emptyRecord(): Record<string, unknown> {
  return Object.create(null) as Record<string, unknown>;
}

function coerceValue(node: ValueNode, variables: Record<string, unknown>): unknown {
  switch (node.kind) {
    case "variable":
      return Object.hasOwn(variables, node.name) ? variables[node.name] : undefined;
    case "int":
    case "float":
    case "string":
    case "boolean":
      return node.value;
    case "null":
      return null;
    case "enum":
      return node.value;
    case "list":
      return node.values.map((value) => coerceValue(value, variables));
    case "object": {
      const result = emptyRecord();
      for (const field of node.fields) result[field.name] = coerceValue(field.value, variables);
      return result;
    }
  }
}

function coerceArguments(args: ArgumentNode[], variables: Record<string, unknown>): Record<string, unknown> {
  const result = emptyRecord();
  for (const arg of args) result[arg.name] = coerceValue(arg.value, variables);
  return result;
}

/** The default value node of a variable the client did not provide, or null when it was provided or has no default. */
function unprovidedVariableDefault(
  name: string,
  variableDefinitions: VariableDefinitionNode[],
  rawVariables: Record<string, unknown>,
): ValueNode | null {
  if (Object.hasOwn(rawVariables, name) && rawVariables[name] !== undefined) return null;
  let definition: VariableDefinitionNode | undefined;
  for (const candidate of variableDefinitions) {
    if (candidate.name === name) definition = candidate;
  }
  return definition?.defaultValue ?? null;
}

/** The `clientMutationId` value node of an `input` object literal, or null for any other input shape. */
function clientMutationIdNodeOf(input: ValueNode): ValueNode | null {
  if (input.kind !== "object") return null;
  let value: ValueNode | null = null;
  for (const entry of input.fields) {
    if (entry.name === "clientMutationId") value = entry.value;
  }
  return value;
}

/**
 * True when a mutation's `input.clientMutationId` is written as an enum literal, either inline or through the default
 * value of a variable the client did not send. The executor coerces enum literals to plain strings, so this is the only
 * point where the distinction is still visible.
 */
function hasEnumClientMutationId(
  fieldArguments: ArgumentNode[],
  variableDefinitions: VariableDefinitionNode[],
  rawVariables: Record<string, unknown>,
): boolean {
  let inputArgument: ArgumentNode | undefined;
  for (const argument of fieldArguments) {
    if (argument.name === "input") inputArgument = argument;
  }
  if (!inputArgument) return false;

  const input = inputArgument.value;
  const inputObject =
    input.kind === "variable" ? unprovidedVariableDefault(input.name, variableDefinitions, rawVariables) : input;
  const clientMutationId = inputObject ? clientMutationIdNodeOf(inputObject) : null;
  if (!clientMutationId) return false;
  if (clientMutationId.kind === "enum") return true;
  if (clientMutationId.kind !== "variable") return false;
  const fallback = unprovidedVariableDefault(clientMutationId.name, variableDefinitions, rawVariables);
  return fallback?.kind === "enum";
}

/** Collects the names of every variable referenced by an operation, including through fragments. */
function collectVariableNames(document: DocumentNode, operation: OperationDefinitionNode): Set<string> {
  const names = new Set<string>();
  const visitedFragments = new Set<string>();

  const visitValue = (node: ValueNode): void => {
    if (node.kind === "variable") names.add(node.name);
    else if (node.kind === "list") node.values.forEach(visitValue);
    else if (node.kind === "object") node.fields.forEach((field) => visitValue(field.value));
  };

  const visitArguments = (args: ArgumentNode[]): void => {
    for (const arg of args) visitValue(arg.value);
  };

  const visitDirectives = (directives: Array<{ arguments: ArgumentNode[] }>): void => {
    for (const directive of directives) visitArguments(directive.arguments);
  };

  const visitSelections = (selections: SelectionNode[]): void => {
    const stack: Array<{ nodes: SelectionNode[]; index: number }> = [{ nodes: selections, index: 0 }];
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      if (frame.index >= frame.nodes.length) {
        stack.pop();
        continue;
      }
      const selection = frame.nodes[frame.index++]!;
      if (selection.kind === "field") {
        visitArguments(selection.arguments);
        visitDirectives(selection.directives);
        if (selection.selectionSet) stack.push({ nodes: selection.selectionSet, index: 0 });
        continue;
      }
      if (selection.kind === "inline") {
        visitDirectives(selection.directives);
        stack.push({ nodes: selection.selectionSet, index: 0 });
        continue;
      }
      visitDirectives(selection.directives);
      if (visitedFragments.has(selection.name)) continue;
      visitedFragments.add(selection.name);
      const fragment = document.fragments.get(selection.name);
      if (fragment) stack.push({ nodes: fragment.selectionSet, index: 0 });
    }
  };

  visitSelections(operation.selectionSet);
  return names;
}

function shouldInclude(
  node: { directives: Array<{ name: string; arguments: ArgumentNode[] }> },
  ctx: ExecutionContext,
): boolean {
  for (const directive of node.directives) {
    if (directive.name !== "skip" && directive.name !== "include") continue;
    const condition = coerceArguments(directive.arguments, ctx.variables).if;
    if (directive.name === "skip" && condition === true) return false;
    if (directive.name === "include" && condition !== true) return false;
  }
  return true;
}

interface CollectedField {
  node: FieldNode;
  responseKey: string;
}

/**
 * Merges two selections that share a response key so their sub-selections are both executed, which is what the
 * GraphQL specification requires for `{ viewer { login } viewer { name } }`.
 */
function mergeFieldSelection(left: FieldNode, right: FieldNode): FieldNode {
  if (!right.selectionSet) return left;
  if (!left.selectionSet) return { ...left, selectionSet: right.selectionSet };
  return { ...left, selectionSet: [...left.selectionSet, ...right.selectionSet] };
}

/** Expands fragments and applies @skip and @include for one object type. */
function collectFields(
  schema: Schema,
  parentTypeName: string,
  selections: SelectionNode[],
  document: DocumentNode,
  ctx: ExecutionContext,
  visitedFragments: Set<string> = new Set(),
): CollectedField[] {
  const fields: CollectedField[] = [];
  const byResponseKey = new Map<string, CollectedField>();

  const walk = (nodes: SelectionNode[]) => {
    interface Work {
      nodes?: SelectionNode[];
      leave?: string;
      index: number;
    }

    const stack: Work[] = [{ nodes, index: 0 }];
    while (stack.length > 0) {
      const work = stack[stack.length - 1]!;
      if (work.leave !== undefined) {
        stack.pop();
        visitedFragments.delete(work.leave);
        continue;
      }
      const current = work.nodes!;
      if (work.index >= current.length) {
        stack.pop();
        continue;
      }
      const selection = current[work.index++]!;
      if (!shouldInclude(selection, ctx)) continue;

      if (selection.kind === "field") {
        const responseKey = selection.alias ?? selection.name;
        const existing = byResponseKey.get(responseKey);
        if (existing) {
          existing.node = mergeFieldSelection(existing.node, selection);
          continue;
        }
        const collected: CollectedField = { node: selection, responseKey };
        byResponseKey.set(responseKey, collected);
        fields.push(collected);
        continue;
      }

      if (selection.kind === "inline") {
        if (selection.typeCondition && !typeConditionMatches(schema, selection.typeCondition, parentTypeName)) continue;
        stack.push({ nodes: selection.selectionSet, index: 0 });
        continue;
      }

      const fragment = document.fragments.get(selection.name);
      if (!fragment) continue;
      if (visitedFragments.has(selection.name)) continue;
      if (!typeConditionMatches(schema, fragment.typeCondition, parentTypeName)) continue;
      visitedFragments.add(selection.name);
      stack.push({ leave: selection.name, index: 0 });
      stack.push({ nodes: fragment.selectionSet, index: 0 });
    }
  };

  walk(selections);
  return fields;
}

export interface ValidationError {
  message: string;
}

interface ErrorCollector {
  errors: ValidationError[];
  add(message: string): void;
}

/**
 * Collects validation messages in one place, so a document that repeats the same mistake cannot multiply the error
 * list: duplicates are dropped and collection stops at the count and byte caps.
 */
function createErrorCollector(): ErrorCollector {
  const errors: ValidationError[] = [];
  const seen = new Set<string>();
  let bytes = 0;
  return {
    errors,
    add(message: string): void {
      if (errors.length >= MAX_DOCUMENT_VALIDATION_ERRORS || seen.has(message)) return;
      const size = Buffer.byteLength(message, "utf8");
      if (bytes + size > MAX_VALIDATION_ERROR_BYTES) return;
      seen.add(message);
      bytes += size;
      errors.push({ message });
    },
  };
}

/** Validates an operation against the schema: known types, fields, arguments, and selection shapes. */
export function validateOperation(
  schema: Schema,
  document: DocumentNode,
  operation: OperationDefinitionNode,
): ValidationError[] {
  const collector = createErrorCollector();
  const errors = collector.errors;

  for (const cycle of findFragmentCycles(document)) {
    collector.add(describeFragmentCycle(cycle));
  }

  const fieldsFor = (typeName: string): Record<string, FieldDefinition> | null => {
    if (typeName === "Query") return schema.query;
    if (typeName === "Mutation") return schema.mutation;
    const definition = typeDefinition(schema, typeName);
    if (!definition || definition.kind === "union") return null;
    return definition.fields;
  };

  const validateArguments = (field: FieldNode, definition: FieldDefinition, typeName: string) => {
    const provided = new Set(field.arguments.map((arg) => arg.name));
    for (const arg of field.arguments) {
      if (!definition.args || !Object.hasOwn(definition.args, arg.name)) {
        collector.add(
          `Unknown argument "${truncatedIdentifier(arg.name)}" on field "${truncatedIdentifier(typeName)}.${truncatedIdentifier(field.name)}".`,
        );
      }
    }
    for (const [name, argDefinition] of Object.entries(definition.args ?? {})) {
      if (!provided.has(name) && isNonNull(argDefinition.type) && argDefinition.defaultValue === undefined) {
        collector.add(
          `Field "${truncatedIdentifier(field.name)}" argument "${truncatedIdentifier(name)}" of type "${argDefinition.type}" is required, but it was not provided.`,
        );
      }
    }
  };

  const walkSelections = (typeName: string, selections: SelectionNode[], visitedFragments: Set<string>): void => {
    interface Work {
      typeName?: string;
      selections?: SelectionNode[];
      leave?: string;
      index: number;
    }

    const stack: Work[] = [{ typeName, selections, index: 0 }];
    while (stack.length > 0) {
      const work = stack[stack.length - 1]!;
      if (work.leave !== undefined) {
        stack.pop();
        visitedFragments.delete(work.leave);
        continue;
      }
      const nodes = work.selections!;
      if (work.index >= nodes.length) {
        stack.pop();
        continue;
      }
      const currentTypeName = work.typeName!;
      const fields = fieldsFor(currentTypeName);
      const selection = nodes[work.index++]!;

      if (selection.kind === "inline") {
        if (selection.typeCondition) {
          const conditionDefinition = typeDefinition(schema, selection.typeCondition);
          if (!conditionDefinition) {
            collector.add(`Unknown type "${truncatedIdentifier(selection.typeCondition)}".`);
            continue;
          }
          // The condition may still match a runtime type of an interface or union field.
          stack.push({ typeName: selection.typeCondition, selections: selection.selectionSet, index: 0 });
          continue;
        }
        stack.push({ typeName: currentTypeName, selections: selection.selectionSet, index: 0 });
        continue;
      }

      if (selection.kind === "spread") {
        const fragment = document.fragments.get(selection.name);
        if (!fragment) {
          collector.add(`Unknown fragment "${truncatedIdentifier(selection.name)}".`);
          continue;
        }
        if (visitedFragments.has(selection.name)) continue;
        const conditionDefinition = typeDefinition(schema, fragment.typeCondition);
        if (!conditionDefinition) {
          collector.add(`Unknown type "${truncatedIdentifier(fragment.typeCondition)}".`);
          continue;
        }
        visitedFragments.add(selection.name);
        stack.push({ leave: selection.name, index: 0 });
        stack.push({ typeName: fragment.typeCondition, selections: fragment.selectionSet, index: 0 });
        continue;
      }

      if (!fields) {
        if (selection.name !== "__typename") {
          collector.add(
            `Field "${truncatedIdentifier(selection.name)}" doesn't exist on type "${truncatedIdentifier(currentTypeName)}".`,
          );
        }
        continue;
      }

      if (selection.name === "__typename") {
        if (selection.selectionSet) {
          collector.add(`Field "__typename" must not have a selection since type "String!" has no subfields.`);
        }
        continue;
      }

      const definition = Object.hasOwn(fields, selection.name) ? fields[selection.name] : undefined;
      if (!definition) {
        collector.add(
          `Field "${truncatedIdentifier(selection.name)}" doesn't exist on type "${truncatedIdentifier(currentTypeName)}".`,
        );
        continue;
      }

      validateArguments(selection, definition, currentTypeName);

      const fieldType = namedTypeOf(definition.type);
      const isLeaf = SCALAR_TYPES.has(fieldType) || !Object.hasOwn(schema.types, fieldType);
      if (isLeaf && selection.selectionSet) {
        collector.add(
          `Field "${truncatedIdentifier(selection.name)}" must not have a selection since type "${fieldType}" has no subfields.`,
        );
        continue;
      }
      if (!isLeaf && !selection.selectionSet) {
        collector.add(
          `Field "${truncatedIdentifier(selection.name)}" of type "${fieldType}" must have a selection of subfields. Did you mean "${truncatedIdentifier(selection.name)} { ... }"?`,
        );
        continue;
      }
      if (selection.selectionSet) stack.push({ typeName: fieldType, selections: selection.selectionSet, index: 0 });
    }
  };

  const rootTypeName = operation.operation === "mutation" ? "Mutation" : "Query";
  if (operation.operation === "subscription") {
    errors.push({ message: "Subscriptions are not supported by this server." });
    return errors;
  }
  walkSelections(rootTypeName, operation.selectionSet, new Set());
  return errors;
}

function accountResolvedNode(ctx: ExecutionContext, path: Array<string | number>): void {
  ctx.resolvedNodes = (ctx.resolvedNodes ?? 0) + 1;
  if (ctx.resolvedNodes > MAX_RESOLVED_NODES) {
    throw new GraphQLExecutionError(
      `Request resolved more than ${MAX_RESOLVED_NODES} objects, which exceeds the maximum allowed node count.`,
      "MAX_NODE_LIMIT_EXCEEDED",
      path,
    );
  }
}

/**
 * Charges resolver work against the request budget, aborting once the limit is reached. Charges are cumulative across
 * the whole request, so a request that repeats expensive lookups still stops at the same limit.
 */
export function chargeResolverWork(ctx: ExecutionContext, units: number, path?: Array<string | number>): void {
  ctx.resolverWork = (ctx.resolverWork ?? 0) + units;
  if (ctx.resolverWork > MAX_RESOLVER_WORK) {
    throw new GraphQLExecutionError(
      `Request spent more than ${MAX_RESOLVER_WORK} resolver work units, which exceeds the maximum allowed amount.`,
      "MAX_RESOLVER_WORK_EXCEEDED",
      path,
    );
  }
}

/** Bytes reserved for the JSON envelope that wraps every response: `{"data":` and the closing `}`. */
export const RESPONSE_ENVELOPE_BYTES = 9;

/** Bytes still available in this request's response budget. */
export function remainingResponseBytes(ctx: ExecutionContext): number {
  return Math.max(0, MAX_RESPONSE_BYTES - (ctx.responseBytes ?? 0));
}

/** The error raised once a request would emit more response bytes than the budget allows. */
export function responseBudgetExceeded(path?: Array<string | number>): GraphQLExecutionError {
  return new GraphQLExecutionError(
    `Response size exceeds the maximum allowed budget of ${MAX_RESPONSE_BYTES} bytes.`,
    "MAX_RESPONSE_SIZE_EXCEEDED",
    path,
  );
}

/** Charges serialized output against the response budget, aborting once the limit is reached. */
function chargeResponseBytes(ctx: ExecutionContext, bytes: number, path: Array<string | number>): void {
  ctx.responseBytes = (ctx.responseBytes ?? 0) + bytes;
  if (ctx.responseBytes > MAX_RESPONSE_BYTES) throw responseBudgetExceeded(path);
}

/**
 * JSON-escaped byte length of a string literal, including its quotes. The scan stops as soon as the length passes
 * `limit`, and it never allocates the escaped string, so an oversized value costs only the bytes it would emit.
 */
function jsonStringByteLength(value: string, limit: number): number {
  let bytes = 2;
  for (let index = 0; index < value.length; index += 1) {
    if (bytes > limit) return limit + 1;
    const code = value.charCodeAt(index);
    if (code === 0x22 || code === 0x5c) {
      bytes += 2;
    } else if (code < 0x20) {
      bytes += code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d ? 2 : 6;
    } else if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < value.length ? value.charCodeAt(index + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 6;
      }
    } else {
      // A BMP character above 0x7ff takes three bytes; a lone low surrogate is escaped as six.
      bytes += code >= 0xdc00 && code <= 0xdfff ? 6 : 3;
    }
  }
  return bytes > limit ? limit + 1 : bytes;
}

/** Byte length of a non-string resolved value once it is serialized into the JSON response. */
function serializedByteLength(value: unknown): number {
  if (value === null || value === undefined) return 4;
  if (typeof value === "number" || typeof value === "boolean") return `${value}`.length;
  if (typeof value === "bigint") return value.toString().length;
  const text = JSON.stringify(value);
  return text === undefined ? 0 : Buffer.byteLength(text, "utf8");
}

/** Charges one resolved leaf value, sizing strings without building their escaped form. */
function chargeResponseValue(ctx: ExecutionContext, value: unknown, path: Array<string | number>): void {
  if (typeof value !== "string") {
    chargeResponseBytes(ctx, serializedByteLength(value), path);
    return;
  }
  const remaining = remainingResponseBytes(ctx);
  // Both bounds hold for any string, so an oversized value is rejected before it is scanned or escaped.
  if (value.length + 2 > remaining) throw responseBudgetExceeded(path);
  chargeResponseBytes(ctx, jsonStringByteLength(value, remaining), path);
}

/**
 * Bytes the serialized `errors` array adds around its first payload: the comma that follows `data`, `"errors":`, and
 * the two brackets. Every later payload adds only its separating comma.
 */
const ERROR_ARRAY_FRAMING_BYTES = 12;

/**
 * Charges one recorded field error against the response budget. A request with many failing fields serializes the same
 * per-error bytes as any other response value, so the message, type, and path plus their JSON punctuation are measured
 * once, where the error is recorded, and a request that keeps failing stops at the same budget as one that keeps
 * resolving values.
 */
function chargeErrorPayload(ctx: ExecutionContext, payload: GraphQLErrorPayload, path: Array<string | number>): void {
  const framing = (ctx.errors?.length ?? 0) === 0 ? ERROR_ARRAY_FRAMING_BYTES : 1;
  chargeResponseBytes(ctx, framing + serializedByteLength(payload), path);
}

/**
 * Records the failure of a non-null position that resolved to `null` or `undefined` and starts it bubbling toward the
 * nearest nullable ancestor. The error names the exact position, so a null list element is reported at its own index.
 */
function nonNullViolation(ctx: ExecutionContext, path: Array<string | number>): never {
  const payload: GraphQLErrorPayload = {
    message: `Cannot return null for non-nullable field "${path.join(".")}".`,
    type: "INTERNAL",
    path,
  };
  chargeErrorPayload(ctx, payload, path);
  (ctx.errors ??= []).push(payload);
  throw new NonNullPropagation(payload);
}

/** The payload for a field failure, using the path recorded where the field failed. */
function fieldErrorPayload(error: unknown, path: Array<string | number>): GraphQLErrorPayload {
  if (error instanceof GraphQLExecutionError) {
    return {
      message: error.message,
      type: error.type,
      ...(error.path && error.path.length > 0 ? { path: error.path } : { path }),
    };
  }
  return {
    message: error instanceof Error ? error.message : String(error),
    type: "INTERNAL",
    path,
  };
}

/**
 * Records a field failure and applies the error propagation rules to the position that holds the field: a request
 * error is rethrown, a nullable position becomes null, and a non-null position lets the recorded failure bubble.
 */
function applyFieldFailure(ctx: ExecutionContext, type: string, error: unknown, path: Array<string | number>): null {
  if (error instanceof NonNullPropagation) {
    if (isNonNull(type)) throw error;
    // The failed position still emits a null in the response, so it is charged like any other null value.
    chargeResponseBytes(ctx, 4, path);
    return null;
  }
  if (isRequestError(error)) throw error;
  const payload = fieldErrorPayload(error, path);
  chargeErrorPayload(ctx, payload, path);
  (ctx.errors ??= []).push(payload);
  if (isNonNull(type)) throw new NonNullPropagation(payload);
  // A nullable position absorbs the failure as a replacement null, which the response emits and the budget charges.
  chargeResponseBytes(ctx, 4, path);
  return null;
}

/**
 * Resolves and completes one field value following the GraphQL error propagation rules: a nullable position absorbs a
 * failure as null and records the error, while a non-null position lets the recorded failure bubble toward the nearest
 * nullable ancestor. Request level errors stop the whole request instead.
 */
async function completeField(
  schema: Schema,
  type: string,
  produce: () => unknown,
  selectionSet: SelectionNode[] | null,
  ctx: ExecutionContext,
  document: DocumentNode,
  path: Array<string | number>,
): Promise<unknown> {
  try {
    const value = await produce();
    return await completeValue(schema, type, value, selectionSet, ctx, document, path);
  } catch (error) {
    return applyFieldFailure(ctx, type, error, path);
  }
}

async function completeValue(
  schema: Schema,
  type: string,
  value: unknown,
  selectionSet: SelectionNode[] | null,
  ctx: ExecutionContext,
  document: DocumentNode,
  path: Array<string | number>,
): Promise<unknown> {
  if (value === null || value === undefined) {
    // A non-null position cannot hold the null: record the failure here, before any null value is returned, so a
    // non-null field or a `[String!]` element reports its own path and bubbles to the nearest nullable ancestor.
    if (isNonNull(type)) nonNullViolation(ctx, path);
    chargeResponseBytes(ctx, 4, path);
    return null;
  }

  if (isNonNull(type)) {
    return completeValue(schema, type.slice(0, -1), value, selectionSet, ctx, document, path);
  }

  const itemType = listItemType(type);
  if (itemType !== null) {
    if (!Array.isArray(value)) {
      throw new GraphQLExecutionError(`Expected a list for "${path.join(".")}"`, "INTERNAL", path);
    }
    chargeResponseBytes(ctx, 2, path);
    const results: unknown[] = [];
    for (let index = 0; index < value.length; index += 1) {
      if (index > 0) chargeResponseBytes(ctx, 1, [...path, index]);
      // A failed non-null element rethrows here and nulls the whole list, which the position holding the list handles.
      results.push(
        await completeField(schema, itemType, () => value[index], selectionSet, ctx, document, [...path, index]),
      );
    }
    return results;
  }

  if (!selectionSet) {
    chargeResponseValue(ctx, value, path);
    return value;
  }

  if (typeof value !== "object") {
    throw new GraphQLExecutionError(`Expected an object for "${path.join(".")}"`, "INTERNAL", path);
  }

  const typeName = (value as { __typename?: string }).__typename;
  if (!typeName) {
    throw new GraphQLExecutionError(`Cannot resolve the type of "${path.join(".")}"`, "INTERNAL", path);
  }

  return executeSelectionSet(schema, value, typeName, selectionSet, ctx, document, path);
}

async function executeSelectionSet(
  schema: Schema,
  parent: unknown,
  typeName: string,
  selections: SelectionNode[],
  ctx: ExecutionContext,
  document: DocumentNode,
  path: Array<string | number>,
): Promise<Record<string, unknown>> {
  accountResolvedNode(ctx, path);
  chargeResponseBytes(ctx, 2, path);
  const fields = collectFields(schema, typeName, selections, document, ctx);
  const result = emptyRecord();

  const definitions: Record<string, FieldDefinition> | null =
    typeName === "Query"
      ? schema.query
      : typeName === "Mutation"
        ? schema.mutation
        : (() => {
            const definition = typeDefinition(schema, typeName);
            return definition && definition.kind === "object" ? definition.fields : null;
          })();

  for (const [index, { node, responseKey }] of fields.entries()) {
    const fieldPath = [...path, responseKey];
    // Every response key, including each alias, takes its quoted name, its colon, and any separating comma.
    chargeResponseBytes(ctx, Buffer.byteLength(responseKey, "utf8") + 3 + (index > 0 ? 1 : 0), fieldPath);

    if (node.name === "__typename") {
      result[responseKey] = typeName;
      chargeResponseValue(ctx, typeName, fieldPath);
      continue;
    }

    const definition = definitions && Object.hasOwn(definitions, node.name) ? definitions[node.name] : undefined;
    if (!definition) {
      throw new GraphQLExecutionError(
        `Field "${node.name}" doesn't exist on type "${typeName}".`,
        "UNKNOWN",
        fieldPath,
      );
    }

    const args = coerceArguments(node.arguments, ctx.variables);
    for (const [name, argDefinition] of Object.entries(definition.args ?? {})) {
      if (args[name] === undefined && argDefinition.defaultValue !== undefined) {
        args[name] = argDefinition.defaultValue;
      }
      if (args[name] === undefined && isNonNull(argDefinition.type)) {
        throw new GraphQLExecutionError(
          `Field "${node.name}" argument "${name}" of type "${argDefinition.type}" is required, but it was not provided.`,
          "UNKNOWN",
          fieldPath,
        );
      }
    }

    ctx.invalidClientMutationIdEnum = hasEnumClientMutationId(
      node.arguments,
      ctx.variableDefinitions ?? [],
      ctx.rawVariables ?? {},
    );

    if (typeName === "Mutation") {
      ctx.mutationStep = (ctx.mutationStep ?? 0) + 1;
    }
    const produce = async (): Promise<unknown> => {
      try {
        if (definition.resolve) return await definition.resolve(parent, args, ctx);
        const property = definition.property ?? node.name;
        return parent === null || parent === undefined ? undefined : (parent as Record<string, unknown>)[property];
      } finally {
        ctx.invalidClientMutationIdEnum = undefined;
      }
    };

    result[responseKey] = await completeField(
      schema,
      definition.type,
      produce,
      node.selectionSet,
      ctx,
      document,
      fieldPath,
    );
  }

  return result;
}

function resolveVariables(
  document: DocumentNode,
  operation: OperationDefinitionNode,
  provided: Record<string, unknown>,
): { variables: Record<string, unknown>; errors: ValidationError[] } {
  const variables = emptyRecord();
  const collector = createErrorCollector();
  const declared = new Set(operation.variableDefinitions.map((definition) => definition.name));

  for (const definition of operation.variableDefinitions) {
    const value = Object.hasOwn(provided, definition.name) ? provided[definition.name] : undefined;
    if (value === undefined) {
      if (definition.defaultValue) {
        variables[definition.name] = coerceValue(definition.defaultValue, emptyRecord());
      } else if (isNonNull(definition.type)) {
        collector.add(
          `Variable "$${truncatedIdentifier(definition.name)}" of required type "${truncatedIdentifier(definition.type)}" was not provided.`,
        );
      }
      continue;
    }
    variables[definition.name] = value;
  }

  for (const name of collectVariableNames(document, operation)) {
    if (declared.has(name)) continue;
    collector.add(`Variable "$${truncatedIdentifier(name)}" is not defined.`);
  }

  return { variables, errors: collector.errors };
}

export function selectOperation(document: DocumentNode, operationName: string | undefined): OperationDefinitionNode {
  if (operationName) {
    const match = document.operations.find((operation) => operation.name === operationName);
    if (!match)
      throw new GraphQLExecutionError(`Unknown operation named "${truncatedIdentifier(operationName)}".`, "UNKNOWN");
    return match;
  }
  if (document.operations.length > 1) {
    throw new GraphQLExecutionError(
      "Must provide operation name if the document contains multiple operations.",
      "UNKNOWN",
    );
  }
  return document.operations[0]!;
}

export interface ExecuteOptions {
  schema: Schema;
  document: DocumentNode;
  ctx: ExecutionContext;
  operationName?: string;
}

export async function execute({ schema, document, ctx, operationName }: ExecuteOptions): Promise<GraphQLResult> {
  let operation: OperationDefinitionNode;
  try {
    operation = selectOperation(document, operationName);
  } catch (error) {
    return { data: null, errors: [toErrorPayload(error)] };
  }

  const rawVariables = ctx.variables;
  const { variables, errors: variableErrors } = resolveVariables(document, operation, rawVariables);
  if (variableErrors.length > 0) return { data: null, errors: variableErrors };

  ctx.variables = variables;
  ctx.rawVariables = rawVariables;
  ctx.variableDefinitions = operation.variableDefinitions;
  ctx.cost = measureOperation(document, operation).fieldCount;
  ctx.resolvedNodes = 0;
  ctx.resolverWork = 0;
  ctx.responseBytes = 0;

  const validationErrors = validateOperation(schema, document, operation);
  if (validationErrors.length > 0) return { data: null, errors: validationErrors };

  ctx.errors = [];
  try {
    chargeResponseBytes(ctx, RESPONSE_ENVELOPE_BYTES, []);
    const data = await executeSelectionSet(
      schema,
      {},
      operation.operation === "mutation" ? "Mutation" : "Query",
      operation.selectionSet,
      ctx,
      document,
      [],
    );
    return { data, errors: ctx.errors };
  } catch (error) {
    // A failure at a non-null root field nulls the whole response; the error was already recorded where it failed.
    if (error instanceof NonNullPropagation) return { data: null, errors: ctx.errors };
    // A request budget error stops the whole request. The field errors collected so far are dropped, so a request that
    // overruns a budget answers with the single error that stopped it instead of an unbounded error list.
    if (isRequestError(error)) return { data: null, errors: [toErrorPayload(error)] };
    return { data: null, errors: [...ctx.errors, toErrorPayload(error)] };
  }
}

function toErrorPayload(error: unknown): GraphQLErrorPayload {
  if (error instanceof GraphQLExecutionError) {
    return {
      message: error.message,
      type: error.type,
      ...(error.path && error.path.length > 0 ? { path: error.path } : {}),
    };
  }
  if (error instanceof Error) return { message: error.message, type: "INTERNAL" };
  return { message: String(error), type: "INTERNAL" };
}
