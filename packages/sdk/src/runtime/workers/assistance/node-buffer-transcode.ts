import { Buffer } from "buffer";

type TranscodeEncoding = "ascii" | "latin1" | "utf8" | "utf16le";

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });
const utf8Encoder = new TextEncoder();

function transcodeError(code: "U_ILLEGAL_ARGUMENT_ERROR" | "U_INVALID_CHAR_FOUND", errno: number): Error {
  return Object.assign(new Error(`Unable to transcode Buffer [${code}]`), { code, errno });
}

function parseEncoding(value: unknown): TranscodeEncoding {
  if (typeof value !== "string") throw transcodeError("U_ILLEGAL_ARGUMENT_ERROR", 1);
  switch (value.toLowerCase()) {
    case "ascii": return "ascii";
    case "latin1": case "binary": return "latin1";
    case "utf8": case "utf-8": return "utf8";
    case "utf16le": case "ucs2": case "ucs-2": case "utf-16le": return "utf16le";
    default: throw transcodeError("U_ILLEGAL_ARGUMENT_ERROR", 1);
  }
}

function decodeToString(source: Uint8Array, from: TranscodeEncoding): string {
  if (from === "utf8") return utf8Decoder.decode(source);
  if (from === "latin1") {
    let out = "";
    for (let index = 0; index < source.length; index++) out += String.fromCharCode(source[index] ?? 0);
    return out;
  }
  if (from === "ascii") {
    let out = "";
    for (let index = 0; index < source.length; index++) {
      const byte = source[index] ?? 0;
      out += byte < 0x80 ? String.fromCharCode(byte) : "\ufffd";
    }
    return out;
  }
  // utf16le: drop trailing odd byte like Node's ICU transcoder, reject lone surrogates.
  const evenLength = source.length & ~1;
  let out = "";
  for (let index = 0; index < evenLength; index += 2) {
    const unit = (source[index] ?? 0) | ((source[index + 1] ?? 0) << 8);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      if (index + 2 >= evenLength) throw transcodeError("U_INVALID_CHAR_FOUND", 10);
      const low = (source[index + 2] ?? 0) | ((source[index + 3] ?? 0) << 8);
      if (low < 0xdc00 || low > 0xdfff) throw transcodeError("U_INVALID_CHAR_FOUND", 10);
      out += String.fromCharCode(unit, low);
      index += 2;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      throw transcodeError("U_INVALID_CHAR_FOUND", 10);
    } else {
      out += String.fromCharCode(unit);
    }
  }
  return out;
}

function encodeFromString(text: string, to: TranscodeEncoding): Buffer {
  if (to === "utf8") return Buffer.from(utf8Encoder.encode(text));
  if (to === "utf16le") {
    const out = Buffer.allocUnsafe(text.length * 2);
    for (let index = 0; index < text.length; index++) {
      const unit = text.charCodeAt(index);
      out[index * 2] = unit & 0xff;
      out[index * 2 + 1] = unit >>> 8;
    }
    return out;
  }
  const limit = to === "ascii" ? 0x7f : 0xff;
  const bytes: number[] = [];
  for (let index = 0; index < text.length; index++) {
    const cp = text.codePointAt(index) ?? 0;
    if (cp > 0xffff) index++;
    bytes.push(cp <= limit ? cp : 0x3f);
  }
  return Buffer.from(bytes);
}

/** Node.js `buffer.transcode(source, fromEnc, toEnc)`. */
export function transcodeBuffer(source: unknown, fromEnc: unknown, toEnc: unknown): Buffer {
  if (!(source instanceof Uint8Array)) {
    throw Object.assign(new TypeError("The \"source\" argument must be an instance of Buffer or Uint8Array"), { code: "ERR_INVALID_ARG_TYPE" });
  }
  const from = parseEncoding(fromEnc);
  const to = parseEncoding(toEnc);
  if (source.length === 0) return Buffer.alloc(0);
  // Node's ascii -> utf16le keeps raw 0x00..0xff byte values as 16-bit code units (matching Node 24 ICU behavior).
  if (from === "ascii" && to === "utf16le") {
    const out = Buffer.allocUnsafe(source.length * 2);
    for (let index = 0; index < source.length; index++) {
      out[index * 2] = source[index] ?? 0;
      out[index * 2 + 1] = 0;
    }
    return out;
  }
  return encodeFromString(decodeToString(source, from), to);
}
