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
} from "./ast.js";
import { describeFragmentCycle, findFragmentCycles, measureOperation } from "./parser.js";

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
}

/** Maximum number of objects a single GraphQL request may resolve. */
export const MAX_RESOLVED_NODES = 5000;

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
    for (const selection of selections) {
      if (selection.kind === "field") {
        visitArguments(selection.arguments);
        visitDirectives(selection.directives);
        if (selection.selectionSet) visitSelections(selection.selectionSet);
        continue;
      }
      if (selection.kind === "inline") {
        visitDirectives(selection.directives);
        visitSelections(selection.selectionSet);
        continue;
      }
      visitDirectives(selection.directives);
      if (visitedFragments.has(selection.name)) continue;
      visitedFragments.add(selection.name);
      const fragment = document.fragments.get(selection.name);
      if (fragment) visitSelections(fragment.selectionSet);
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
    for (const selection of nodes) {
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
        walk(selection.selectionSet);
        continue;
      }

      const fragment = document.fragments.get(selection.name);
      if (!fragment) continue;
      if (visitedFragments.has(selection.name)) continue;
      if (!typeConditionMatches(schema, fragment.typeCondition, parentTypeName)) continue;
      visitedFragments.add(selection.name);
      walk(fragment.selectionSet);
      visitedFragments.delete(selection.name);
    }
  };

  walk(selections);
  return fields;
}

export interface ValidationError {
  message: string;
}

