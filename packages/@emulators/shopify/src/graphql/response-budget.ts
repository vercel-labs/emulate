/**
 * Response size accounting shared by the GraphQL executor and the storefront transport.
 *
 * Resolver accounting is an incremental execution-work ceiling: resolvers charge the UTF-8 size of
 * every string leaf they return, and the executor stops resolving once that running total passes
 * the budget. It is intentionally not a final output guarantee because serialization can fail and
 * non-null error propagation can remove branches that were already charged.
 *
 * The transport then measures the formatted result before it hands the payload to
 * `JSON.stringify`. That walk accepts only plain JSON values, rejects unsupported values, and stops
 * at the budget, so an oversized payload is never materialized as one serialized string.
 */
export const MAX_RESPONSE_BYTES = 5_242_880;

export const RESPONSE_BUDGET_MESSAGE = `Response size exceeds maximum allowed budget of ${MAX_RESPONSE_BYTES} bytes.`;

export const RESPONSE_SERIALIZATION_MESSAGE = "Response contains a value that is not plain JSON.";

/** Guards the walk against stack exhaustion from adversarially deep values. */
export const MAX_RESPONSE_DEPTH = 100;

/** Raised when a value cannot be represented by `JSON.stringify` under the plain-JSON contract. */
export class UnsupportedResponseValueError extends Error {
  readonly path: string;

  constructor(path: string, reason: string) {
    super(`${RESPONSE_SERIALIZATION_MESSAGE} Value at ${path} ${reason}.`);
    this.name = "UnsupportedResponseValueError";
    this.path = path;
  }
}

/**
 * Returns the UTF-8 size of `value` as a JSON string literal, or -1 as soon as it passes `limit`.
 * The count matches JSON.stringify escaping without allocating the escaped string.
 */
function jsonStringBytes(value: string, limit: number): number {
  let bytes = 2;
  for (let index = 0; index < value.length; index++) {
    if (bytes > limit) return -1;
    const code = value.charCodeAt(index);
    if (code === 0x22 || code === 0x5c) {
      bytes += 2;
    } else if (code < 0x20) {
      bytes += code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d ? 2 : 6;
    } else if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < value.length ? value.charCodeAt(index + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes += 6;
    } else {
      bytes += 3;
    }
  }
  return bytes > limit ? -1 : bytes;
}

interface ByteCounter {
  total: number;
  max: number;
}

function overBudget(counter: ByteCounter): boolean {
  return counter.total > counter.max;
}

function measureString(counter: ByteCounter, value: string): boolean {
  const bytes = jsonStringBytes(value, counter.max - counter.total);
  if (bytes < 0) {
    counter.total = counter.max + 1;
    return false;
  }
  counter.total += bytes;
  return !overBudget(counter);
}

function reject(path: string, reason: string): never {
  throw new UnsupportedResponseValueError(path, reason);
}

/**
 * Returns the data value of an own property descriptor, or rejects when the descriptor is an
 * accessor. Reading through the descriptor keeps preflight from invoking getters, so the walk never
 * observes values that `JSON.stringify` would read differently (or fail to read) later.
 */
function readDataValue(descriptor: PropertyDescriptor, path: string): unknown {
  if (!("value" in descriptor)) {
    reject(path, "defines an accessor property");
  }
  return (descriptor as { value?: unknown }).value;
}

/**
 * Finds a `toJSON` property descriptor on the value or its prototype chain without reading the
 * property, which would invoke an accessor-backed `toJSON`.
 */
function findToJSONDescriptor(value: object): PropertyDescriptor | undefined {
  let current: object | null = value;
  while (current !== null) {
    const descriptor = Object.getOwnPropertyDescriptor(current, "toJSON");
    if (descriptor) return descriptor;
    current = Object.getPrototypeOf(current);
  }
  return undefined;
}

function rejectToJSON(value: object, path: string): void {
  const descriptor = findToJSONDescriptor(value);
  if (!descriptor) return;
  // An accessor could return a function, so it is rejected without being invoked. Data properties
  // are only hooks when JSON.stringify would call them.
  if (!("value" in descriptor) || typeof descriptor.value === "function") {
    reject(path, "defines a toJSON hook");
  }
}

