export interface SourceLocation {
  line: number;
  column: number;
}

export type ValueNode =
  | { kind: "variable"; name: string }
  | { kind: "int"; value: number }
  | { kind: "float"; value: number }
  | { kind: "string"; value: string }
  | { kind: "boolean"; value: boolean }
  | { kind: "null" }
  | { kind: "enum"; value: string }
  | { kind: "list"; values: ValueNode[] }
  | { kind: "object"; fields: Array<{ name: string; value: ValueNode }> };

export interface ArgumentNode {
  name: string;
  value: ValueNode;
}

export interface DirectiveNode {
  name: string;
  arguments: ArgumentNode[];
}

export interface FieldNode {
  kind: "field";
  alias: string | null;
  name: string;
  arguments: ArgumentNode[];
  directives: DirectiveNode[];
  selectionSet: SelectionNode[] | null;
  location: SourceLocation;
}

export interface FragmentSpreadNode {
  kind: "spread";
  name: string;
  directives: DirectiveNode[];
}

export interface InlineFragmentNode {
  kind: "inline";
  typeCondition: string | null;
  directives: DirectiveNode[];
  selectionSet: SelectionNode[];
}

export type SelectionNode = FieldNode | FragmentSpreadNode | InlineFragmentNode;

export interface VariableDefinitionNode {
  name: string;
  /** Raw type reference such as `Int!` or `[String!]!`. */
  type: string;
  defaultValue: ValueNode | null;
}

export interface OperationDefinitionNode {
  kind: "operation";
  operation: "query" | "mutation" | "subscription";
  name: string | null;
  variableDefinitions: VariableDefinitionNode[];
  selectionSet: SelectionNode[];
}

export interface FragmentDefinitionNode {
  kind: "fragment";
  name: string;
  typeCondition: string;
  selectionSet: SelectionNode[];
}

export interface DocumentNode {
  operations: OperationDefinitionNode[];
  fragments: Map<string, FragmentDefinitionNode>;
}

export function responseKeyOf(field: FieldNode): string {
  return field.alias ?? field.name;
}
