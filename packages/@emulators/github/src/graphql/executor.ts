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
  /** Input values coerced so far in this request, used to enforce {@link MAX_INPUT_WORK}. */
  inputWork?: number;
  /** Bytes of file content encoded or decoded so far in this request, used to enforce {@link MAX_CONTENT_BYTES}. */
  contentBytes?: number;
  /**
   * Inclusion decisions already made, keyed by a selection's directive list. Variables do not change during a request,
   * so a selection is decided once however many result objects carry it.
   */
  inclusionDecisions?: WeakMap<object, boolean>;
  /** Fields already collected per selection set and object type, so a shared selection set expands once per request. */
  collectedFields?: WeakMap<object, Map<string, CollectedField[]>>;
  /**
   * Arguments already coerced, keyed by their field node. A field node executes once per parent object, but its
   * arguments do not depend on the parent, so the request coerces them once and each resolution reads its own copy.
   */
  fieldArguments?: WeakMap<object, Record<string, unknown>>;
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

/**
 * Maximum bytes of file content a single request may decode or re-encode, counting each use of a value. Encoding work
 * allocates, so a request that repeats one large value across many files stops here instead of allocating per use.
 */
export const MAX_CONTENT_BYTES = 8 * 1024 * 1024;

/**
 * Maximum number of variable definitions one operation may declare. Duplicate declarations are rejected before any
 * value is coerced, so this bound alone cannot be multiplied by repeating one supplied value.
 */
export const MAX_VARIABLE_DEFINITIONS = 100;

/**
 * Maximum input values a single request may coerce. One unit is charged per value node, per list element, and per
 * object field read from a variable or the document, so a request that evaluates a large input value repeatedly, from
 * many declarations, directive evaluations, or field arguments, stops at this limit instead of spending its whole body
 * size in coercion work.
 */
export const MAX_INPUT_WORK = 200_000;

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
  /**
   * Guards the whole object before any of its fields resolve. A mutation payload can hand out a node whose read
   * permission is not the permission the mutation checked, so a type that query entrypoints gate uses this to gate the
   * same node wherever it is reached from.
   */
  readable?: (ctx: ExecutionContext, parent: Record<string, unknown>) => boolean;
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
  "MAX_INPUT_WORK_EXCEEDED",
  "MAX_CONTENT_BYTES_EXCEEDED",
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

function coerceValue(node: ValueNode, variables: Record<string, unknown>, ctx: ExecutionContext): unknown {
  chargeInputWork(ctx);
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
      return node.values.map((value) => coerceValue(value, variables, ctx));
    case "object": {
      const result = emptyRecord();
      for (const field of node.fields) result[field.name] = coerceValue(field.value, variables, ctx);
      return result;
    }
  }
}

function coerceArguments(args: ArgumentNode[], ctx: ExecutionContext): Record<string, unknown> {
  const result = emptyRecord();
  for (const arg of args) result[arg.name] = coerceValue(arg.value, ctx.variables, ctx);
  return result;
}

/**
 * The arguments of one field node, coerced once per request and copied per resolution. A field node runs once for
 * every parent object, so without the cache a large argument value would be coerced again for each of them. The cache is
 * keyed by the argument list, which merging two selections that share a response key carries over unchanged, so a
 * merged field still reads the arguments already coerced for the selection it came from.
 */
