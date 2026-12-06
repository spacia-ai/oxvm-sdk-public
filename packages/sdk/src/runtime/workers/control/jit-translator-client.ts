import { AttentionReceipts, createAttentionCounter, type AttentionCounter } from "../../host-attention.js";
import {
  JIT_TRANSLATOR_PROTOCOL_VERSION,
  type JitTranslatedArtifact,
  type JitTranslatedMember,
  type JitTranslatorAttach,
  decodeJitTranslatorResponse,
} from "./jit-translator-protocol.js";

/** The translator worker as the execution worker uses it. */
export interface JitTranslatorTransport {
  postMessage(message: unknown): void;
  terminate(): void;
  addEventListener(type: "message" | "error" | "messageerror", listener: (event: Event) => void): void;
  removeEventListener(type: "message" | "error" | "messageerror", listener: (event: Event) => void): void;
}

/** What the client needs from its worker: a translator and shared memory for the ready
 * counter. A page that is not cross-origin isolated has neither. */
export interface JitTranslatorHost {
  readonly createTransport: () => JitTranslatorTransport;
  readonly sharedCounter: () => AttentionCounter | null;
  readonly warmEntries: boolean;
}

export type JitTranslation =
  | {
      readonly kind: "translated";
      readonly members: readonly JitTranslatedMember[];
      readonly module: WebAssembly.Module;
      readonly linkedBytes: number | null;
      readonly compileMilliseconds: number;
    }
  | {
      readonly kind: "untranslated";
      readonly id: bigint;
      readonly artifact: JitTranslatedArtifact | null;
      readonly errorName: string;
      readonly reason: string;
    };

/** `idle`: no worker yet. `starting`: the worker sets its engine instance up. `running`: it
 * takes regions. `unavailable`: it is gone and never ran engine code, so the guest's instance
 * translates for itself. `failed`: it died after engine code ran in it, and the engine memory
 * it shares with the guest can no longer be trusted. */
export type JitTranslatorState = "idle" | "starting" | "running" | "unavailable" | "failed";

/**
 * Owns the JIT translator worker of one engine memory. The engine queues regions for the
 * worker's instance itself; this starts the worker, collects the compiled modules it posts and
 * reports its death. A translator is never restarted: one that died in engine code may have
 * died inside the engine's exchange or allocator, and only a new engine memory is known to be
 * sound.
 */
export class JitTranslatorClient {
  readonly #host: JitTranslatorHost;
  #transport: JitTranslatorTransport | undefined;
  #received: AttentionReceipts | undefined;
  #results: JitTranslation[] = [];
  #state: JitTranslatorState = "idle";
  /** Whether the worker has said anything: until then only its script can have failed. */
  #heard = false;
  #failure: { readonly errorName: string; readonly reason: string } | undefined;

  constructor(host: JitTranslatorHost) {
    this.#host = host;
  }

  get state(): JitTranslatorState {
    return this.#state;
  }

  /** What a `failed` translator reported, when it could report anything. */
  get failure(): { readonly errorName: string; readonly reason: string } | undefined {
    return this.#failure;
  }

  /** Starts the worker on `memory` with a second instance of `module`. Returns false, and
   * stays idle or failed, when the context has no shared memory or no worker. */
  start(module: WebAssembly.Module, memory: WebAssembly.Memory): boolean {
    if (this.#state !== "idle") return false;
    const ready = this.#host.sharedCounter();
    if (ready === null) return false;
    let transport: JitTranslatorTransport;
    try {
      transport = this.#host.createTransport();
    } catch {
      this.#state = "unavailable";
      return false;
    }
    transport.addEventListener("message", this.#receive);
    transport.addEventListener("error", this.#workerFailure);
    transport.addEventListener("messageerror", this.#workerFailure);
    this.#transport = transport;
    this.#received = new AttentionReceipts(ready);
    this.#state = "starting";
    const attach: JitTranslatorAttach = {
      version: JIT_TRANSLATOR_PROTOCOL_VERSION,
      type: "attach",
      module,
      memory,
      ready,
      warmEntries: this.#host.warmEntries,
    };
    try {
      transport.postMessage(attach);
    } catch {
      this.#stop("unavailable");
      return false;
    }
    return true;
  }

  /** Whether a translation waits in `take`, or the worker has posted a message this worker
   * has not received yet: the guest's slice can end so it is received sooner. */
  resultReady(): boolean {
    return this.#results.length !== 0 || this.#received?.pending() === true;
  }

  hasResults(): boolean {
    return this.#results.length !== 0;
  }

  /** The translations received so far, oldest first. */
  take(): JitTranslation[] {
    const results = this.#results;
    this.#results = [];
    return results;
  }

  dispose(): void {
    this.#results = [];
    this.#disconnect();
    if (this.#state !== "failed" && this.#state !== "unavailable") this.#state = "idle";
  }

  readonly #receive = (event: Event): void => {
    if (!(event instanceof MessageEvent)) return this.#workerFailure();
    let response;
    try {
      response = decodeJitTranslatorResponse(event.data);
    } catch {
      this.#workerFailure();
      return;
    }
    this.#received?.delivered();
    this.#heard = true;
    if (response.type === "failed") {
      this.#failure = { errorName: response.errorName, reason: response.reason };
      this.#stop(response.phase === "instantiate" ? "unavailable" : "failed");
      return;
    }
    if (response.type === "started") {
      if (this.#state === "starting") this.#state = "running";
      return;
    }
    if (this.#state !== "running") return this.#workerFailure();
    this.#results.push(response.type === "translated"
      ? {
          kind: "translated", members: response.members, module: response.module,
          linkedBytes: response.linkedBytes, compileMilliseconds: response.compileMilliseconds,
        }
      : {
          kind: "untranslated", id: response.id, artifact: response.artifact,
          errorName: response.errorName, reason: response.reason,
        });
  };

  /** The worker died without a report, or sent what cannot be decoded. Before its first
   * message only its script can have failed to load; afterwards engine code has run. */
  readonly #workerFailure = (): void => { this.#stop(this.#heard ? "failed" : "unavailable"); };

  #stop(state: "unavailable" | "failed"): void {
    this.#disconnect();
    this.#state = state;
  }

  #disconnect(): void {
    const transport = this.#transport;
    if (transport === undefined) return;
    transport.removeEventListener("message", this.#receive);
    transport.removeEventListener("error", this.#workerFailure);
    transport.removeEventListener("messageerror", this.#workerFailure);
    transport.terminate();
    this.#transport = undefined;
    this.#received = undefined;
  }
}

/** The browser host: a module worker and, when cross-origin isolated, a shared ready counter. */
export function browserJitTranslatorHost(warmEntries: boolean): JitTranslatorHost {
  return {
    createTransport: () => new Worker(
      new URL("../jit-translator.worker.js", import.meta.url),
      { type: "module", name: "oxidevm-jit-translator" },
    ),
    sharedCounter: createAttentionCounter,
    warmEntries,
  };
}
