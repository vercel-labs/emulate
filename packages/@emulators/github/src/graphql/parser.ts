import type {
  ArgumentNode,
  DirectiveNode,
  DocumentNode,
  FieldNode,
  FragmentDefinitionNode,
  OperationDefinitionNode,
  SelectionNode,
  SourceLocation,
  ValueNode,
  VariableDefinitionNode,
} from "./ast.js";

export class GraphQLSyntaxError extends Error {
  constructor(
    message: string,
    public location: SourceLocation,
  ) {
    super(message);
    this.name = "GraphQLSyntaxError";
  }
}

/** Maximum nesting of selection sets, value literals, and type wrappers accepted in a single document. */
export const MAX_PARSER_NESTING_DEPTH = 64;

type TokenKind = "name" | "int" | "float" | "string" | "punct" | "eof";

interface Token {
  kind: TokenKind;
  value: string;
  location: SourceLocation;
}

const PUNCTUATORS = "!$&():=@[]{|}";

function isNameStart(char: string): boolean {
  return /[_A-Za-z]/.test(char);
}

function isNameContinue(char: string): boolean {
  return /[_0-9A-Za-z]/.test(char);
}

/** Splits a GraphQL document into tokens, skipping whitespace, commas, and comments. */
export function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  let line = 1;
  let lineStart = 0;

  const locate = (): SourceLocation => ({ line, column: index - lineStart + 1 });

  // `index` still points at the newline, so the next line starts one past it. Recording the newline itself would make
  // every column on line 2 and later one too high.
  const advanceLine = () => {
    line += 1;
    lineStart = index + 1;
  };

  while (index < source.length) {
    const char = source[index];

    if (char === "\uFEFF" || char === " " || char === "\t" || char === "\n" || char === "\r" || char === ",") {
      if (char === "\n") advanceLine();
      index += 1;
      continue;
    }

    if (char === "#") {
      while (index < source.length && source[index] !== "\n") index += 1;
      continue;
    }

    if (char === "." && source.startsWith("...", index)) {
      const location = locate();
      index += 3;
      tokens.push({ kind: "punct", value: "...", location });
      continue;
    }

    if (PUNCTUATORS.includes(char)) {
      const location = locate();
      index += 1;
      tokens.push({ kind: "punct", value: char, location });
      continue;
    }

    if (isNameStart(char)) {
      const location = locate();
      const start = index;
      while (index < source.length && isNameContinue(source[index])) index += 1;
      tokens.push({ kind: "name", value: source.slice(start, index), location });
      continue;
    }

    if (char === "-" || (char >= "0" && char <= "9")) {
      const location = locate();
      const start = index;
      if (source[index] === "-") index += 1;
      while (index < source.length && source[index] >= "0" && source[index] <= "9") index += 1;
      let kind: TokenKind = "int";
      if (source[index] === ".") {
        kind = "float";
        index += 1;
        while (index < source.length && source[index] >= "0" && source[index] <= "9") index += 1;
      }
      if (source[index] === "e" || source[index] === "E") {
        kind = "float";
        index += 1;
        if (source[index] === "+" || source[index] === "-") index += 1;
        while (index < source.length && source[index] >= "0" && source[index] <= "9") index += 1;
      }
      tokens.push({ kind, value: source.slice(start, index), location });
      continue;
    }

    if (char === '"') {
      const location = locate();
      if (source.startsWith('"""', index)) {
        index += 3;
        let raw = "";
        while (index < source.length && !source.startsWith('"""', index)) {
          if (source[index] === "\\" && source.startsWith('\\"""', index)) {
            raw += '"""';
            index += 4;
            continue;
          }
          if (source[index] === "\n") {
            raw += "\n";
            // `advanceLine` reads the newline's own index, so it runs before the index moves past it.
            advanceLine();
            index += 1;
            continue;
          }
          raw += source[index];
          index += 1;
        }
        if (index >= source.length) throw new GraphQLSyntaxError("Unterminated block string", location);
        index += 3;
        tokens.push({ kind: "string", value: dedentBlockString(raw), location });
        continue;
      }

      index += 1;
      let value = "";
      let terminated = false;
      while (index < source.length) {
        const current = source[index];
        if (current === '"') {
          index += 1;
          terminated = true;
          break;
        }
        if (current === "\n" || current === "\r") break;
        if (current === "\\") {
          const escape = source[index + 1];
          index += 2;
          switch (escape) {
            case '"':
              value += '"';
              break;
            case "\\":
              value += "\\";
              break;
            case "/":
              value += "/";
              break;
            case "b":
              value += "\b";
              break;
            case "f":
              value += "\f";
              break;
            case "n":
              value += "\n";
              break;
            case "r":
              value += "\r";
              break;
            case "t":
              value += "\t";
              break;
            case "u": {
              const hex = source.slice(index, index + 4);
              if (!/^[0-9A-Fa-f]{4}$/.test(hex)) throw new GraphQLSyntaxError("Invalid Unicode escape", locate());
              value += String.fromCharCode(parseInt(hex, 16));
              index += 4;
              break;
            }
            default:
              throw new GraphQLSyntaxError(`Invalid escape sequence \\${escape ?? ""}`, locate());
          }
          continue;
        }
        value += current;
        index += 1;
      }
      if (!terminated) throw new GraphQLSyntaxError("Unterminated string", location);
      tokens.push({ kind: "string", value, location });
      continue;
    }

    throw new GraphQLSyntaxError(`Unexpected character "${char}"`, locate());
  }

  tokens.push({ kind: "eof", value: "", location: { line, column: index - lineStart + 1 } });
  return tokens;
}

