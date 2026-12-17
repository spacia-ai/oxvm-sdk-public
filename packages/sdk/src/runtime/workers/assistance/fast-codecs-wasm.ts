import { FAST_CODECS } from "../../fast-codecs-identity.ts";

export type FastDigestName = "sha1" | "sha224" | "sha256" | "sha384" | "sha512" | "sha512-224" | "sha512-256";

export interface FastZlibStepResult {
  readonly status: number;
  readonly consumed: number;
  readonly produced: number;
  readonly output: Uint8Array;
  readonly message: string;
}

export interface FastZlibStream {
  readonly maxInputChunk: number;
  step(input: Uint8Array, flush: number, maxOutputBytes: number): FastZlibStepResult;
  setDictionary(dictionary: Uint8Array): { readonly status: number; readonly message: string };
  reset(): { readonly status: number; readonly message: string };
  close(): void;
}

export interface FastZlibEngine {
  create(encode: boolean, level: number, windowBits: number, memLevel: number, strategy: number): FastZlibStream;
}

export interface FastHashHandle {
  update(bytes: Uint8Array): void;
  digest(): Uint8Array;
  clone(): FastHashHandle;
  dispose(): void;
}

export interface FastHmacHandle {
  update(bytes: Uint8Array): void;
  digest(): Uint8Array;
  dispose(): void;
}

export interface FastCryptoEngine {
  createHash(name: FastDigestName): FastHashHandle;
  hash(name: FastDigestName, bytes: Uint8Array): Uint8Array;
  createHmac(name: FastDigestName, key: Uint8Array): FastHmacHandle;
  pbkdf2(name: FastDigestName, password: Uint8Array, salt: Uint8Array, iterations: number, keylen: number): Uint8Array;
}

export interface FastCodecsEngine {
  readonly zlib: FastZlibEngine;
  readonly crypto: FastCryptoEngine;
}

const DIGEST_IDS: Readonly<Record<FastDigestName, number>> = Object.freeze({
  sha1: 1,
  sha224: 2,
  sha256: 3,
  sha384: 4,
  sha512: 5,
  "sha512-224": 6,
  "sha512-256": 7,
});

const DIGEST_LENGTHS: Readonly<Record<FastDigestName, number>> = Object.freeze({
  sha1: 20,
  sha224: 28,
  sha256: 32,
  sha384: 48,
  sha512: 64,
  "sha512-224": 28,
  "sha512-256": 32,
});

export function isFastDigestName(name: string): name is FastDigestName {
  return Object.hasOwn(DIGEST_IDS, name);
}

const SCRATCH_IN_BYTES = 262_144;
const SCRATCH_OUT_BYTES = 262_144;
const MAX_DIGEST_BYTES = 64;
const textDecoder = new TextDecoder("utf-8", { fatal: false });

type WasmFn = (...args: number[]) => number;

interface FastCodecsExports {
  readonly memory: WebAssembly.Memory;
  readonly fc_abi_version: WasmFn;
  readonly fc_alloc: WasmFn;
  readonly fc_free: WasmFn;
  readonly fc_zlib_new: WasmFn;
  readonly fc_zlib_set_dict: WasmFn;
  readonly fc_zlib_step: WasmFn;
  readonly fc_zlib_reset: WasmFn;
  readonly fc_zlib_free: WasmFn;
  readonly fc_zlib_last_consumed: WasmFn;
  readonly fc_zlib_last_produced: WasmFn;
  readonly fc_zlib_last_msg_ptr: WasmFn;
  readonly fc_zlib_last_msg_len: WasmFn;
  readonly fc_hash_new: WasmFn;
  readonly fc_hash_clone: WasmFn;
  readonly fc_hash_update: WasmFn;
  readonly fc_hash_final: WasmFn;
  readonly fc_hash_free: WasmFn;
  readonly fc_hmac_new: WasmFn;
  readonly fc_hmac_update: WasmFn;
  readonly fc_hmac_final: WasmFn;
  readonly fc_hmac_free: WasmFn;
  readonly fc_pbkdf2: WasmFn;
}

function readWasmFn(exports: WebAssembly.Exports, name: string): WasmFn {
  const value: unknown = Reflect.get(exports, name);
  if (typeof value !== "function") throw new TypeError(`fast-codecs.wasm is missing export ${name}`);
  return (...args: number[]): number => {
    const result: unknown = Reflect.apply(value, undefined, args);
    return typeof result === "number" ? result : 0;
  };
}

