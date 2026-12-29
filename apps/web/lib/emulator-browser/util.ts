/** Node util subset for the browser playground: what the SAML libraries call. */

const warned = new Set<string>();

/** Wraps `fn` so its first call warns once per deprecation code, like node's util.deprecate. */
export function deprecate<T extends (...args: never[]) => unknown>(fn: T, message: string, code?: string): T {
  const key = code ?? message;
  return function (this: unknown, ...args: Parameters<T>) {
    if (!warned.has(key)) {
      warned.add(key);
      console.warn(`[${code ?? "DEP"}] DeprecationWarning: ${message}`);
    }
    return fn.apply(this, args);
  } as T;
}
