import { VMError } from "../errors.ts";
import { integer } from "../decode.ts";
import type { FileDescriptor, LinuxPath } from "../../js-process-types.js";
import type { AttentionCounter } from "../host-attention.js";

const Number = globalThis.Number, BigInt = globalThis.BigInt, DataView = globalThis.DataView, Uint8Array = globalThis.Uint8Array, ArrayBuffer = globalThis.ArrayBuffer;
const apply = Reflect.apply, isSafeInteger = Number.isSafeInteger;
const utf8Encoder = new TextEncoder();
const encodeUtf8 = utf8Encoder.encode.bind(utf8Encoder);
const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });
const decodeFatalUtf8 = utf8FatalDecoder.decode.bind(utf8FatalDecoder);
const bytes = new Uint8Array<ArrayBufferLike>(new ArrayBuffer(0));
const viewPrototype = Reflect.getPrototypeOf(Uint8Array.prototype) ?? protocol("Typed arrays are unavailable");
const bufferGetter: unknown = Reflect.get(Object.getOwnPropertyDescriptor(viewPrototype, "buffer") ?? {}, "get");
const byteBuffer = typeof bufferGetter === "function" ? bufferGetter : protocol("Typed array buffer is unavailable");
const byteSet = Reflect.get(bytes, "set"), byteSubarray = Reflect.get(bytes, "subarray"), byteSlice = Reflect.get(bytes, "slice");
const viewMethods = Object.getOwnPropertyDescriptors(DataView.prototype);
const getUint16 = viewMethods.getUint16.value ?? protocol("Binary u16 reader is unavailable");
const getUint32 = viewMethods.getUint32.value ?? protocol("Binary u32 reader is unavailable");
const getBigUint64 = viewMethods.getBigUint64.value ?? protocol("Binary u64 reader is unavailable");
const setUint32 = viewMethods.setUint32.value ?? protocol("Binary u32 writer is unavailable");
const setBigUint64 = viewMethods.setBigUint64.value ?? protocol("Binary u64 writer is unavailable");

/** The JS process transport: the `start` bootstrap, Linux requests and replies, and the worker's exit
 * or failure. Version 2 counts every posted request in the mailbox (`jsMailboxAttention`), so the
 * execution worker ends a guest slice to receive it; version 1 workers never counted and are rejected.
 * Version 3 adds `late-failure`, which a process posts before it exits on an uncaught fast-path
 * limitation (ADR 0026). Version 4 (ADR 0027) gives every non-native start message its `signals`
 * words (`signals.ts`), adds the driver's `signal` nudge and the worker's `signaled` exit on the
 * service port, and lets the module runner's start message carry its private `launch`. Version 5 (ADR 0028) gives
 * `spawnModule`'s launch the verified copies a command's launch already carried, so no runner fetches or hashes, and
 * replaces the eight bytes of signal words with the 1,568-byte signal buffer (`signals.ts`): 64 pending bits, the
 * interrupt word at byte 8 and a ring of real-time arrivals with their details. */
export const JS_PROCESS_PROTOCOL_VERSION = 5;
/** The native execution broker's per-process channel: `spawn`, `start` and `stop` in, `error` and
 * `message` out. Version 2 adds `start.attention`, the port that receives one notice per Linux
 * request the broker forwards to the execution worker (`workers/attention-notices.ts`).
 * Version 3 carries the optional detached spawn version in the native start message. Version 4 also carries the
 * optional timer service version. Version 5 splits the native service channel into a direct `port` (requests and
 * normal async replies between process worker and driver) and a broker-only `syncPort` (sync mailbox replies,
 * proxy `signal-notice` frames, and signal-fenced async replies). */
