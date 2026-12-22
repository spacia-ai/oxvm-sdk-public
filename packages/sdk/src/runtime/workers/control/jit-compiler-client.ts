import { AttentionReceipts, createAttentionCounter, type AttentionCounter } from "../../host-attention.js";
import {
  type SharedCompiledModuleCache,
  wasmModuleContentKey,
} from "../userspace-vcpu-protocol.js";
import {
  JIT_COMPILER_PROTOCOL_VERSION,
  type JitCompilerRequest,
  decodeJitCompilerResponse,
} from "./jit-compiler-protocol.js";
import type { WasmCodeCacheScope } from "./wasm-code-cache.js";

/** The compiler worker as the execution worker uses it. */
export interface JitCompilerTransport {
  postMessage(message: unknown, transfer: Transferable[]): void;
  terminate(): void;
  addEventListener(type: "message" | "error" | "messageerror", listener: (event: Event) => void): void;
  removeEventListener(type: "message" | "error" | "messageerror", listener: (event: Event) => void): void;
}

/** One rearmable timer. */
export interface JitCompilerTimer {
  arm(callback: () => void, milliseconds: number): void;
  cancel(): void;
}

/** What the client needs from its worker: a compiler, a clock, a timer and, when the page is
 * cross-origin isolated, shared memory for the ready counter. */
export interface JitCompilerHost {
  readonly createTransport: () => JitCompilerTransport;
  readonly now: () => number;
  readonly timer: JitCompilerTimer;
  readonly sharedCounter: () => AttentionCounter | null;
  readonly warmEntries?: boolean;
  readonly sharedModules?: SharedCompiledModuleCache;
  readonly codeCache?: WasmCodeCacheScope | null;
  /** Maximum parallel compiler workers (clamped to `1..=2`; defaults to `1`). */
  readonly workerCount?: number;
}

export interface JitCompilerLimits {
  /** Compiles in flight at once. */
  readonly maximumInFlight: number;
  /** A compile still unanswered after this long abandons every compile and restarts the worker. */
  readonly timeoutMilliseconds: number;
  /** Worker failures after which the client stops accepting compiles. */
  readonly maximumFailures: number;
}

export const DEFAULT_JIT_COMPILER_LIMITS: JitCompilerLimits = {
  maximumInFlight: 256,
  timeoutMilliseconds: 10_000,
  maximumFailures: 3,
};

export type JitCompileAbandonReason = "worker-failure" | "timeout";

export type JitCompileResult =
  | {
      readonly kind: "compiled";
      readonly id: number;
      readonly module: WebAssembly.Module;
      readonly compileMilliseconds: number;
    }
  | {
      readonly kind: "failed";
      readonly id: number;
      readonly errorName: string;
      readonly reason: string;
    }
  | { readonly kind: "abandoned"; readonly id: number; readonly reason: JitCompileAbandonReason };

/** Why the client accepts no compiles. */
export type JitCompilerUnavailableReason = "compiler-unavailable" | "compiler-failed";

const MAX_ID = 0x7fff_ffff;
const MAX_COMPILER_WORKERS = 2;

interface CompilerWorkerSlot {
  transport: JitCompilerTransport | undefined;
  readonly inFlight: Set<number>;
  readonly onMessage: (event: Event) => void;
  readonly onFailure: () => void;
}

/** Sends translated modules to up to two parallel JIT compiler workers and collects the compiled
 * modules. Every submitted compile yields exactly one result, unless `reset` drops it. */
export class JitCompilerClient {
  readonly #host: JitCompilerHost;
  readonly #limits: JitCompilerLimits;
  readonly #workerCount: number;
  readonly #slots: CompilerWorkerSlot[] = [];
  readonly #inFlight = new Map<number, number>();
  readonly #inFlightKeys = new Map<number, string>();
  readonly #inFlightSlot = new Map<number, CompilerWorkerSlot>();
  #sharedModules: SharedCompiledModuleCache | undefined;
  #results: JitCompileResult[] = [];
  #ready: AttentionCounter | null = null;
  #received: AttentionReceipts | undefined;
  #epoch = 1;
  #nextId = 1;
  #nextSlot = 0;
  #failures = 0;
  #unavailable: JitCompilerUnavailableReason | null = null;
  #timerArmed = false;

