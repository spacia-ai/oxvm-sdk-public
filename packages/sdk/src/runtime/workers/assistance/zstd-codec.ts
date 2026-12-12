/**
 * Fast-path in-process `node:zlib` Zstandard implementation backed by `@tootallnate/zstd-wasm`
 * (upstream zstd 1.5.7 compiled to a zero-import WebAssembly module).
 * Lazily instantiates the pre-compiled Wasm module on the first Zstd call so processes that
 * never touch Zstd pay zero instantiation cost.
 */
import { Buffer } from "buffer";
import { Duplex } from "readable-stream";
import type { AsyncContext } from "./async-context.ts";
import { unavailableNodeApi } from "./node-capability.ts";
import type { ProcessScheduler } from "./process-scheduler.ts";
import { compressionBytes, compressionLimit, compressionNumber } from "./zlib-codec.ts";

const ZSTD_E_CONTINUE = 0;
const ZSTD_E_FLUSH = 1;
const ZSTD_E_END = 2;
const ZSTD_C_COMPRESSION_LEVEL = 100;
const ZSTD_CLEVEL_DEFAULT = 3;
const DEFAULT_CHUNK_SIZE = 16_384;
const MAX_OUTPUT_DEFAULT = 0x7fff_ffff;
const BUF_STRUCT_SIZE = 24;

type Completion = (error?: Error | null) => void;
type Scheduler = Pick<ProcessScheduler, "enqueue">;
type ZstdEndOp = 0 | 1 | 2;

export interface FastZstdStream extends Duplex {
  readonly bytesWritten: number;
  flush(kind?: unknown, callback?: Completion): void;
  reset(): never;
  params(): never;
  close(callback?: () => void): void;
}

export interface FastZstdApi {
  readonly ZstdCompress: new (options?: unknown) => FastZstdStream;
  readonly ZstdDecompress: new (options?: unknown) => FastZstdStream;
  createZstdCompress(options?: unknown): FastZstdStream;
  createZstdDecompress(options?: unknown): FastZstdStream;
  zstdCompressSync(input: unknown, options?: unknown): Buffer;
  zstdDecompressSync(input: unknown, options?: unknown): Buffer;
  zstdCompress(input: unknown, options?: unknown, callback?: unknown): void;
  zstdDecompress(input: unknown, options?: unknown, callback?: unknown): void;
}

interface ZstdParsedOptions {
  readonly level: number;
  readonly chunkSize: number;
  readonly highWaterMark: number;
  readonly maxOutputLength: number;
  readonly flush: ZstdEndOp;
  readonly finishFlush: ZstdEndOp;
}

interface ZstdWasmExports {
  readonly memory: WebAssembly.Memory;
  readonly zstd_malloc: (size: number) => number;
  readonly zstd_free: (ptr: number) => void;
  readonly cctx_new: () => number;
  readonly cctx_free: (ptr: number) => void;
  readonly cctx_set_level: (cctx: number, level: number) => number;
  readonly compress_stream: (cctx: number, bufPtr: number, endOp: number) => number;
  readonly cstream_in_size: () => number;
  readonly cstream_out_size: () => number;
  readonly dctx_new: () => number;
  readonly dctx_free: (ptr: number) => void;
  readonly decompress_stream: (dctx: number, bufPtr: number) => number;
  readonly dstream_in_size: () => number;
  readonly dstream_out_size: () => number;
  readonly is_error: (code: number) => number;
  readonly get_error_name: (code: number) => number;
}

function wasmNum(exports: WebAssembly.Exports, name: string): (...args: readonly number[]) => number {
  const fn = exports[name];
  if (typeof fn !== "function") throw new TypeError(`Missing zstd-wasm export: ${name}`);
  return (...args) => {
    const out: unknown = Reflect.apply(fn, undefined, args);
    if (typeof out !== "number") throw new TypeError(`Invalid zstd-wasm numeric return from ${name}`);
    return out;
  };
}

function wasmVoid(exports: WebAssembly.Exports, name: string): (...args: readonly number[]) => void {
  const fn = exports[name];
  if (typeof fn !== "function") throw new TypeError(`Missing zstd-wasm export: ${name}`);
  return (...args) => { Reflect.apply(fn, undefined, args); };
}

