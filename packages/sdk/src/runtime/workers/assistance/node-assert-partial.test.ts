import { describe, expect, it } from "vitest";
import { nodeAssert } from "./node-assert.ts";

describe("assert.partialDeepStrictEqual and assert.Assert (Node 24 parity)", () => {
  it("matches nested objects, array subsequences, Map/Set subsets, TypedArrays, Date, RegExp, and cycles", () => {
    expect(() => { nodeAssert.partialDeepStrictEqual({ a: 1, b: { c: 2, d: 3 } }, { b: { c: 2 } }); }).not.toThrow();
    expect(() => { nodeAssert.partialDeepStrictEqual([1, 2, 3, 4], [1, 3]); }).not.toThrow();
    expect(() => { nodeAssert.partialDeepStrictEqual([{ a: 1, b: 2 }, { a: 3, b: 4 }], [{ a: 3 }]); }).not.toThrow();
    expect(() => { nodeAssert.partialDeepStrictEqual(new Set([{ a: 1, b: 2 }, 5]), new Set([{ a: 1 }])); }).not.toThrow();
    expect(() => { nodeAssert.partialDeepStrictEqual(new Map<string, unknown>([["k", { a: 1, b: 2 }], ["x", 9]]), new Map<string, unknown>([["k", { a: 1 }]])); }).not.toThrow();
    expect(() => { nodeAssert.partialDeepStrictEqual(Number.NaN, Number.NaN); }).not.toThrow();
    expect(() => { nodeAssert.partialDeepStrictEqual(new Date(1000), new Date(1000)); }).not.toThrow();
    expect(() => { nodeAssert.partialDeepStrictEqual(/abc/gi, /abc/gi); }).not.toThrow();
    expect(() => { nodeAssert.partialDeepStrictEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2])); }).not.toThrow();
    expect(() => { nodeAssert.partialDeepStrictEqual(Object.assign(Object.create(null), { a: 1, b: 2 }), { a: 1 }); }).not.toThrow();

    const sym = Symbol("k");
    expect(() => { nodeAssert.partialDeepStrictEqual({ [sym]: 7, extra: 1 }, { [sym]: 7 }); }).not.toThrow();

    interface Cyclic { a: number; b?: number; self?: Cyclic }
    const actual: Cyclic = { a: 1, b: 2 };
    actual.self = actual;
    const expected: Cyclic = { a: 1 };
    expected.self = expected;
    expect(() => { nodeAssert.partialDeepStrictEqual(actual, expected); }).not.toThrow();
  });

  it("throws AssertionError with operator partialDeepStrictEqual on mismatches", () => {
    expect(() => { nodeAssert.partialDeepStrictEqual([1, 2, 3], [3, 1]); }).toThrow(expect.objectContaining({ name: "AssertionError", code: "ERR_ASSERTION", operator: "partialDeepStrictEqual" }));
    expect(() => { nodeAssert.partialDeepStrictEqual(-0, 0); }).toThrow(expect.objectContaining({ name: "AssertionError", operator: "partialDeepStrictEqual" }));
    expect(() => { nodeAssert.partialDeepStrictEqual({ a: 1 }, { a: 1, missing: 2 }, "custom mismatch"); }).toThrow(/custom mismatch/u);
    expect(() => { nodeAssert.strict.partialDeepStrictEqual({ a: "1" }, { a: 1 }); }).toThrow(expect.objectContaining({ name: "AssertionError", operator: "partialDeepStrictEqual" }));
  });

  it("supports configurable assert.Assert instances in strict and legacy modes", () => {
    const strictInstance = new nodeAssert.Assert();
    expect(() => { strictInstance.equal(1, "1"); }).toThrow(expect.objectContaining({ name: "AssertionError", operator: "strictEqual" }));
    expect(() => { strictInstance.partialDeepStrictEqual({ a: 1, b: 2 }, { a: 1 }); }).not.toThrow();

    const legacyInstance = new nodeAssert.Assert({ strict: false, diff: "full" });
    expect(() => { legacyInstance.equal(1, "1"); }).not.toThrow();
    expect(() => { legacyInstance.deepEqual({ a: 1 }, { a: "1" }); }).not.toThrow();

    const skipProtoInstance = new nodeAssert.Assert({ skipPrototype: true });
    expect(() => { skipProtoInstance.partialDeepStrictEqual(Object.assign(Object.create(null), { a: 1 }), { a: 1 }); }).not.toThrow();

    expect(() => new nodeAssert.Assert({ diff: "nope" })).toThrow(expect.objectContaining({ name: "TypeError", code: "ERR_INVALID_ARG_VALUE" }));
  });
});