function validateExports(instance: WebAssembly.Instance): FastCodecsExports {
  const exports = instance.exports;
  const memory: unknown = Reflect.get(exports, "memory");
  if (!(memory instanceof WebAssembly.Memory)) throw new TypeError("fast-codecs.wasm is missing WebAssembly.Memory");
  const validated: FastCodecsExports = {
    memory,
    fc_abi_version: readWasmFn(exports, "fc_abi_version"),
    fc_alloc: readWasmFn(exports, "fc_alloc"),
    fc_free: readWasmFn(exports, "fc_free"),
    fc_zlib_new: readWasmFn(exports, "fc_zlib_new"),
    fc_zlib_set_dict: readWasmFn(exports, "fc_zlib_set_dict"),
    fc_zlib_step: readWasmFn(exports, "fc_zlib_step"),
    fc_zlib_reset: readWasmFn(exports, "fc_zlib_reset"),
    fc_zlib_free: readWasmFn(exports, "fc_zlib_free"),
    fc_zlib_last_consumed: readWasmFn(exports, "fc_zlib_last_consumed"),
    fc_zlib_last_produced: readWasmFn(exports, "fc_zlib_last_produced"),
    fc_zlib_last_msg_ptr: readWasmFn(exports, "fc_zlib_last_msg_ptr"),
    fc_zlib_last_msg_len: readWasmFn(exports, "fc_zlib_last_msg_len"),
    fc_hash_new: readWasmFn(exports, "fc_hash_new"),
    fc_hash_clone: readWasmFn(exports, "fc_hash_clone"),
    fc_hash_update: readWasmFn(exports, "fc_hash_update"),
    fc_hash_final: readWasmFn(exports, "fc_hash_final"),
    fc_hash_free: readWasmFn(exports, "fc_hash_free"),
    fc_hmac_new: readWasmFn(exports, "fc_hmac_new"),
    fc_hmac_update: readWasmFn(exports, "fc_hmac_update"),
    fc_hmac_final: readWasmFn(exports, "fc_hmac_final"),
    fc_hmac_free: readWasmFn(exports, "fc_hmac_free"),
    fc_pbkdf2: readWasmFn(exports, "fc_pbkdf2"),
  };
  const abi = validated.fc_abi_version();
  if (abi !== FAST_CODECS.abiVersion) {
    throw new Error(`fast-codecs.wasm ABI mismatch: expected ${String(FAST_CODECS.abiVersion)}, got ${String(abi)}`);
  }
  return validated;
}

interface HandleCleanup {
  readonly kind: "zlib" | "hash" | "hmac";
  readonly handle: number;
}

class FastCodecsRuntime {
  readonly #exports: FastCodecsExports;
  readonly #inPtr: number;
  readonly #outPtr: number;
  readonly #finalizers: FinalizationRegistry<HandleCleanup> | undefined;

  constructor(module: WebAssembly.Module) {
    const instance = new WebAssembly.Instance(module, {});
    this.#exports = validateExports(instance);
    this.#inPtr = this.#allocRequired(SCRATCH_IN_BYTES);
    this.#outPtr = this.#allocRequired(SCRATCH_OUT_BYTES);
    this.#finalizers = typeof FinalizationRegistry === "function"
      ? new FinalizationRegistry<HandleCleanup>(entry => {
          if (entry.kind === "zlib") this.#exports.fc_zlib_free(entry.handle);
          else if (entry.kind === "hash") this.#exports.fc_hash_free(entry.handle);
          else this.#exports.fc_hmac_free(entry.handle);
        })
      : undefined;
  }