function bindZstdExports(exports: WebAssembly.Exports): ZstdWasmExports {
  const memory = exports["memory"];
  if (!(memory instanceof WebAssembly.Memory)) throw new TypeError("Missing zstd-wasm memory export");
  return {
    memory,
    zstd_malloc: wasmNum(exports, "zstd_malloc"),
    zstd_free: wasmVoid(exports, "zstd_free"),
    cctx_new: wasmNum(exports, "cctx_new"),
    cctx_free: wasmVoid(exports, "cctx_free"),
    cctx_set_level: wasmNum(exports, "cctx_set_level"),
    compress_stream: wasmNum(exports, "compress_stream"),
    cstream_in_size: wasmNum(exports, "cstream_in_size"),
    cstream_out_size: wasmNum(exports, "cstream_out_size"),
    dctx_new: wasmNum(exports, "dctx_new"),
    dctx_free: wasmVoid(exports, "dctx_free"),
    decompress_stream: wasmNum(exports, "decompress_stream"),
    dstream_in_size: wasmNum(exports, "dstream_in_size"),
    dstream_out_size: wasmNum(exports, "dstream_out_size"),
    is_error: wasmNum(exports, "is_error"),
    get_error_name: wasmNum(exports, "get_error_name"),
  };
}

const ZSTD_ERROR_TABLE: Readonly<Record<number, readonly [code: string, message: string]>> = Object.freeze({
  1: ["ZSTD_error_GENERIC", "Error (generic)"],
  10: ["ZSTD_error_prefix_unknown", "Unknown frame descriptor"],
  12: ["ZSTD_error_version_unsupported", "Version not supported"],
  14: ["ZSTD_error_frameParameter_unsupported", "Unsupported frame parameter"],
  16: ["ZSTD_error_frameParameter_windowTooLarge", "Frame requires too much memory for decoding"],
  20: ["ZSTD_error_corruption_detected", "Data corruption detected"],
  22: ["ZSTD_error_checksum_wrong", "Restored data doesn't match checksum"],
  24: ["ZSTD_error_literals_headerWrong", "Header of Literals' block doesn't respect format specification"],
  30: ["ZSTD_error_dictionary_corrupted", "Dictionary is corrupted"],
  32: ["ZSTD_error_dictionary_wrong", "Dictionary mismatch"],
  34: ["ZSTD_error_dictionaryCreation_failed", "Cannot create Dictionary from provided samples"],
  40: ["ZSTD_error_parameter_unsupported", "Unsupported parameter"],
  41: ["ZSTD_error_parameter_combination_unsupported", "Unsupported combination of parameters"],
  42: ["ZSTD_error_parameter_outOfBound", "Parameter is out of bound"],
  44: ["ZSTD_error_tableLog_tooLarge", "tableLog requires too much memory"],
  46: ["ZSTD_error_maxSymbolValue_tooLarge", "Unsupported max Symbol Value"],
  48: ["ZSTD_error_maxSymbolValue_tooSmall", "Specified maxSymbolValue is too small"],
  50: ["ZSTD_error_stabilityCondition_notRespected", "Pledged source size is not respected"],
  60: ["ZSTD_error_stage_wrong", "Operation not authorized at current processing stage"],
  62: ["ZSTD_error_init_missing", "Context should be init first"],
  64: ["ZSTD_error_memory_allocation", "Allocation error : not enough memory"],
  66: ["ZSTD_error_workSpace_tooSmall", "workSpace buffer is not large enough"],
  70: ["ZSTD_error_dstSize_tooSmall", "Destination buffer is too small"],
  72: ["ZSTD_error_srcSize_wrong", "Src size is incorrect"],
  74: ["ZSTD_error_dstBuffer_null", "Operation on NULL destination buffer"],
  80: ["ZSTD_error_noForwardProgress_destFull", "Operation made no progress over multiple calls, due to output buffer being full"],
  82: ["ZSTD_error_noForwardProgress_inputEmpty", "Operation made no progress over multiple calls, due to input being empty"],
});

function zstdErrorFromReturn(ret: number, fallbackMessage?: string): Error {
  const errNum = (-ret) >>> 0;
  const entry = ZSTD_ERROR_TABLE[errNum];
  if (entry !== undefined) return Object.assign(new Error(entry[1]), { code: entry[0] });
  const msg = fallbackMessage !== undefined && fallbackMessage !== "Error strings stripped" ? fallbackMessage : "Error (generic)";
  return Object.assign(new Error(msg), { code: "ZSTD_error_GENERIC" });
}

interface StreamContext {
  readonly kind: "compress" | "decompress";
  readonly ctxPtr: number;
  readonly inPtr: number;
  readonly inCap: number;
  readonly outPtr: number;
  readonly outCap: number;
  readonly bufPtr: number;
  lastDecompressRet: number;
  sawInput: boolean;
}