/** Applies the block string indentation rules from the GraphQL specification. */
function dedentBlockString(raw: string): string {
  // A block string may arrive with CRLF or bare CR line terminators. The specification normalizes them before the
  // indentation is measured, and only spaces and tabs count as indentation or as a blank line.
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  let commonIndent: number | null = null;
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index]!;
    const indent = leadingIndentLength(line);
    if (indent === line.length) continue;
    if (commonIndent === null || indent < commonIndent) commonIndent = indent;
  }
  const indent = commonIndent ?? 0;
  // Finding the first and last line to keep by index removes the blank lines at each end in one pass. Shifting them off
  // the front one at a time would copy the rest of the array for every line removed, which is quadratic in the number
  // of leading blank lines.
  let first = 0;
  let last = lines.length;
  while (first < last && leadingIndentLength(lines[first]!) === lines[first]!.length) first += 1;
  while (last > first && leadingIndentLength(lines[last - 1]!) === lines[last - 1]!.length) last -= 1;
  const kept: string[] = [];
  for (let index = first; index < last; index += 1) {
    const line = lines[index]!;
    kept.push(index === 0 ? line : line.slice(Math.min(indent, line.length)));
  }
  return kept.join("\n");
}

/** Length of the spaces and tabs a line starts with; a line holding only those is blank. */
function leadingIndentLength(line: string): number {
  let length = 0;
  while (length < line.length) {
    const char = line[length];
    if (char !== " " && char !== "\t") break;
    length += 1;
  }
  return length;
}

class Parser {
  private position = 0;
  private nesting = 0;

  constructor(private readonly tokens: Token[]) {}

  /** Tracks nesting so a pathologically nested document cannot exhaust the stack. */
  private enter(location: SourceLocation, what: string): void {
    this.nesting += 1;
    if (this.nesting > MAX_PARSER_NESTING_DEPTH) {
      throw new GraphQLSyntaxError(
        `The document nests ${what} deeper than the maximum allowed nesting depth of ${MAX_PARSER_NESTING_DEPTH}.`,
        location,
      );
    }
  }

  private exit(): void {
    this.nesting -= 1;
  }

  private peek(): Token {
    return this.tokens[this.position]!;
  }

  private next(): Token {
    const token = this.peek();
    if (token.kind !== "eof") this.position += 1;
    return token;
  }

  private atPunct(value: string): boolean {
    const token = this.peek();
    return token.kind === "punct" && token.value === value;
  }

  private atName(value: string): boolean {
    const token = this.peek();
    return token.kind === "name" && token.value === value;
  }

  private expectPunct(value: string): Token {
    const token = this.peek();
    if (token.kind !== "punct" || token.value !== value) {
      throw new GraphQLSyntaxError(`Expected "${value}", found ${describeToken(token)}`, token.location);
    }
    return this.next();
  }