/** Validates an operation against the schema: known types, fields, arguments, and selection shapes. */
export function validateOperation(
  schema: Schema,
  document: DocumentNode,
  operation: OperationDefinitionNode,
): ValidationError[] {
  const errors: ValidationError[] = [];

  for (const cycle of findFragmentCycles(document)) {
    errors.push({ message: describeFragmentCycle(cycle) });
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
        errors.push({ message: `Unknown argument "${arg.name}" on field "${typeName}.${field.name}".` });
      }
    }
    for (const [name, argDefinition] of Object.entries(definition.args ?? {})) {
      if (!provided.has(name) && isNonNull(argDefinition.type) && argDefinition.defaultValue === undefined) {
        errors.push({
          message: `Field "${field.name}" argument "${name}" of type "${argDefinition.type}" is required, but it was not provided.`,
        });
      }
    }
  };

  const walkSelections = (typeName: string, selections: SelectionNode[], visitedFragments: Set<string>): void => {
    const fields = fieldsFor(typeName);

    for (const selection of selections) {
      if (selection.kind === "inline") {
        if (selection.typeCondition) {
          const conditionDefinition = typeDefinition(schema, selection.typeCondition);
          if (!conditionDefinition) {
            errors.push({ message: `Unknown type "${selection.typeCondition}".` });
            continue;
          }
          if (!typeConditionMatches(schema, selection.typeCondition, typeName)) {
            // The condition may still match a runtime type of an interface or union field.
            walkSelections(selection.typeCondition, selection.selectionSet, visitedFragments);
            continue;
          }
          walkSelections(selection.typeCondition, selection.selectionSet, visitedFragments);
          continue;
        }
        walkSelections(typeName, selection.selectionSet, visitedFragments);
        continue;
      }

      if (selection.kind === "spread") {
        const fragment = document.fragments.get(selection.name);
        if (!fragment) {
          errors.push({ message: `Unknown fragment "${selection.name}".` });
          continue;
        }
        if (visitedFragments.has(selection.name)) continue;
        const conditionDefinition = typeDefinition(schema, fragment.typeCondition);
        if (!conditionDefinition) {
          errors.push({ message: `Unknown type "${fragment.typeCondition}".` });
          continue;
        }
        visitedFragments.add(selection.name);
        walkSelections(fragment.typeCondition, fragment.selectionSet, visitedFragments);
        visitedFragments.delete(selection.name);
        continue;
      }

      if (!fields) {
        if (selection.name !== "__typename") {
          errors.push({ message: `Field "${selection.name}" doesn't exist on type "${typeName}".` });
        }
        continue;
      }

      if (selection.name === "__typename") {
        if (selection.selectionSet) {
          errors.push({
            message: `Field "__typename" must not have a selection since type "String!" has no subfields.`,
          });
        }
        continue;
      }

      const definition = Object.hasOwn(fields, selection.name) ? fields[selection.name] : undefined;
      if (!definition) {
        errors.push({ message: `Field "${selection.name}" doesn't exist on type "${typeName}".` });
        continue;
      }

      validateArguments(selection, definition, typeName);

      const fieldType = namedTypeOf(definition.type);
      const isLeaf = SCALAR_TYPES.has(fieldType) || !Object.hasOwn(schema.types, fieldType);
      if (isLeaf && selection.selectionSet) {
        errors.push({
          message: `Field "${selection.name}" must not have a selection since type "${fieldType}" has no subfields.`,
        });
        continue;
      }
      if (!isLeaf && !selection.selectionSet) {
        errors.push({
          message: `Field "${selection.name}" of type "${fieldType}" must have a selection of subfields. Did you mean "${selection.name} { ... }"?`,
        });
        continue;
      }
      if (selection.selectionSet) walkSelections(fieldType, selection.selectionSet, visitedFragments);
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

async function completeValue(
  schema: Schema,
  value: unknown,
  selectionSet: SelectionNode[] | null,
  ctx: ExecutionContext,
  document: DocumentNode,
  path: Array<string | number>,
): Promise<unknown> {
  if (value === null || value === undefined) return null;

  if (Array.isArray(value)) {
    const results: unknown[] = [];
    for (let index = 0; index < value.length; index += 1) {
      results.push(await completeValue(schema, value[index], selectionSet, ctx, document, [...path, index]));
    }
    return results;
  }

  if (!selectionSet) return value;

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

  for (const { node, responseKey } of fields) {
    const fieldPath = [...path, responseKey];

    if (node.name === "__typename") {
      result[responseKey] = typeName;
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

    let value: unknown;
    if (definition.resolve) {
      value = await definition.resolve(parent, args, ctx);
    } else {
      const property = definition.property ?? node.name;
      value = parent === null || parent === undefined ? undefined : (parent as Record<string, unknown>)[property];
    }

    try {
      result[responseKey] = await completeValue(schema, value, node.selectionSet, ctx, document, fieldPath);
    } catch (error) {
      if (error instanceof GraphQLExecutionError) throw error;
      throw new GraphQLExecutionError(error instanceof Error ? error.message : String(error), "INTERNAL", fieldPath);
    }
  }

  return result;
}

function resolveVariables(
  document: DocumentNode,
  operation: OperationDefinitionNode,
  provided: Record<string, unknown>,
): { variables: Record<string, unknown>; errors: ValidationError[] } {
  const variables = emptyRecord();
  const errors: ValidationError[] = [];
  const declared = new Set(operation.variableDefinitions.map((definition) => definition.name));

  for (const definition of operation.variableDefinitions) {
    const value = Object.hasOwn(provided, definition.name) ? provided[definition.name] : undefined;
    if (value === undefined) {
      if (definition.defaultValue) {
        variables[definition.name] = coerceValue(definition.defaultValue, emptyRecord());
      } else if (isNonNull(definition.type)) {
        errors.push({
          message: `Variable "$${definition.name}" of required type "${definition.type}" was not provided.`,
        });
      }
      continue;
    }
    variables[definition.name] = value;
  }

  for (const name of collectVariableNames(document, operation)) {
    if (declared.has(name)) continue;
    errors.push({ message: `Variable "$${name}" is not defined.` });
  }

  return { variables, errors };
}

export function selectOperation(document: DocumentNode, operationName: string | undefined): OperationDefinitionNode {
  if (operationName) {
    const match = document.operations.find((operation) => operation.name === operationName);
    if (!match) throw new GraphQLExecutionError(`Unknown operation named "${operationName}".`, "UNKNOWN");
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

  const { variables, errors: variableErrors } = resolveVariables(document, operation, ctx.variables);
  if (variableErrors.length > 0) return { data: null, errors: variableErrors };

  ctx.variables = variables;
  ctx.cost = measureOperation(document, operation).fieldCount;
  ctx.resolvedNodes = 0;

  const validationErrors = validateOperation(schema, document, operation);
  if (validationErrors.length > 0) return { data: null, errors: validationErrors };

  try {
    const data = await executeSelectionSet(
      schema,
      {},
      operation.operation === "mutation" ? "Mutation" : "Query",
      operation.selectionSet,
      ctx,
      document,
      [],
    );
    return { data, errors: [] };
  } catch (error) {
    return { data: null, errors: [toErrorPayload(error)] };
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