class ZstdWasmRuntime {
  readonly #wasm: ZstdWasmExports;
  readonly #decoder = new TextDecoder("utf-8");

  constructor(module: WebAssembly.Module) {
    const instance = new WebAssembly.Instance(module, {});
    this.#wasm = bindZstdExports(instance.exports);
  }

  #heap(): Uint8Array { return new Uint8Array(this.#wasm.memory.buffer); }

  #readCString(ptr: number): string {
    const bytes = new Uint8Array(this.#wasm.memory.buffer, ptr);
    let end = 0;
    while (end < bytes.length && bytes[end] !== 0) end += 1;
    return this.#decoder.decode(bytes.subarray(0, end));
  }

  #checkError(ret: number): void {
    if (this.#wasm.is_error(ret) !== 0) {
      throw zstdErrorFromReturn(ret, this.#readCString(this.#wasm.get_error_name(ret)));
    }
  }

  open(kind: "compress" | "decompress", level: number): StreamContext {
    const ctxPtr = kind === "compress" ? this.#wasm.cctx_new() : this.#wasm.dctx_new();
    if (ctxPtr === 0) throw zstdErrorFromReturn(-64);
    if (kind === "compress") {
      const ret = this.#wasm.cctx_set_level(ctxPtr, level);
      if (this.#wasm.is_error(ret) !== 0) {
        const msg = this.#readCString(this.#wasm.get_error_name(ret));
        this.#wasm.cctx_free(ctxPtr);
        throw zstdErrorFromReturn(ret, msg);
      }
    }
    const inCap = kind === "compress" ? this.#wasm.cstream_in_size() : this.#wasm.dstream_in_size();
    const outCap = kind === "compress" ? this.#wasm.cstream_out_size() : this.#wasm.dstream_out_size();
    const inPtr = this.#wasm.zstd_malloc(inCap);
    const outPtr = this.#wasm.zstd_malloc(outCap);
    const bufPtr = this.#wasm.zstd_malloc(BUF_STRUCT_SIZE);
    if (inPtr === 0 || outPtr === 0 || bufPtr === 0) {
      if (inPtr !== 0) this.#wasm.zstd_free(inPtr);
      if (outPtr !== 0) this.#wasm.zstd_free(outPtr);
      if (bufPtr !== 0) this.#wasm.zstd_free(bufPtr);
      if (kind === "compress") this.#wasm.cctx_free(ctxPtr);
      else this.#wasm.dctx_free(ctxPtr);
      throw zstdErrorFromReturn(-64);
    }
    return { kind, ctxPtr, inPtr, inCap, outPtr, outCap, bufPtr, lastDecompressRet: 0, sawInput: false };
  }

  close(ctx: StreamContext): void {
    if (ctx.kind === "compress") this.#wasm.cctx_free(ctx.ctxPtr);
    else this.#wasm.dctx_free(ctx.ctxPtr);
    this.#wasm.zstd_free(ctx.inPtr);
    this.#wasm.zstd_free(ctx.outPtr);
    this.#wasm.zstd_free(ctx.bufPtr);
  }