export const NATIVE_BROKER_PROCESS_VERSION = 5;
export const JS_MAILBOX_BYTES = 16 * 1024 ** 2 + 4096;
export const JS_MAX_IO_BYTES = 16 * 1024 ** 2;
export const JS_LEGACY_MAX_OPERATION = 65552;
export const JS_FILE_MAX_OPERATION = 65556;
export const JS_DETACHED_SPAWN = 65557;
export const JS_SLEEP_UNTIL = 65558;
export const JS_FILE_BATCH = 65559;
export const JS_COMPOUND_READ_FILE = 65560;
export const JS_COMPOUND_WRITE_FILE = 65561;
export const JS_COMPOUND_READ_DIR = 65562;
export const JS_COMPOUND_REMOVE_TREE = 65563;
export const JS_COMPOUND_RESOLVE_MODULE = 65564;
export const JS_COMPOUND_READ_DIR_STAT = 65565;
export const JS_SOCKET_RECV_DRAIN = 65566;
export const JS_MAX_OPERATION = JS_SOCKET_RECV_DRAIN;
/** Optional native spawn that starts a fresh Linux session before exec. */
export const JS_DETACHED_SPAWN_VERSION = 1;
export function decodeDetachedSpawnVersion(value: unknown): typeof JS_DETACHED_SPAWN_VERSION | undefined {
  if (value !== undefined && value !== JS_DETACHED_SPAWN_VERSION) protocol("Invalid detached spawn version");
  return value;
}
/** Additive OXJR file operations advertised by an optional engine export. */
export const JS_FILE_SERVICES_VERSION = 1;
/** Optional owned-child pipe flags and absolute poll deadlines. */
export const JS_CHILD_SERVICES_VERSION = 1;
/** The mailbox header is four Int32s: reply state, reply length and reply sequence, then the count of
 * requests the worker posted, which the execution worker compares with the requests it received. */
export function jsMailboxAttention(mailbox: SharedArrayBuffer): AttentionCounter {
  return new Int32Array(mailbox, 3 * Int32Array.BYTES_PER_ELEMENT, 1);
}
export function writeBytes(target: Uint8Array, source: ArrayLike<number>, offset = 0): void { apply(byteSet, target, [source, offset]); }
export function viewBytes(target: Uint8Array, begin: number, end?: number): Uint8Array { return apply(byteSubarray, target, [begin, end]); }
export function copyBytes(target: Uint8Array, begin = 0, end?: number): Uint8Array<ArrayBuffer> { return apply(byteSlice, target, [begin, end]); }
/** Intrinsic-safe little-endian reads from a pre-allocated mailbox DataView. */
export function readViewU32(view: DataView, offset: number): number { return apply(getUint32, view, [offset, true]); }
export function readViewU64(view: DataView, offset: number): bigint { return apply(getBigUint64, view, [offset, true]); }
/** The caller owns the entire backing buffer. Large transfers avoid a structured-clone copy. */
export function postOwnedPayload(port: Pick<InstanceType<typeof MessagePort>, "postMessage">, message: unknown, payload: Uint8Array): void {
  const buffer: unknown = payload.byteLength >= 4096 ? apply(byteBuffer, payload, []) : undefined;
  if (buffer instanceof ArrayBuffer) port.postMessage(message, [buffer]);
  else port.postMessage(message);
}
export interface LinuxResult { readonly value: bigint; readonly bytes: Uint8Array }
declare const generationBrand: unique symbol;
declare const incarnationBrand: unique symbol;
export type JSGeneration = bigint & { readonly [generationBrand]: "JSGeneration" };
export type JSIncarnationId = bigint & { readonly [incarnationBrand]: "JSIncarnation" };
export interface JSProcessIdentity { readonly generation: JSGeneration; readonly id: JSIncarnationId }
export function decodeJSIdentity(generation: unknown, id: unknown): JSProcessIdentity {
  if (!isGeneration(generation) || !isIncarnation(id)) protocol("Invalid JS process incarnation");
  return { generation, id };
}
function isGeneration(value: unknown): value is JSGeneration { return typeof value === "bigint" && value > 0n && value <= 0xffff_ffff_ffff_ffffn; }
function isIncarnation(value: unknown): value is JSIncarnationId { return typeof value === "bigint" && value > 0n && value <= 0xffff_ffff_ffff_ffffn; }

export class LinuxError extends Error {
  readonly errno: number;
  constructor(errno: number) {
    super(`Linux operation failed with errno ${integer(errno, "Linux errno", 1, 4095)}`);
    this.name = "LinuxError"; this.errno = errno;
  }
}
export function protocol(message: string): never { throw new VMError("PROTOCOL_ERROR", message); }
export function descriptor(value: unknown): FileDescriptor {
  if (!isDescriptor(value)) protocol("Invalid Linux file descriptor");
  return value;
}
function isDescriptor(value: unknown): value is FileDescriptor { return typeof value === "number" && isSafeInteger(value) && value >= 0 && value <= 0x7fff_ffff; }

