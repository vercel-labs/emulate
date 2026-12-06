/** Node util subset for the browser playground. xml-crypto (the SAML signer behind
 * the Okta emulator) wraps its deprecated helpers in `util.deprecate`; the playground
 * keeps the wrappers and drops the process-level warning. */

export function deprecate<F extends (...args: never[]) => unknown>(fn: F, ..._rest: unknown[]): F {
  return fn;
}

export function inspect(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

export function promisify(): never {
  throw new Error("util.promisify is not available in the browser playground");
}