  #driveCompress(ctx: StreamContext, size: number, endOp: ZstdEndOp, emit: (chunk: Uint8Array) => void): void {
    let srcPos = 0;
    for (;;) {
      let view = new DataView(this.#wasm.memory.buffer, ctx.bufPtr, BUF_STRUCT_SIZE);
      view.setUint32(0, ctx.inPtr, true);
      view.setUint32(4, size, true);
      view.setUint32(8, srcPos, true);
      view.setUint32(12, ctx.outPtr, true);
      view.setUint32(16, ctx.outCap, true);
      view.setUint32(20, 0, true);
      const ret = this.#wasm.compress_stream(ctx.ctxPtr, ctx.bufPtr, endOp);
      this.#checkError(ret);
      view = new DataView(this.#wasm.memory.buffer, ctx.bufPtr, BUF_STRUCT_SIZE);
      const dstPos = view.getUint32(20, true);
      if (dstPos > 0) emit(this.#heap().slice(ctx.outPtr, ctx.outPtr + dstPos));
      srcPos = view.getUint32(8, true);
      if (endOp === ZSTD_E_CONTINUE) {
        if (srcPos >= size) break;
      } else if (ret === 0) {
        break;
      }
    }
  }

  compressChunk(ctx: StreamContext, input: Uint8Array, endOp: ZstdEndOp, emit: (chunk: Uint8Array) => void): void {
    if (input.byteLength === 0) {
      if (endOp !== ZSTD_E_CONTINUE) this.#driveCompress(ctx, 0, endOp, emit);
      return;
    }
    let offset = 0;
    while (offset < input.byteLength) {
      const sliceLen = Math.min(input.byteLength - offset, ctx.inCap);
      const isLast = offset + sliceLen >= input.byteLength;
      this.#heap().set(input.subarray(offset, offset + sliceLen), ctx.inPtr);
      offset += sliceLen;
      this.#driveCompress(ctx, sliceLen, isLast ? endOp : ZSTD_E_CONTINUE, emit);
    }
  }

  decompressChunk(ctx: StreamContext, input: Uint8Array, emit: (chunk: Uint8Array) => void): void {
    if (input.byteLength === 0) return;
    ctx.sawInput = true;
    let offset = 0;
    while (offset < input.byteLength) {
      const sliceLen = Math.min(input.byteLength - offset, ctx.inCap);
      this.#heap().set(input.subarray(offset, offset + sliceLen), ctx.inPtr);
      offset += sliceLen;
      let srcPos = 0;
      while (srcPos < sliceLen) {
        let view = new DataView(this.#wasm.memory.buffer, ctx.bufPtr, BUF_STRUCT_SIZE);
        view.setUint32(0, ctx.inPtr, true);
        view.setUint32(4, sliceLen, true);
        view.setUint32(8, srcPos, true);
        view.setUint32(12, ctx.outPtr, true);
        view.setUint32(16, ctx.outCap, true);
        view.setUint32(20, 0, true);
        const ret = this.#wasm.decompress_stream(ctx.ctxPtr, ctx.bufPtr);
        this.#checkError(ret);
        ctx.lastDecompressRet = ret;
        view = new DataView(this.#wasm.memory.buffer, ctx.bufPtr, BUF_STRUCT_SIZE);
        const dstPos = view.getUint32(20, true);
        if (dstPos > 0) emit(this.#heap().slice(ctx.outPtr, ctx.outPtr + dstPos));
        const nextSrcPos = view.getUint32(8, true);
        if (nextSrcPos === srcPos && dstPos === 0) break;
        srcPos = nextSrcPos;
      }
    }
  }
}

function parseEndOp(value: unknown, fallback: ZstdEndOp): ZstdEndOp {
  const parsed = compressionNumber(value, "flush", fallback, 0, 2);
  if (parsed === 0 || parsed === 1 || parsed === 2) return parsed;
  throw Object.assign(new RangeError("Invalid Zstd flush flag"), { code: "ERR_OUT_OF_RANGE" });
}

function parseZstdOptions(mode: "compress" | "decompress", options: unknown, apiName: string): ZstdParsedOptions {
  if (options === undefined) {
    return {
      level: ZSTD_CLEVEL_DEFAULT,
      chunkSize: DEFAULT_CHUNK_SIZE,
      highWaterMark: DEFAULT_CHUNK_SIZE,
      maxOutputLength: MAX_OUTPUT_DEFAULT,
      flush: ZSTD_E_CONTINUE,
      finishFlush: ZSTD_E_END,
    };
  }
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw Object.assign(new TypeError("The \"options\" argument must be an instance of Object"), { code: "ERR_INVALID_ARG_TYPE" });
  }
  if (Reflect.get(options, "info") === true) unavailableNodeApi(`${apiName} info option`);
  if (Reflect.get(options, "dictionary") !== undefined) unavailableNodeApi(`${apiName} dictionary option`);
  const chunkSize = compressionNumber(Reflect.get(options, "chunkSize"), "chunkSize", DEFAULT_CHUNK_SIZE, 64, 0x7fff_ffff);
  const highWaterMark = compressionNumber(Reflect.get(options, "highWaterMark"), "highWaterMark", chunkSize, 1, 0x7fff_ffff);
  const maxOutputLength = compressionNumber(Reflect.get(options, "maxOutputLength"), "maxOutputLength", MAX_OUTPUT_DEFAULT, 1, MAX_OUTPUT_DEFAULT);
  const flush = parseEndOp(Reflect.get(options, "flush"), ZSTD_E_CONTINUE);
  const finishFlush = parseEndOp(Reflect.get(options, "finishFlush"), ZSTD_E_END);

  let level = ZSTD_CLEVEL_DEFAULT;
  const paramsRaw: unknown = Reflect.get(options, "params");
  if (paramsRaw !== undefined) {
    if (typeof paramsRaw !== "object" || paramsRaw === null || Array.isArray(paramsRaw)) {
      throw Object.assign(new TypeError("The \"options.params\" property must be an instance of Object"), { code: "ERR_INVALID_ARG_TYPE" });
    }
    for (const key of Object.keys(paramsRaw)) {
      const value: unknown = Reflect.get(paramsRaw, key);
      if (value === undefined) continue;
      const numericKey = Number(key);
      if (mode === "compress" && numericKey === ZSTD_C_COMPRESSION_LEVEL) {
        level = compressionNumber(value, "params.ZSTD_c_compressionLevel", ZSTD_CLEVEL_DEFAULT, -131_072, 22);
      } else {
        unavailableNodeApi(`${apiName} params[${key}]`);
      }
    }
  }
  return { level, chunkSize, highWaterMark, maxOutputLength, flush, finishFlush };
}

/** Creates the fast-path `node:zlib` Zstandard API over a pre-compiled Wasm module. */
export function createFastZstd(
  module: WebAssembly.Module,
  context: AsyncContext,
  scheduler: Scheduler,
  retain: () => () => void,
): FastZstdApi {
  let runtimeCache: ZstdWasmRuntime | undefined;
  const runtime = (): ZstdWasmRuntime => (runtimeCache ??= new ZstdWasmRuntime(module));

  function zstdCompressSync(input: unknown, options?: unknown): Buffer {
    const bytes = compressionBytes(input);
    const parsed = parseZstdOptions("compress", options, "zlib.zstdCompressSync");
    const rt = runtime();
    const ctx = rt.open("compress", parsed.level);
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      rt.compressChunk(ctx, bytes, parsed.finishFlush, chunk => {
        total += chunk.byteLength;
        if (total > parsed.maxOutputLength) throw compressionLimit(parsed.maxOutputLength);
        chunks.push(chunk);
      });
    } finally {
      rt.close(ctx);
    }
    return chunks.length === 1 && chunks[0] !== undefined ? Buffer.from(chunks[0]) : Buffer.concat(chunks, total);
  }

  function zstdDecompressSync(input: unknown, options?: unknown): Buffer {
    const bytes = compressionBytes(input);
    const parsed = parseZstdOptions("decompress", options, "zlib.zstdDecompressSync");
    if (bytes.byteLength === 0) return Buffer.alloc(0);
    const rt = runtime();
    const ctx = rt.open("decompress", ZSTD_CLEVEL_DEFAULT);
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      rt.decompressChunk(ctx, bytes, chunk => {
        total += chunk.byteLength;
        if (total > parsed.maxOutputLength) throw compressionLimit(parsed.maxOutputLength);
        chunks.push(chunk);
      });
    } finally {
      rt.close(ctx);
    }
    return chunks.length === 1 && chunks[0] !== undefined ? Buffer.from(chunks[0]) : Buffer.concat(chunks, total);
  }

  function runAsync(mode: "compress" | "decompress", input: unknown, options?: unknown, callback?: unknown): void {
    if (typeof options === "function") { callback = options; options = undefined; }
    if (typeof callback !== "function") {
      throw Object.assign(new TypeError("Compression callback must be a function"), { code: "ERR_INVALID_ARG_TYPE" });
    }
    const bytes = compressionBytes(input);
    parseZstdOptions(mode, options, mode === "compress" ? "zlib.zstdCompress" : "zlib.zstdDecompress");
    const done = callback;
    const run = context.capture();
    const release = retain();
    scheduler.enqueue(() => {
      try {
        let result: Buffer;
        try {
          result = mode === "compress" ? zstdCompressSync(bytes, options) : zstdDecompressSync(bytes, options);
        } catch (error) {
          const failure = error instanceof Error ? error : new Error(String(error));
          run(() => { Reflect.apply(done, undefined, [failure]); });
          return;
        }
        run(() => { Reflect.apply(done, undefined, [null, result]); });
      } finally {
        release();
      }
    });
  }

  class WasmZstdStream extends Duplex implements FastZstdStream {
    readonly #mode: "compress" | "decompress";
    readonly #options: ZstdParsedOptions;
    readonly #run = context.capture();
    #ctx: StreamContext | undefined;
    #writtenBytes = 0;
    #emittedBytes = 0;
    #closed = false;

    constructor(mode: "compress" | "decompress", options?: unknown) {
      const parsed = parseZstdOptions(mode, options, mode === "compress" ? "zlib.ZstdCompress" : "zlib.ZstdDecompress");
      super({
        highWaterMark: parsed.highWaterMark,
        autoDestroy: true,
        read: () => {},
        write: (value, _encoding, done) => { this.#writeChunk(value, done); },
        final: done => { this.#finishStream(done); },
        destroy: (error, done) => {
          this.#release();
          this.#run(() => { done(error); });
        },
      });
      this.#mode = mode;
      this.#options = parsed;
    }

    get bytesWritten(): number { return this.#writtenBytes; }

    #ensureCtx(): StreamContext {
      if (this.#closed) throw Object.assign(new Error("Zstd stream closed"), { code: "ERR_STREAM_DESTROYED" });
      return this.#ctx ??= runtime().open(this.#mode, this.#options.level);
    }

    #release(): void {
      if (this.#closed) return;
      this.#closed = true;
      const ctx = this.#ctx;
      this.#ctx = undefined;
      if (ctx !== undefined && runtimeCache !== undefined) runtimeCache.close(ctx);
    }

    #emit(chunk: Uint8Array): void {
      if (chunk.byteLength === 0) return;
      this.#emittedBytes += chunk.byteLength;
      if (this.#emittedBytes > this.#options.maxOutputLength) throw compressionLimit(this.#options.maxOutputLength);
      this.push(Buffer.from(chunk));
    }

    #writeChunk(value: unknown, done: Completion): void {
      try {
        const bytes = compressionBytes(value);
        this.#writtenBytes += bytes.byteLength;
        const ctx = this.#ensureCtx();
        const rt = runtime();
        if (this.#mode === "compress") {
          rt.compressChunk(ctx, bytes, this.#options.flush, chunk => { this.#emit(chunk); });
        } else {
          rt.decompressChunk(ctx, bytes, chunk => { this.#emit(chunk); });
        }
        done();
      } catch (error) {
        this.#release();
        done(error instanceof Error ? error : new Error(String(error)));
      }
    }

    #finishStream(done: Completion): void {
      try {
        if (this.#mode === "compress") {
          const ctx = this.#ensureCtx();
          runtime().compressChunk(ctx, new Uint8Array(0), this.#options.finishFlush, chunk => { this.#emit(chunk); });
        }
        this.#release();
        this.push(null);
        done();
      } catch (error) {
        this.#release();
        done(error instanceof Error ? error : new Error(String(error)));
      }
    }

    flush(kind?: unknown, callback?: Completion): void {
      if (typeof kind === "function") {
        const fn = kind;
        callback = error => { Reflect.apply(fn, undefined, error === undefined ? [] : [error]); };
        kind = undefined;
      }
      const endOp = parseEndOp(kind, ZSTD_E_FLUSH);
      try {
        if (this.#mode === "compress" && !this.#closed) {
          const ctx = this.#ensureCtx();
          runtime().compressChunk(ctx, new Uint8Array(0), endOp, chunk => { this.#emit(chunk); });
        }
      } catch (error) {
        this.#release();
        this.destroy(error instanceof Error ? error : new Error(String(error)));
        if (callback !== undefined) {
          const cb = callback;
          const failure = error instanceof Error ? error : new Error(String(error));
          scheduler.enqueue(() => this.#run(() => { cb(failure); }));
        }
        return;
      }
      if (callback !== undefined) {
        const cb = callback;
        scheduler.enqueue(() => this.#run(() => { cb(); }));
      }
    }

    reset(): never { return unavailableNodeApi("zlib.Zstd.reset"); }
    params(): never { return unavailableNodeApi("zlib.Zstd.params"); }

    close(callback?: () => void): void {
      if (callback !== undefined) {
        if (this.closed) scheduler.enqueue(() => this.#run(callback));
        else this.once("close", callback);
      }
      this.destroy();
    }
  }

  class ZstdCompress extends WasmZstdStream {
    constructor(options?: unknown) { super("compress", options); }
  }
  class ZstdDecompress extends WasmZstdStream {
    constructor(options?: unknown) { super("decompress", options); }
  }

  return {
    ZstdCompress,
    ZstdDecompress,
    createZstdCompress: (options?: unknown) => new ZstdCompress(options),
    createZstdDecompress: (options?: unknown) => new ZstdDecompress(options),
    zstdCompressSync,
    zstdDecompressSync,
    zstdCompress: (input: unknown, options?: unknown, callback?: unknown) => { runAsync("compress", input, options, callback); },
    zstdDecompress: (input: unknown, options?: unknown, callback?: unknown) => { runAsync("decompress", input, options, callback); },
  };
}
