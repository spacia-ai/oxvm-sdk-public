import { Buffer } from "buffer";
import { Duplex } from "readable-stream";
import type { AsyncContext } from "./async-context.ts";
import type { createNodeBrotli } from "./node-brotli.ts";
import { unavailableNodeApi } from "./node-capability.ts";
import type { ProcessScheduler } from "./process-scheduler.ts";
import { compressionBytes, compressionLimit, compressionNumber } from "./zlib-codec.ts";

const RESULT_SUCCESS = 1;
const NEEDS_MORE_INPUT = 2;
const NEEDS_MORE_OUTPUT = 3;
const DEFAULT_CHUNK_SIZE = 16_384;
const MAX_OUTPUT_DEFAULT = 0x7fff_ffff;

type Completion = (error?: Error | null) => void;
type Scheduler = Pick<ProcessScheduler, "enqueue">;
type BrotliOperation = 0 | 1 | 2 | 3;

export interface FastBrotliStream extends Duplex {
  readonly bytesWritten: number;
  flush(kind?: unknown, callback?: Completion): void;
  reset(): never;
  params(): never;
  close(callback?: () => void): void;
}

interface BrotliParsedOptions {
  readonly quality: number | undefined;
  readonly chunkSize: number;
  readonly highWaterMark: number;
  readonly maxOutputLength: number;
  readonly flush: BrotliOperation;
  readonly finishFlush: BrotliOperation;
  readonly needsGuestFallback: boolean;
}

interface BrotliWasmExports {
  readonly memory: WebAssembly.Memory;
  readonly compress: (retptr: number, ptr: number, len: number, optionsRef: number) => void;
  readonly __wbg_brotlistreamresult_free: (ptr: number) => void;
  readonly __wbg_get_brotlistreamresult_code: (ptr: number) => number;
  readonly __wbg_get_brotlistreamresult_buf: (retptr: number, ptr: number) => void;
  readonly __wbg_get_brotlistreamresult_input_offset: (ptr: number) => number;
  readonly __wbg_compressstream_free: (ptr: number) => void;
  readonly compressstream_new: (hasQuality: number, quality: number) => number;
  readonly compressstream_compress: (retptr: number, ptr: number, inputPtr: number, inputLen: number, outputSize: number) => void;
  readonly __wbg_decompressstream_free: (ptr: number) => void;
  readonly decompressstream_new: () => number;
  readonly decompressstream_decompress: (retptr: number, ptr: number, inputPtr: number, inputLen: number, outputSize: number) => void;
  readonly __wbindgen_malloc: (size: number) => number;
  readonly __wbindgen_realloc: (ptr: number, oldSize: number, newSize: number) => number;
  readonly __wbindgen_add_to_stack_pointer: (delta: number) => number;
  readonly __wbindgen_free: (ptr: number, size: number) => void;
}

function wasmVoid(exports: WebAssembly.Exports, name: string): (...args: readonly number[]) => void {
  const fn = exports[name];
  if (typeof fn !== "function") throw new TypeError(`Missing brotli-wasm export: ${name}`);
  return (...args) => { Reflect.apply(fn, undefined, args); };
}

function wasmNum(exports: WebAssembly.Exports, name: string): (...args: readonly number[]) => number {
  const fn = exports[name];
  if (typeof fn !== "function") throw new TypeError(`Missing brotli-wasm export: ${name}`);
  return (...args) => {
    const out: unknown = Reflect.apply(fn, undefined, args);
    if (typeof out !== "number") throw new TypeError(`Invalid brotli-wasm numeric return from ${name}`);
    return out;
  };
}