  private expectName(): Token {
    const token = this.peek();
    if (token.kind !== "name") {
      throw new GraphQLSyntaxError(`Expected a name, found ${describeToken(token)}`, token.location);
    }
    return this.next();
  }

  parseDocument(): DocumentNode {
    const operations: OperationDefinitionNode[] = [];
    const fragments = new Map<string, FragmentDefinitionNode>();

    while (this.peek().kind !== "eof") {
      if (this.atPunct("{")) {
        operations.push({
          kind: "operation",
          operation: "query",
          name: null,
          variableDefinitions: [],
          selectionSet: this.parseSelectionSet(),
        });
        continue;
      }

      const token = this.expectName();
      if (token.value === "fragment") {
        const name = this.expectName().value;
        if (!this.atName("on")) {
          throw new GraphQLSyntaxError(`Expected "on", found ${describeToken(this.peek())}`, this.peek().location);
        }
        this.next();
        const typeCondition = this.expectName().value;
        this.refuseDirectives("a fragment definition");
        const selectionSet = this.parseSelectionSet();
        if (fragments.has(name)) {
          throw new GraphQLSyntaxError(`There can be only one fragment named "${name}"`, token.location);
        }
        fragments.set(name, { kind: "fragment", name, typeCondition, selectionSet });
        continue;
      }

      if (token.value === "query" || token.value === "mutation" || token.value === "subscription") {
        const operation = token.value;
        const nameToken = this.peek().kind === "name" ? this.next() : null;
        const variableDefinitions = this.atPunct("(") ? this.parseVariableDefinitions() : [];
        this.refuseDirectives("an operation");
        operations.push({
          kind: "operation",
          operation,
          name: nameToken?.value ?? null,
          variableDefinitions,
          selectionSet: this.parseSelectionSet(),
        });
        continue;
      }

      throw new GraphQLSyntaxError(`Unexpected ${describeToken(token)}`, token.location);
    }

    if (operations.length === 0) {
      throw new GraphQLSyntaxError("A GraphQL document must contain at least one operation", this.peek().location);
    }

    return { operations, fragments };
  }

  private parseVariableDefinitions(): VariableDefinitionNode[] {
    this.expectPunct("(");
    const definitions: VariableDefinitionNode[] = [];
    while (!this.atPunct(")")) {
      this.expectPunct("$");
      const name = this.expectName().value;
      this.expectPunct(":");
      const type = this.parseTypeReference();
      let defaultValue: ValueNode | null = null;
      if (this.atPunct("=")) {
        this.next();
        defaultValue = this.parseValue(true);
      }
      this.refuseDirectives("a variable definition");
      definitions.push({ name, type, defaultValue });
    }
    this.expectPunct(")");
    return definitions;
  }

  private parseTypeReference(): string {
    let type: string;
    if (this.atPunct("[")) {
      const opening = this.next();
      this.enter(opening.location, "type wrappers");
      try {
        type = `[${this.parseTypeReference()}]`;
      } finally {
        this.exit();
      }
      this.expectPunct("]");
    } else {
      type = this.expectName().value;
    }
    if (this.atPunct("!")) {
      this.next();
      type += "!";
    }
    return type;
  }

  private parseSelectionSet(): SelectionNode[] {
    const opening = this.expectPunct("{");
    this.enter(opening.location, "selection sets");
    try {
      const selections: SelectionNode[] = [];
      while (!this.atPunct("}")) {
        if (this.peek().kind === "eof") {
          throw new GraphQLSyntaxError("Unterminated selection set", this.peek().location);
        }
        selections.push(this.parseSelection());
      }
      this.expectPunct("}");
      if (selections.length === 0) {
        throw new GraphQLSyntaxError("A selection set must select at least one field", this.peek().location);
      }
      return selections;
    } finally {
      this.exit();
    }
  }

