import { VMError } from "../errors.js";
import { AttentionReceipts, createAttentionCounter, type AttentionCounter } from "../host-attention.js";
import type { UserspaceJitTier } from "../jit-tier-option.js";
import { callUserspaceU32 as call } from "./userspace-exports.js";
import { UserspaceVcpuHydration } from "./userspace-vcpu-hydration.js";
import type { AotIndexIsa } from "../core-abi/aot-index.js";
import type { CompiledAotPackBroadcast } from "./control/aot-runtime.js";
import {
  MAX_SHARED_MODULE_DELTA_ENTRIES,
  USERSPACE_VCPU_PROTOCOL_VERSION,
  type SharedCompiledEntry,
  type SharedCompiledModuleCache,
  type SharedModuleDeltaEntry,
  type UserspaceVcpuAotIndexReadyCommand,
  type UserspaceVcpuAotPackReadyCommand,
  type UserspaceVcpuAttach,
  type UserspaceVcpuSharedModuleDeltaCommand,
  type UserspaceVcpuTarget,
  decodeUserspaceVcpuEvent,
  wasmModuleContentKey,
} from "./userspace-vcpu-protocol.js";

/** Per-generation cap for the 2-generation shared module cache (holds up to 262,144 entries with O(1) rotation). */
const MAX_SHARED_GENERATION = 131_072;
const PULL_DELTA_CHUNK_LIMIT = MAX_SHARED_MODULE_DELTA_ENTRIES;

export interface UserspaceVcpuPoolOptions {
  readonly module: WebAssembly.Module;
  readonly memory: WebAssembly.Memory;
  readonly guestMemory64?: WebAssembly.Memory;
  readonly threadedTier0Module?: WebAssembly.Module;
  readonly source: string;
  readonly cpus: number;
  readonly target: UserspaceVcpuTarget;
  readonly jitTier: UserspaceJitTier;
  readonly onWake: () => void;
  readonly onFatal: (error: VMError) => void;
}

interface WorkerEntry {
  readonly vcpu: number;
  readonly worker: Worker;
  readonly onMessage: (event: MessageEvent<unknown>) => void;
  readonly onError: () => void;
  started: boolean;
  detached: boolean;
  onDetached?: () => void;
}

/**
 * Single owner of the `cpus - 1` secondary ADR 0032 guest CPU Web Workers attached to one
 * Userspace VM runtime. Never silently restarts a worker that failed inside engine code;
 * instead triggers the shared fatal-stop barrier and surfaces one typed `VMError`.
 */
export class UserspaceVcpuPool implements SharedCompiledModuleCache {
  readonly #workers: WorkerEntry[] = [];
  readonly #wake: AttentionCounter | null;
  readonly #moduleEpoch: AttentionCounter | null;
  #sharedCurrent = new Map<string, SharedCompiledEntry>();
  #sharedPrevious = new Map<string, SharedCompiledEntry>();
  #sharedLog: SharedModuleDeltaEntry[] = [];
  #logBase = 0;
  #aotIndex: { readonly indexBytes: Uint8Array; readonly isa: AotIndexIsa; readonly catalogGeneration: bigint } | undefined;
  readonly #aotPacks = new Map<string, CompiledAotPackBroadcast>();
  readonly #hydration = new UserspaceVcpuHydration();
  readonly #receipts: AttentionReceipts | undefined;
  readonly #onWake: () => void;
  readonly #onFatal: (error: VMError) => void;
  #disposed = false;
  #draining = false;
  #shutdownSignaled = false;
  #failed = false;

