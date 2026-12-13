const encoder = new TextEncoder();

// Slice-by-4 IEEE 802.3 CRC-32 lookup tables (reflected polynomial 0xEDB88320).
const TABLE_0 = new Uint32Array(256);
const TABLE_1 = new Uint32Array(256);
const TABLE_2 = new Uint32Array(256);
const TABLE_3 = new Uint32Array(256);

for (let i = 0; i < 256; i++) {
  let c = i;
  for (let bit = 0; bit < 8; bit++) c = (c & 1) !== 0 ? 0xedb8_8320 ^ (c >>> 1) : c >>> 1;
  TABLE_0[i] = c >>> 0;
}
for (let i = 0; i < 256; i++) {
  const c0 = TABLE_0[i] ?? 0;
  const c1 = (TABLE_0[c0 & 0xff] ?? 0) ^ (c0 >>> 8);
  const c2 = (TABLE_0[c1 & 0xff] ?? 0) ^ (c1 >>> 8);
  const c3 = (TABLE_0[c2 & 0xff] ?? 0) ^ (c2 >>> 8);
  TABLE_1[i] = c1 >>> 0;
  TABLE_2[i] = c2 >>> 0;
  TABLE_3[i] = c3 >>> 0;
}

function invalidArgType(name: string, expected: string): TypeError {
  return Object.assign(new TypeError(`The "${name}" argument must be ${expected}`), { code: "ERR_INVALID_ARG_TYPE" });
}

function outOfRange(name: string, reason: string, value: number): RangeError {
  return Object.assign(new RangeError(`The value of "${name}" is out of range. ${reason}. Received ${String(value)}`), { code: "ERR_OUT_OF_RANGE" });
}

function crcBytes(data: unknown): Uint8Array {
  if (typeof data === "string") return encoder.encode(data);
  if (data instanceof Uint8Array) return data;
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  throw invalidArgType("data", "of type string or an instance of Buffer, TypedArray, or DataView");
}

function initialCrc(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== "number") throw invalidArgType("value", "of type number");
  if (!Number.isInteger(value)) throw outOfRange("value", "It must be an integer", value);
  if (value < 0 || value > 0xffff_ffff) throw outOfRange("value", "It must be >= 0 && <= 4294967295", value);
  return value >>> 0;
}

/** Node.js `zlib.crc32(data[, value])` over IEEE 802.3 polynomial 0xEDB88320. */
export function crc32(data: unknown, value?: unknown): number {
  const bytes = crcBytes(data);
  let crc = (~initialCrc(value)) >>> 0;
  let offset = 0;
  const alignedEnd = bytes.length & ~3;
  while (offset < alignedEnd) {
    const b0 = bytes[offset] ?? 0;
    const b1 = bytes[offset + 1] ?? 0;
    const b2 = bytes[offset + 2] ?? 0;
    const b3 = bytes[offset + 3] ?? 0;
    const word = crc ^ (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24));
    crc = (
      (TABLE_3[word & 0xff] ?? 0)
      ^ (TABLE_2[(word >>> 8) & 0xff] ?? 0)
      ^ (TABLE_1[(word >>> 16) & 0xff] ?? 0)
      ^ (TABLE_0[(word >>> 24) & 0xff] ?? 0)
    ) >>> 0;
    offset += 4;
  }
  while (offset < bytes.length) {
    crc = ((TABLE_0[(crc ^ (bytes[offset] ?? 0)) & 0xff] ?? 0) ^ (crc >>> 8)) >>> 0;
    offset++;
  }
  return (~crc) >>> 0;
}
