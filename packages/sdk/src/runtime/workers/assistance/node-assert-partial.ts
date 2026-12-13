const getOwnSymbols = Object.getOwnPropertySymbols;
const getOwnDescriptor = Object.getOwnPropertyDescriptor;
const getPrototypeOf = Object.getPrototypeOf;

export interface PartialCompareOptions {
  readonly skipPrototype?: boolean;
}

function isObjectRecord(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

function enumerableOwnKeys(target: object): (string | symbol)[] {
  const keys: (string | symbol)[] = Object.keys(target);
  for (const symbol of getOwnSymbols(target)) {
    if (getOwnDescriptor(target, symbol)?.enumerable === true) keys.push(symbol);
  }
  return keys;
}

function typedArrayElements(value: ArrayBufferView): readonly (number | bigint)[] | undefined {
  if (value instanceof DataView) return undefined;
  if (value instanceof Int8Array || value instanceof Uint8Array || value instanceof Uint8ClampedArray
    || value instanceof Int16Array || value instanceof Uint16Array || value instanceof Int32Array
    || value instanceof Uint32Array || value instanceof Float32Array || value instanceof Float64Array) {
    return Array.from(value);
  }
  if (value instanceof BigInt64Array || value instanceof BigUint64Array) {
    return Array.from(value);
  }
  return undefined;
}

function matchSubsequence(
  actual: readonly unknown[],
  expected: readonly unknown[],
  seen: WeakMap<object, Set<object>>,
  options: PartialCompareOptions,
): boolean {
  let cursor = 0;
  for (let index = 0; index < expected.length; index++) {
    const target = expected[index];
    let found = false;
    while (cursor < actual.length) {
      const candidate = actual[cursor];
      cursor++;
      if (isPartialDeepStrictEqual(candidate, target, options, seen)) {
        found = true;
        break;
      }
    }
    if (!found) return false;
  }
  return true;
}

function matchTypedSubsequence(
  actual: readonly (number | bigint)[],
  expected: readonly (number | bigint)[],
): boolean {
  let cursor = 0;
  for (let index = 0; index < expected.length; index++) {
    const target = expected[index];
    let found = false;
    while (cursor < actual.length) {
      const candidate = actual[cursor];
      cursor++;
      if (Object.is(candidate, target)) {
        found = true;
        break;
      }
    }
    if (!found) return false;
  }
  return true;
}

function matchSet(
  actual: ReadonlySet<unknown>,
  expected: ReadonlySet<unknown>,
  seen: WeakMap<object, Set<object>>,
  options: PartialCompareOptions,
): boolean {
  const pool = [...actual];
  const used = new Uint8Array(pool.length);
  for (const item of expected) {
    let matched = false;
    for (let index = 0; index < pool.length; index++) {
      if (used[index] === 1) continue;
      if (isPartialDeepStrictEqual(pool[index], item, options, seen)) {
        used[index] = 1;
        matched = true;
        break;
      }
    }
    if (!matched) return false;
  }
  return true;
}

function matchMap(
  actual: ReadonlyMap<unknown, unknown>,
  expected: ReadonlyMap<unknown, unknown>,
  seen: WeakMap<object, Set<object>>,
  options: PartialCompareOptions,
): boolean {
  const entries = [...actual.entries()];
  const used = new Uint8Array(entries.length);
  for (const [expKey, expVal] of expected.entries()) {
    if (actual.has(expKey)) {
      if (!isPartialDeepStrictEqual(actual.get(expKey), expVal, options, seen)) return false;
      continue;
    }
    let matched = false;
    for (let index = 0; index < entries.length; index++) {
      if (used[index] === 1) continue;
      const pair = entries[index];
      if (pair === undefined) continue;
      if (isPartialDeepStrictEqual(pair[0], expKey, options, seen)
        && isPartialDeepStrictEqual(pair[1], expVal, options, seen)) {
        used[index] = 1;
        matched = true;
        break;
      }
    }
    if (!matched) return false;
  }
  return true;
}

function matchSpecial(
  actual: object,
  expected: object,
  seen: WeakMap<object, Set<object>>,
  options: PartialCompareOptions,
): boolean | undefined {
  if (expected instanceof Date) {
    return actual instanceof Date && Object.is(actual.getTime(), expected.getTime());
  }
  if (expected instanceof RegExp) {
    return actual instanceof RegExp && actual.source === expected.source && actual.flags === expected.flags;
  }
  if (expected instanceof Error) {
    return actual instanceof Error && actual.name === expected.name && actual.message === expected.message;
  }
  if (expected instanceof URL) {
    return actual instanceof URL && actual.href === expected.href;
  }
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && matchSubsequence(actual, expected, seen, options);
  }
  if (expected instanceof Set) {
    return actual instanceof Set && matchSet(actual, expected, seen, options);
  }
  if (expected instanceof Map) {
    return actual instanceof Map && matchMap(actual, expected, seen, options);
  }
  if (ArrayBuffer.isView(expected)) {
    if (!ArrayBuffer.isView(actual) || Object.getPrototypeOf(actual) !== Object.getPrototypeOf(expected)) return false;
    const expElems = typedArrayElements(expected);
    const actElems = typedArrayElements(actual);
    if (expElems !== undefined && actElems !== undefined) return matchTypedSubsequence(actElems, expElems);
    const expBytes = new Uint8Array(expected.buffer, expected.byteOffset, expected.byteLength);
    const actBytes = new Uint8Array(actual.buffer, actual.byteOffset, actual.byteLength);
    return matchTypedSubsequence(Array.from(actBytes), Array.from(expBytes));
  }
  if (expected instanceof Boolean) return actual instanceof Boolean && Object.is(actual.valueOf(), expected.valueOf());
  if (expected instanceof Number) return actual instanceof Number && Object.is(actual.valueOf(), expected.valueOf());
  if (expected instanceof String) return actual instanceof String && actual.valueOf() === expected.valueOf();
  return undefined;
}

