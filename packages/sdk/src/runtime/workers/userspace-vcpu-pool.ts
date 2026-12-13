import { VMError } from "../errors.js";
import { AttentionReceipts, createAttentionCounter, type AttentionCounter } from "../host-attention.js";
import type { UserspaceJitTier } from "../jit-tier-option.js";
import { callUserspaceU32 as call } from "./userspace-exports.js";
import {
  USERSPACE_VCPU_PROTOCOL_VERSION,
  type UserspaceVcpuAttach,
  type UserspaceVcpuTarget,
  decodeUserspaceVcpuEvent,
} from "./userspace-vcpu-protocol.js";

export interface UserspaceVcpuPoolOptions {
  readonly module: WebAssembly.Module;
  readonly memory: WebAssembly.Memory;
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
export class UserspaceVcpuPool {
  readonly #workers: WorkerEntry[] = [];
  readonly #wake: AttentionCounter | null;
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
    this.#receipts = this.#wake === null ? undefined : new AttentionReceipts(this.#wake);
    if (this.#wake === null || options.cpus <= 1) return;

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
        source: options.source,
        target: options.target,
        jitTier: options.jitTier,
        wake: this.#wake,
      };
      worker.postMessage(attach);
    }
  }

  get workerCount(): number {
    return this.#workers.length;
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
    this.#receipts?.delivered();
    if (this.#disposed || this.#failed) return;
    let decoded;
    try {
      decoded = decodeUserspaceVcpuEvent(raw);
    } catch (error) {
      if (!this.#draining) {
        this.#fail(error instanceof VMError ? error : new VMError("PROTOCOL_ERROR", "Invalid Userspace vCPU event"));
      }
      return;
    }
    switch (decoded.type) {
      case "started":
        entry.started = true;
        break;
      case "detached":
        entry.detached = true;
        entry.onDetached?.();
        break;
      case "wake":
        if (!this.#draining) this.#onWake();
        break;
      case "failed":
        entry.detached = true;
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