function bindBrotliExports(exports: WebAssembly.Exports): BrotliWasmExports {
  const memory = exports["memory"];
  if (!(memory instanceof WebAssembly.Memory)) throw new TypeError("Missing brotli-wasm memory export");
  return {
    memory,
    compress: wasmVoid(exports, "compress"),
    __wbg_brotlistreamresult_free: wasmVoid(exports, "__wbg_brotlistreamresult_free"),
    __wbg_get_brotlistreamresult_code: wasmNum(exports, "__wbg_get_brotlistreamresult_code"),
    __wbg_get_brotlistreamresult_buf: wasmVoid(exports, "__wbg_get_brotlistreamresult_buf"),
    __wbg_get_brotlistreamresult_input_offset: wasmNum(exports, "__wbg_get_brotlistreamresult_input_offset"),
    __wbg_compressstream_free: wasmVoid(exports, "__wbg_compressstream_free"),
    compressstream_new: wasmNum(exports, "compressstream_new"),
    compressstream_compress: wasmVoid(exports, "compressstream_compress"),
    __wbg_decompressstream_free: wasmVoid(exports, "__wbg_decompressstream_free"),
    decompressstream_new: wasmNum(exports, "decompressstream_new"),
    decompressstream_decompress: wasmVoid(exports, "decompressstream_decompress"),
    __wbindgen_malloc: wasmNum(exports, "__wbindgen_malloc"),
    __wbindgen_realloc: wasmNum(exports, "__wbindgen_realloc"),
    __wbindgen_add_to_stack_pointer: wasmNum(exports, "__wbindgen_add_to_stack_pointer"),
    __wbindgen_free: wasmVoid(exports, "__wbindgen_free"),
  };
}

interface StreamStepResult {
  readonly code: number;
  readonly bytes: Uint8Array;
  readonly consumed: number;
}

/** Synchronous, zero-glue instantiation of `brotli-wasm` (`pkg.web/brotli_wasm_bg.wasm`). */
class BrotliWasmRuntime {
  readonly #wasm: BrotliWasmExports;
  readonly #decoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true });
  readonly #encoder = new TextEncoder();
  readonly #heap: unknown[] = [...new Array<unknown>(32).fill(undefined), undefined, null, true, false];
  #heapNext = 36;
  #stackPointer = 32;
  #u8Cache: Uint8Array | null = null;
  #i32Cache: Int32Array | null = null;

