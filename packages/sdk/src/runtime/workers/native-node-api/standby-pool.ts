import { exactKeys, record } from "../../decode.js";

/** Maximum clean, unassigned native process workers held ready ahead of spawns. */
export const STANDBY_POOL_TARGET = 6;
/** Wire version for stateless pre-warm handshakes before any guest assignment. */
export const NATIVE_WORKER_PREWARM_VERSION = 1;

export interface PrewarmModules {
  readonly compilerModule: WebAssembly.Module;
  readonly httpParserModule: WebAssembly.Module;
  readonly brotliModule: WebAssembly.Module | null;
  readonly sqliteModule: WebAssembly.Module | null;
  readonly zstdModule: WebAssembly.Module | null;
  readonly fastCodecsModule: WebAssembly.Module | null;
}

export interface StandbyWorkerHandle {
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  onmessageerror: ((event: MessageEvent<unknown>) => void) | null;
  postMessage(message: unknown): void;
  terminate(): void;
}

type StandbyState = "booting" | "ready" | "warming" | "warm";

interface StandbySlot<W extends StandbyWorkerHandle> {
  readonly worker: W;
  state: StandbyState;
}

export function isWorkerReady(input: Readonly<Record<string, unknown>>): boolean {
  if (input["version"] !== 1 || input["type"] !== "worker-ready") return false;
  exactKeys(input, ["version", "type"]);
  return true;
}

export function isWorkerWarm(input: Readonly<Record<string, unknown>>): boolean {
  if (input["version"] !== NATIVE_WORKER_PREWARM_VERSION || input["type"] !== "worker-warm") return false;
  exactKeys(input, ["version", "type"]);
  return true;
}

function buildPrewarmMessage(modules: PrewarmModules): Readonly<Record<string, unknown>> {
  return {
    version: NATIVE_WORKER_PREWARM_VERSION,
    type: "prewarm",
    compilerModule: modules.compilerModule,
    httpParserModule: modules.httpParserModule,
    ...(modules.brotliModule === null ? {} : { brotliModule: modules.brotliModule }),
    ...(modules.sqliteModule === null ? {} : { sqliteModule: modules.sqliteModule }),
    ...(modules.zstdModule === null ? {} : { zstdModule: modules.zstdModule }),
    ...(modules.fastCodecsModule === null ? {} : { fastCodecsModule: modules.fastCodecsModule }),
  };
}

/**
 * Owns the bounded pool of unassigned native process workers for `broker.worker.ts`.
 *
 * Standby workers receive ONLY static, stateless compiled `WebAssembly.Module` payloads
 * during pre-warming — never any guest PID, environment, ports, or filesystem state.
 * Once claimed by a process, a worker is permanently removed from the pool and hard-
 * terminated by the broker on process exit.
 */
export class NativeStandbyPool<W extends StandbyWorkerHandle = Worker> {
  readonly #slots: StandbySlot<W>[] = [];
  readonly #spawnWorker: (name: string) => W;
  readonly #maxProcesses: number;
  readonly #targetSize: number;
  #modules: PrewarmModules | undefined;
  #enabled = false;
  #closed = false;

  constructor(
    spawnWorker: (name: string) => W,
    maxProcesses: number,
    targetSize: number = STANDBY_POOL_TARGET,
  ) {
    this.#spawnWorker = spawnWorker;
    this.#maxProcesses = maxProcesses;
    this.#targetSize = targetSize;
  }

  get size(): number {
    return this.#slots.length;
  }

  /** Enables standby creation once compiler modules resolve; optionally begins Wasm pre-warming. */
  enable(reserved: number, modules?: PrewarmModules): void {
    if (this.#closed) return;
    this.#enabled = true;
    if (modules !== undefined) {
      this.#modules = modules;
      for (const slot of this.#slots) {
        if (slot.state === "ready") this.#sendPrewarm(slot, modules);
      }
    }
    this.fill(reserved);
  }

  /** Replenishes idle slots up to the bounded target without exceeding `maxProcesses`. */
  fill(reserved: number): void {
    while (
      !this.#closed
      && this.#enabled
      && this.#slots.length < this.#targetSize
      && reserved + this.#slots.length < this.#maxProcesses
    ) {
      let worker: W;
      try {
        worker = this.#spawnWorker("oxidevm-native-js-standby");
      } catch {
        return;
      }
      const slot: StandbySlot<W> = { worker, state: "booting" };
      this.#slots.push(slot);
      worker.onmessage = (message: MessageEvent<unknown>) => {
        this.#handleMessage(slot, message.data);
      };
      worker.onerror = (error: ErrorEvent) => {
        error.preventDefault();
        this.#discard(slot);
      };
      worker.onmessageerror = () => {
        this.#discard(slot);
      };
    }
  }

  /** Claims the warmest available standby worker, or spawns a fresh cold worker if empty. */
  claim(pid: number): W {
    if (this.#slots.length > 0) {
      const index = this.#selectBestIndex();
      const [claimed] = this.#slots.splice(index, 1);
      if (claimed !== undefined) return claimed.worker;
    }
    return this.#spawnWorker(`oxidevm-native-js-${String(pid)}`);
  }

  /** Permanently terminates every unassigned standby worker and closes the pool. */
  dispose(): void {
    this.#closed = true;
    for (const slot of this.#slots.splice(0)) {
      slot.worker.terminate();
    }
  }

  #selectBestIndex(): number {
    for (const desired of ["warm", "warming", "ready"] as const) {
      const idx = this.#slots.findIndex(slot => slot.state === desired);
      if (idx !== -1) return idx;
    }
    return 0;
  }

  #handleMessage(slot: StandbySlot<W>, data: unknown): void {
    try {
      const payload = record(data, "native standby event");
      if (slot.state === "booting") {
        if (!isWorkerReady(payload)) {
          this.#discard(slot);
          return;
        }
        if (this.#modules !== undefined) {
          this.#sendPrewarm(slot, this.#modules);
        } else {
          slot.state = "ready";
        }
        return;
      }
      if (slot.state === "warming") {
        if (!isWorkerWarm(payload)) {
          this.#discard(slot);
          return;
        }
        slot.state = "warm";
        return;
      }
      this.#discard(slot);
    } catch {
      this.#discard(slot);
    }
  }

  #sendPrewarm(slot: StandbySlot<W>, modules: PrewarmModules): void {
    try {
      slot.state = "warming";
      slot.worker.postMessage(buildPrewarmMessage(modules));
    } catch {
      this.#discard(slot);
    }
  }

  #discard(slot: StandbySlot<W>): void {
    const index = this.#slots.indexOf(slot);
    if (index === -1) return;
    this.#slots.splice(index, 1);
    slot.worker.terminate();
  }
}
