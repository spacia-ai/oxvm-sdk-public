export interface StorageMaintenanceOptions<Store> {
  readonly idleDelayMs: number;
  readonly enqueue: <T>(turn: () => Promise<T>) => Promise<T>;
  readonly isCurrent: (store: Store) => boolean;
  readonly run: (store: Store, holdWorkspaceReserve: boolean) => Promise<void>;
  readonly scheduleTimer?: (callback: () => void, delayMs: number) => () => void;
}

interface PendingMaintenance<Store> {
  readonly store: Store;
  holdWorkspaceReserve: boolean;
}

/**
 * Schedules snapshot thinning, garbage collection, and 256 MiB disk-reserve acquisition strictly
 * after foreground storage traffic goes idle, while serializing the actual OPFS work onto the
 * worker's storage queue so it never races active operations or recreates a closed reserve.
 */
export class StorageMaintenanceScheduler<Store> {
  readonly #idleDelayMs: number;
  readonly #enqueue: <T>(turn: () => Promise<T>) => Promise<T>;
  readonly #isCurrent: (store: Store) => boolean;
  readonly #run: (store: Store, holdWorkspaceReserve: boolean) => Promise<void>;
  readonly #scheduleTimer: (callback: () => void, delayMs: number) => () => void;

  #foregroundDepth = 0;
  #generation = 0;
  #pending: PendingMaintenance<Store> | undefined;
  #cancelTimer: (() => void) | undefined;

  constructor(options: StorageMaintenanceOptions<Store>) {
    this.#idleDelayMs = options.idleDelayMs;
    this.#enqueue = options.enqueue;
    this.#isCurrent = options.isCurrent;
    this.#run = options.run;
    this.#scheduleTimer = options.scheduleTimer ?? ((callback, delayMs) => {
      const handle = setTimeout(callback, delayMs);
      return () => { clearTimeout(handle); };
    });
  }

  enterForeground(): void {
    this.#foregroundDepth += 1;
    if (this.#cancelTimer !== undefined) {
      this.#cancelTimer();
      this.#cancelTimer = undefined;
    }
  }

  leaveForeground(): void {
    if (this.#foregroundDepth > 0) this.#foregroundDepth -= 1;
    if (this.#foregroundDepth === 0 && this.#pending !== undefined && this.#cancelTimer === undefined) {
      this.#armTimer();
    }
  }

  schedule(store: Store, holdWorkspaceReserve: boolean): void {
    if (this.#pending !== undefined && this.#pending.store === store) {
      this.#pending.holdWorkspaceReserve ||= holdWorkspaceReserve;
    } else {
      this.#pending = { store, holdWorkspaceReserve };
    }
    if (this.#cancelTimer !== undefined) {
      this.#cancelTimer();
      this.#cancelTimer = undefined;
    }
    if (this.#foregroundDepth === 0) {
      this.#armTimer();
    }
  }

  cancelReserve(): void {
    if (this.#pending !== undefined) {
      this.#pending.holdWorkspaceReserve = false;
    }
  }

  cancelAll(): void {
    this.#generation += 1;
    this.#pending = undefined;
    if (this.#cancelTimer !== undefined) {
      this.#cancelTimer();
      this.#cancelTimer = undefined;
    }
  }

  #armTimer(): void {
    const generation = this.#generation;
    this.#cancelTimer = this.#scheduleTimer(() => {
      this.#cancelTimer = undefined;
      if (generation !== this.#generation) return;
      const pending = this.#pending;
      if (pending === undefined) return;
      if (this.#foregroundDepth > 0) {
        this.#armTimer();
        return;
      }
      this.#pending = undefined;
      void this.#enqueue(async () => {
        if (generation !== this.#generation || !this.#isCurrent(pending.store)) return;
        if (this.#foregroundDepth > 0) {
          this.schedule(pending.store, pending.holdWorkspaceReserve);
          return;
        }
        await this.#run(pending.store, pending.holdWorkspaceReserve);
      }).catch(() => undefined);
    }, this.#idleDelayMs);
  }
}