export class Writer {
  #buffer = new Uint8Array(96);
  #view = new DataView(this.#buffer.buffer);
  #length = 0;
  #reserve(extra: number): number {
    const start = this.#length, end = start + extra;
    if (end > JS_MAILBOX_BYTES - 64) protocol("Linux request exceeds its byte limit");
    if (end > this.#buffer.byteLength) {
      let next = this.#buffer.byteLength * 2;
      while (next < end) next *= 2;
      const grown = new Uint8Array(Math.min(next, JS_MAILBOX_BYTES - 64));
      writeBytes(grown, viewBytes(this.#buffer, 0, start));
      this.#buffer = grown;
      this.#view = new DataView(grown.buffer);
    }
    this.#length = end;
    return start;
  }
  raw(bytes: Uint8Array): this {
    const start = this.#reserve(bytes.byteLength);
    writeBytes(this.#buffer, bytes, start);
    return this;
  }
  u8(value: number): this {
    const byte = integer(value, "u8", 0, 255);
    const start = this.#reserve(1);
    this.#buffer[start] = byte;
    return this;
  }
  u16(value: number): this {
    const checked = integer(value, "u16", 0, 0xffff);
    const start = this.#reserve(2);
    this.#buffer[start] = checked & 0xff;
    this.#buffer[start + 1] = checked >>> 8;
    return this;
  }
  u32(value: number): this {
    const checked = integer(value, "u32", 0, 0xffff_ffff);
    const start = this.#reserve(4);
    apply(setUint32, this.#view, [start, checked, true]);
    return this;
  }
  u64(value: bigint | number): this {
    if (typeof value === "number") integer(value, "u64", 0);
    const big = BigInt(value); if (big < 0n || big > 0xffff_ffff_ffff_ffffn) protocol("u64 is out of range");
    const start = this.#reserve(8);
    apply(setBigUint64, this.#view, [start, big, true]);
    return this;
  }
  blob(bytes: Uint8Array): this { return this.u32(bytes.byteLength).raw(bytes); }
  path(path: LinuxPath): this {
    const bytes = typeof path === "string" ? encodeUtf8(path) : path;
    if (bytes.byteLength >= 4096 || bytes.includes(0)) throw new VMError("INVALID_ARGUMENT", "Linux path exceeds 4095 bytes or contains NUL");
    return this.blob(bytes);
  }
  strings(values: readonly string[]): this {
    if (values.length > 4096) protocol("Linux argument count exceeds 4096");
    this.u32(values.length);
    for (const value of values) { if (value.includes("\0")) protocol("Linux argument contains NUL"); this.blob(encodeUtf8(value)); }
    return this;
  }
  finish(): Uint8Array<ArrayBuffer> { return copyBytes(this.#buffer, 0, this.#length); }
}
export class Reader {
  readonly #view: DataView;
  #offset = 0;
  readonly bytes: Uint8Array;
  constructor(bytes: Uint8Array) { this.bytes = bytes; this.#view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength); }
  #take(length: number): number {
    const start = this.#offset, end = start + length;
    if (end > this.bytes.byteLength) protocol("Truncated Linux record");
    this.#offset = end;
    return start;
  }
  raw(length: number): Uint8Array {
    const start = this.#take(integer(length, "record length", 0));
    return viewBytes(this.bytes, start, this.#offset);
  }
  u8(): number { return this.bytes[this.#take(1)] ?? protocol("Truncated u8"); }
  u16(): number { return apply(getUint16, this.#view, [this.#take(2), true]); }
  u32(): number { return apply(getUint32, this.#view, [this.#take(4), true]); }
  u64(): bigint { return apply(getBigUint64, this.#view, [this.#take(8), true]); }
  blob(maximum = JS_MAX_IO_BYTES): Uint8Array { const length = this.u32(); if (length > maximum) protocol("Linux record field exceeds its limit"); return this.raw(length); }
  text(maximum = 1024 * 1024): string { try { return decodeFatalUtf8(this.blob(maximum)); } catch { return protocol("Invalid UTF-8 in Linux metadata"); } }
  strings(): string[] { const count = this.u32(); if (count > 4096) protocol("Linux argument count exceeds 4096"); return Array.from({ length: count }, () => this.text()); }
  end(): void { if (this.#offset !== this.bytes.byteLength) protocol("Unexpected Linux record fields"); }
}

export interface LinuxOperation<T> { readonly number: number; readonly payload: Uint8Array; decode(result: LinuxResult): T }
export function operation<T>(number: number, payload: Writer, decode: (result: LinuxResult) => T): LinuxOperation<T> { return { number, payload: payload.finish(), decode }; }
export function value(result: LinuxResult): number {
  if (result.bytes.byteLength !== 0 || result.value > BigInt(Number.MAX_SAFE_INTEGER)) protocol("Invalid numeric Linux result");
  return Number(result.value);
}
export function noValue(result: LinuxResult): void { if (value(result) !== 0) protocol("Invalid void Linux result"); }
