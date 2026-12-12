/**
 * Delays background worker bootstrap (JIT translator and secondary SMP vCPUs)
 * until after `vmReady` resolves, while still allowing immediate startup once
 * real guest execution begins or cancellation across checkpoint freeze/disposal.
 */
export class DeferredWorkerBootstrap {
  readonly #start: () => void;
  readonly #delayMs: number;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #started = false;
  #cancelled = false;

  constructor(start: () => void, delayMs = 20) {
    this.#start = start;
    this.#delayMs = delayMs;
  }

  /** Arms the deferred bootstrap timer once unless already started or cancelled. */
  schedule(): void {
    if (this.#started || this.#cancelled || this.#timer !== undefined) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.startNow();
    }, this.#delayMs);
  }

  /** Starts the deferred workers immediately unless already started or cancelled. */
  startNow(): void {
    if (this.#started || this.#cancelled) return;
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    this.#started = true;
    this.#start();
  }

  /** Cancels any pending timer and prevents subsequent starts until `reset()`. */
  cancel(): void {
    this.#cancelled = true;
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
  }

  /** Re-enables scheduling after a checkpoint freeze/restore cycle. */
  reset(): void {
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    this.#started = false;
    this.#cancelled = false;
  }
}