function prototypesCompatible(actual: object, expected: object, skipPrototype: boolean): boolean {
  if (skipPrototype) return true;
  const actProto: unknown = getPrototypeOf(actual);
  const expProto: unknown = getPrototypeOf(expected);
  if (actProto === expProto) return true;
  // Node 24 partialDeepStrictEqual allows Object.create(null) vs Object.prototype plain objects.
  return (actProto === null || actProto === Object.prototype)
    && (expProto === null || expProto === Object.prototype);
}

/** Node.js 24 `assert.partialDeepStrictEqual` predicate. */
export function isPartialDeepStrictEqual(
  actual: unknown,
  expected: unknown,
  options: PartialCompareOptions = {},
  seen: WeakMap<object, Set<object>> = new WeakMap(),
): boolean {
  if (Object.is(actual, expected)) return true;
  if (!isObjectRecord(actual) || !isObjectRecord(expected)) return false;
  if (!prototypesCompatible(actual, expected, options.skipPrototype === true)) return false;

  let visited = seen.get(actual);
  if (visited?.has(expected) === true) return true;
  if (visited === undefined) {
    visited = new Set();
    seen.set(actual, visited);
  }
  visited.add(expected);

  const special = matchSpecial(actual, expected, seen, options);
  if (special === false) return false;
  const skipNumericIndices = Array.isArray(expected) || (ArrayBuffer.isView(expected) && !(expected instanceof DataView));

  for (const key of enumerableOwnKeys(expected)) {
    if (skipNumericIndices && typeof key === "string" && isArrayIndex(key)) continue;
    if (!Object.prototype.hasOwnProperty.call(actual, key)) return false;
    const actVal: unknown = Reflect.get(actual, key);
    const expVal: unknown = Reflect.get(expected, key);
    if (!isPartialDeepStrictEqual(actVal, expVal, options, seen)) return false;
  }
  return true;
}

function isArrayIndex(key: string): boolean {
  const index = Number(key);
  return Number.isInteger(index) && index >= 0 && index < 0xffff_ffff && String(index) === key;
}
