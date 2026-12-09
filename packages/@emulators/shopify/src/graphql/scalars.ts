import { GraphQLScalarType, Kind, type GraphQLSchema, type ValueNode } from "graphql";

function parseLiteral(ast: ValueNode): unknown {
  switch (ast.kind) {
    case Kind.STRING:
    case Kind.BOOLEAN:
      return ast.value;
    case Kind.INT:
      return Number.parseInt(ast.value, 10);
    case Kind.FLOAT:
      return Number.parseFloat(ast.value);
    case Kind.NULL:
      return null;
    case Kind.OBJECT: {
      const obj: Record<string, unknown> = {};
      for (const f of ast.fields) {
        obj[f.name.value] = parseLiteral(f.value);
      }
      return obj;
    }
    case Kind.LIST:
      return ast.values.map(parseLiteral);
    default:
      return undefined;
  }
}

export function attachShopifyScalars(schema: GraphQLSchema): void {
  const decimal = schema.getType("Decimal");
  if (decimal instanceof GraphQLScalarType) {
    decimal.serialize = (value: unknown): string => {
      if (typeof value !== "string") {
        throw new Error(`Decimal scalar must be serialized from a string, received ${typeof value}`);
      }
      if (!/^-?\d+(?:\.\d+)?$/.test(value)) {
        throw new Error(`Invalid Decimal string value '${value}'`);
      }
      return value;
    };
    decimal.parseValue = (value: unknown): string => {
      if (typeof value === "string") return value;
      if (typeof value === "number" && Number.isFinite(value)) return String(value);
      throw new Error(`Invalid Decimal input '${String(value)}'`);
    };
  }

  const unsignedInt64 = schema.getType("UnsignedInt64");
  if (unsignedInt64 instanceof GraphQLScalarType) {
    unsignedInt64.serialize = (value: unknown): string => {
      if (typeof value === "string") return value;
      if (typeof value === "number" && Number.isInteger(value) && value >= 0) return String(value);
      throw new Error(`Invalid UnsignedInt64 value '${String(value)}'`);
    };
  }

  for (const name of ["URL", "DateTime", "HTML", "Color"]) {
    const scalar = schema.getType(name);
    if (scalar instanceof GraphQLScalarType) {
      scalar.serialize = (value: unknown): string => {
        if (typeof value !== "string") {
          throw new Error(`${name} scalar must be a string, received ${typeof value}`);
        }
        return value;
      };
    }
  }

  const jsonScalar = schema.getType("JSON");
  if (jsonScalar instanceof GraphQLScalarType) {
    jsonScalar.serialize = (value: unknown): unknown => value;
    jsonScalar.parseValue = (value: unknown): unknown => value;
    jsonScalar.parseLiteral = (ast: ValueNode): unknown => parseLiteral(ast);
  }
}
