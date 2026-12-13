import { protocol, writeBytes } from "../../js-process/codec.js";
import { decodeNativeMetadata, encodeNativeString } from "./strings.js";

const Uint8Array = globalThis.Uint8Array, BigInt = globalThis.BigInt, Number = globalThis.Number;
const MAX_PATH_BYTES = 4095;

function checkPath(bytes: Uint8Array, start: number, end: number): void {
  if (end <= start || end - start > MAX_PATH_BYTES || bytes[start] !== 47) protocol("Invalid absolute native module path");
  for (let i = start; i < end; i++) if (bytes[i] === 0) protocol("NUL in native module path");
}

function encodePath(path: string): Uint8Array {
  if (typeof path !== "string" || path.length > MAX_PATH_BYTES) protocol("Invalid native module path length");
  const bytes = encodeNativeString(path, "utf8");
  checkPath(bytes, 0, bytes.byteLength);
  return bytes;
}

export function encodeLoadPath(path: string): Uint8Array {
  const bytes = encodePath(path);
  if (decodeNativeMetadata(bytes) !== path) protocol("Native library path changed during UTF-8 encoding");
  return bytes;
}

/** One argument means the library path is also the module filename.
 * With two arguments, args[1] counts the library bytes. The remaining bytes contain the filename.
 * A zero-length remainder represents an absent filename. Neither field includes a terminator. */
export function encodeModuleLoad(path: string, filename: string | undefined): { bytes: Uint8Array; pathLength: bigint } {
  const library = encodeLoadPath(path), pathLength = BigInt(library.byteLength);
  if (filename === undefined) return { bytes: library, pathLength };
  const metadata = filename === path ? library : encodePath(filename), bytes = new Uint8Array(library.byteLength + metadata.byteLength);
  writeBytes(bytes, library, 0); writeBytes(bytes, metadata, library.byteLength);
  return { bytes, pathLength };
}

export function validateNativeLoad(args: readonly bigint[], bytes: Uint8Array, version: number): void {
  if (args[0] === undefined || (args[0] & 0xffff_ffffn) === 0n) protocol("Invalid native exports handle");
  const length = args[1];
  if (args.length === 1) { checkPath(bytes, 0, bytes.byteLength); return; }
  if (version < 19 || args.length !== 2 || length === undefined || length <= 0n || length > BigInt(bytes.byteLength)) protocol("Invalid native load fields");
  const end = Number(length);
  checkPath(bytes, 0, end);
  if (end < bytes.byteLength) checkPath(bytes, end, bytes.byteLength);
  try { decodeNativeMetadata(bytes); } catch { protocol("Invalid UTF-8 in native module load"); }
}