  constructor(host: JitCompilerHost, limits: JitCompilerLimits = DEFAULT_JIT_COMPILER_LIMITS) {
    this.#host = host;
    this.#limits = limits;
    this.#sharedModules = host.sharedModules;
    const requested = host.workerCount ?? 1;
    this.#workerCount = Math.max(1, Math.min(MAX_COMPILER_WORKERS, Math.floor(requested)));
    for (let index = 0; index < this.#workerCount; index += 1) {
      const slot: CompilerWorkerSlot = {
        transport: undefined,
        inFlight: new Set<number>(),
        onMessage: (event: Event) => this.#receive(slot, event),
        onFailure: () => this.#failSlot(slot),
      };
      this.#slots.push(slot);
    }
  }

  /** Attaches or detaches a cross-vCPU shared compiled-module cache (ADR 0032 SMP). */
  setSharedModules(cache: SharedCompiledModuleCache | undefined): void {
    this.#sharedModules = cache;
    if (cache === undefined) this.#inFlightKeys.clear();
  }

  /** Why compiles cannot be sent, or null while the client works. */
  get unavailable(): JitCompilerUnavailableReason | null {
    return this.#unavailable;
  }

  get inFlight(): number {
    return this.#inFlight.size;
  }

  /** Whether at least one configured compiler worker currently has zero compiles in flight. */
  hasIdleWorker(): boolean {
    return this.#unavailable === null && this.#inFlight.size < this.#workerCount;
  }

  /** Whether another compile can be sent now. */
  accepts(): boolean {
    return this.#unavailable === null && this.#inFlight.size < this.#limits.maximumInFlight;
  }

  /** Sends `bytes`, transferring their buffer, and returns the compile's ID. Call only when
   * `accepts()`; a send failure becomes an abandoned result. */
  submit(bytes: Uint8Array<ArrayBuffer>): number {
    const id = this.#nextId;
    this.#nextId = this.#nextId === MAX_ID ? 1 : this.#nextId + 1;
    let contentKey: string | undefined;
    if (this.#sharedModules !== undefined) {
      contentKey = wasmModuleContentKey(bytes);
      const cached = this.#sharedModules.lookupKey(contentKey);
      if (cached !== undefined) {
        this.#results.push({ kind: "compiled", id, module: cached, compileMilliseconds: 0 });
        return id;
      }
    }
    const slot = this.#pickSlot();
    this.#inFlight.set(id, this.#host.now());
    if (contentKey !== undefined) this.#inFlightKeys.set(id, contentKey);
    this.#inFlightSlot.set(id, slot);
    slot.inFlight.add(id);
    const transport = this.#connectSlot(slot);
    if (transport === undefined) {
      this.#abandonSlot(slot, "worker-failure");
      return id;
    }
    const request: JitCompilerRequest = {
      version: JIT_COMPILER_PROTOCOL_VERSION,
      type: "compile",
      id,
      epoch: this.#epoch,
      bytes,
    };
    try {
      transport.postMessage(request, [bytes.buffer]);
    } catch {
      this.#failSlot(slot);
      return id;
    }
    this.#armTimer();
    return id;
  }

  /** Whether a result is waiting in `take`, or a compiler has posted one this worker has not
   * received yet: the guest's slice can end so the result is installed sooner. */
  resultReady(): boolean {
    return this.#results.length !== 0 || this.#received?.pending() === true;
  }

  /** Whether the compiler signals posted results through the shared ready counter. */
  signalsReady(): boolean {
    return this.#ready !== null;
  }

  /** Whether results wait in `take`. */
  hasResults(): boolean {
    return this.#results.length !== 0;
  }