  private parseSelection(): SelectionNode {
    if (this.atPunct("...")) {
      const spread = this.next();
      if (this.atName("on")) {
        this.next();
        const typeCondition = this.expectName().value;
        const materialized = this.parseDirectives();
        return { kind: "inline", typeCondition, directives: materialized, selectionSet: this.parseSelectionSet() };
      }
      // An inline fragment may omit its type condition, in which case a directive or the selection set follows the
      // spread directly. A directive makes the selection unambiguous, since a fragment spread always starts with a
      // fragment name.
      if (this.atPunct("{") || this.atPunct("@")) {
        const directives = this.parseDirectives();
        if (!this.atPunct("{")) {
          throw new GraphQLSyntaxError(
            `Expected "{" after the directives of an inline fragment, found ${describeToken(this.peek())}`,
            this.peek().location,
          );
        }
        return { kind: "inline", typeCondition: null, directives, selectionSet: this.parseSelectionSet() };
      }
      const name = this.expectName().value;
      if (name === "on") {
        throw new GraphQLSyntaxError('Expected a type condition after "on"', spread.location);
      }
      const directives = this.parseDirectives();
      return { kind: "spread", name, directives };
    }

    const location = this.peek().location;
    const first = this.expectName();
    let alias: string | null = null;
    let name = first.value;
    if (this.atPunct(":")) {
      this.next();
      alias = first.value;
      name = this.expectName().value;
    }
    const args = this.atPunct("(") ? this.parseArguments() : [];
    const directives = this.parseDirectives();
    const selectionSet = this.atPunct("{") ? this.parseSelectionSet() : null;
    const field: FieldNode = { kind: "field", alias, name, arguments: args, directives, selectionSet, location };
    return field;
  }

  private parseArguments(): ArgumentNode[] {
    this.expectPunct("(");
    const args: ArgumentNode[] = [];
    while (!this.atPunct(")")) {
      const name = this.expectName().value;
      this.expectPunct(":");
      args.push({ name, value: this.parseValue(false) });
    }
    this.expectPunct(")");
    return args;
  }

  private parseDirectives(): DirectiveNode[] {
    const directives: DirectiveNode[] = [];
    while (this.atPunct("@")) {
      this.next();
      const name = this.expectName().value;
      const args = this.atPunct("(") ? this.parseArguments() : [];
      directives.push({ name, arguments: args });
    }
    return directives;
  }

  /**
   * Reads directives written where this server executes none, so the document is refused instead of having them
   * silently dropped. `@skip` and `@include` apply to selections only.
   */
  private refuseDirectives(location: string): void {
    const at = this.peek().location;
    const directives = this.parseDirectives();
    const first = directives[0];
    if (!first) return;
    throw new GraphQLSyntaxError(`Directive "@${truncatedIdentifier(first.name)}" cannot be used on ${location}.`, at);
  }

  private parseValue(constant: boolean): ValueNode {
    const token = this.peek();
    if (token.kind === "punct") {
      if (token.value === "$") {
        if (constant) throw new GraphQLSyntaxError("Variables are not allowed in this position", token.location);
        this.next();
        return { kind: "variable", name: this.expectName().value };
      }
      if (token.value === "[") {
        this.next();
        this.enter(token.location, "list values");
        try {
          const values: ValueNode[] = [];
          while (!this.atPunct("]")) values.push(this.parseValue(constant));
          this.expectPunct("]");
          return { kind: "list", values };
        } finally {
          this.exit();
        }
      }
      if (token.value === "{") {
        this.next();
        this.enter(token.location, "object values");
        try {
          const fields: Array<{ name: string; value: ValueNode }> = [];
          while (!this.atPunct("}")) {
            const name = this.expectName().value;
            this.expectPunct(":");
            fields.push({ name, value: this.parseValue(constant) });
          }
          this.expectPunct("}");
          return { kind: "object", fields };
        } finally {
          this.exit();
        }
      }
      throw new GraphQLSyntaxError(`Unexpected ${describeToken(token)}`, token.location);
    }

    this.next();
    if (token.kind === "int") return { kind: "int", value: Number.parseInt(token.value, 10) };
    if (token.kind === "float") return { kind: "float", value: Number.parseFloat(token.value) };
    if (token.kind === "string") return { kind: "string", value: token.value };
    if (token.kind === "name") {
      if (token.value === "true") return { kind: "boolean", value: true };
      if (token.value === "false") return { kind: "boolean", value: false };
      if (token.value === "null") return { kind: "null" };
      return { kind: "enum", value: token.value };
    }
    throw new GraphQLSyntaxError(`Unexpected ${describeToken(token)}`, token.location);
  }
}

