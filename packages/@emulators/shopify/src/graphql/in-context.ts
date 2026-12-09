import { Kind, type DocumentNode, type OperationDefinitionNode, type ValueNode } from "graphql";

export interface ExtractedInContext {
  country: string | null;
  language: string | null;
}

export function selectOperation(document: DocumentNode, operationName?: string | null): OperationDefinitionNode | null {
  const operations = document.definitions.filter(
    (def): def is OperationDefinitionNode => def.kind === Kind.OPERATION_DEFINITION,
  );
  if (operations.length === 0) return null;
  if (operationName) {
    return operations.find((op) => op.name?.value === operationName) ?? null;
  }
  return operations.length === 1 ? operations[0]! : null;
}

function resolveDirectiveArg(
  valueNode: ValueNode,
  operation: OperationDefinitionNode,
  variables?: Record<string, unknown>,
): string | null {
  if (valueNode.kind === Kind.ENUM || valueNode.kind === Kind.STRING) {
    return valueNode.value;
  }
  if (valueNode.kind === Kind.VARIABLE) {
    const varName = valueNode.name.value;
    if (variables && Object.prototype.hasOwnProperty.call(variables, varName)) {
      const raw = variables[varName];
      return typeof raw === "string" && raw.length > 0 ? raw : null;
    }
    const varDef = operation.variableDefinitions?.find((v) => v.variable.name.value === varName);
    if (varDef?.defaultValue) {
      if (varDef.defaultValue.kind === Kind.ENUM || varDef.defaultValue.kind === Kind.STRING) {
        return varDef.defaultValue.value;
      }
    }
  }
  return null;
}

export function extractInContextDirective(
  operation: OperationDefinitionNode | null,
  variables?: Record<string, unknown>,
): ExtractedInContext {
  if (!operation?.directives) return { country: null, language: null };
  const dir = operation.directives.find((d) => d.name.value === "inContext");
  if (!dir?.arguments) return { country: null, language: null };

  let country: string | null = null;
  let language: string | null = null;

  for (const arg of dir.arguments) {
    if (arg.name.value === "country") {
      country = resolveDirectiveArg(arg.value, operation, variables);
    } else if (arg.name.value === "language") {
      language = resolveDirectiveArg(arg.value, operation, variables);
    }
  }

  return { country, language };
}