  constructor(module: WebAssembly.Module) {
    const state: { exports: BrotliWasmExports | undefined } = { exports: undefined };
    const getExports = (): BrotliWasmExports => {
      if (state.exports === undefined) throw new Error("brotli-wasm is not initialized");
      return state.exports;
    };
    const u8 = (): Uint8Array => {
      const mem = getExports().memory.buffer;
      if (this.#u8Cache === null || this.#u8Cache.buffer !== mem) this.#u8Cache = new Uint8Array(mem);
      return this.#u8Cache;
    };
    const i32 = (): Int32Array => {
      const mem = getExports().memory.buffer;
      if (this.#i32Cache === null || this.#i32Cache.buffer !== mem) this.#i32Cache = new Int32Array(mem);
      return this.#i32Cache;
    };
    const readString = (ptr: number, len: number): string => this.#decoder.decode(u8().subarray(ptr, ptr + len));
    const writeString = (value: string): readonly [number, number] => {
      const encoded = this.#encoder.encode(value);
      const ptr = getExports().__wbindgen_malloc(encoded.length);
      u8().set(encoded, ptr);
      return [ptr, encoded.length];
    };
    const addObject = (value: unknown): number => {
      if (this.#heapNext === this.#heap.length) this.#heap.push(this.#heap.length + 1);
      const index = this.#heapNext;
      const next = this.#heap[index];
      this.#heapNext = typeof next === "number" ? next : this.#heap.length;
      this.#heap[index] = value;
      return index;
    };
    const takeObject = (index: number): unknown => {
      const value = this.#heap[index];
      if (index >= 36) {
        this.#heap[index] = this.#heapNext;
        this.#heapNext = index;
      }
      return value;
    };

    const instance = new WebAssembly.Instance(module, {
      wbg: {
        __wbindgen_is_undefined: (index: number): boolean => this.#heap[index] === undefined,
        __wbindgen_is_object: (index: number): boolean => {
          const value = this.#heap[index];
          return typeof value === "object" && value !== null;
        },
        __wbindgen_string_new: (ptr: number, len: number): number => addObject(readString(ptr, len)),
        __wbindgen_error_new: (ptr: number, len: number): number => addObject(new Error(readString(ptr, len))),
        __wbindgen_json_serialize: (retptr: number, index: number): void => {
          const value = this.#heap[index];
          const text = JSON.stringify(value === undefined ? null : value);
          const [ptr, len] = writeString(text);
          const view = i32();
          view[retptr / 4 + 1] = len;
          view[retptr / 4] = ptr;
        },
        __wbg_new_693216e109162396: (): number => addObject(new Error()),
        __wbg_stack_0ddaca5d1abfb52f: (retptr: number, index: number): void => {
          const value = this.#heap[index];
          const stack = value instanceof Error && typeof value.stack === "string" ? value.stack : "";
          const [ptr, len] = writeString(stack);
          const view = i32();
          view[retptr / 4 + 1] = len;
          view[retptr / 4] = ptr;
        },
        __wbg_error_09919627ac0992f5: (ptr: number, len: number): void => {
          getExports().__wbindgen_free(ptr, len);
        },
        __wbindgen_object_drop_ref: (index: number): void => { takeObject(index); },
        __wbindgen_throw: (ptr: number, len: number): never => { throw new Error(readString(ptr, len)); },
      },
    });
    state.exports = bindBrotliExports(instance.exports);
    this.#wasm = state.exports;
  }

  #u8(): Uint8Array {
    const buffer = this.#wasm.memory.buffer;
    if (this.#u8Cache === null || this.#u8Cache.buffer !== buffer) this.#u8Cache = new Uint8Array(buffer);
    return this.#u8Cache;
  }

  #i32(): Int32Array {
    const buffer = this.#wasm.memory.buffer;
    if (this.#i32Cache === null || this.#i32Cache.buffer !== buffer) this.#i32Cache = new Int32Array(buffer);
    return this.#i32Cache;
  }

  #takeObject(index: number): unknown {
    const value = this.#heap[index];
    if (index >= 36) {
      this.#heap[index] = this.#heapNext;
      this.#heapNext = index;
    }
    return value;
  }

  #passBytes(bytes: Uint8Array): number {
    const ptr = this.#wasm.__wbindgen_malloc(bytes.byteLength);
    if (bytes.byteLength !== 0) this.#u8().set(bytes, ptr);
    return ptr;
  }

  #readStreamResult(resultPtr: number): StreamStepResult {
    try {
      const code = this.#wasm.__wbg_get_brotlistreamresult_code(resultPtr) >>> 0;
      const consumed = this.#wasm.__wbg_get_brotlistreamresult_input_offset(resultPtr) >>> 0;
      const retptr = this.#wasm.__wbindgen_add_to_stack_pointer(-16);
      let bytes: Uint8Array;
      try {
        this.#wasm.__wbg_get_brotlistreamresult_buf(retptr, resultPtr);
        const view = this.#i32();
        const ptr = view[retptr / 4] ?? 0;
        const len = view[retptr / 4 + 1] ?? 0;
        bytes = len === 0 ? new Uint8Array(0) : this.#u8().slice(ptr, ptr + len);
        this.#wasm.__wbindgen_free(ptr, len);
      } finally {
        this.#wasm.__wbindgen_add_to_stack_pointer(16);
      }
      return { code, bytes, consumed };
    } finally {
      this.#wasm.__wbg_brotlistreamresult_free(resultPtr);
    }
  }