function describeToken(token: Token): string {
  if (token.kind === "eof") return "end of input";
  if (token.kind === "string") return "a string";
  return `"${truncatedIdentifier(token.value)}"`;
}

/** Maximum number of characters of a caller-supplied identifier echoed back in an error message. */
export const MAX_ERROR_IDENTIFIER_LENGTH = 128;

/** Truncates a caller-supplied identifier so a single diagnostic cannot echo an unbounded value. */
export function truncatedIdentifier(value: string): string {
  return value.length > MAX_ERROR_IDENTIFIER_LENGTH ? `${value.slice(0, MAX_ERROR_IDENTIFIER_LENGTH)}...` : value;
}

export function parseDocument(source: string): DocumentNode {
  return new Parser(tokenize(source)).parseDocument();
}

export interface QueryMetrics {
  depth: number;
  fieldCount: number;
}

const EMPTY_METRICS: QueryMetrics = { depth: 0, fieldCount: 0 };

/** Operation metrics already measured, per document, so a second measurement of the same operation costs nothing. */
const measuredOperations = new WeakMap<DocumentNode, Map<OperationDefinitionNode, QueryMetrics>>();

export interface FragmentCycle {
  /** Fragment names along the cycle, starting and ending at the same fragment. */
  path: string[];
}

function fragmentNamesSpreadBy(selections: SelectionNode[]): string[] {
  const names: string[] = [];
  const stack: Array<{ nodes: SelectionNode[]; index: number }> = [{ nodes: selections, index: 0 }];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (frame.index >= frame.nodes.length) {
      stack.pop();
      continue;
    }
    const selection = frame.nodes[frame.index++]!;
    if (selection.kind === "spread") names.push(selection.name);
    else if (selection.selectionSet) stack.push({ nodes: selection.selectionSet, index: 0 });
  }
  return names;
}

/** Maximum number of fragment names shown for one cycle before the rest are summarized. */
const MAX_CYCLE_PATH_NAMES = 8;

/**
 * Finds fragment spread cycles, stopping after `maxCycles` so a document with many cycles cannot multiply the
 * diagnostics it produces.
 *
 * Every fragment is numbered once and the spreads are collected into one deduplicated adjacency list per fragment, so
 * each edge is walked once however many times a document writes it, and a cycle is keyed by the numbers of its
 * fragments instead of by their names.
 */
export function findFragmentCycles(
  document: DocumentNode,
  maxCycles = MAX_DOCUMENT_VALIDATION_ERRORS,
): FragmentCycle[] {
  const names = [...document.fragments.keys()];
  const ids = new Map<string, number>();
  for (const [index, name] of names.entries()) ids.set(name, index);

  const adjacency = new Map<number, number[]>();
  const edgesOf = (name: string): number[] => {
    const id = ids.get(name);
    const existing = id === undefined ? undefined : adjacency.get(id);
    if (existing && id !== undefined) return existing;
    const edges: number[] = [];
    const seen = new Set<number>();
    for (const spread of fragmentNamesSpreadBy(document.fragments.get(name)?.selectionSet ?? [])) {
      const spreadId = ids.get(spread);
      // A name no fragment defines contributes no edge here; the spread validation reports it separately.
      if (spreadId === undefined || seen.has(spreadId)) continue;
      seen.add(spreadId);
      edges.push(spreadId);
    }
    if (id !== undefined) adjacency.set(id, edges);
    return edges;
  };

  const cycles: FragmentCycle[] = [];
  const signatures = new Set<string>();
  const path: number[] = [];
  const onStack = new Set<number>();
  const visited = new Set<number>();

  const record = (repeated: number) => {
    if (cycles.length >= maxCycles) return;
    const from = path.indexOf(repeated);
    if (from < 0) return;
    const cycle = path.slice(from);
    const signature = [...new Set(cycle)].sort((left, right) => left - right).join(",");
    if (signatures.has(signature)) return;
    signatures.add(signature);
    cycles.push({ path: [...cycle.map((id) => names[id]!), names[repeated]!] });
  };

  // An explicit stack keeps a chain of thousands of fragment spreads from overflowing the call stack.
  for (const [root, rootId] of ids) {
    if (cycles.length >= maxCycles) break;
    if (visited.has(rootId)) continue;

    const frames: Array<{ id: number; edges: number[]; index: number }> = [];
    const enter = (id: number) => {
      onStack.add(id);
      path.push(id);
      frames.push({ id, edges: edgesOf(names[id]!), index: 0 });
    };

    enter(rootId);
    while (frames.length > 0) {
      if (cycles.length >= maxCycles) break;
      const frame = frames[frames.length - 1]!;
      if (frame.index >= frame.edges.length) {
        frames.pop();
        path.pop();
        onStack.delete(frame.id);
        visited.add(frame.id);
        continue;
      }
      const next = frame.edges[frame.index++]!;
      if (onStack.has(next)) {
        record(next);
        continue;
      }
      if (visited.has(next)) continue;
      enter(next);
    }
  }
  return cycles;
}

