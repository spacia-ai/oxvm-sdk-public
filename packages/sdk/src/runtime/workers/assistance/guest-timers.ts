import type { GuestTimerClock } from "../../js-process/timer-clock.js";
import { validateInteger } from "./node-util-validators.js";
import type { createProcessTimers } from "./process-timers.js";

const millisecondsToNanoseconds = 1_000_000n;
const NativeAbortController = globalThis.AbortController;

interface Deadline {
  readonly callback: () => void;
  readonly period: bigint;
  time: bigint;
}

interface Wait {
  readonly time: bigint;
  readonly controller: AbortController;
}

/** Host one Linux deadline per worker. The existing timer owner tracks callbacks and process references. */
export class GuestTimerScheduler {
  readonly #deadlines = new Map<object, Deadline>();
  #waiting: Wait | undefined;
  #disposed = false;

  constructor(private readonly clock: Pick<GuestTimerClock, "monotonic" | "sleepUntil">, private readonly failed: (error: unknown) => void) {}

  readonly setTimeout = (callback: () => void, delay: number): unknown => this.#schedule(callback, delay, false);
  readonly setInterval = (callback: () => void, delay: number): unknown => this.#schedule(callback, delay, true);
  readonly clearTimeout = (handle: unknown): void => {
    if (typeof handle !== "object" || handle === null) return;
    const deadline = this.#deadlines.get(handle);
    if (deadline === undefined) return;
    this.#deadlines.delete(handle);
    if (deadline.time === this.#waiting?.time) this.#reconcile();
  };
  readonly clearInterval = this.clearTimeout;

  #schedule(callback: () => void, delay: number, repeat: boolean): Deadline {
    if (this.#disposed) throw new Error("Guest timers are disposed");
    const wait = BigInt(delay) * millisecondsToNanoseconds;
    const deadline = { callback, period: repeat ? wait : 0n, time: this.clock.monotonic() + wait };
    this.#deadlines.set(deadline, deadline);
    if (this.#waiting === undefined || deadline.time < this.#waiting.time) this.#reconcile();
    return deadline;
  }

  #reconcile(): void {
    if (this.#disposed) return;
    let time: bigint | undefined;
    for (const entry of this.#deadlines.values()) if (time === undefined || entry.time < time) time = entry.time;
    if (this.#waiting !== undefined) {
      if (time !== this.#waiting.time) this.#waiting.controller.abort();
    } else if (time !== undefined) {
      const wait = { time, controller: new NativeAbortController() };
      this.#waiting = wait;
      void this.#sleep(wait);
    }
  }

  async #sleep({ time, controller }: Wait): Promise<void> {
    try {
      const now = await this.clock.sleepUntil(time, controller.signal);
      if (!controller.signal.aborted) this.#wake(now);
    } catch (error) {
      if (!controller.signal.aborted) {
        this.dispose();
        this.failed(error);
      }
    } finally {
      // Wait until Rust replies to the old request before using the next slot.
      this.#waiting = undefined;
      this.#reconcile();
    }
  }

  #wake(now: bigint): void {
    const due = [...this.#deadlines.values()].filter(entry => entry.time <= now)
      .sort((left, right) => left.time === right.time ? 0 : left.time < right.time ? -1 : 1);
    for (const entry of due) {
      if (!this.#deadlines.has(entry)) continue;
      if (entry.period === 0n) this.#deadlines.delete(entry);
      else {
        entry.time = now + entry.period;
        this.#deadlines.delete(entry);
        this.#deadlines.set(entry, entry);
      }
      entry.callback();
    }
  }

  dispose(): void {
    this.#disposed = true;
    this.#deadlines.clear();
    this.#waiting?.controller.abort();
  }
}

/** Keep the standard AbortSignal object and use an unreferenced process timer for timeout. */
export function installGuestAbortTimeout(timers: Pick<ReturnType<typeof createProcessTimers>, "setTimeout">): () => void {
  const constructor = globalThis.AbortSignal;
  const previous = Object.getOwnPropertyDescriptor(constructor, "timeout");
  function timeout(delay: unknown): AbortSignal {
    validateInteger(delay, "delay", 0, 0xffff_ffff);
    const controller = new NativeAbortController();
    timers.setTimeout(() => { controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")); }, delay).unref();
    return controller.signal;
  }
  Object.defineProperty(constructor, "timeout", { ...previous, configurable: true, writable: true, value: timeout });
  return () => {
    if (previous === undefined) Reflect.deleteProperty(constructor, "timeout");
    else Object.defineProperty(constructor, "timeout", previous);
  };
}
