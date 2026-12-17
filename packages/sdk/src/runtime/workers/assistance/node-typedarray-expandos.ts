/**
 * Fast byte-wise equality for large built-in TypedArrays and Buffers in `node:assert`.
 *
 * Node.js implements `getOwnNonIndexProperties` via V8's C++ `PropertyFilter::SKIP_INDICES`
 * in O(1) time. Browser JavaScript lacks `SKIP_INDICES`, so `assert@2.1.0` calls
 * `Object.keys(typedArray)`, materializing `typedArray.length` heap strings (~1.5 s for two
 * 16 MiB Buffers and OOMing V8 on >= 64 MiB Buffers).
 *
 * Views up to `LARGE_TYPED_ARRAY_THRESHOLD` elements stay on `assert@2.1.0`'s full key check.
 * Above that threshold, built-in TypedArrays/Buffers with no enumerable own Symbols and no
 * shadowed prototype properties are verified with a 32-bit word loop without mutating any
 * global prototype or invalidating V8's `NoElementsProtector`.
 */

const LARGE_TYPED_ARRAY_THRESHOLD = 65_536;

const BUILTIN_TYPED_ARRAY_PROTOS: ReadonlySet<object> = (() => {
  const protos = new Set<object>([
    Int8Array.prototype,
    Uint8Array.prototype,
    Uint8ClampedArray.prototype,
    Int16Array.prototype,
    Uint16Array.prototype,
    Int32Array.prototype,
    Uint32Array.prototype,
    Float32Array.prototype,
    Float64Array.prototype,
    BigInt64Array.prototype,
    BigUint64Array.prototype,
  ]);
  const float16: unknown = Reflect.get(globalThis, "Float16Array");
  if (typeof float16 === "function") {
    const proto: unknown = Reflect.get(float16, "prototype");
    if (typeof proto === "object" && proto !== null) protos.add(proto);
  }
  return protos;
})();

const registeredBufferProtos = new WeakSet<object>();

export function registerBufferPrototype(prototype: object): void {
  registeredBufferProtos.add(prototype);
}

function isKnownBuiltinViewProto(proto: object | null): boolean {
  return proto !== null && (BUILTIN_TYPED_ARRAY_PROTOS.has(proto) || registeredBufferProtos.has(proto));
}

function hasShadowedPrototypeProperty(view: ArrayBufferView): boolean {
  let current: object | null = Reflect.getPrototypeOf(view);
  let hops = 0;
  while (current !== null && hops < 8) {
    for (const key of Object.getOwnPropertyNames(current)) {
      if (Object.hasOwn(view, key)) return true;
    }
    current = Reflect.getPrototypeOf(current);
    hops++;
  }
  return false;
}

/**
 * Returns `true` when `view` is a large (`> 65,536` elements) built-in TypedArray or Buffer
 * with zero enumerable own Symbol properties and zero shadowed prototype properties.
 */
export function isLargePlainTypedArray(view: ArrayBufferView): boolean {
  if (view instanceof DataView) return false;
  const length: unknown = Reflect.get(view, "length");
  if (typeof length !== "number" || length <= LARGE_TYPED_ARRAY_THRESHOLD) return false;
  if (!isKnownBuiltinViewProto(Reflect.getPrototypeOf(view))) return false;
  for (const sym of Object.getOwnPropertySymbols(view)) {
    if (Object.prototype.propertyIsEnumerable.call(view, sym)) return false;
  }
  return !hasShadowedPrototypeProperty(view);
}

/** Word-wise byte equality check for two ArrayBufferViews. */
export function viewsHaveEqualBytes(left: ArrayBufferView, right: ArrayBufferView): boolean {
  if (left.byteLength !== right.byteLength) return false;
  const byteLength = left.byteLength;
  if (byteLength === 0) return true;
  if (left.buffer === right.buffer && left.byteOffset === right.byteOffset) return true;
  if ((left.byteOffset & 3) === 0 && (right.byteOffset & 3) === 0) {
    const wordCount = byteLength >>> 2;
    if (wordCount > 0) {
      const leftWords = new Uint32Array(left.buffer, left.byteOffset, wordCount);
      const rightWords = new Uint32Array(right.buffer, right.byteOffset, wordCount);
      for (let index = 0; index < wordCount; index++) {
        if (leftWords[index] !== rightWords[index]) return false;
      }
    }
    const tailOffset = wordCount << 2;
    if (tailOffset === byteLength) return true;
    const leftTail = new Uint8Array(left.buffer, left.byteOffset + tailOffset, byteLength - tailOffset);
    const rightTail = new Uint8Array(right.buffer, right.byteOffset + tailOffset, byteLength - tailOffset);
    for (let index = 0; index < leftTail.length; index++) {
      if (leftTail[index] !== rightTail[index]) return false;
    }
    return true;
  }
  const leftBytes = new Uint8Array(left.buffer, left.byteOffset, byteLength);
  const rightBytes = new Uint8Array(right.buffer, right.byteOffset, byteLength);
  for (let index = 0; index < byteLength; index++) {
    if (leftBytes[index] !== rightBytes[index]) return false;
  }
  return true;
}