  constructor(options: UserspaceVcpuPoolOptions) {
    this.#onWake = options.onWake;
    this.#onFatal = options.onFatal;
    this.#wake = createAttentionCounter();
    this.#moduleEpoch = createAttentionCounter();
    this.#receipts = this.#wake === null ? undefined : new AttentionReceipts(this.#wake);
    if (this.#wake === null || this.#moduleEpoch === null || options.cpus <= 1) return;

    for (let vcpu = 1; vcpu < options.cpus; vcpu += 1) {
      const worker = new Worker(
        new URL("./userspace-vcpu.worker.js", import.meta.url),
        { type: "module", name: `oxidevm-userspace-vcpu-${vcpu}` },
      );
      const entry: WorkerEntry = {
        vcpu,
        worker,
        started: false,
        detached: false,
        onMessage: (event: MessageEvent<unknown>) => { this.#handleMessage(entry, event.data); },
        onError: () => { this.#handleCrash(entry); },
      };
      worker.addEventListener("message", entry.onMessage);
      worker.addEventListener("error", entry.onError);
      worker.addEventListener("messageerror", entry.onError);
      this.#workers.push(entry);

      const attach: UserspaceVcpuAttach = {
        version: USERSPACE_VCPU_PROTOCOL_VERSION,
        type: "attach",
        vcpu,
        module: options.module,
        memory: options.memory,
        ...(options.guestMemory64 === undefined ? {} : { guestMemory64: options.guestMemory64 }),
        ...(options.threadedTier0Module === undefined ? {} : { threadedTier0Module: options.threadedTier0Module }),
        source: options.source,
        target: options.target,
        jitTier: options.jitTier,
        wake: this.#wake,
        moduleEpoch: this.#moduleEpoch,
      };
      worker.postMessage(attach);
    }
  }

  get workerCount(): number {
    return this.#workers.length;
  }

  get sharedModulesCount(): number {
    return this.#sharedCurrent.size + this.#sharedPrevious.size;
  }

  lookupEntry(key: string): SharedCompiledEntry | undefined {
    const current = this.#sharedCurrent.get(key);
    if (current !== undefined) return current;
    const previous = this.#sharedPrevious.get(key);
    if (previous !== undefined) {
      if (this.#sharedCurrent.size >= MAX_SHARED_GENERATION) {
        this.#sharedPrevious = this.#sharedCurrent;
        this.#sharedCurrent = new Map();
      }
      this.#sharedCurrent.set(key, previous);
    }
    return previous;
  }

  lookupKey(key: string): WebAssembly.Module | undefined {
    const cached = this.lookupEntry(key);
    return cached?.kind === "standalone" ? cached.module : undefined;
  }

  publishKey(key: string, module: WebAssembly.Module): void {
    this.#recordModule(key, module);
  }

  publishLinkedBatch(keys: readonly string[], module: WebAssembly.Module, linkedBytes: number): void {
    this.#recordBatch(keys, module, linkedBytes);
  }

  lookupModule(bytes: Uint8Array): WebAssembly.Module | undefined {
    return this.lookupKey(wasmModuleContentKey(bytes));
  }

  broadcastModule(bytes: Uint8Array, module: WebAssembly.Module): void {
    this.publishKey(wasmModuleContentKey(bytes), module);
  }

  /** Broadcasts the active verified `OXAI v4` index to all secondary vCPUs (and remembers it for future pushes). */
  publishAotIndex(indexBytes: Uint8Array, isa: AotIndexIsa, catalogGeneration: bigint): void {
    if (this.#disposed || this.#failed) return;
    this.#aotIndex = { indexBytes: indexBytes.slice(), isa, catalogGeneration };
    this.#aotPacks.clear();
    const command: UserspaceVcpuAotIndexReadyCommand = {
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "aot-index-ready",
      isa,
      catalogGeneration,
      indexBytes: this.#aotIndex.indexBytes,
    };
    for (const entry of this.#workers) {
      if (entry.detached) continue;
      try {
        entry.worker.postMessage(command);
      } catch {
        // Teardown handled by worker error/detach path.
      }
    }
  }

  /** Broadcasts one precompiled `WebAssembly.Module` AOT pack to all secondary vCPUs (zero re-fetch, zero re-compile). */
  publishAotPack(pack: CompiledAotPackBroadcast): void {
    if (this.#disposed || this.#failed) return;
    if (this.#aotPacks.has(pack.sha256)) return;
    this.#aotPacks.set(pack.sha256, pack);
    const command: UserspaceVcpuAotPackReadyCommand = {
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "aot-pack-ready",
      sha256: pack.sha256,
      sourceSha256: pack.sourceSha256,
      phase: pack.phase,
      bytes: pack.bytes,
      memberCount: pack.memberCount,
      score: pack.score,
      isa: pack.isa,
      module: pack.module,
    };
    for (const entry of this.#workers) {
      if (entry.detached) continue;
      try {
        entry.worker.postMessage(command);
      } catch {
        // Teardown handled by worker error/detach path.
      }
    }
  }

  hasPendingWake(): boolean {
    return this.#receipts?.pending() === true;
  }

  async drain(instance?: Pick<WebAssembly.Instance, "exports">, timeoutMs = 2_000): Promise<void> {
    if (this.#disposed) return;
    this.#draining = true;
    this.#signalShutdown(instance);
    const pending = this.#workers.filter(entry => !entry.detached);
    if (pending.length > 0) {
      await new Promise<void>(resolve => {
        let remaining = pending.length;
        const finish = (): void => {
          clearTimeout(timer);
          for (const entry of pending) delete entry.onDetached;
          resolve();
        };
        const timer = setTimeout(finish, timeoutMs);
        for (const entry of pending) {
          entry.onDetached = () => {
            remaining -= 1;
            if (remaining <= 0) finish();
          };
        }
      });
    }
    this.dispose(instance);
  }

  dispose(instance?: Pick<WebAssembly.Instance, "exports">): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#signalShutdown(instance);
    for (const entry of this.#workers) {
      entry.worker.removeEventListener("message", entry.onMessage);
      entry.worker.removeEventListener("error", entry.onError);
      entry.worker.removeEventListener("messageerror", entry.onError);
      entry.worker.terminate();
    }
    this.#workers.length = 0;
    this.#sharedCurrent.clear();
    this.#sharedPrevious.clear();
    this.#sharedLog.length = 0;
    this.#logBase = 0;
    this.#aotIndex = undefined;
    this.#aotPacks.clear();
    this.#hydration.clear();
  }

  #appendLog(delta: SharedModuleDeltaEntry): void {
    if (this.#sharedLog.length >= MAX_SHARED_GENERATION) {
      const drop = MAX_SHARED_GENERATION >>> 1;
      this.#sharedLog = this.#sharedLog.slice(drop);
      this.#logBase += drop;
    }
    this.#sharedLog.push(delta);
    if (this.#moduleEpoch !== null && !this.#draining && this.#workers.length > 0) {
      Atomics.store(this.#moduleEpoch, 0, (this.#logBase + this.#sharedLog.length) & 0x7fff_ffff);
    }
  }

  #insertSharedEntry(key: string, entry: SharedCompiledEntry): boolean {
    if (this.#sharedCurrent.has(key) || this.#sharedPrevious.has(key)) return false;
    if (this.#sharedCurrent.size >= MAX_SHARED_GENERATION) {
      this.#sharedPrevious = this.#sharedCurrent;
      this.#sharedCurrent = new Map();
    }
    this.#sharedCurrent.set(key, entry);
    return true;
  }

  #recordModule(key: string, module: WebAssembly.Module): void {
    if (this.#disposed || this.#failed) return;
    if (!this.#insertSharedEntry(key, { kind: "standalone", module })) return;
    this.#appendLog({ kind: "standalone", key, module });
  }

  #recordBatch(keys: readonly string[], module: WebAssembly.Module, linkedBytes: number): void {
    if (this.#disposed || this.#failed || keys.length < 2) return;
    let added = false;
    const members = keys.length;
    for (let memberIndex = 0; memberIndex < members; memberIndex += 1) {
      const key = keys[memberIndex];
      if (key === undefined) continue;
      if (this.#insertSharedEntry(key, { kind: "linked", module, members, memberIndex, linkedBytes })) {
        added = true;
      }
    }
    if (!added) return;
    this.#appendLog({ kind: "linked", keys, module, linkedBytes });
    if (this.#hydration.noteLinkedBatch(members)) {
      this.#flushProactiveHydration();
    }
  }

  #flushProactiveHydration(onlyVcpu?: number): void {
    if (this.#disposed || this.#failed || this.#draining || this.#sharedLog.length === 0) return;
    const eligible: WorkerEntry[] = [];
    const vcpus: number[] = [];
    for (const entry of this.#workers) {
      if (!entry.started || entry.detached) continue;
      if (onlyVcpu !== undefined && entry.vcpu !== onlyVcpu) continue;
      eligible.push(entry);
      vcpus.push(entry.vcpu);
    }
    if (vcpus.length === 0) return;
    const plans = this.#hydration.planDeltas(
      vcpus,
      this.#logBase,
      this.#sharedLog.length,
      PULL_DELTA_CHUNK_LIMIT,
    );
    for (const plan of plans) {
      const target = eligible.find(entry => entry.vcpu === plan.vcpu);
      if (target !== undefined) {
        this.#sendModuleDelta(target, plan.fromIndex);
      }
    }
  }

  #sendModuleDelta(entry: WorkerEntry, fromIndex: number): number | undefined {
    if (this.#disposed || this.#failed || this.#draining || entry.detached) return undefined;
    const startOffset = Math.max(0, Math.min(this.#sharedLog.length, fromIndex - this.#logBase));
    const endOffset = Math.min(this.#sharedLog.length, startOffset + PULL_DELTA_CHUNK_LIMIT);
    const entries = this.#sharedLog.slice(startOffset, endOffset);
    const nextIndex = (this.#logBase + endOffset) & 0x7fff_ffff;
    const command: UserspaceVcpuSharedModuleDeltaCommand = {
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "shared-module-delta",
      entries,
      nextIndex,
    };
    try {
      entry.worker.postMessage(command);
      return nextIndex;
    } catch {
      // Worker may be closing; crash/detach handlers own teardown.
      return undefined;
    }
  }

  #signalShutdown(instance?: Pick<WebAssembly.Instance, "exports">): void {
    if (this.#shutdownSignaled || instance === undefined) return;
    this.#shutdownSignaled = true;
    if (typeof instance.exports["oxidevm_userspace_smp_shutdown"] === "function") {
      try {
        call(instance, "oxidevm_userspace_smp_shutdown");
      } catch {
        // Instance may already be torn down or trapped.
      }
    }
  }

  #handleMessage(entry: WorkerEntry, raw: unknown): void {
    if (this.#disposed || this.#failed) return;
    let decoded;
    try {
      decoded = decodeUserspaceVcpuEvent(raw);
    } catch (error) {
      this.#receipts?.delivered();
      if (!this.#draining) {
        this.#fail(error instanceof VMError ? error : new VMError("PROTOCOL_ERROR", "Invalid Userspace vCPU event"));
      }
      return;
    }
    if (
      decoded.type !== "shared-module"
      && decoded.type !== "shared-module-batch"
      && decoded.type !== "sync-modules"
    ) {
      this.#receipts?.delivered();
    }
    switch (decoded.type) {
      case "started":
        entry.started = true;
        this.#hydration.registerWorker(entry.vcpu);
        if (this.#hydration.hasLinkedBatches) {
          this.#flushProactiveHydration(entry.vcpu);
        }
        break;
      case "detached":
        entry.detached = true;
        this.#hydration.removeWorker(entry.vcpu);
        entry.onDetached?.();
        break;
      case "wake":
        if (!this.#draining) this.#onWake();
        break;
      case "sync-modules": {
        const delivered = this.#sendModuleDelta(entry, decoded.fromIndex);
        if (delivered !== undefined) {
          this.#hydration.recordDelivered(entry.vcpu, delivered);
        }
        break;
      }
      case "shared-module":
        if (!this.#draining) {
          this.#recordModule(decoded.key, decoded.module);
        }
        break;
      case "shared-module-batch":
        if (!this.#draining) {
          this.#recordBatch(decoded.keys, decoded.module, decoded.linkedBytes);
        }
        break;
      case "failed":
        entry.detached = true;
        this.#hydration.removeWorker(entry.vcpu);
        entry.onDetached?.();
        if (!this.#draining) {
          this.#fail(new VMError(
            "GUEST_CRASH",
            `Userspace guest CPU ${decoded.vcpu} failed (${decoded.phase}: ${decoded.errorName}): ${decoded.reason}`,
          ));
        }
        break;
    }
  }

  #handleCrash(entry: WorkerEntry): void {
    entry.detached = true;
    this.#hydration.removeWorker(entry.vcpu);
    entry.onDetached?.();
    if (this.#disposed || this.#draining || this.#failed) return;
    this.#fail(new VMError(
      entry.started ? "GUEST_CRASH" : "CORE_LOAD_FAILED",
      `Userspace guest CPU ${entry.vcpu} worker terminated unexpectedly`,
    ));
  }

  #fail(error: VMError): void {
    if (this.#failed) return;
    this.#failed = true;
    this.dispose();
    this.#onFatal(error);
  }
}
