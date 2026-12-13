import { Buffer } from "buffer";
import { VMError } from "../../errors.js";

export type HttpRequestHead = {
  readonly method: string; readonly url: string;
  readonly major: number; readonly minor: number;
  readonly headers: readonly (readonly [string, string])[];
  readonly keepAlive: boolean; readonly upgrade: boolean;
};
export type HttpResponseHead = {
  readonly statusCode: number; readonly statusMessage: string;
  readonly major: number; readonly minor: number;
  readonly headers: readonly (readonly [string, string])[];
  readonly keepAlive: boolean; readonly upgrade: boolean;
};
type Callbacks = ({ readonly kind: "request"; headers(head: HttpRequestHead): void }
  | { readonly kind: "response"; headers(head: HttpResponseHead): "body" | "skip-body" | "upgrade" }) & {
  body(bytes: Uint8Array<ArrayBuffer>): boolean;
  complete(trailers: readonly (readonly [string, string])[]): boolean;
};
type ParseResult = { readonly consumed: number; readonly state: "ready" | "paused" | "upgrade" };
const CAPACITY = 65536;
const PAUSED = 21;
const UPGRADE = 22;
const USER_ABORT = 24;
const MAX_POOLED_BUFFERS = 16;
const WasmInstance = WebAssembly.Instance;
const WasmMemory = WebAssembly.Memory;

interface ActiveParserHooks {
  onMessageBegin(): number;
  onUrl(at: number, length: number): number;
  onStatus(at: number, length: number): number;
  onHeaderField(at: number, length: number): number;
  onHeaderValue(at: number, length: number): number;
  onHeadersComplete(parser: number, statusCode: number, upgrade: number, keepAlive: number): number;
  onBody(at: number, length: number): number;
  onMessageComplete(): number;
}

const sharedRuntimes = new WeakMap<WebAssembly.Module, SharedLlhttpRuntime>();

function wasmNum1(exports: WebAssembly.Exports, name: string): (a: number) => number {
  const fn: unknown = exports[name];
  if (typeof fn !== "function") throw new VMError("PROTOCOL_ERROR", `Missing llhttp export ${name}`);
  return (a: number) => {
    const result: unknown = Reflect.apply(fn, undefined, [a]);
    if (typeof result !== "number" || !Number.isSafeInteger(result) || result < 0) {
      throw new VMError("PROTOCOL_ERROR", `Invalid llhttp result ${name}`);
    }
    return result;
  };
}

function wasmNum3(exports: WebAssembly.Exports, name: string): (a: number, b: number, c: number) => number {
  const fn: unknown = exports[name];
  if (typeof fn !== "function") throw new VMError("PROTOCOL_ERROR", `Missing llhttp export ${name}`);
  return (a: number, b: number, c: number) => {
    const result: unknown = Reflect.apply(fn, undefined, [a, b, c]);
    if (typeof result !== "number" || !Number.isSafeInteger(result) || result < 0) {
      throw new VMError("PROTOCOL_ERROR", `Invalid llhttp result ${name}`);
    }
    return result;
  };
}

function wasmVoid1(exports: WebAssembly.Exports, name: string): (a: number) => void {
  const fn: unknown = exports[name];
  if (typeof fn !== "function") throw new VMError("PROTOCOL_ERROR", `Missing llhttp export ${name}`);
  return (a: number) => { Reflect.apply(fn, undefined, [a]); };
}

/**
 * One shared llhttp WebAssembly instance per compiled module within a worker.
 *
 * Every llhttp callback carries its `llhttp_t*` pointer as its first argument, so concurrent
 * `HttpParser` instances share one Wasm linear memory and a small pool of 64 KiB scratch
 * buffers instead of reserving a fresh Wasm memory cage per HTTP connection.
 */
class SharedLlhttpRuntime {
  readonly memory: WebAssembly.Memory;
  readonly llhttpAlloc: (type: number) => number;
  readonly llhttpFree: (parser: number) => void;
  readonly llhttpExecute: (parser: number, buffer: number, length: number) => number;
  readonly llhttpResume: (parser: number) => void;
  readonly llhttpFinish: (parser: number) => number;
  readonly llhttpGetErrorPos: (parser: number) => number;
  readonly llhttpGetHttpMajor: (parser: number) => number;
  readonly llhttpGetHttpMinor: (parser: number) => number;
  readonly llhttpGetMethod: (parser: number) => number;
  readonly llhttpErrnoName: (errno: number) => number;
  readonly llhttpMethodName: (method: number) => number;
  readonly #malloc: (size: number) => number;
  readonly #free: (ptr: number) => void;
  readonly #active = new Map<number, ActiveParserHooks>();
  readonly #freeBuffers: number[] = [];
  readonly #finalizer: FinalizationRegistry<number> | undefined;