  /** The results received so far, oldest first. */
  take(): JitCompileResult[] {
    const results = this.#results;
    this.#results = [];
    return results;
  }

  /** Forgets every compile in flight; their late results are ignored. */
  reset(): void {
    this.#inFlight.clear();
    this.#inFlightKeys.clear();
    this.#inFlightSlot.clear();
    for (const slot of this.#slots) slot.inFlight.clear();
    this.#results = [];
    this.#epoch = this.#epoch === MAX_ID ? 1 : this.#epoch + 1;
    this.#cancelTimer();
  }

  dispose(): void {
    this.reset();
    this.#disconnectAll();
  }

  #pickSlot(): CompilerWorkerSlot {
    const count = this.#slots.length;
    if (count === 1) {
      const only = this.#slots[0];
      if (only === undefined) throw new Error("JIT compiler pool is empty");
      return only;
    }
    let chosen = this.#slots[this.#nextSlot % count];
    if (chosen === undefined) throw new Error("JIT compiler pool is empty");
    for (let offset = 1; offset < count; offset += 1) {
      const candidate = this.#slots[(this.#nextSlot + offset) % count];
      if (candidate !== undefined && candidate.inFlight.size < chosen.inFlight.size) {
        chosen = candidate;
      }
    }
    this.#nextSlot = (this.#nextSlot + 1) % count;
    return chosen;
  }

  #connectSlot(slot: CompilerWorkerSlot): JitCompilerTransport | undefined {
    if (slot.transport !== undefined) return slot.transport;
    let transport: JitCompilerTransport;
    try {
      transport = this.#host.createTransport();
    } catch {
      this.#unavailable = "compiler-unavailable";
      return undefined;
    }
    transport.addEventListener("message", slot.onMessage);
    transport.addEventListener("error", slot.onFailure);
    transport.addEventListener("messageerror", slot.onFailure);
    slot.transport = transport;
    if (this.#ready === null && this.#received === undefined) {
      this.#ready = this.#host.sharedCounter();
      this.#received = this.#ready === null ? undefined : new AttentionReceipts(this.#ready);
    }
    const attach: JitCompilerRequest = {
      version: JIT_COMPILER_PROTOCOL_VERSION,
      type: "attach",
      ready: this.#ready,
      warmEntries: this.#host.warmEntries ?? false,
      ...(this.#host.codeCache === undefined ? {} : { codeCache: this.#host.codeCache }),
    };
    try {
      transport.postMessage(attach, []);
    } catch {
      this.#failSlot(slot);
      return undefined;
    }
    return transport;
  }

  #receive(slot: CompilerWorkerSlot, event: Event): void {
    if (!(event instanceof MessageEvent)) {
      this.#failSlot(slot);
      return;
    }
    let response;
    try {
      response = decodeJitCompilerResponse(event.data);
    } catch {
      this.#failSlot(slot);
      return;
    }
    this.#received?.delivered();
    slot.inFlight.delete(response.id);
    this.#inFlightSlot.delete(response.id);
    if (response.epoch !== this.#epoch || !this.#inFlight.delete(response.id)) return;
    const contentKey = this.#inFlightKeys.get(response.id);
    this.#inFlightKeys.delete(response.id);
    if (response.type === "compiled" && contentKey !== undefined) {
      this.#sharedModules?.publishKey(contentKey, response.module);
    }
    this.#results.push(
      response.type === "compiled"
        ? {
            kind: "compiled",
            id: response.id,
            module: response.module,
            compileMilliseconds: response.compileMilliseconds,
          }
        : {
            kind: "failed",
            id: response.id,
            errorName: response.errorName,
            reason: response.reason,
          },
    );
    if (this.#inFlight.size === 0) this.#cancelTimer();
  }

