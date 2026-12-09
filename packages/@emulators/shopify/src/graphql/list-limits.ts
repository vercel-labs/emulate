import {
  getNullableType,
  isInputObjectType,
  isListType,
  Kind,
  typeFromAST,
  type GraphQLSchema,
  type GraphQLType,
  type OperationDefinitionNode,
  type ValueNode,
} from "graphql";

export const MAX_LIST_ARGUMENT_LENGTH = 250;

export const MAX_SCAN_NODES = 200_000;

/** Element count of a list argument plus the element count of every list nested inside it. */
export interface ListMeasure {
  length: number | null;
  weight: number;
  error: string | null;
}

export interface ScanBudget {
  visited: number;
}

const UNMEASURED: ListMeasure = { length: null, weight: 0, error: null };

function chargeScanNode(budget: ScanBudget): string | null {
  budget.visited += 1;
  return budget.visited > MAX_SCAN_NODES ? "Input exceeds maximum complexity." : null;
}

function tooManyItems(length: number): ListMeasure {
  return {
    length: null,
    weight: 0,
    error: `The input array size of ${length} is greater than the maximum allowed of ${MAX_LIST_ARGUMENT_LENGTH}.`,
  };
}

/** Measures a resolved variable value, following the input type down to its leaves. */
export function walkJson(type: GraphQLType, value: unknown, budget: ScanBudget): ListMeasure {
  const nullable = getNullableType(type);
  if (value === null || value === undefined) return { length: 0, weight: 0, error: null };

  const overBudget = chargeScanNode(budget);
  if (overBudget) return { length: null, weight: 0, error: overBudget };

  if (isListType(nullable)) {
    // GraphQL coerces a single value into a one-item list, so measure the coerced shape.
    const items = Array.isArray(value) ? value : [value];
    if (items.length > MAX_LIST_ARGUMENT_LENGTH) return tooManyItems(items.length);

    let weight = items.length;
    for (const item of items) {
      const child = walkJson(nullable.ofType, item, budget);
      if (child.error) return child;
      weight += child.weight;
    }
    return { length: items.length, weight, error: null };
  }

  if (isInputObjectType(nullable) && typeof value === "object" && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    let weight = 0;
    // Iterate the schema's fields so untrusted keys never drive the walk.
    for (const [name, field] of Object.entries(nullable.getFields())) {
      if (!Object.hasOwn(record, name)) continue;
      const child = walkJson(field.type, record[name], budget);
      if (child.error) return child;
      weight += child.weight;
    }
    return { length: null, weight, error: null };
  }

  return UNMEASURED;
}

/** Measures an argument value written in the document, resolving variables from `varInfo`. */
export function walkAst(
  type: GraphQLType,
  node: ValueNode,
  varInfo: Map<string, ListMeasure>,
  budget: ScanBudget,
): ListMeasure {
  const nullable = getNullableType(type);
  if (node.kind === Kind.NULL) return { length: 0, weight: 0, error: null };

  const overBudget = chargeScanNode(budget);
  if (overBudget) return { length: null, weight: 0, error: overBudget };

  if (node.kind === Kind.VARIABLE) {
    const known = varInfo.get(node.name.value);
    if (known) return known;
    // An unresolved list or input object position still counts as a full list so it cannot hide
    // behind a small alias set; a scalar or enum position costs nothing.
    return isListType(nullable) || isInputObjectType(nullable)
      ? { length: MAX_LIST_ARGUMENT_LENGTH, weight: MAX_LIST_ARGUMENT_LENGTH, error: null }
      : { length: 0, weight: 0, error: null };
  }

  if (isListType(nullable)) {
    if (node.kind === Kind.LIST) {
      if (node.values.length > MAX_LIST_ARGUMENT_LENGTH) return tooManyItems(node.values.length);

      let weight = node.values.length;
      for (const item of node.values) {
        const child = walkAst(nullable.ofType, item, varInfo, budget);
        if (child.error) return child;
        weight += child.weight;
      }
      return { length: node.values.length, weight, error: null };
    }

    const child = walkAst(nullable.ofType, node, varInfo, budget);
    if (child.error) return child;
    return { length: 1, weight: 1 + child.weight, error: null };
  }

  if (isInputObjectType(nullable) && node.kind === Kind.OBJECT) {
    const fields = nullable.getFields();
    let weight = 0;
    for (const field of node.fields) {
      const fieldDef = fields[field.name.value];
      if (!fieldDef) continue;
      const child = walkAst(fieldDef.type, field.value, varInfo, budget);
      if (child.error) return child;
      weight += child.weight;
    }
    return { length: null, weight, error: null };
  }

  return UNMEASURED;
}

export interface VariableScanResult {
  error: string | null;
  varInfo: Map<string, ListMeasure>;
}

/** Measures every declared variable once so each argument reference reuses the same result. */
export function scanVariableListSizes(
  schema: GraphQLSchema,
  operation: OperationDefinitionNode,
  variables: Record<string, unknown> | undefined,
): VariableScanResult {
  const varInfo = new Map<string, ListMeasure>();
  const budget: ScanBudget = { visited: 0 };

  for (const def of operation.variableDefinitions ?? []) {
    const type = typeFromAST(schema, def.type);
    if (!type) continue;
    const name = def.variable.name.value;

    if (variables && Object.hasOwn(variables, name)) {
      const measure = walkJson(type, variables[name], budget);
      if (measure.error) return { error: measure.error, varInfo };
      varInfo.set(name, measure);
    } else if (def.defaultValue) {
      const measure = walkAst(type, def.defaultValue, varInfo, budget);
      if (measure.error) return { error: measure.error, varInfo };
      varInfo.set(name, measure);
    } else {
      // A declared but omitted variable contributes no list elements.
      varInfo.set(name, { length: 0, weight: 0, error: null });
    }
  }

  return { error: null, varInfo };
}