  #allocRequired(length: number): number {
    const ptr = this.#exports.fc_alloc(length) >>> 0;
    if (ptr === 0) throw new Error("fast-codecs.wasm allocation failed");
    return ptr;
  }

  #readMessage(): string {
    const length = this.#exports.fc_zlib_last_msg_len() >>> 0;
    if (length === 0) return "";
    const ptr = this.#exports.fc_zlib_last_msg_ptr() >>> 0;
    return textDecoder.decode(new Uint8Array(this.#exports.memory.buffer, ptr, length));
  }

  #withBytes<T>(bytes: Uint8Array, fn: (ptr: number, length: number) => T): T {
    const length = bytes.byteLength;
    if (length === 0) return fn(this.#inPtr, 0);
    if (length <= SCRATCH_IN_BYTES) {
      new Uint8Array(this.#exports.memory.buffer, this.#inPtr, length).set(bytes);
      return fn(this.#inPtr, length);
    }
    const ptr = this.#allocRequired(length);
    try {
      new Uint8Array(this.#exports.memory.buffer, ptr, length).set(bytes);
      return fn(ptr, length);
    } finally {
      this.#exports.fc_free(ptr, length);
    }
  }

  #feedHash(handle: number, bytes: Uint8Array, fn: WasmFn): void {
    let offset = 0;
    while (offset < bytes.byteLength) {
      const length = Math.min(SCRATCH_IN_BYTES, bytes.byteLength - offset);
      new Uint8Array(this.#exports.memory.buffer, this.#inPtr, length).set(bytes.subarray(offset, offset + length));
      if (fn(handle, this.#inPtr, length) !== 0) throw new Error("fast-codecs hash update failed");
      offset += length;
    }
  }

  createZlib(encode: boolean, level: number, windowBits: number, memLevel: number, strategy: number): FastZlibStream {
    const exports = this.#exports;
    const handle = exports.fc_zlib_new(encode ? 1 : 0, level, windowBits, memLevel, strategy) >>> 0;
    if (handle === 0) {
      const message = this.#readMessage() || "Z_STREAM_ERROR";
      throw Object.assign(new Error(message), { errno: -2, code: "Z_STREAM_ERROR" });
    }
    let closed = false;
    const token = {};
    this.#finalizers?.register(token, { kind: "zlib", handle }, token);

    const stream: FastZlibStream = {
      maxInputChunk: SCRATCH_IN_BYTES,
      step: (input: Uint8Array, flush: number, maxOutputBytes: number): FastZlibStepResult => {
        if (closed) throw Object.assign(new Error("Compression stream is closed"), { code: "ERR_STREAM_DESTROYED" });
        const inLength = Math.min(input.byteLength, SCRATCH_IN_BYTES);
        if (inLength > 0) {
          new Uint8Array(exports.memory.buffer, this.#inPtr, inLength).set(input.subarray(0, inLength));
        }
        const outCapacity = Math.max(1, Math.min(maxOutputBytes, SCRATCH_OUT_BYTES));
        const status = exports.fc_zlib_step(handle, this.#inPtr, inLength, this.#outPtr, outCapacity, flush);
        const consumed = exports.fc_zlib_last_consumed() >>> 0;
        const produced = exports.fc_zlib_last_produced() >>> 0;
        const output = produced === 0
          ? new Uint8Array(0)
          : new Uint8Array(exports.memory.buffer, this.#outPtr, produced).slice();
        const message = status < 0 || status === 2 ? this.#readMessage() : "";
        return { status, consumed, produced, output, message };
      },
      setDictionary: (dictionary: Uint8Array): { readonly status: number; readonly message: string } => {
        if (closed) throw Object.assign(new Error("Compression stream is closed"), { code: "ERR_STREAM_DESTROYED" });
        const status = this.#withBytes(dictionary, (ptr, length) => exports.fc_zlib_set_dict(handle, ptr, length));
        return { status, message: status === 0 ? "" : this.#readMessage() };
      },
      reset: (): { readonly status: number; readonly message: string } => {
        if (closed) throw Object.assign(new Error("Compression stream is closed"), { code: "ERR_STREAM_DESTROYED" });
        const status = exports.fc_zlib_reset(handle);
        return { status, message: status === 0 ? "" : this.#readMessage() };
      },
      close: (): void => {
        if (closed) return;
        closed = true;
        this.#finalizers?.unregister(token);
        exports.fc_zlib_free(handle);
      },
    };
    return stream;
  }

  #wrapHash(handle: number, digestLength: number): FastHashHandle {
    const exports = this.#exports;
    let disposed = false;
    const token = {};
    this.#finalizers?.register(token, { kind: "hash", handle }, token);

    const dispose = (): void => {
      if (disposed) return;
      disposed = true;
      this.#finalizers?.unregister(token);
      exports.fc_hash_free(handle);
    };

    return {
      update: (bytes: Uint8Array): void => {
        if (disposed) throw new Error("Hash handle is finalized");
        this.#feedHash(handle, bytes, exports.fc_hash_update);
      },
      digest: (): Uint8Array => {
        if (disposed) throw new Error("Hash handle is finalized");
        disposed = true;
        this.#finalizers?.unregister(token);
        const written = exports.fc_hash_final(handle, this.#outPtr, MAX_DIGEST_BYTES);
        if (written !== digestLength) throw new Error("fast-codecs hash finalize failed");
        return new Uint8Array(exports.memory.buffer, this.#outPtr, written).slice();
      },
      clone: (): FastHashHandle => {
        if (disposed) throw new Error("Hash handle is finalized");
        const cloned = exports.fc_hash_clone(handle) >>> 0;
        if (cloned === 0) throw new Error("fast-codecs hash clone failed");
        return this.#wrapHash(cloned, digestLength);
      },
      dispose,
    };
  }

  createHash(name: FastDigestName): FastHashHandle {
    const handle = this.#exports.fc_hash_new(DIGEST_IDS[name]) >>> 0;
    if (handle === 0) throw new Error(`fast-codecs failed to initialize ${name}`);
    return this.#wrapHash(handle, DIGEST_LENGTHS[name]);
  }

  hash(name: FastDigestName, bytes: Uint8Array): Uint8Array {
    const handle = this.createHash(name);
    try {
      handle.update(bytes);
      return handle.digest();
    } catch (error: unknown) {
      handle.dispose();
      throw error;
    }
  }

  createHmac(name: FastDigestName, key: Uint8Array): FastHmacHandle {
    const exports = this.#exports;
    const digestLength = DIGEST_LENGTHS[name];
    const handle = this.#withBytes(key, (ptr, length) => exports.fc_hmac_new(DIGEST_IDS[name], ptr, length) >>> 0);
    if (handle === 0) throw new Error(`fast-codecs failed to initialize hmac ${name}`);
    let disposed = false;
    const token = {};
    this.#finalizers?.register(token, { kind: "hmac", handle }, token);

    const dispose = (): void => {
      if (disposed) return;
      disposed = true;
      this.#finalizers?.unregister(token);
      exports.fc_hmac_free(handle);
    };

    return {
      update: (bytes: Uint8Array): void => {
        if (disposed) throw new Error("HMAC handle is finalized");
        this.#feedHash(handle, bytes, exports.fc_hmac_update);
      },
      digest: (): Uint8Array => {
        if (disposed) throw new Error("HMAC handle is finalized");
        disposed = true;
        this.#finalizers?.unregister(token);
        const written = exports.fc_hmac_final(handle, this.#outPtr, MAX_DIGEST_BYTES);
        if (written !== digestLength) throw new Error("fast-codecs hmac finalize failed");
        return new Uint8Array(exports.memory.buffer, this.#outPtr, written).slice();
      },
      dispose,
    };
  }

  pbkdf2(name: FastDigestName, password: Uint8Array, salt: Uint8Array, iterations: number, keylen: number): Uint8Array {
    const exports = this.#exports;
    const alg = DIGEST_IDS[name];
    const passLen = password.byteLength;
    const saltLen = salt.byteLength;
    const canReuseIn = passLen + saltLen <= SCRATCH_IN_BYTES;
    const canReuseOut = keylen <= SCRATCH_OUT_BYTES;
    const passPtr = canReuseIn ? this.#inPtr : this.#allocRequired(passLen);
    const saltPtr = canReuseIn ? this.#inPtr + passLen : this.#allocRequired(saltLen);
    const outPtr = canReuseOut ? this.#outPtr : this.#allocRequired(keylen);
    try {
      const view = new Uint8Array(exports.memory.buffer);
      if (passLen > 0) view.set(password, passPtr);
      if (saltLen > 0) view.set(salt, saltPtr);
      const status = exports.fc_pbkdf2(alg, passPtr, passLen, saltPtr, saltLen, iterations, outPtr, keylen);
      if (status !== 0) throw new Error("Deriving bits failed");
      return new Uint8Array(exports.memory.buffer, outPtr, keylen).slice();
    } finally {
      if (!canReuseOut) exports.fc_free(outPtr, keylen);
      if (!canReuseIn) {
        exports.fc_free(saltPtr, saltLen);
        exports.fc_free(passPtr, passLen);
      }
    }
  }
}

/**
 * Lazily instantiates the zero-import `fast-codecs.wasm` module once per worker
 * on first zlib or SHA/HMAC/PBKDF2 use, reusing its linear-memory scratch buffers.
 */
export function createFastCodecsEngine(module: WebAssembly.Module): FastCodecsEngine {
  let runtime: FastCodecsRuntime | undefined;
  const instance = (): FastCodecsRuntime => runtime ??= new FastCodecsRuntime(module);
  return {
    zlib: {
      create: (encode, level, windowBits, memLevel, strategy) => instance().createZlib(encode, level, windowBits, memLevel, strategy),
    },
    crypto: {
      createHash: name => instance().createHash(name),
      hash: (name, bytes) => instance().hash(name, bytes),
      createHmac: (name, key) => instance().createHmac(name, key),
      pbkdf2: (name, password, salt, iterations, keylen) => instance().pbkdf2(name, password, salt, iterations, keylen),
    },
  };
}