function cachedFieldArguments(node: FieldNode, ctx: ExecutionContext): Record<string, unknown> {
  const key: object = node.arguments;
  let cache = ctx.fieldArguments;
  if (!cache) {
    cache = new WeakMap<object, Record<string, unknown>>();
    ctx.fieldArguments = cache;
  } else {
    const cached = cache.get(key);
    if (cached) return Object.assign(emptyRecord(), cached);
  }
  const coerced = coerceArguments(node.arguments, ctx);
  cache.set(key, coerced);
  return Object.assign(emptyRecord(), coerced);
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

/**
 * Whether one selection is included, decided once per request. Every result object that carries the same selection set
 * asks again, so the answer is cached on the request: the directive list is walked and its conditions coerced for the
 * document, not for every object the selection applies to.
 */
function shouldInclude(
  node: { directives: Array<{ name: string; arguments: ArgumentNode[] }> },
  ctx: ExecutionContext,
): boolean {
  const key = node.directives;
  let cache = ctx.inclusionDecisions;
  if (!cache) {
    cache = new WeakMap<object, boolean>();
    ctx.inclusionDecisions = cache;
  } else {
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
  }

  let included = true;
  for (const directive of node.directives) {
    if (directive.name !== "skip" && directive.name !== "include") continue;
    const condition = coerceArguments(directive.arguments, ctx).if;
    if (directive.name === "skip" && condition === true) {
      included = false;
      break;
    }
    if (directive.name === "include" && condition !== true) {
      included = false;
      break;
    }
  }
  cache.set(key, included);
  return included;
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
): CollectedField[] {
  const fields: CollectedField[] = [];
  const byResponseKey = new Map<string, CollectedField>();
  // One visited set for this collection, which covers exactly one object type. A fragment contributes the same fields
  // wherever it is spread for that type, so it is expanded once, and the fields keep the order of their first
  // occurrence. The set is checked after the inclusion decision, so a spread that is skipped or excluded does not stop
  // a later one from contributing its fields.
  const expandedFragments = new Set<string>();

  interface Work {
    nodes: SelectionNode[];
    index: number;
  }

  const stack: Work[] = [{ nodes: selections, index: 0 }];
  while (stack.length > 0) {
    const work = stack[stack.length - 1]!;
    if (work.index >= work.nodes.length) {
      stack.pop();
      continue;
    }
    const selection = work.nodes[work.index++]!;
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

    if (expandedFragments.has(selection.name)) continue;
    const fragment = document.fragments.get(selection.name);
    if (!fragment) continue;
    if (!typeConditionMatches(schema, fragment.typeCondition, parentTypeName)) continue;
    expandedFragments.add(selection.name);
    stack.push({ nodes: fragment.selectionSet, index: 0 });
  }

  return fields;
}

/**
 * The fields one selection set collects for one object type. Every result object of that type reads the same list, so
 * fragment expansion, directive decisions, and response-key merging are done once per request instead of once per
 * object to which the selection applies.
 */
function collectedFieldsFor(
  schema: Schema,
  parentTypeName: string,
  selections: SelectionNode[],
  document: DocumentNode,
  ctx: ExecutionContext,
): CollectedField[] {
  let cache = ctx.collectedFields;
  if (!cache) {
    cache = new WeakMap<object, Map<string, CollectedField[]>>();
    ctx.collectedFields = cache;
  } else {
    const perType = cache.get(selections);
    const cached = perType?.get(parentTypeName);
    if (cached) return cached;
  }

  const collected = collectFields(schema, parentTypeName, selections, document, ctx);
  let perType = cache.get(selections);
  if (!perType) {
    perType = new Map<string, CollectedField[]>();
    cache.set(selections, perType);
  }
  perType.set(parentTypeName, collected);
  return collected;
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
  variables?: Record<string, unknown>,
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
    const provided = new Set<string>();
    for (const arg of field.arguments) {
      if (provided.has(arg.name)) {
        collector.add(
          `Argument "${truncatedIdentifier(arg.name)}" on field "${truncatedIdentifier(typeName)}.${truncatedIdentifier(field.name)}" can only be provided once.`,
        );
        continue;
      }
      provided.add(arg.name);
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

  // The directives this server executes, with their argument types. A directive is validated against this table before
  // any argument is coerced, so a document cannot smuggle arbitrary values into the executor through a directive.
  const directiveDefinitions = new Map<string, Map<string, string>>([
    ["include", new Map([["if", "Boolean!"]])],
    ["skip", new Map([["if", "Boolean!"]])],
  ]);

  const declaredVariables = new Map<string, { type: string; defaultValue: ValueNode | null }>();
  for (const definition of operation.variableDefinitions) {
    if (!declaredVariables.has(definition.name)) {
      declaredVariables.set(definition.name, {
        type: definition.type.replace(/\s+/g, ""),
        defaultValue: definition.defaultValue,
      });
    }
  }

  /**
   * Reports what a directive argument cannot accept: a name the directive does not take, a value whose literal kind is
   * not the argument's type, or a variable that can be null where the argument cannot. Reporting these before execution
   * keeps the coercion of a directive argument to values the schema allows.
   */
  const validateDirectiveArgument = (directiveName: string, argument: ArgumentNode, type: string): void => {
    const name = truncatedIdentifier(argument.name);
    const directive = truncatedIdentifier(directiveName);
    const value = argument.value;
    const booleanArgument = type === "Boolean" || type === "Boolean!";
    if (value.kind === "variable") {
      const declared = declaredVariables.get(value.name);
      if (!declared) return;
      const variable = truncatedIdentifier(value.name);
      const inner = isNonNull(declared.type) ? declared.type.slice(0, -1) : declared.type;
      if (!booleanArgument || inner !== "Boolean") {
        collector.add(
          `Variable "$${variable}" of type "${truncatedIdentifier(declared.type)}" cannot be used for directive "@${directive}" argument "${name}" of type "${type}".`,
        );
        return;
      }
      // A nullable variable supplies null whenever the client omits it, and a non-null argument rejects null, so it may
      // only stand in for one when its own default value is a boolean.
      const hasNonNullDefault = declared.defaultValue !== null && declared.defaultValue.kind !== "null";
      if (!isNonNull(declared.type) && !hasNonNullDefault) {
        collector.add(
          `Variable "$${variable}" of type "${truncatedIdentifier(declared.type)}" has no non-null default value, so it cannot be used for directive "@${directive}" argument "${name}" of type "${type}".`,
        );
        return;
      }
      // A client may still send null for the nullable variable itself, which the default does not replace. That value
      // cannot stand in for a non-null argument either, so it is reported here, before any field runs.
      if (!isNonNull(declared.type) && Object.hasOwn(variables ?? {}, value.name) && variables?.[value.name] === null) {
        collector.add(
          `Variable "$${variable}" resolved to null, which directive "@${directive}" argument "${name}" of type "${type}" does not accept.`,
        );
      }
      return;
    }
    if (!booleanArgument) return;
    if (value.kind === "boolean") return;
    if (value.kind === "null" && !isNonNull(type)) return;
    collector.add(
      `Directive "@${directive}" argument "${name}" of type "${type}" expects a boolean value, but the document provides a value of another kind.`,
    );
  };

  const validateDirectives = (selection: SelectionNode): void => {
    const seen = new Set<string>();
    for (const directive of selection.directives) {
      const directiveName = truncatedIdentifier(directive.name);
      if (seen.has(directive.name)) {
        collector.add(`Directive "@${directiveName}" can only be used once on the same selection.`);
        continue;
      }
      seen.add(directive.name);

      const accepted = directiveDefinitions.get(directive.name);
      if (!accepted) {
        collector.add(`Unknown directive "@${directiveName}".`);
        continue;
      }

      const provided = new Set<string>();
      for (const argument of directive.arguments) {
        if (provided.has(argument.name)) {
          collector.add(
            `Directive "@${directiveName}" argument "${truncatedIdentifier(argument.name)}" can only be provided once.`,
          );
          continue;
        }
        provided.add(argument.name);
        const type = accepted.get(argument.name);
        if (type === undefined) {
          collector.add(`Unknown argument "${truncatedIdentifier(argument.name)}" on directive "@${directiveName}".`);
          continue;
        }
        validateDirectiveArgument(directive.name, argument, type);
      }
      for (const [argumentName, type] of accepted) {
        if (provided.has(argumentName)) continue;
        collector.add(
          `Directive "@${directiveName}" argument "${argumentName}" of type "${type}" is required, but it was not provided.`,
        );
      }
    }
  };

  // A fragment definition is validated once per operation, however many spread sites reach it, so a document whose
  // fragments form a large shared DAG cannot multiply its validation work. The set also stops a spread from being
  // followed around a cycle.
  const validatedFragments = new Set<string>();

  const walkSelections = (typeName: string, selections: SelectionNode[]): void => {
    interface Work {
      selections: SelectionNode[];
      index: number;
      typeName?: string;
    }

    const stack: Work[] = [{ typeName, selections, index: 0 }];
    while (stack.length > 0) {
      const work = stack[stack.length - 1]!;
      const nodes = work.selections;
      if (work.index >= nodes.length) {
        stack.pop();
        continue;
      }
      const currentTypeName = work.typeName!;
      const fields = fieldsFor(currentTypeName);
      const selection = nodes[work.index++]!;
      validateDirectives(selection);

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
        if (validatedFragments.has(selection.name)) continue;
        const conditionDefinition = typeDefinition(schema, fragment.typeCondition);
        if (!conditionDefinition) {
          collector.add(`Unknown type "${truncatedIdentifier(fragment.typeCondition)}".`);
          continue;
        }
        validatedFragments.add(selection.name);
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
  walkSelections(rootTypeName, operation.selectionSet);
  if (errors.length === 0) findFieldConflicts(schema, document, rootTypeName, operation.selectionSet, collector);
  return errors;
}

/** Maximum fields visited and compared by the overlapping fields check for one operation. */
export const MAX_FIELD_CONFLICT_COMPARISONS = 20_000;

interface SelectedField {
  node: FieldNode;
  parentType: string;
  /**
   * The parent type of this field and of each enclosing field, outermost first. Two fields are mutually exclusive when
   * they differ in an object parent type at any level, since no single object can then reach both.
   */
  parentChain: string[];
  /** `parentChain` joined into one key, so fields with the same ancestry share a representative. */
  chainKey: string;
  definition: FieldDefinition | undefined;
}

/**
 * Thrown inside the overlapping fields check once it has spent `MAX_FIELD_CONFLICT_COMPARISONS`. The check catches it
 * and stops quietly, the same way it stops when a single field or pair count passes the limit.
 */
class FieldConflictBudgetExceeded extends Error {}

/**
 * Counts everything the overlapping fields check inspects: gathered fields, compared pairs, type wrappers, and every
 * argument member and value node it walks. Counting argument nodes matters because argument trees are sized by the
 * request body alone, so comparing two fields that carry large objects would otherwise cost work the budget never
 * saw. Each member is visited once through an index, never scanned again per member.
 */
class FieldConflictBudget {
  private used = 0;

  /** Charges `units` inspections, throwing once the check has spent its budget. */
  charge(units = 1): void {
    this.used += units;
    if (this.used > MAX_FIELD_CONFLICT_COMPARISONS) throw new FieldConflictBudgetExceeded();
  }
}

/**
 * Indexes argument or object members by name, charging each member as it is read. The first member with a name wins,
 * so a repeated name compares the way a scan for the first match did.
 */
function memberValues(
  members: ReadonlyArray<{ name: string; value: ValueNode }>,
  budget: FieldConflictBudget,
): Map<string, ValueNode> {
  const index = new Map<string, ValueNode>();
  for (const member of members) {
    budget.charge();
    if (!index.has(member.name)) index.set(member.name, member.value);
  }
  return index;
}

/** True when two argument values are written identically, comparing variables by name. */
function sameValue(left: ValueNode, right: ValueNode, budget: FieldConflictBudget): boolean {
  budget.charge();
  if (left.kind !== right.kind) return false;
  switch (left.kind) {
    case "variable":
      return left.name === (right as typeof left).name;
    case "null":
      return true;
    case "list": {
      const other = right as typeof left;
      if (left.values.length !== other.values.length) return false;
      return left.values.every((v, i) => sameValue(v, other.values[i]!, budget));
    }
    case "object": {
      const other = right as typeof left;
      if (left.fields.length !== other.fields.length) return false;
      const index = memberValues(other.fields, budget);
      return left.fields.every((entry) => {
        budget.charge();
        const match = index.get(entry.name);
        return match !== undefined && sameValue(entry.value, match, budget);
      });
    }
    default:
      return left.value === (right as typeof left).value;
  }
}

function sameArguments(left: ArgumentNode[], right: ArgumentNode[], budget: FieldConflictBudget): boolean {
  if (left.length !== right.length) return false;
  const index = memberValues(right, budget);
  return left.every((argument) => {
    budget.charge();
    const match = index.get(argument.name);
    return match !== undefined && sameValue(argument.value, match, budget);
  });
}

/**
 * True when two field types cannot share one response position: their list and non-null wrappers differ, or either is
 * a leaf type and the named types differ.
 */
function typesConflict(schema: Schema, left: string, right: string, budget: FieldConflictBudget): boolean {
  let a = left;
  let b = right;
  for (;;) {
    budget.charge();
    const aNonNull = a.endsWith("!");
    const bNonNull = b.endsWith("!");
    if (aNonNull !== bNonNull) return true;
    if (aNonNull) {
      a = a.slice(0, -1);
      b = b.slice(0, -1);
    }
    const aItem = listItemType(a);
    const bItem = listItemType(b);
    if ((aItem === null) !== (bItem === null)) return true;
    if (aItem === null || bItem === null) break;
    a = aItem;
    b = bItem;
  }
  const aLeaf = SCALAR_TYPES.has(a) || !Object.hasOwn(schema.types, a);
  const bLeaf = SCALAR_TYPES.has(b) || !Object.hasOwn(schema.types, b);
  if (aLeaf || bLeaf) return a !== b;
  return false;
}

function isObjectTypeName(schema: Schema, name: string): boolean {
  if (name === "Query" || name === "Mutation") return true;
  return typeDefinition(schema, name)?.kind === "object";
}

/**
 * Reports selections that share a response key but cannot be merged, following the GraphQL "overlapping fields can
 * be merged" rule: two fields that may apply to the same object must select the same field with the same arguments,
 * and fields that share a key must always return compatible types. Directives are ignored, as the rule is static.
 */
function findFieldConflicts(
  schema: Schema,
  document: DocumentNode,
  rootTypeName: string,
  selections: SelectionNode[],
  collector: ErrorCollector,
): void {
  try {
    checkFieldConflicts(schema, document, rootTypeName, selections, collector, new FieldConflictBudget());
  } catch (error) {
    if (!(error instanceof FieldConflictBudgetExceeded)) throw error;
    // The rule can only pass a document whose overlapping fields it has fully checked, so a document too large to
    // check in budget is refused here instead of running with the check abandoned, which would let a conflicting pair
    // through. Reporting it as a validation error stops the request before any resolver, mutation included, runs.
    collector.add(
      `Query spends more than ${MAX_FIELD_CONFLICT_COMPARISONS} comparisons checking overlapping fields, which exceeds the maximum allowed amount.`,
    );
  }
}

/** The overlapping fields check itself, charging every field, pair, type wrapper, and argument node it inspects. */
function checkFieldConflicts(
  schema: Schema,
  document: DocumentNode,
  rootTypeName: string,
  selections: SelectionNode[],
  collector: ErrorCollector,
  budget: FieldConflictBudget,
): void {
  const fieldDefinition = (typeName: string, name: string): FieldDefinition | undefined => {
    const fields =
      typeName === "Query"
        ? schema.query
        : typeName === "Mutation"
          ? schema.mutation
          : (() => {
              const definition = typeDefinition(schema, typeName);
              return definition && definition.kind !== "union" ? definition.fields : null;
            })();
    return fields && Object.hasOwn(fields, name) ? fields[name] : undefined;
  };

  /**
   * Groups the fields of merged selection sets by response key, expanding fragments with their type conditions. Each
   * source carries the parent chain of the field that owns it, so exclusivity stays a property of each pair of fields.
   */
  const gather = (
    parentType: string,
    sources: Array<{ chain: string[]; nodes: SelectionNode[] }>,
  ): Map<string, SelectedField[]> => {
    const groups = new Map<string, SelectedField[]>();
    const stack: Array<{ typeName: string; chain: string[]; nodes: SelectionNode[]; visited: Set<string> }> = [];
    for (const source of sources) {
      stack.push({ typeName: parentType, chain: source.chain, nodes: source.nodes, visited: new Set() });
    }
    while (stack.length > 0) {
      const { typeName, chain, nodes: current, visited } = stack.pop()!;
      for (const selection of current) {
        // Every visited selection is charged, including the spreads that expand a fragment again, so a document
        // that repeats one spread many times cannot multiply expansion work outside the budget.
        budget.charge();
        if (selection.kind === "field") {
          const key = selection.alias ?? selection.name;
          const parentChain = [...chain, typeName];
          const entry: SelectedField = {
            node: selection,
            parentType: typeName,
            parentChain,
            chainKey: parentChain.join("\u0000"),
            definition: selection.name === "__typename" ? undefined : fieldDefinition(typeName, selection.name),
          };
          const group = groups.get(key);
          if (group) group.push(entry);
          else groups.set(key, [entry]);
        } else if (selection.kind === "inline") {
          stack.push({ typeName: selection.typeCondition ?? typeName, chain, nodes: selection.selectionSet, visited });
        } else {
          if (visited.has(selection.name)) continue;
          const fragment = document.fragments.get(selection.name);
          if (!fragment) continue;
          visited.add(selection.name);
          stack.push({ typeName: fragment.typeCondition, chain, nodes: fragment.selectionSet, visited });
        }
      }
    }
    return groups;
  };

  const typeOf = (entry: SelectedField): string =>
    entry.node.name === "__typename" ? "String!" : (entry.definition?.type ?? "");

  const describe = (key: string, reason: string): string =>
    `Fields "${truncatedIdentifier(key)}" conflict because ${reason}. Use different aliases on the fields to fetch both if this was intentional.`;

  const objectTypes = new Map<string, boolean>();
  const isObjectType = (name: string): boolean => {
    let known = objectTypes.get(name);
    if (known === undefined) {
      known = isObjectTypeName(schema, name);
      objectTypes.set(name, known);
    }
    return known;
  };

  /** True when the two fields differ in an object parent type at some level, so no object can select both. */
  const mutuallyExclusive = (left: SelectedField, right: SelectedField): boolean => {
    const depth = Math.min(left.parentChain.length, right.parentChain.length);
    for (let index = 0; index < depth; index += 1) {
      budget.charge();
      const leftType = left.parentChain[index]!;
      const rightType = right.parentChain[index]!;
      if (leftType !== rightType && isObjectType(leftType) && isObjectType(rightType)) return true;
    }
    return false;
  };

  /** Checks one pair, returning a conflict reason or null. */
  const conflictOf = (left: SelectedField, right: SelectedField): string | null => {
    if (!mutuallyExclusive(left, right)) {
      if (left.node.name !== right.node.name) {
        return `"${truncatedIdentifier(left.node.name)}" and "${truncatedIdentifier(right.node.name)}" are different fields`;
      }
      if (!sameArguments(left.node.arguments, right.node.arguments, budget)) return "they have differing arguments";
    }
    const leftType = typeOf(left);
    const rightType = typeOf(right);
    if (leftType && rightType && typesConflict(schema, leftType, rightType, budget)) {
      return `they return conflicting types "${leftType}" and "${rightType}"`;
    }
    return null;
  };

  const stack: Array<{ parentType: string; sources: Array<{ chain: string[]; nodes: SelectionNode[] }> }> = [
    { parentType: rootTypeName, sources: [{ chain: [], nodes: selections }] },
  ];
  while (stack.length > 0) {
    const { parentType, sources } = stack.pop()!;
    const groups = gather(parentType, sources);
    for (const [key, group] of groups) {
      // Each field is compared with the first field seen for every distinct parent chain, including its own, which
      // covers the rule without comparing every pair of a large group.
      const representatives = new Map<string, SelectedField>();
      let conflict: string | null = null;
      for (const entry of group) {
        for (const representative of representatives.values()) {
          budget.charge();
          conflict = conflictOf(representative, entry);
          if (conflict) break;
        }
        if (conflict) break;
        if (!representatives.has(entry.chainKey)) representatives.set(entry.chainKey, entry);
      }
      if (conflict) {
        collector.add(describe(key, conflict));
        continue;
      }
      // Sub-selections of fields that share a key are merged during execution, so they are checked as one set. Each
      // keeps the parent chain of the field that owns it, so exclusivity is still decided for each pair of fields.
      const children: Array<{ chain: string[]; nodes: SelectionNode[] }> = [];
      for (const entry of group) {
        if (entry.node.selectionSet) children.push({ chain: entry.parentChain, nodes: entry.node.selectionSet });
      }
      const childType = namedTypeOf(typeOf(group[0]!));
      if (children.length > 0 && childType) {
        stack.push({ parentType: childType, sources: children });
      }
    }
  }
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

/**
 * Charges input values coerced during this request against the request-wide budget, aborting once it is spent. The
 * charge is cumulative, so a document that reads the same large input value from many places stops at the limit
 * instead of multiplying its size by the number of places that read it.
 */
export function chargeInputWork(ctx: ExecutionContext, units = 1): void {
  ctx.inputWork = (ctx.inputWork ?? 0) + units;
  if (ctx.inputWork > MAX_INPUT_WORK) {
    throw new GraphQLExecutionError(
      `Request coerced more than ${MAX_INPUT_WORK} input values, which exceeds the maximum allowed input work.`,
      "MAX_INPUT_WORK_EXCEEDED",
    );
  }
}

/**
 * Charges file content work against the request budget, aborting once it is spent. The charge is cumulative, so a
 * request that reuses one encoded value across many files stops at the limit instead of decoding it per use.
 */
export function chargeContentBytes(ctx: ExecutionContext, bytes: number): void {
  ctx.contentBytes = (ctx.contentBytes ?? 0) + bytes;
  if (ctx.contentBytes > MAX_CONTENT_BYTES) {
    throw new GraphQLExecutionError(
      `Request processed more than ${MAX_CONTENT_BYTES} bytes of file content, which exceeds the maximum allowed amount.`,
      "MAX_CONTENT_BYTES_EXCEEDED",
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
  const objectDefinition =
    typeName === "Query" || typeName === "Mutation" ? undefined : typeDefinition(schema, typeName);
  // A type that requires a permission answers the same way wherever its node came from, so a node handed out by a
  // mutation payload never resolves fields the caller could not read through a query entrypoint.
  if (
    objectDefinition &&
    objectDefinition.kind === "object" &&
    objectDefinition.readable &&
    !objectDefinition.readable(ctx, parent as Record<string, unknown>)
  ) {
    throw new GraphQLExecutionError("Resource not accessible by this credential.", "FORBIDDEN", path);
  }
  const fields = collectedFieldsFor(schema, typeName, selections, document, ctx);
  const result = emptyRecord();

  const definitions: Record<string, FieldDefinition> | null =
    typeName === "Query"
      ? schema.query
      : typeName === "Mutation"
        ? schema.mutation
        : objectDefinition && objectDefinition.kind === "object"
          ? objectDefinition.fields
          : null;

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

    const args = cachedFieldArguments(node, ctx);
    for (const [name, argDefinition] of Object.entries(definition.args ?? {})) {
      if (Object.hasOwn(args, name)) args[name] = coerceArgumentToList(args[name], argDefinition.type);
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

/** Largest and smallest values a GraphQL `Int` represents: a signed 32-bit integer. */
const GRAPHQL_INT_MAX = 2147483647;
const GRAPHQL_INT_MIN = -2147483648;

/** Longest rendering of a rejected variable value kept in an error message. */
const MAX_DESCRIBED_VALUE_LENGTH = 64;

/** A short JSON rendering of a variable value for an error message, truncated so a large value cannot grow it. */
function describeInputValue(value: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(value) ?? String(value);
  } catch {
    text = String(value);
  }
  return text.length > MAX_DESCRIBED_VALUE_LENGTH ? `${text.slice(0, MAX_DESCRIBED_VALUE_LENGTH)}...` : text;
}

type CoercionResult = { ok: true; value: unknown } | { ok: false; message: string };

/**
 * Coerces a JSON variable value to its declared type, following the GraphQL input coercion rules: a non-null type
 * rejects null, a list type accepts a single item as a one-element list, and the built-in scalars accept only values
 * they can represent. Enums, input objects, and custom scalars pass through for the resolver to check.
 */
function coerceVariableValue(value: unknown, type: string, ctx: ExecutionContext): CoercionResult {
  chargeInputWork(ctx);
  if (type.endsWith("!")) {
    const inner = type.slice(0, -1);
    if (value === null || value === undefined) {
      return { ok: false, message: `Expected non-nullable type "${type}" not to be null.` };
    }
    return coerceVariableValue(value, inner, ctx);
  }
  if (value === null || value === undefined) return { ok: true, value: null };

  const item = listItemType(type);
  if (item !== null) {
    const values = Array.isArray(value) ? value : [value];
    const coerced: unknown[] = [];
    for (const [index, element] of values.entries()) {
      const result = coerceVariableValue(element, item, ctx);
      if (!result.ok) {
        return Array.isArray(value) ? { ok: false, message: `At index ${index}: ${result.message}` } : result;
      }
      coerced.push(result.value);
    }
    return { ok: true, value: coerced };
  }

  switch (type) {
    case "Int":
      if (typeof value !== "number" || !Number.isInteger(value)) {
        return { ok: false, message: `Int cannot represent non-integer value: ${describeInputValue(value)}` };
      }
      if (value > GRAPHQL_INT_MAX || value < GRAPHQL_INT_MIN) {
        return {
          ok: false,
          message: `Int cannot represent non 32-bit signed integer value: ${describeInputValue(value)}`,
        };
      }
      return { ok: true, value };
    case "Float":
      if (typeof value !== "number" || !Number.isFinite(value)) {
        return { ok: false, message: `Float cannot represent non numeric value: ${describeInputValue(value)}` };
      }
      return { ok: true, value };
    case "String":
      if (typeof value !== "string") {
        return { ok: false, message: `String cannot represent a non string value: ${describeInputValue(value)}` };
      }
      return { ok: true, value };
    case "Boolean":
      if (typeof value !== "boolean") {
        return { ok: false, message: `Boolean cannot represent a non boolean value: ${describeInputValue(value)}` };
      }
      return { ok: true, value };
    case "ID":
      if (typeof value === "string") return { ok: true, value };
      if (typeof value === "number" && Number.isInteger(value)) return { ok: true, value: String(value) };
      return { ok: false, message: `ID cannot represent value: ${describeInputValue(value)}` };
    default:
      // An input object or custom scalar arrives as JSON, and a resolver reads every member of it, so each member is
      // charged as it is reached instead of the whole value costing a single unit.
      if (typeof value === "object") chargeInputMembers(value as object, ctx);
      return { ok: true, value };
  }
}

/**
 * Charges every member of a JSON input value against the request input budget, walking nested arrays and objects. The
 * walk stops as soon as the budget is spent, so an oversized or deeply nested value cannot cost more than the budget.
 */
function chargeInputMembers(value: object, ctx: ExecutionContext): void {
  const stack: object[] = [value];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (Array.isArray(current)) {
      for (const member of current) {
        chargeInputWork(ctx);
        if (member !== null && typeof member === "object") stack.push(member as object);
      }
      continue;
    }
    for (const key of Object.keys(current)) {
      chargeInputWork(ctx);
      const member = (current as Record<string, unknown>)[key];
      if (member !== null && typeof member === "object") stack.push(member as object);
    }
  }
}

/**
 * Applies list input coercion to an argument value: a single non-list value supplied where the argument is a list
 * type becomes a one-element list, as GraphQL requires for both literals and variables.
 */
function coerceArgumentToList(value: unknown, type: string): unknown {
  const nullable = type.endsWith("!") ? type.slice(0, -1) : type;
  if (listItemType(nullable) === null) return value;
  if (value === null || value === undefined || Array.isArray(value)) return value;
  return [value];
}

function resolveVariables(
  document: DocumentNode,
  operation: OperationDefinitionNode,
  provided: Record<string, unknown>,
  ctx: ExecutionContext,
): { variables: Record<string, unknown>; errors: ValidationError[] } {
  const variables = emptyRecord();
  const collector = createErrorCollector();
  const definitions = operation.variableDefinitions;
  const declared = new Set<string>();

  if (definitions.length > MAX_VARIABLE_DEFINITIONS) {
    collector.add(
      `Query defines ${definitions.length} variables, which exceeds the maximum allowed variable count of ${MAX_VARIABLE_DEFINITIONS}.`,
    );
    return { variables, errors: collector.errors };
  }

  // Variable uniqueness is checked before any value is coerced. Each declaration is coerced on its own, so repeating
  // one declaration would coerce the same supplied value once per repetition.
  for (const definition of definitions) {
    if (declared.has(definition.name)) {
      collector.add(`There can be only one variable named "$${truncatedIdentifier(definition.name)}".`);
      continue;
    }
    declared.add(definition.name);
  }
  if (collector.errors.length > 0) return { variables, errors: collector.errors };

  for (const definition of definitions) {
    const value = Object.hasOwn(provided, definition.name) ? provided[definition.name] : undefined;
    if (value === undefined) {
      if (definition.defaultValue) {
        const fallback = coerceValue(definition.defaultValue, emptyRecord(), ctx);
        const coerced = coerceVariableValue(fallback, definition.type.replace(/\s+/g, ""), ctx);
        if (!coerced.ok) {
          collector.add(
            `Variable "$${truncatedIdentifier(definition.name)}" has an invalid default value ${describeInputValue(fallback)}; ${coerced.message}`,
          );
          continue;
        }
        variables[definition.name] = coerced.value;
      } else if (isNonNull(definition.type)) {
        collector.add(
          `Variable "$${truncatedIdentifier(definition.name)}" of required type "${truncatedIdentifier(definition.type)}" was not provided.`,
        );
      }
      continue;
    }
    const coerced = coerceVariableValue(value, definition.type.replace(/\s+/g, ""), ctx);
    if (!coerced.ok) {
      collector.add(
        `Variable "$${truncatedIdentifier(definition.name)}" got invalid value ${describeInputValue(value)}; ${coerced.message}`,
      );
      continue;
    }
    variables[definition.name] = coerced.value;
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
  ctx.inputWork = 0;
  let resolvedVariables: { variables: Record<string, unknown>; errors: ValidationError[] };
  try {
    resolvedVariables = resolveVariables(document, operation, rawVariables, ctx);
  } catch (error) {
    // Variable coercion spends the request input budget, so a document that reads the same large value from many
    // declarations stops here instead of running to completion.
    return { data: null, errors: [toErrorPayload(error)] };
  }
  const { variables, errors: variableErrors } = resolvedVariables;
  if (variableErrors.length > 0) return { data: null, errors: variableErrors };

  ctx.variables = variables;
  ctx.rawVariables = rawVariables;
  ctx.variableDefinitions = operation.variableDefinitions;
  ctx.cost = measureOperation(document, operation).fieldCount;
  ctx.resolvedNodes = 0;
  ctx.resolverWork = 0;
  ctx.responseBytes = 0;
  ctx.fieldArguments = undefined;
  ctx.inclusionDecisions = undefined;
  ctx.collectedFields = undefined;

  const validationErrors = validateOperation(schema, document, operation, ctx.variables);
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
