import { buildSchema, type GraphQLSchema } from "graphql";
import { attachResolvers, type FieldResolverMap, type TypeResolverMap } from "../graphql/attach-resolvers.js";
import { attachShopifyScalars } from "../graphql/scalars.js";
import type { StorefrontContext } from "./context.js";
import { cartResolvers } from "./resolvers/cart.js";
import { collectionResolvers } from "./resolvers/collection.js";
import { contentResolvers } from "./resolvers/content.js";
import { mutationResolvers } from "./resolvers/mutation.js";
import { productResolvers } from "./resolvers/product.js";
import { queryResolvers } from "./resolvers/query.js";
import { sharedResolvers } from "./resolvers/shared.js";
import { STOREFRONT_SDL } from "./schema.generated.js";

function resolveKind(value: unknown): string | undefined {
  if (value && typeof value === "object" && "__kind" in value) {
    const kind = (value as { __kind?: unknown }).__kind;
    if (typeof kind === "string") return kind;
  }
  return undefined;
}

const typeResolvers: TypeResolverMap<StorefrontContext> = {
  Node: resolveKind,
  Media: resolveKind,
  Merchandise: resolveKind,
  BaseCartLine: resolveKind,
  SearchResultItem: resolveKind,
  MenuItemResource: resolveKind,
  MetafieldReference: resolveKind,
  MetafieldParentResource: resolveKind,
  SitemapResourceInterface: resolveKind,
  OnlineStorePublishable: resolveKind,
  HasMetafields: resolveKind,
  Trackable: resolveKind,
  DisplayableError: () => "CartUserError",
  CartDiscountAllocation: resolveKind,
  BaseCartDiscountApplication: resolveKind,
};

const allResolvers: FieldResolverMap<StorefrontContext> = {
  ...sharedResolvers,
  ...productResolvers,
  ...collectionResolvers,
  ...cartResolvers,
  ...contentResolvers,
  ...queryResolvers,
  ...mutationResolvers,
};

let cachedSchema: GraphQLSchema | null = null;
let cachedImplementedFields: Map<string, Set<string>> | null = null;

export function getStorefrontSchema(): GraphQLSchema {
  if (cachedSchema) return cachedSchema;

  const schema = buildSchema(STOREFRONT_SDL);
  attachShopifyScalars(schema);
  attachResolvers(schema, {
    resolvers: allResolvers,
    typeResolvers,
  });

  cachedSchema = schema;
  return schema;
}

export function getImplementedStorefrontFields(): Map<string, Set<string>> {
  if (cachedImplementedFields) return cachedImplementedFields;
  const map = new Map<string, Set<string>>();
  for (const [typeName, fields] of Object.entries(allResolvers)) {
    map.set(typeName, new Set(Object.keys(fields)));
  }
  cachedImplementedFields = map;
  return map;
}
