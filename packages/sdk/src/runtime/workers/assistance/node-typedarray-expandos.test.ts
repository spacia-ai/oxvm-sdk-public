import { Buffer as BrowserBuffer } from "buffer/";
import { describe, expect, it } from "vitest";
import { nodeAssert } from "./node-assert.ts";
import { isLargePlainTypedArray, registerBufferPrototype, viewsHaveEqualBytes } from "./node-typedarray-expandos.ts";

describe("large TypedArray fast deepEqual", () => {
  it("accelerates large plain views while preserving small-view expando, symbol, prototype, and mismatch semantics", () => {
    registerBufferPrototype(BrowserBuffer.prototype);

    // Small views stay on assert@2.1.0 full key enumeration (catching arbitrary expandos).
    const smallA = BrowserBuffer.from([1, 2, 3]);
    const smallB = BrowserBuffer.from([1, 2, 3]);
    expect(isLargePlainTypedArray(smallA)).toBe(false);
    nodeAssert.deepEqual(smallA, smallB);
    Reflect.set(smallA, "extra", 1);
    expect(() => nodeAssert.deepEqual(smallA, smallB)).toThrow();
    expect(() => nodeAssert.deepStrictEqual(smallA, smallB)).toThrow();

    // Large plain Buffers (> 65,536 bytes) take the word-wise fast path.
    const largeA = BrowserBuffer.alloc(131_072, 0x5a);
    const largeB = BrowserBuffer.alloc(131_072, 0x5a);
    expect(isLargePlainTypedArray(largeA)).toBe(true);
    expect(viewsHaveEqualBytes(largeA, largeB)).toBe(true);
    nodeAssert.deepEqual(largeA, largeB);
    nodeAssert.deepStrictEqual(largeA, largeB);
    expect(() => nodeAssert.notDeepEqual(largeA, largeB)).toThrow();
    expect(() => nodeAssert.notDeepStrictEqual(largeA, largeB)).toThrow();

    // Single-byte mismatch at tail fails properly.
    largeB[largeB.length - 1] = 0x5b;
    expect(viewsHaveEqualBytes(largeA, largeB)).toBe(false);
    expect(() => nodeAssert.deepEqual(largeA, largeB)).toThrow();
    expect(() => nodeAssert.deepStrictEqual(largeA, largeB)).toThrow();
    nodeAssert.notDeepEqual(largeA, largeB);
    largeB[largeB.length - 1] = 0x5a;

    // Loose vs strict Buffer vs Uint8Array on large views.
    const largeU8 = new Uint8Array(131_072).fill(0x5a);
    nodeAssert.deepEqual(largeA, largeU8);
    expect(() => nodeAssert.deepStrictEqual(largeA, largeU8)).toThrow();

    // Unaligned byteOffset + tail bytes.
    const backing = new ArrayBuffer(33);
    const left = new Uint8Array(backing, 1, 15).fill(7);
    const right = new Uint8Array(backing, 17, 15).fill(7);
    expect(viewsHaveEqualBytes(left, right)).toBe(true);
    right[14] = 8;
    expect(viewsHaveEqualBytes(left, right)).toBe(false);

    // Shadowed prototype property and enumerable Symbol on large views fall back.
    const shadowed = BrowserBuffer.alloc(131_072, 0x5a);
    shadowed.toString = () => "override";
    expect(isLargePlainTypedArray(shadowed)).toBe(false);

    const sym = Symbol("extra");
    const withSym = BrowserBuffer.alloc(131_072, 0x5a);
    Reflect.set(withSym, sym, 42);
    expect(isLargePlainTypedArray(withSym)).toBe(false);

    // Subclass falls back.
    class CustomBytes extends Uint8Array { readonly kind = "custom"; }
    expect(isLargePlainTypedArray(new CustomBytes(131_072))).toBe(false);
  });
});