  #failSlot(slot: CompilerWorkerSlot): void {
    this.#abandonSlot(slot, "worker-failure");
    this.#disconnectSlot(slot);
    this.#failures += 1;
    if (this.#failures >= this.#limits.maximumFailures) {
      this.#unavailable = "compiler-failed";
      this.#abandonAll("worker-failure");
      this.#disconnectAll();
    }
  }

  #abandonSlot(slot: CompilerWorkerSlot, reason: JitCompileAbandonReason): void {
    for (const id of slot.inFlight) {
      this.#inFlight.delete(id);
      this.#inFlightKeys.delete(id);
      this.#inFlightSlot.delete(id);
      this.#results.push({ kind: "abandoned", id, reason });
    }
    slot.inFlight.clear();
    if (this.#inFlight.size === 0) this.#cancelTimer();
  }

  #abandonAll(reason: JitCompileAbandonReason): void {
    for (const id of this.#inFlight.keys()) this.#results.push({ kind: "abandoned", id, reason });
    this.#inFlight.clear();
    this.#inFlightKeys.clear();
    this.#inFlightSlot.clear();
    for (const slot of this.#slots) slot.inFlight.clear();
    this.#cancelTimer();
  }

  #disconnectSlot(slot: CompilerWorkerSlot): void {
    const transport = slot.transport;
    if (transport === undefined) return;
    transport.removeEventListener("message", slot.onMessage);
    transport.removeEventListener("error", slot.onFailure);
    transport.removeEventListener("messageerror", slot.onFailure);
    transport.terminate();
    slot.transport = undefined;
    if (this.#slots.every((candidate) => candidate.transport === undefined)) {
      this.#ready = null;
      this.#received = undefined;
    }
  }

  #disconnectAll(): void {
    for (const slot of this.#slots) this.#disconnectSlot(slot);
    this.#ready = null;
    this.#received = undefined;
  }

  #armTimer(): void {
    if (this.#timerArmed) return;
    this.#timerArmed = true;
    this.#host.timer.arm(this.#timeout, this.#limits.timeoutMilliseconds);
  }

  #cancelTimer(): void {
    if (!this.#timerArmed) return;
    this.#timerArmed = false;
    this.#host.timer.cancel();
  }

  readonly #timeout = (): void => {
    this.#timerArmed = false;
    let oldest = Number.POSITIVE_INFINITY;
    for (const submittedAt of this.#inFlight.values()) oldest = Math.min(oldest, submittedAt);
    if (oldest === Number.POSITIVE_INFINITY) return;
    const waited = this.#host.now() - oldest;
    if (waited < this.#limits.timeoutMilliseconds) {
      this.#timerArmed = true;
      this.#host.timer.arm(this.#timeout, this.#limits.timeoutMilliseconds - waited);
      return;
    }
    this.#abandonAll("timeout");
    this.#disconnectAll();
  };
}

/** The browser host: up to two parallel module workers (on 4+ core hosts), `performance.now`,
 * `setTimeout` and, when cross-origin isolated, a shared ready counter. */
export function browserJitCompilerHost(
  warmEntries = false,
  codeCache?: WasmCodeCacheScope | null,
): JitCompilerHost {
  let handle: ReturnType<typeof setTimeout> | undefined;
  const cores = typeof navigator === "object" && typeof navigator.hardwareConcurrency === "number"
    ? navigator.hardwareConcurrency
    : 1;
  return {
    createTransport: () => new Worker(
      new URL("../jit-compiler.worker.js", import.meta.url),
      { type: "module", name: "oxidevm-jit-compiler" },
    ),
    now: () => performance.now(),
    timer: {
      arm(callback, milliseconds) {
        if (handle !== undefined) clearTimeout(handle);
        handle = setTimeout(callback, milliseconds);
      },
      cancel() {
        if (handle !== undefined) clearTimeout(handle);
        handle = undefined;
      },
    },
    sharedCounter: createAttentionCounter,
    warmEntries,
    workerCount: cores >= 4 ? MAX_COMPILER_WORKERS : 1,
    ...(codeCache === undefined ? {} : { codeCache }),
  };
}