  compress(input: Uint8Array, quality?: number): Uint8Array {
    if (this.#stackPointer === 1) throw new Error("Brotli Wasm stack exhausted");
    const optionsRef = --this.#stackPointer;
    this.#heap[optionsRef] = quality === undefined ? undefined : { quality };
    const retptr = this.#wasm.__wbindgen_add_to_stack_pointer(-16);
    try {
      const ptr = this.#passBytes(input);
      this.#wasm.compress(retptr, ptr, input.byteLength, optionsRef);
      const view = this.#i32();
      const r0 = view[retptr / 4] ?? 0;
      const r1 = view[retptr / 4 + 1] ?? 0;
      const r2 = view[retptr / 4 + 2] ?? 0;
      const r3 = view[retptr / 4 + 3] ?? 0;
      if (r3 !== 0) throw brotliFailure(this.#takeObject(r2), "Compression failed");
      const out = r1 === 0 ? new Uint8Array(0) : this.#u8().slice(r0, r0 + r1);
      this.#wasm.__wbindgen_free(r0, r1);
      return out;
    } finally {
      this.#wasm.__wbindgen_add_to_stack_pointer(16);
      this.#heap[this.#stackPointer++] = undefined;
    }
  }

  newCompressStream(quality?: number): number {
    return this.#wasm.compressstream_new(quality === undefined ? 0 : 1, quality ?? 0);
  }

  freeCompressStream(ptr: number): void {
    if (ptr !== 0) this.#wasm.__wbg_compressstream_free(ptr);
  }

  stepCompress(ptr: number, input: Uint8Array | undefined, outputSize: number): StreamStepResult {
    const retptr = this.#wasm.__wbindgen_add_to_stack_pointer(-16);
    try {
      const inPtr = input === undefined ? 0 : this.#passBytes(input);
      const inLen = input === undefined ? 0 : input.byteLength;
      this.#wasm.compressstream_compress(retptr, ptr, inPtr, inLen, outputSize);
      const view = this.#i32();
      const r0 = view[retptr / 4] ?? 0;
      const r1 = view[retptr / 4 + 1] ?? 0;
      const r2 = view[retptr / 4 + 2] ?? 0;
      if (r2 !== 0) throw brotliFailure(this.#takeObject(r1), "Compression failed");
      return this.#readStreamResult(r0);
    } finally {
      this.#wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }

  newDecompressStream(): number {
    return this.#wasm.decompressstream_new();
  }

  freeDecompressStream(ptr: number): void {
    if (ptr !== 0) this.#wasm.__wbg_decompressstream_free(ptr);
  }

  stepDecompress(ptr: number, input: Uint8Array, outputSize: number): StreamStepResult {
    const retptr = this.#wasm.__wbindgen_add_to_stack_pointer(-16);
    try {
      const inPtr = this.#passBytes(input);
      this.#wasm.decompressstream_decompress(retptr, ptr, inPtr, input.byteLength, outputSize);
      const view = this.#i32();
      const r0 = view[retptr / 4] ?? 0;
      const r1 = view[retptr / 4 + 1] ?? 0;
      const r2 = view[retptr / 4 + 2] ?? 0;
      if (r2 !== 0) throw brotliFailure(this.#takeObject(r1), "Decompression failed");
      return this.#readStreamResult(r0);
    } finally {
      this.#wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }
}

function brotliFailure(raw: unknown, fallback: string): Error {
  const detail = raw instanceof Error ? raw.message : typeof raw === "string" ? raw : fallback;
  const code = detail.includes("PADDING") ? "ERR__ERROR_FORMAT_PADDING_1" : "ERR_ZLIB_DECOMPRESSION_FAILED";
  return Object.assign(new Error(detail || fallback), { code, errno: -14 });
}

function brotliTruncated(): Error {
  return Object.assign(new Error("unexpected end of file"), { code: "Z_BUF_ERROR", errno: -5 });
}

function parseOperation(value: unknown, fallback: BrotliOperation): BrotliOperation {
  if (value === undefined) return fallback;
  if (value === 0 || value === 1 || value === 2 || value === 3) return value;
  throw Object.assign(new RangeError("Invalid Brotli operation"), { code: "ERR_OUT_OF_RANGE" });
}

function parseBrotliOptions(mode: "compress" | "decompress", value: unknown, api: string): BrotliParsedOptions {
  if (value === undefined || value === null) {
    return { quality: undefined, chunkSize: DEFAULT_CHUNK_SIZE, highWaterMark: DEFAULT_CHUNK_SIZE, maxOutputLength: MAX_OUTPUT_DEFAULT, flush: 0, finishFlush: 2, needsGuestFallback: false };
  }
  if (typeof value !== "object" || Array.isArray(value)) throw new TypeError("Invalid Brotli options");
  let quality: number | undefined;
  let chunkSize = DEFAULT_CHUNK_SIZE;
  let highWaterMark = DEFAULT_CHUNK_SIZE;
  let maxOutputLength = MAX_OUTPUT_DEFAULT;
  let flush: BrotliOperation = 0;
  let finishFlush: BrotliOperation = 2;
  let needsGuestFallback = false;

  for (const key of Object.keys(value)) {
    const input: unknown = Reflect.get(value, key);
    if (input === undefined) continue;
    if (key === "info") {
      if (input !== false && input !== 0 && input !== "" && input !== null) unavailableNodeApi(`${api} info`);
    } else if (key === "chunkSize") {
      chunkSize = compressionNumber(input, key, DEFAULT_CHUNK_SIZE, 64, MAX_OUTPUT_DEFAULT);
    } else if (key === "highWaterMark") {
      highWaterMark = compressionNumber(input, key, DEFAULT_CHUNK_SIZE, 0, MAX_OUTPUT_DEFAULT);
    } else if (key === "maxOutputLength") {
      maxOutputLength = compressionNumber(input, key, MAX_OUTPUT_DEFAULT, 1, MAX_OUTPUT_DEFAULT);
    } else if (key === "flush") {
      flush = parseOperation(input, 0);
      if (mode === "compress" && flush === 1) needsGuestFallback = true;
    } else if (key === "finishFlush") {
      finishFlush = parseOperation(input, 2);
      if (mode === "compress" && finishFlush === 1) needsGuestFallback = true;
    } else if (key === "params") {
      if (input === null || typeof input !== "object" || Array.isArray(input)) throw new TypeError("Invalid Brotli params");
      for (const name of Object.keys(input)) {
        const parameter: unknown = Reflect.get(input, name);
        if (!/^[0-8]$/u.test(name)) throw Object.assign(new RangeError(`${name} is not a valid Brotli parameter`), { code: "ERR_BROTLI_INVALID_PARAM" });
        if (typeof parameter !== "boolean" && (typeof parameter !== "number" || !Number.isFinite(parameter))) throw new TypeError("Invalid Brotli parameter");
        const index = Number(name);
        if (mode === "decompress" && index > 1) throw Object.assign(new Error("Initialization failed"), { code: "ERR_ZLIB_INITIALIZATION_FAILED" });
        if (mode === "compress") {
          if (index === 1 && typeof parameter === "number") {
            quality = Math.max(0, Math.min(11, Math.trunc(parameter)));
          } else if (index === 4) {
            needsGuestFallback = true;
          }
        }
      }
    } else {
      unavailableNodeApi(`${api} option ${key}`);
    }
  }
  return { quality, chunkSize, highWaterMark, maxOutputLength, flush, finishFlush, needsGuestFallback };
}

export interface FastBrotliApi {
  readonly BrotliCompress: new (options?: unknown) => FastBrotliStream;
  readonly BrotliDecompress: new (options?: unknown) => FastBrotliStream;
  createBrotliCompress(options?: unknown): FastBrotliStream;
  createBrotliDecompress(options?: unknown): FastBrotliStream;
  brotliCompressSync(input: unknown, options?: unknown): Buffer;
  brotliDecompressSync(input: unknown, options?: unknown): Buffer;
  brotliCompress(input: unknown, options?: unknown, callback?: unknown): void;
  brotliDecompress(input: unknown, options?: unknown, callback?: unknown): void;
}

/**
 * Fast-path in-process `node:zlib` Brotli implementation backed by `brotli-wasm` (`Apache-2.0`).
 * Lazily instantiates the pre-compiled Wasm module on the first Brotli operation so processes
 * that never touch Brotli pay zero instantiation cost.
 */
export function createFastBrotli(
  module: WebAssembly.Module,
  context: AsyncContext,
  scheduler: Scheduler,
  retain: () => () => void,
  guestFallback?: ReturnType<typeof createNodeBrotli>,
): FastBrotliApi {
  let runtimeCache: BrotliWasmRuntime | undefined;
  const runtime = (): BrotliWasmRuntime => (runtimeCache ??= new BrotliWasmRuntime(module));

  function brotliCompressSync(input: unknown, options?: unknown): Buffer {
    const bytes = compressionBytes(input);
    const parsed = parseBrotliOptions("compress", options, "zlib.brotliCompressSync");
    const output = runtime().compress(bytes, parsed.quality);
    if (output.byteLength > parsed.maxOutputLength) throw compressionLimit(parsed.maxOutputLength);
    return Buffer.from(output);
  }

  function brotliDecompressSync(input: unknown, options?: unknown): Buffer {
    const bytes = compressionBytes(input);
    const parsed = parseBrotliOptions("decompress", options, "zlib.brotliDecompressSync");
    const rt = runtime();
    const handle = rt.newDecompressStream();
    const stepSize = Math.min(parsed.chunkSize, 65_536);
    const chunks: Uint8Array[] = [];
    let total = 0;
    let offset = 0;
    try {
      for (;;) {
        const slice = bytes.subarray(offset);
        const step = rt.stepDecompress(handle, slice, stepSize);
        if (step.bytes.byteLength !== 0) {
          total += step.bytes.byteLength;
          if (total > parsed.maxOutputLength) throw compressionLimit(parsed.maxOutputLength);
          chunks.push(step.bytes);
        }
        offset += step.consumed;
        if (step.code === RESULT_SUCCESS) break;
        if (step.code === NEEDS_MORE_OUTPUT) continue;
        if (step.code === NEEDS_MORE_INPUT) {
          if (offset < bytes.byteLength && step.consumed > 0) continue;
          if (parsed.finishFlush === 1) break;
          throw brotliTruncated();
        }
        throw brotliFailure(undefined, "Decompression failed");
      }
    } finally {
      rt.freeDecompressStream(handle);
    }
    return chunks.length === 1 && chunks[0] !== undefined
      ? Buffer.from(chunks[0])
      : Buffer.concat(chunks, total);
  }

  function runAsync(mode: "compress" | "decompress", input: unknown, options?: unknown, callback?: unknown): void {
    if (typeof options === "function") { callback = options; options = undefined; }
    if (typeof callback !== "function") {
      throw Object.assign(new TypeError("Compression callback must be a function"), { code: "ERR_INVALID_ARG_TYPE" });
    }
    const bytes = compressionBytes(input);
    const parsed = parseBrotliOptions(mode, options, mode === "compress" ? "zlib.brotliCompress" : "zlib.brotliDecompress");
    const done = callback;
    const run = context.capture();
    const release = retain();
    scheduler.enqueue(() => {
      try {
        let result: Buffer;
        try {
          result = mode === "compress" ? brotliCompressSync(bytes, options) : brotliDecompressSync(bytes, options);
        } catch (error) {
          const failure = error instanceof Error ? error : new Error(String(error));
          run(() => { Reflect.apply(done, undefined, [failure]); });
          return;
        }
        if (result.byteLength > parsed.maxOutputLength) {
          run(() => { Reflect.apply(done, undefined, [compressionLimit(parsed.maxOutputLength)]); });
          return;
        }
        run(() => { Reflect.apply(done, undefined, [null, result]); });
      } finally {
        release();
      }
    });
  }

  class WasmBrotliStream extends Duplex implements FastBrotliStream {
    readonly #mode: "compress" | "decompress";
    readonly #options: BrotliParsedOptions;
    readonly #run = context.capture();
    #handle = 0;
    #writtenBytes = 0;
    #emittedBytes = 0;
    #finished = false;
    #closed = false;

    constructor(mode: "compress" | "decompress", options?: unknown) {
      const parsed = parseBrotliOptions(mode, options, mode === "compress" ? "zlib.BrotliCompress" : "zlib.BrotliDecompress");
      super({
        highWaterMark: parsed.highWaterMark,
        autoDestroy: true,
        read: () => {},
        write: (value, _encoding, done) => { this.#writeChunk(value, done); },
        final: done => { this.#finishStream(done); },
        destroy: (error, done) => {
          this.#releaseHandle();
          this.#run(() => { done(error); });
        },
      });
      this.#mode = mode;
      this.#options = parsed;
    }

    get bytesWritten(): number { return this.#writtenBytes; }

    #ensureHandle(): number {
      if (this.#closed) throw Object.assign(new Error("Brotli stream closed"), { code: "ERR_STREAM_DESTROYED" });
      if (this.#handle === 0) {
        const rt = runtime();
        this.#handle = this.#mode === "compress" ? rt.newCompressStream(this.#options.quality) : rt.newDecompressStream();
      }
      return this.#handle;
    }

    #releaseHandle(): void {
      if (this.#closed) return;
      this.#closed = true;
      const handle = this.#handle;
      this.#handle = 0;
      if (handle !== 0 && runtimeCache !== undefined) {
        if (this.#mode === "compress") runtimeCache.freeCompressStream(handle);
        else runtimeCache.freeDecompressStream(handle);
      }
    }

    #emitBytes(bytes: Uint8Array): void {
      if (bytes.byteLength === 0) return;
      this.#emittedBytes += bytes.byteLength;
      if (this.#emittedBytes > this.#options.maxOutputLength) throw compressionLimit(this.#options.maxOutputLength);
      this.push(Buffer.from(bytes));
    }

    #writeChunk(value: unknown, done: Completion): void {
      try {
        const bytes = compressionBytes(value);
        this.#writtenBytes += bytes.byteLength;
        const handle = this.#ensureHandle();
        const rt = runtime();
        const stepSize = Math.min(this.#options.chunkSize, 65_536);
        if (this.#mode === "compress") {
          let offset = 0;
          while (!this.#finished) {
            const step = rt.stepCompress(handle, bytes.subarray(offset), stepSize);
            this.#emitBytes(step.bytes);
            offset += step.consumed;
            if (step.code === RESULT_SUCCESS) { this.#finished = true; break; }
            if (step.code === NEEDS_MORE_OUTPUT) continue;
            if (offset >= bytes.byteLength || step.consumed === 0) break;
          }
        } else {
          let offset = 0;
          while (!this.#finished) {
            const slice = bytes.subarray(offset);
            const step = rt.stepDecompress(handle, slice, stepSize);
            this.#emitBytes(step.bytes);
            offset += step.consumed;
            if (step.code === RESULT_SUCCESS) { this.#finished = true; break; }
            if (step.code === NEEDS_MORE_OUTPUT) continue;
            if (offset >= bytes.byteLength || step.consumed === 0) break;
          }
        }
        done();
      } catch (error) {
        this.#releaseHandle();
        done(error instanceof Error ? error : new Error(String(error)));
      }
    }

    #finishStream(done: Completion): void {
      try {
        const handle = this.#ensureHandle();
        const rt = runtime();
        const stepSize = Math.min(this.#options.chunkSize, 65_536);
        if (this.#mode === "compress") {
          for (;;) {
            const step = rt.stepCompress(handle, undefined, stepSize);
            this.#emitBytes(step.bytes);
            if (step.code === RESULT_SUCCESS) { this.#finished = true; break; }
            if (step.code !== NEEDS_MORE_OUTPUT) break;
          }
        } else {
          while (!this.#finished) {
            const step = rt.stepDecompress(handle, new Uint8Array(0), stepSize);
            this.#emitBytes(step.bytes);
            if (step.code === RESULT_SUCCESS) { this.#finished = true; break; }
            if (step.code === NEEDS_MORE_OUTPUT) continue;
            if (this.#options.finishFlush !== 1) throw brotliTruncated();
            break;
          }
        }
        this.#releaseHandle();
        this.push(null);
        done();
      } catch (error) {
        this.#releaseHandle();
        done(error instanceof Error ? error : new Error(String(error)));
      }
    }

    flush(kind?: unknown, callback?: Completion): void {
      if (typeof kind === "function") {
        const fn = kind;
        callback = error => { Reflect.apply(fn, undefined, error === undefined ? [] : [error]); };
        kind = undefined;
      }
      parseOperation(kind, 1);
      if (callback !== undefined) scheduler.enqueue(() => this.#run(() => { callback(); }));
    }

    reset(): never { return unavailableNodeApi("zlib.Brotli.reset"); }
    params(): never { return unavailableNodeApi("zlib.Brotli.params"); }

    close(callback?: () => void): void {
      if (callback !== undefined) {
        if (this.closed) scheduler.enqueue(() => this.#run(callback));
        else this.once("close", callback);
      }
      this.destroy();
    }
  }

  class BrotliCompress extends WasmBrotliStream {
    constructor(options?: unknown) { super("compress", options); }
  }
  class BrotliDecompress extends WasmBrotliStream {
    constructor(options?: unknown) { super("decompress", options); }
  }

  const createBrotliCompress = (options?: unknown): FastBrotliStream => {
    const parsed = parseBrotliOptions("compress", options, "zlib.createBrotliCompress");
    if (parsed.needsGuestFallback && guestFallback !== undefined) {
      return guestFallback.createBrotliCompress(options);
    }
    return new BrotliCompress(options);
  };
  const createBrotliDecompress = (options?: unknown): FastBrotliStream => new BrotliDecompress(options);

  return {
    BrotliCompress,
    BrotliDecompress,
    createBrotliCompress,
    createBrotliDecompress,
    brotliCompressSync,
    brotliDecompressSync,
    brotliCompress: (input: unknown, options?: unknown, callback?: unknown) => { runAsync("compress", input, options, callback); },
    brotliDecompress: (input: unknown, options?: unknown, callback?: unknown) => { runAsync("decompress", input, options, callback); },
  };
}