  static forModule(module: WebAssembly.Module): SharedLlhttpRuntime {
    let runtime = sharedRuntimes.get(module);
    if (runtime === undefined) {
      runtime = new SharedLlhttpRuntime(module);
      sharedRuntimes.set(module, runtime);
    }
    return runtime;
  }

  private constructor(module: WebAssembly.Module) {
    const instance = new WasmInstance(module, { env: {
      wasm_on_message_begin: (parser: number) => this.#dispatch(parser).onMessageBegin(),
      wasm_on_url: (parser: number, at: number, length: number) => this.#dispatch(parser).onUrl(at, length),
      wasm_on_status: (parser: number, at: number, length: number) => this.#dispatch(parser).onStatus(at, length),
      wasm_on_header_field: (parser: number, at: number, length: number) => this.#dispatch(parser).onHeaderField(at, length),
      wasm_on_header_value: (parser: number, at: number, length: number) => this.#dispatch(parser).onHeaderValue(at, length),
      wasm_on_headers_complete: (parser: number, statusCode: number, upgrade: number, keepAlive: number) =>
        this.#dispatch(parser).onHeadersComplete(parser, statusCode, upgrade, keepAlive),
      wasm_on_body: (parser: number, at: number, length: number) => this.#dispatch(parser).onBody(at, length),
      wasm_on_message_complete: (parser: number) => this.#dispatch(parser).onMessageComplete(),
    } });
    const memory = instance.exports["memory"];
    if (!(memory instanceof WasmMemory)) throw new VMError("PROTOCOL_ERROR", "llhttp memory export missing");
    this.memory = memory;
    this.llhttpAlloc = wasmNum1(instance.exports, "llhttp_alloc");
    this.llhttpFree = wasmVoid1(instance.exports, "llhttp_free");
    this.#malloc = wasmNum1(instance.exports, "malloc");
    this.#free = wasmVoid1(instance.exports, "free");
    this.llhttpExecute = wasmNum3(instance.exports, "llhttp_execute");
    this.llhttpResume = wasmVoid1(instance.exports, "llhttp_resume");
    this.llhttpFinish = wasmNum1(instance.exports, "llhttp_finish");
    this.llhttpGetErrorPos = wasmNum1(instance.exports, "llhttp_get_error_pos");
    this.llhttpGetHttpMajor = wasmNum1(instance.exports, "llhttp_get_http_major");
    this.llhttpGetHttpMinor = wasmNum1(instance.exports, "llhttp_get_http_minor");
    this.llhttpGetMethod = wasmNum1(instance.exports, "llhttp_get_method");
    this.llhttpErrnoName = wasmNum1(instance.exports, "llhttp_errno_name");
    this.llhttpMethodName = wasmNum1(instance.exports, "llhttp_method_name");
    this.#finalizer = typeof FinalizationRegistry === "function"
      ? new FinalizationRegistry<number>(ptr => { if (!this.#active.has(ptr)) this.llhttpFree(ptr); })
      : undefined;
  }

  track(owner: object, parser: number): void {
    this.#finalizer?.register(owner, parser, owner);
  }

  untrack(owner: object): void {
    this.#finalizer?.unregister(owner);
  }

  attach(parser: number, hooks: ActiveParserHooks): void {
    this.#active.set(parser, hooks);
  }

  detach(parser: number): void {
    this.#active.delete(parser);
  }

  acquireBuffer(): number {
    const pooled = this.#freeBuffers.pop();
    if (pooled !== undefined) return pooled;
    const ptr = this.#malloc(CAPACITY);
    if (ptr === 0) throw new VMError("QUOTA_EXCEEDED", "llhttp input allocation failed");
    this.bytes(ptr, CAPACITY);
    return ptr;
  }

  releaseBuffer(ptr: number): void {
    if (this.#freeBuffers.length < MAX_POOLED_BUFFERS) this.#freeBuffers.push(ptr);
    else this.#free(ptr);
  }

  bytes(at: number, length: number): Uint8Array<ArrayBuffer> {
    const buffer = this.memory.buffer;
    if (!Number.isSafeInteger(at) || !Number.isSafeInteger(length) || at < 0 || length < 0 || at + length > buffer.byteLength) {
      throw new VMError("PROTOCOL_ERROR", "Invalid llhttp memory span");
    }
    return new Uint8Array(buffer, at, length);
  }

  text(at: number, length: number): string {
    const buffer = this.memory.buffer;
    if (!Number.isSafeInteger(at) || !Number.isSafeInteger(length) || at < 0 || length < 0 || at + length > buffer.byteLength) {
      throw new VMError("PROTOCOL_ERROR", "Invalid llhttp memory span");
    }
    return Buffer.from(buffer, at, length).toString("latin1");
  }

  cstring(at: number): string {
    const buffer = this.memory.buffer;
    const view = this.bytes(at, Math.min(128, buffer.byteLength - at));
    const end = view.indexOf(0);
    if (end < 0) throw new VMError("PROTOCOL_ERROR", "Invalid llhttp symbol");
    return Buffer.from(buffer, at, end).toString("ascii");
  }

  #dispatch(parser: number): ActiveParserHooks {
    const hooks = this.#active.get(parser);
    if (hooks === undefined) throw new VMError("PROTOCOL_ERROR", "Unexpected llhttp callback for inactive parser");
    return hooks;
  }
}

/** One bounded parser instance per connection, backed by a shared per-module
 * broker-compiled llhttp runtime. Application workers never compile or fetch it. */
export class HttpParser {
  readonly #runtime: SharedLlhttpRuntime;
  readonly #parser: number;
  readonly #callbacks: Callbacks;
  readonly #hooks: ActiveParserHooks;
  #callbackError: { readonly error: unknown } | undefined;
  #closed = false;
  #inMessage = false;
  #executing = false;
  #paused = false;
  #upgraded = false;
  #url = "";
  #status = "";
  #headers: [string, string][] = [];
  #field = "";
  #value = "";
  #hasValue = false;
  #headerBytes = 0;

  constructor(module: WebAssembly.Module, callbacks: Callbacks) {
    this.#callbacks = callbacks;
    this.#runtime = SharedLlhttpRuntime.forModule(module);
    this.#parser = this.#runtime.llhttpAlloc(callbacks.kind === "request" ? 1 : 2);
    if (this.#parser === 0) throw new VMError("QUOTA_EXCEEDED", "llhttp parser allocation failed");
    this.#runtime.track(this, this.#parser);
    this.#hooks = {
      onMessageBegin: () => this.#runCallback(() => {
        this.#inMessage = true; this.#url = ""; this.#status = ""; this.#headers = []; this.#field = ""; this.#value = ""; this.#hasValue = false; this.#headerBytes = 0;
        return 0;
      }),
      onUrl: (at, length) => this.#runCallback(() => {
        this.#url += this.#runtime.text(at, length);
        if (this.#url.length > 8192) throw parseError("HPE_HEADER_OVERFLOW", "HTTP request target exceeds its bound");
        return 0;
      }),
      onStatus: (at, length) => this.#runCallback(() => {
        this.#status += this.#headerText(at, length);
        return 0;
      }),
      onHeaderField: (at, length) => this.#runCallback(() => {
        if (this.#hasValue) this.#flushHeader();
        this.#field += this.#headerText(at, length);
        return 0;
      }),
      onHeaderValue: (at, length) => this.#runCallback(() => {
        this.#hasValue = true; this.#value += this.#headerText(at, length);
        return 0;
      }),
      onHeadersComplete: (parser, statusCode, upgrade, keepAlive) => this.#runCallback(() => {
        this.#flushHeader();
        const headers = this.#headers; this.#headers = [];
        const common = {
          major: this.#runtime.llhttpGetHttpMajor(parser),
          minor: this.#runtime.llhttpGetHttpMinor(parser),
          headers,
          keepAlive: keepAlive === 1,
          upgrade: upgrade === 1,
        };
        if (this.#callbacks.kind === "request") {
          this.#callbacks.headers({
            ...common,
            method: this.#runtime.cstring(this.#runtime.llhttpMethodName(this.#runtime.llhttpGetMethod(parser))),
            url: this.#url,
          });
          return 0;
        }
        if (!Number.isInteger(statusCode) || statusCode < 100 || statusCode > 999) throw parseError("HPE_INVALID_STATUS", "Invalid HTTP response status");
        const action = this.#callbacks.headers({ ...common, statusCode, statusMessage: this.#status });
        return action === "skip-body" ? 1 : action === "upgrade" ? 2 : 0;
      }),
      onBody: (at, length) => this.#runCallback(() => (
        this.#callbacks.body(this.#runtime.bytes(at, length).slice()) ? 0 : PAUSED
      )),
      onMessageComplete: () => this.#runCallback(() => {
        this.#flushHeader();
        const trailers = this.#headers; this.#headers = [];
        this.#inMessage = false;
        return this.#callbacks.complete(trailers) ? 0 : PAUSED;
      }),
    };
  }

  get inMessage(): boolean { return this.#inMessage; }

  feed(bytes: Uint8Array): ParseResult {
    this.#active();
    if (this.#paused || this.#upgraded) throw new VMError("PROTOCOL_ERROR", "HTTP parser is paused or upgraded");
    if (bytes.length > CAPACITY) throw new VMError("QUOTA_EXCEEDED", "HTTP input chunk exceeds its bound");
    const buffer = this.#runtime.acquireBuffer();
    this.#executing = true;
    this.#callbackError = undefined;
    this.#runtime.attach(this.#parser, this.#hooks);
    try {
      this.#runtime.bytes(buffer, bytes.length).set(bytes);
      const result = this.#runtime.llhttpExecute(this.#parser, buffer, bytes.length);
      const callbackError = this.#takeCallbackError();
      if (callbackError !== undefined) throw callbackError.error;
      if (result === 0) return { consumed: bytes.length, state: "ready" };
      if (result === PAUSED || result === UPGRADE) {
        const consumed = this.#runtime.llhttpGetErrorPos(this.#parser) - buffer;
        if (consumed < 0 || consumed > bytes.length) throw new VMError("PROTOCOL_ERROR", "Invalid llhttp input position");
        this.#paused = result === PAUSED; this.#upgraded = result === UPGRADE;
        return { consumed, state: this.#paused ? "paused" : "upgrade" };
      }
      throw parseError(this.#runtime.cstring(this.#runtime.llhttpErrnoName(result)), "Invalid HTTP message framing");
    } catch (error) {
      this.#executing = false;
      this.#runtime.detach(this.#parser);
      this.close();
      throw error;
    } finally {
      this.#executing = false;
      this.#runtime.detach(this.#parser);
      this.#runtime.releaseBuffer(buffer);
    }
  }

  resume(): void {
    this.#active();
    if (!this.#paused || this.#upgraded) throw new VMError("PROTOCOL_ERROR", "HTTP parser is not resumable");
    this.#runtime.llhttpResume(this.#parser); this.#paused = false;
  }

  finish(): void {
    this.#active();
    this.#executing = true;
    this.#callbackError = undefined;
    this.#runtime.attach(this.#parser, this.#hooks);
    try {
      const result = this.#runtime.llhttpFinish(this.#parser);
      const callbackError = this.#takeCallbackError();
      if (callbackError !== undefined) throw callbackError.error;
      if (result !== 0) throw parseError(this.#runtime.cstring(this.#runtime.llhttpErrnoName(result)), "Incomplete HTTP message");
    } catch (error) {
      this.#executing = false;
      this.#runtime.detach(this.#parser);
      this.close();
      throw error;
    } finally {
      this.#executing = false;
      this.#runtime.detach(this.#parser);
    }
  }

  close(): void {
    if (this.#closed) return;
    if (this.#executing) throw new VMError("PROTOCOL_ERROR", "Cannot retire llhttp during a callback");
    this.#closed = true;
    this.#runtime.untrack(this);
    this.#runtime.llhttpFree(this.#parser);
  }

  #takeCallbackError(): { readonly error: unknown } | undefined {
    const error = this.#callbackError;
    this.#callbackError = undefined;
    return error;
  }
  #runCallback(fn: () => number): number {
    try { return fn(); }
    catch (error) {
      this.#callbackError ??= { error };
      return USER_ABORT;
    }
  }
  #active(): void {
    if (this.#closed || this.#executing) throw new VMError("PROTOCOL_ERROR", "HTTP parser retired or reentered");
  }
  #flushHeader(): void {
    if (this.#field.length !== 0) {
      if (this.#headers.length >= 128) throw parseError("HPE_HEADER_OVERFLOW", "Too many HTTP headers");
      this.#headers.push([this.#field, this.#value]);
    }
    this.#field = ""; this.#value = ""; this.#hasValue = false;
  }
  #headerText(at: number, length: number): string {
    this.#headerBytes += length;
    if (this.#headerBytes > CAPACITY) throw parseError("HPE_HEADER_OVERFLOW", "HTTP headers exceed their bound");
    return this.#runtime.text(at, length);
  }
}
export class HttpParseError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
function parseError(code: string, message: string): Error { return new HttpParseError(code, message); }
