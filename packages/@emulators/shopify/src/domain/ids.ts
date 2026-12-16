export interface ParsedGid {
  type: string;
  id: string;
  numericId: number | null;
  params: Record<string, string>;
}

const GID_PREFIX = "gid://shopify/";

export function formatGid(type: string, id: number | string, params?: Record<string, string>): string {
  const base = `${GID_PREFIX}${type}/${id}`;
  if (!params || Object.keys(params).length === 0) return base;
  const query = new URLSearchParams(params).toString();
  return `${base}?${query}`;
}

export function formatCartGid(token: string, key: string): string {
  return formatGid("Cart", token, { key });
}

export function formatCartLineGid(lineUuid: string, cartToken: string): string {
  return formatGid("CartLine", lineUuid, { cart: cartToken });
}

export function parseGid(gid: string): ParsedGid | null {
  if (typeof gid !== "string" || !gid.startsWith(GID_PREFIX)) return null;
  const rest = gid.slice(GID_PREFIX.length);
  const [pathPart, queryPart] = rest.split("?", 2);
  if (!pathPart) return null;
  const segments = pathPart.split("/");
  if (segments.length !== 2) return null;
  const [type, id] = segments;
  if (!type || !id || !/^[A-Za-z][A-Za-z0-9_]*$/.test(type)) return null;

  const params: Record<string, string> = {};
  if (queryPart) {
    const search = new URLSearchParams(queryPart);
    for (const [k, v] of search.entries()) {
      params[k] = v;
    }
  }

  const numericId = /^\d+$/.test(id) ? Number(id) : null;
  return {
    type,
    id,
    numericId: numericId !== null && Number.isSafeInteger(numericId) ? numericId : null,
    params,
  };
}

export function requireGid(gid: string, expectedType?: string): ParsedGid {
  const parsed = parseGid(gid);
  if (!parsed) {
    throw new Error(`Invalid global id '${gid}'`);
  }
  if (expectedType && parsed.type !== expectedType) {
    throw new Error(`Expected global id of type '${expectedType}', got '${parsed.type}'`);
  }
  return parsed;
}

export function parseCartId(cartId: string): { token: string; key: string | null } | null {
  const parsed = parseGid(cartId);
  if (!parsed || parsed.type !== "Cart") return null;
  return {
    token: parsed.id,
    key: parsed.params.key ?? null,
  };
}

export function parseCartLineId(lineId: string): { lineUuid: string; cartToken: string | null } | null {
  const parsed = parseGid(lineId);
  if (!parsed || parsed.type !== "CartLine") return null;
  return {
    lineUuid: parsed.id,
    cartToken: parsed.params.cart ?? null,
  };
}