/** A validation message for a fragment cycle, matching the wording of the reference implementation. */
export function describeFragmentCycle(cycle: FragmentCycle): string {
  const [first, ...rest] = cycle.path;
  const via = rest.slice(0, -1);
  if (via.length === 0) return `Cannot spread fragment "${truncatedIdentifier(first!)}" within itself.`;
  const shown = via.slice(0, MAX_CYCLE_PATH_NAMES).map((name) => `"${truncatedIdentifier(name)}"`);
  if (via.length > MAX_CYCLE_PATH_NAMES) shown.push(`and ${via.length - MAX_CYCLE_PATH_NAMES} more`);
  return `Cannot spread fragment "${truncatedIdentifier(first!)}" within itself via ${shown.join(", ")}.`;
}

/**
 * Measures the nesting depth and field count of an operation. Fragment spreads are expanded so that a document cannot
 * hide cost behind shared fragments; the measurement of each fragment is memoized, so a document whose fragment DAG
 * expands exponentially is still measured in time linear in the number of fragments. When `maxFieldCount` is given the
 * walk stops as soon as the expanded field count passes it. Every traversal uses an explicit stack, so a long chain of
 * spread-only fragments cannot overflow the JavaScript call stack.
 */
export function measureOperation(
  document: DocumentNode,
  operation: OperationDefinitionNode,
  maxFieldCount = Number.POSITIVE_INFINITY,
): QueryMetrics {
  // The whole operation is measured once per request and then again while it executes, so the uncapped result is kept
  // for the document. A capped measurement reports only that the limit was passed, so it is never cached.
  const cacheable = maxFieldCount === Number.POSITIVE_INFINITY;
  if (cacheable) {
    const cached = measuredOperations.get(document)?.get(operation);
    if (cached) return cached;
  }

  const fragmentMetrics = new Map<string, QueryMetrics>();

  const metricsForSpread = (name: string): QueryMetrics => fragmentMetrics.get(name) ?? EMPTY_METRICS;

  const measureSelections = (selections: SelectionNode[]): QueryMetrics => {
    interface Frame {
      selections: SelectionNode[];
      index: number;
      fieldCount: number;
      depth: number;
      /** How the finished frame's metrics merge into its parent. */
      childOf: "root" | "field" | "inline";
    }

    const frames: Frame[] = [{ selections, index: 0, fieldCount: 0, depth: 0, childOf: "root" }];
    for (;;) {
      const frame = frames[frames.length - 1]!;
      if (frame.index >= frame.selections.length) {
        frames.pop();
        const result: QueryMetrics = { depth: frame.depth, fieldCount: frame.fieldCount };
        if (frames.length === 0) return result;
        const parent = frames[frames.length - 1]!;
        parent.fieldCount += result.fieldCount;
        parent.depth = Math.max(parent.depth, frame.childOf === "field" ? result.depth + 1 : result.depth);
        if (parent.fieldCount > maxFieldCount) return { depth: parent.depth, fieldCount: maxFieldCount + 1 };
        continue;
      }

      const selection = frame.selections[frame.index++]!;
      if (selection.kind === "field") {
        frame.fieldCount += 1;
        if (selection.selectionSet) {
          frames.push({ selections: selection.selectionSet, index: 0, fieldCount: 0, depth: 0, childOf: "field" });
        } else {
          frame.depth = Math.max(frame.depth, 1);
        }
      } else if (selection.kind === "inline") {
        frames.push({ selections: selection.selectionSet, index: 0, fieldCount: 0, depth: 0, childOf: "inline" });
      } else {
        const nested = metricsForSpread(selection.name);
        frame.fieldCount += nested.fieldCount;
        frame.depth = Math.max(frame.depth, nested.depth);
      }
      if (frame.fieldCount > maxFieldCount) return { depth: frame.depth, fieldCount: maxFieldCount + 1 };
    }
  };

  // Measure fragments in dependency order so every spread can read a memoized metric instead of recursing.
  const state = new Map<string, "visiting" | "measured">();
  const order: string[] = [];
  for (const root of document.fragments.keys()) {
    if (state.has(root)) continue;
    const rootFragment = document.fragments.get(root);
    if (!rootFragment) continue;

    const frames: Array<{ name: string; spreads: string[]; index: number }> = [];
    const enter = (name: string, fragment: FragmentDefinitionNode) => {
      state.set(name, "visiting");
      frames.push({ name, spreads: fragmentNamesSpreadBy(fragment.selectionSet), index: 0 });
    };

    enter(root, rootFragment);
    while (frames.length > 0) {
      const frame = frames[frames.length - 1]!;
      if (frame.index >= frame.spreads.length) {
        frames.pop();
        state.set(frame.name, "measured");
        order.push(frame.name);
        continue;
      }
      const next = frame.spreads[frame.index++]!;
      if (state.has(next)) continue;
      const fragment = document.fragments.get(next);
      if (!fragment) continue;
      enter(next, fragment);
    }
  }

  for (const name of order) {
    const fragment = document.fragments.get(name);
    if (!fragment) continue;
    fragmentMetrics.set(name, measureSelections(fragment.selectionSet));
  }

  const metrics = measureSelections(operation.selectionSet);
  if (cacheable) {
    let perDocument = measuredOperations.get(document);
    if (!perDocument) {
      perDocument = new Map<OperationDefinitionNode, QueryMetrics>();
      measuredOperations.set(document, perDocument);
    }
    perDocument.set(operation, metrics);
  }
  return metrics;
}