function measureValue(
  counter: ByteCounter,
  value: unknown,
  ancestors: Set<object>,
  depth: number,
  path: string,
): boolean {
  if (overBudget(counter)) return false;
  if (depth > MAX_RESPONSE_DEPTH) {
    reject(path, `exceeds the maximum supported nesting depth of ${MAX_RESPONSE_DEPTH}`);
  }

  if (value === null) {
    counter.total += 4;
    return !overBudget(counter);
  }

  switch (typeof value) {
    case "string":
      return measureString(counter, value);
    case "number":
      if (!Number.isFinite(value)) reject(path, "contains a non-finite number");
      counter.total += String(value).length;
      return !overBudget(counter);
    case "boolean":
      counter.total += value ? 4 : 5;
      return !overBudget(counter);
    case "bigint":
      reject(path, "contains a bigint");
      break;
    case "undefined":
      reject(path, "contains undefined");
      break;
    case "function":
      reject(path, "contains a function");
      break;
    case "symbol":
      reject(path, "contains a symbol");
      break;
    case "object": {
      if (ancestors.has(value)) {
        reject(path, "contains a cycle");
      }
      rejectToJSON(value, path);

      ancestors.add(value);
      try {
        if (Array.isArray(value)) {
          if (Object.getPrototypeOf(value) !== Array.prototype) {
            reject(path, "is not a plain array");
          }
          counter.total += 2;
          if (overBudget(counter)) return false;
          for (let index = 0; index < value.length; index++) {
            if (index > 0) {
              counter.total += 1;
              if (overBudget(counter)) return false;
            }
            const key = String(index);
            const descriptor = Object.getOwnPropertyDescriptor(value, key);
            if (descriptor === undefined) {
              for (let cur = Object.getPrototypeOf(value); cur !== null; cur = Object.getPrototypeOf(cur)) {
                if (Object.getOwnPropertyDescriptor(cur, key) !== undefined) {
                  reject(`${path}[${index}]`, "inherits an array index from its prototype");
                }
              }
            }
            // Genuine holes have no own or inherited index descriptor and serialize as null, matching JSON.stringify.
            const item = descriptor === undefined ? null : readDataValue(descriptor, `${path}[${index}]`);
            if (!measureValue(counter, item, ancestors, depth + 1, `${path}[${index}]`)) {
              return false;
            }
          }
          return true;
        }

        const proto = Object.getPrototypeOf(value);
        if (proto !== Object.prototype && proto !== null) {
          reject(path, "is not a plain object");
        }
        for (const symbol of Object.getOwnPropertySymbols(value)) {
          if (Object.prototype.propertyIsEnumerable.call(value, symbol)) {
            reject(path, "contains a symbol key");
          }
        }

        counter.total += 2;
        if (overBudget(counter)) return false;
        let first = true;
        for (const key of Object.keys(value as Record<string, unknown>)) {
          if (!first) {
            counter.total += 1;
            if (overBudget(counter)) return false;
          }
          first = false;
          if (!measureString(counter, key)) return false;
          counter.total += 1;
          if (overBudget(counter)) return false;
          const descriptor = Object.getOwnPropertyDescriptor(value, key);
          if (!descriptor) {
            reject(`${path}.${key}`, "is not reachable");
          }
          const item = readDataValue(descriptor, `${path}.${key}`);
          if (!measureValue(counter, item, ancestors, depth + 1, `${path}.${key}`)) return false;
        }
        return true;
      } finally {
        ancestors.delete(value);
      }
    }
    default:
      return true;
  }
}

/**
 * Measures the serialized JSON size of `value`, stopping as soon as the total passes `maxBytes`.
 * Returns the byte count when it fits, or null when the payload is over budget.
 *
 * Only plain JSON values are accepted. Unsupported values, cycles, `toJSON` hooks, and values
 * deeper than `MAX_RESPONSE_DEPTH` raise `UnsupportedResponseValueError` so the caller can return a
 * controlled error instead of letting `JSON.stringify` fail or the walk exhaust the stack.
 */
export function measureJsonBytesWithinBudget(value: unknown, maxBytes: number = MAX_RESPONSE_BYTES): number | null {
  const counter: ByteCounter = { total: 0, max: maxBytes };
  const ancestors = new Set<object>();
  return measureValue(counter, value, ancestors, 0, "response") ? counter.total : null;
}
