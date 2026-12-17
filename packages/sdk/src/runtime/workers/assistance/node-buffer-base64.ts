export type Base64Encoding = "base64" | "base64url";

export interface FastBase64Codec {
  readonly encode?: (bytes: Uint8Array, encoding: Base64Encoding) => string;
  readonly decode?: (input: string, encoding: Base64Encoding) => Uint8Array<ArrayBuffer> | undefined;
}

const STANDARD_ENCODE = Object.freeze({ alphabet: "base64", omitPadding: false });
const URL_ENCODE = Object.freeze({ alphabet: "base64url", omitPadding: true });
const STANDARD_DECODE = Object.freeze({ alphabet: "base64", lastChunkHandling: "loose" });
const URL_DECODE = Object.freeze({ alphabet: "base64url", lastChunkHandling: "loose" });

/** Parses a Node Buffer encoding name when it selects base64 or base64url. */
export function parseBase64Encoding(value: unknown): Base64Encoding | undefined {
  if (typeof value !== "string") return undefined;
  const lowered = value.toLowerCase();
  if (lowered === "base64" || lowered === "base64url") return lowered;
  return undefined;
}

/**
 * Resolves native TC39 `Uint8Array.prototype.toBase64` and `Uint8Array.fromBase64`
 * from the host global scope. Returns `undefined` when neither is available so
 * callers stay on the JS polyfill without extra runtime overhead.
 */
export function createFastBase64Codec(globals: unknown): FastBase64Codec | undefined {
  if (typeof globals !== "object" || globals === null) return undefined;
  const uint8Ctor: unknown = Reflect.get(globals, "Uint8Array");
  if (typeof uint8Ctor !== "function") return undefined;
  const uint8Proto: unknown = Reflect.get(uint8Ctor, "prototype");
  const rawToBase64: unknown = typeof uint8Proto === "object" && uint8Proto !== null ? Reflect.get(uint8Proto, "toBase64") : undefined;
  const rawFromBase64: unknown = Reflect.get(uint8Ctor, "fromBase64");

  const encode = typeof rawToBase64 === "function"
    ? (bytes: Uint8Array, encoding: Base64Encoding): string => {
        const result: unknown = Reflect.apply(rawToBase64, bytes, [encoding === "base64url" ? URL_ENCODE : STANDARD_ENCODE]);
        if (typeof result !== "string") throw new TypeError("Invalid native toBase64 result");
        return result;
      }
    : undefined;

  const decode = typeof rawFromBase64 === "function"
    ? (input: string, encoding: Base64Encoding): Uint8Array<ArrayBuffer> | undefined => {
        try {
          const result: unknown = Reflect.apply(rawFromBase64, uint8Ctor, [input, encoding === "base64url" ? URL_DECODE : STANDARD_DECODE]);
          if (!(result instanceof Uint8Array) || !(result.buffer instanceof ArrayBuffer)) {
            throw new TypeError("Invalid native fromBase64 result");
          }
          return new Uint8Array(result.buffer, result.byteOffset, result.byteLength);
        } catch (error: unknown) {
          // Node's Buffer.from(..., "base64") is lenient toward stray characters, mixed
          // alphabets, and truncated 1-char tails; fall back to buffer@6.0.3 on SyntaxError.
          if (error instanceof SyntaxError) return undefined;
          throw error;
        }
      }
    : undefined;

  if (encode === undefined && decode === undefined) return undefined;
  return { ...(encode === undefined ? {} : { encode }), ...(decode === undefined ? {} : { decode }) };
}

/**
 * Clamps `[start, end)` identically to `buffer@6.0.3`'s `slowToString` when
 * bounds are omitted or numeric. Returns `null` when the resulting slice is empty,
 * or `undefined` when non-numeric arguments should defer to the original method.
 */
export function sliceBytesForToString(bytes: Uint8Array, startArg: unknown, endArg: unknown): Uint8Array | null | undefined {
  if (startArg === undefined && endArg === undefined) return bytes.byteLength === 0 ? null : bytes;
  if ((startArg !== undefined && typeof startArg !== "number") || (endArg !== undefined && typeof endArg !== "number")) {
    return undefined;
  }
  const length = bytes.byteLength;
  let start = startArg === undefined || startArg < 0 ? 0 : startArg;
  if (start > length) return null;
  let end = endArg === undefined || endArg > length ? length : endArg;
  if (end <= 0) return null;
  start >>>= 0;
  end >>>= 0;
  if (end <= start) return null;
  return start === 0 && end === length ? bytes : bytes.subarray(start, end);
}