/** Maximum number of validation errors a document may report before the remaining errors are dropped. */
export const MAX_DOCUMENT_VALIDATION_ERRORS = 50;

export interface DocumentValidationError {
  message: string;
}

/**
 * Validates the fragment spreads of a document in a single pass. Every operation and every fragment definition is
 * inspected exactly once and a spread is resolved by looking its name up in the document's fragment map, so a document
 * whose fragments form a duplicated DAG costs time linear in the number of definitions rather than one traversal per
 * call site. The collected errors are capped at `maxErrors`, so a document with many unresolved spreads cannot grow
 * the error list without bound.
 */
export function validateFragmentSpreads(
  document: DocumentNode,
  maxErrors = MAX_DOCUMENT_VALIDATION_ERRORS,
): DocumentValidationError[] {
  const errors: DocumentValidationError[] = [];
  const reported = new Set<string>();
  const limit = Math.max(0, maxErrors);

  const report = (name: string): boolean => {
    if (errors.length >= limit) return false;
    if (reported.has(name)) return true;
    reported.add(name);
    errors.push({ message: `Unknown fragment "${truncatedIdentifier(name)}".` });
    return true;
  };

  const inspect = (selections: SelectionNode[]): boolean => {
    const stack: Array<{ nodes: SelectionNode[]; index: number }> = [{ nodes: selections, index: 0 }];
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      if (frame.index >= frame.nodes.length) {
        stack.pop();
        continue;
      }
      const selection = frame.nodes[frame.index++]!;
      if (selection.kind === "spread") {
        if (!document.fragments.has(selection.name) && !report(selection.name)) return false;
        continue;
      }
      if (selection.selectionSet) stack.push({ nodes: selection.selectionSet, index: 0 });
    }
    return true;
  };

  for (const operation of document.operations) {
    if (!inspect(operation.selectionSet)) return errors;
  }
  for (const fragment of document.fragments.values()) {
    if (!inspect(fragment.selectionSet)) return errors;
  }
  return errors;
}
