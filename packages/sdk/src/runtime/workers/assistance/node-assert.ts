import assertions from "assert/";
import { isPartialDeepStrictEqual, type PartialCompareOptions } from "./node-assert-partial.ts";
import { isLargePlainTypedArray, viewsHaveEqualBytes } from "./node-typedarray-expandos.ts";
import { unavailableNodeApi } from "./node-capability.ts";

type Callable = (...args: unknown[]) => unknown;

function callable(value: unknown): value is Callable { return typeof value === "function"; }
if (!callable(assertions)) throw new TypeError("Invalid assertion compatibility package");
const assertion = assertions;
function operation(name: string): Callable {
  const value: unknown = Reflect.get(assertion, name);
  if (!callable(value)) throw new TypeError(`Missing assert.${name}`);
  return value;
}

const AssertionErrorCtor = operation("AssertionError");

function describeUnknown(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint" || value === null || value === undefined) return String(value);
  if (typeof value === "symbol") return value.toString();
  return Object.prototype.toString.call(value);
}

function createAssertionError(actual: unknown, expected: unknown, message: unknown, operator: string, stackStartFn: Callable): Error {
  if (message instanceof Error) return message;
  const constructed: unknown = Reflect.construct(AssertionErrorCtor, [{
    actual,
    expected,
    operator,
    stackStartFn,
    ...(message !== undefined ? { message: describeUnknown(message) } : {}),
  }]);
  if (constructed instanceof Error) return constructed;
  return new Error(typeof message === "string" ? message : `Expected values to be ${operator}`);
}

function makePartialDeepStrictEqual(options: PartialCompareOptions = {}) {
  return function partialDeepStrictEqual(actual: unknown, expected: unknown, message?: unknown): void {
    if (!isPartialDeepStrictEqual(actual, expected, options)) {
      throw createAssertionError(actual, expected, message, "partialDeepStrictEqual", partialDeepStrictEqual);
    }
  };
}

const defaultPartialDeepStrictEqual = makePartialDeepStrictEqual();

const equalOp = operation("equal");
const notEqualOp = operation("notEqual");
const strictEqualOp = operation("strictEqual");
const notStrictEqualOp = operation("notStrictEqual");
const rawDeepEqualOp = operation("deepEqual");
const rawNotDeepEqualOp = operation("notDeepEqual");
const rawDeepStrictEqualOp = operation("deepStrictEqual");
const rawNotDeepStrictEqualOp = operation("notDeepStrictEqual");

const objectToString = (value: unknown): string => Object.prototype.toString.call(value);

/**
 * Fast-path equality check for plain built-in TypedArrays/Buffers when both operands
 * are proven free of own non-index properties. Returns `true` for proven equal,
 * `false` for proven unequal, or `undefined` to defer to `assert@2.1.0`.
 */
function fastPlainTypedArrayEqual(actual: unknown, expected: unknown, strict: boolean): boolean | undefined {
  if (!ArrayBuffer.isView(actual) || !ArrayBuffer.isView(expected)) return undefined;
  if (actual instanceof DataView || expected instanceof DataView) return undefined;
  if (!strict && (actual instanceof Float32Array || actual instanceof Float64Array)) return undefined;
  if (strict && Reflect.getPrototypeOf(actual) !== Reflect.getPrototypeOf(expected)) return false;
  if (objectToString(actual) !== objectToString(expected)) return false;
  if (actual.byteLength !== expected.byteLength) return false;
  if (!isLargePlainTypedArray(actual) || !isLargePlainTypedArray(expected)) return undefined;
  return viewsHaveEqualBytes(actual, expected);
}

const deepEqualOp: Callable = function deepEqual(...args: unknown[]): unknown {
  if (fastPlainTypedArrayEqual(args[0], args[1], false) === true) return undefined;
  return rawDeepEqualOp(...args);
};
const notDeepEqualOp: Callable = function notDeepEqual(...args: unknown[]): unknown {
  if (fastPlainTypedArrayEqual(args[0], args[1], false) === false) return undefined;
  return rawNotDeepEqualOp(...args);
};
const deepStrictEqualOp: Callable = function deepStrictEqual(...args: unknown[]): unknown {
  if (fastPlainTypedArrayEqual(args[0], args[1], true) === true) return undefined;
  return rawDeepStrictEqualOp(...args);
};
const notDeepStrictEqualOp: Callable = function notDeepStrictEqual(...args: unknown[]): unknown {
  if (fastPlainTypedArrayEqual(args[0], args[1], true) === false) return undefined;
  return rawNotDeepStrictEqualOp(...args);
};
const failOp = operation("fail");
const throwsOp = operation("throws");
const doesNotThrowOp = operation("doesNotThrow");
const rejectsOp = operation("rejects");
const doesNotRejectOp = operation("doesNotReject");
const ifErrorOp = operation("ifError");
const matchOp = operation("match");
const doesNotMatchOp = operation("doesNotMatch");

interface ParsedAssertOptions {
  readonly strict: boolean;
  readonly skipPrototype: boolean;
}

function parseAssertOptions(options: unknown): ParsedAssertOptions {
  if (options === undefined) return { strict: true, skipPrototype: false };
  if (typeof options !== "object" || options === null) {
    throw Object.assign(new TypeError("The \"options\" argument must be of type object"), { code: "ERR_INVALID_ARG_TYPE" });
  }
  const diff: unknown = Reflect.get(options, "diff");
  if (diff !== undefined && diff !== "simple" && diff !== "full") {
    throw Object.assign(new TypeError(`The property 'options.diff' must be one of: 'simple', 'full'. Received ${describeUnknown(diff)}`), { code: "ERR_INVALID_ARG_VALUE" });
  }
  const strictValue: unknown = Reflect.get(options, "strict");
  const skipProtoValue: unknown = Reflect.get(options, "skipPrototype");
  return {
    strict: strictValue === undefined ? true : Boolean(strictValue),
    skipPrototype: Boolean(skipProtoValue),
  };
}

export class Assert {
  readonly #strict: boolean;
  readonly #partial: (actual: unknown, expected: unknown, message?: unknown) => void;

  constructor(options?: unknown) {
    const parsed = parseAssertOptions(options);
    this.#strict = parsed.strict;
    this.#partial = makePartialDeepStrictEqual({ skipPrototype: parsed.skipPrototype });
  }

  ok(...args: unknown[]): unknown { return assertion(...args); }
  fail(...args: unknown[]): unknown { return failOp(...args); }
  equal(...args: unknown[]): unknown { return this.#strict ? strictEqualOp(...args) : equalOp(...args); }
  notEqual(...args: unknown[]): unknown { return this.#strict ? notStrictEqualOp(...args) : notEqualOp(...args); }
  strictEqual(...args: unknown[]): unknown { return strictEqualOp(...args); }
  notStrictEqual(...args: unknown[]): unknown { return notStrictEqualOp(...args); }
  deepEqual(...args: unknown[]): unknown { return this.#strict ? deepStrictEqualOp(...args) : deepEqualOp(...args); }
  notDeepEqual(...args: unknown[]): unknown { return this.#strict ? notDeepStrictEqualOp(...args) : notDeepEqualOp(...args); }
  deepStrictEqual(...args: unknown[]): unknown { return deepStrictEqualOp(...args); }
  notDeepStrictEqual(...args: unknown[]): unknown { return notDeepStrictEqualOp(...args); }
  partialDeepStrictEqual(actual: unknown, expected: unknown, message?: unknown): void {
    this.#partial(actual, expected, message);
  }
  throws(...args: unknown[]): unknown { return throwsOp(...args); }
  doesNotThrow(...args: unknown[]): unknown { return doesNotThrowOp(...args); }
  rejects(...args: unknown[]): unknown { return rejectsOp(...args); }
  doesNotReject(...args: unknown[]): unknown { return doesNotRejectOp(...args); }
  ifError(...args: unknown[]): unknown { return ifErrorOp(...args); }
  match(...args: unknown[]): unknown { return matchOp(...args); }
  doesNotMatch(...args: unknown[]): unknown { return doesNotMatchOp(...args); }
}

// Validate the pinned package boundary; retain its callable aliases, exception
// identities and original values rather than serializing assertion operands.
const members = {
  Assert,
  CallTracker: function CallTracker(): never { return unavailableNodeApi("assert.CallTracker"); },
  partialDeepStrictEqual: defaultPartialDeepStrictEqual,
  AssertionError: AssertionErrorCtor, fail: failOp,
  equal: equalOp, notEqual: notEqualOp,
  strictEqual: strictEqualOp, notStrictEqual: notStrictEqualOp,
  deepEqual: deepEqualOp, notDeepEqual: notDeepEqualOp,
  deepStrictEqual: deepStrictEqualOp, notDeepStrictEqual: notDeepStrictEqualOp,
  throws: throwsOp, doesNotThrow: doesNotThrowOp,
  rejects: rejectsOp, doesNotReject: doesNotRejectOp,
  ifError: ifErrorOp, match: matchOp, doesNotMatch: doesNotMatchOp,
};
const strict = Object.assign(operation("strict"), members, {
  ok: assertion, equal: members.strictEqual, notEqual: members.notStrictEqual,
  deepEqual: members.deepStrictEqual, notDeepEqual: members.notDeepStrictEqual,
});
export const nodeAssert = Object.assign(assertion, members, { ok: assertion, strict });
