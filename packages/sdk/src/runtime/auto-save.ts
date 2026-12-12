import { VMError, type VMErrorCode } from "./errors.js";
import { checkpointFailureSummary } from "./protocol/checkpoint-failure.js";
import type { AutoSaveBusyCause, AutoSaveHint, SaveReport, SnapshotEventRecord } from "./protocol.js";

/** Saves while the guest runs this often... */
const INTERVAL_MILLISECONDS = 2 * 60_000;
/** ...and, while saves pause the guest too long, keep failing or find the VM busy, this rarely at most. */
const MAX_INTERVAL_MILLISECONDS = 15 * 60_000;
/** A burst of activity is saved once it has been quiet this long. */
const ACTIVITY_DEBOUNCE_MILLISECONDS = 10_000;
/** No automatic save starts this soon after a keystroke. */
const TYPING_GUARD_MILLISECONDS = 2_000;
/** Saves start at least this far apart... */
const MIN_SPACING_MILLISECONDS = 20_000;
/** ...and at least this many times the last save's duration apart. */
const SPACING_FACTOR = 20;
/** The guest may pause this long per save at p95 over the last saves before saves thin out. */
const PAUSE_BUDGET_MILLISECONDS = 250;
const PAUSE_WINDOW = 5;
const QUOTA_RETRY_MILLISECONDS = 60_000;
const MAX_QUOTA_RETRY_MILLISECONDS = 30 * 60_000;
/** A save the VM refused as busy is tried again this much later, doubling up to `MAX_INTERVAL_MILLISECONDS`. */
const BUSY_RETRY_MILLISECONDS = 60_000;

export interface AutoSavePolicy {
  readonly enabled: boolean;
}

export type AutoSaveEvent = SaveReport | Extract<SnapshotEventRecord, { readonly type: "auto-save-paused" }>;

export interface AutoSaveHost {
  readonly prepare?: (signal: AbortSignal) => Promise<void>;
  readonly now: () => number;
  readonly schedule: (delay: number, run: () => void) => () => void;
  readonly dirty: () => boolean | Promise<boolean>;
  readonly save: (report: (event: SaveReport) => void) => Promise<{ readonly pauseMilliseconds: number }>;
  readonly collect: () => Promise<void>;
  readonly emit: (event: AutoSaveEvent) => void;
}

interface Timer {
  readonly at: number;
  readonly cancel: () => void;
}

type SaveRequest = "none" | "soon" | "hidden";

type Attempt =
  | { readonly kind: "timed" }
  | { readonly kind: "hinted"; readonly retryAt: number }
  | { readonly kind: "preparation" };

export class AutoSave {
  readonly #host: AutoSaveHost;
  #enabled = false;
  #interval = INTERVAL_MILLISECONDS;
  #intervalTimer: Timer | undefined;
  #soonTimer: Timer | undefined;
  #lastSaveEnd: number | undefined;
  #lastSaveDuration = 0;
  readonly #pauses: number[] = [];
  #lastKeystroke: number | undefined;
  #saving = false;
  #request: SaveRequest = "none";
  #quotaRetry = QUOTA_RETRY_MILLISECONDS;
  #busyRetry = BUSY_RETRY_MILLISECONDS;
  #failureInterval = INTERVAL_MILLISECONDS;
  #busy: AutoSaveBusyCause | undefined;
  #preparation: AbortController | undefined;
  #prepareTimer: Timer | undefined;
  #prepared = false;

  constructor(host: AutoSaveHost) {
    this.#host = host;
  }

  configure(policy: AutoSavePolicy): void {
    this.#enabled = policy.enabled;
    this.#busy = undefined;
    this.#stopInterval();
    this.#stopSoon();
    if (!policy.enabled) { this.#prepareTimer?.cancel(); this.#prepareTimer = undefined; this.#preparation?.abort(); this.#prepared = false; }
    else this.#armPreparation(this.#host.now());
    if (policy.enabled) this.#armInterval(this.#host.now() + this.#interval);
  }

  hint(hint: AutoSaveHint): void {
    if (!this.#enabled) return;
    const now = this.#host.now();
    switch (hint) {
      case "hidden":
        void this.#fire("hidden");
        return;
      case "activity":
        this.#lastKeystroke = now;
        this.#preparation?.abort();
        this.#armPreparation(now + TYPING_GUARD_MILLISECONDS);
        this.#requestSoon(now + ACTIVITY_DEBOUNCE_MILLISECONDS, true);
        return;
      case "files-changed":
        this.#requestSoon(now + ACTIVITY_DEBOUNCE_MILLISECONDS, true);
        return;
      case "visible":
        return;
    }
  }

  resetPreparation(): void {
    this.#prepared = false; this.#preparation?.abort();
    if (this.#enabled) this.#armPreparation(this.#host.now());
  }

  #armPreparation(at: number): void {
    if (this.#host.prepare === undefined || this.#prepared || !this.#enabled) return;
    this.#prepareTimer?.cancel();
    this.#prepareTimer = this.#timer(at, () => { this.#prepareTimer = undefined; void this.#prepare(); });
  }

  async #prepare(): Promise<void> {
    if (!this.#enabled || this.#prepared || this.#host.prepare === undefined) return;
    const quiet = (this.#lastKeystroke ?? -Infinity) + TYPING_GUARD_MILLISECONDS;
    if (this.#saving || this.#preparation !== undefined || this.#host.now() < quiet) {
      this.#armPreparation(Math.max(this.#host.now() + TYPING_GUARD_MILLISECONDS, quiet)); return;
    }
    const controller = new AbortController(); this.#preparation = controller;
    let retry: number | undefined;
    try {
      retry = await this.#saveOrPause({ kind: "preparation" }, () => this.#host.prepare?.(controller.signal) ?? Promise.resolve());
      if (!controller.signal.aborted && retry === undefined) this.#prepared = true;
    } catch { retry = this.#interval; }
    finally { if (this.#preparation === controller) this.#preparation = undefined; }
    if (this.#preparationEnabled()) this.#armPreparation(controller.signal.aborted
      ? Math.max(this.#host.now(), (this.#lastKeystroke ?? -Infinity) + TYPING_GUARD_MILLISECONDS)
      : this.#host.now() + (retry ?? this.#interval));
  }

  #preparationEnabled(): boolean { return this.#enabled && !this.#prepared; }

  saved(endedAt: number, durationMilliseconds: number, pauseMilliseconds: number): void {
    this.#record(endedAt, durationMilliseconds, pauseMilliseconds);
    if (this.#enabled && !this.#saving) this.#armInterval(endedAt + this.#interval);
  }

  #requestSoon(at: number, debounced: boolean): void {
    if (this.#saving) {
      this.#askAfterSave("soon");
      return;
    }
    const due = Math.max(at, this.#spacedFrom());
    if (!debounced && this.#soonTimer !== undefined && this.#soonTimer.at <= due) return;
    this.#stopSoon();
    this.#soonTimer = this.#timer(due, () => {
      this.#soonTimer = undefined;
      void this.#fire("soon");
    });
  }

  #armInterval(at: number): void {
    this.#stopInterval();
    this.#intervalTimer = this.#timer(at, () => {
      this.#intervalTimer = undefined;
      void this.#fire("interval");
    });
  }

  #timer(at: number, run: () => void): Timer {
    return { at, cancel: this.#host.schedule(Math.max(0, at - this.#host.now()), run) };
  }

  #stopInterval(): void {
    this.#intervalTimer?.cancel();
    this.#intervalTimer = undefined;
  }

  #stopSoon(): void {
    this.#soonTimer?.cancel();
    this.#soonTimer = undefined;
  }

  #askAfterSave(request: "soon" | "hidden"): void {
    if (this.#request !== "hidden") this.#request = request;
  }

  #takeRequest(): SaveRequest {
    const request = this.#request;
    this.#request = "none";
    return request;
  }

  #spacedFrom(): number {
    if (this.#lastSaveEnd === undefined) return 0;
    return this.#lastSaveEnd + Math.max(MIN_SPACING_MILLISECONDS, SPACING_FACTOR * this.#lastSaveDuration);
  }

  async #fire(timer: "interval" | "soon" | "hidden"): Promise<void> {
    if (!this.#enabled) return;
    const now = this.#host.now();
    const quietFrom = (this.#lastKeystroke ?? -Infinity) + TYPING_GUARD_MILLISECONDS;
    if (timer !== "hidden" && now < quietFrom) {
      if (timer === "interval") this.#armInterval(quietFrom);
      else this.#requestSoon(quietFrom, true);
      return;
    }
    if (this.#saving) {
      this.#askAfterSave(timer === "hidden" ? "hidden" : "soon");
      return;
    }
    await this.#save(timer);
  }

  async #save(timer: "interval" | "soon" | "hidden"): Promise<void> {
    const attempt: Attempt = timer === "interval" ? { kind: "timed" }
      : { kind: "hinted", retryAt: this.#intervalTimer?.at ?? this.#host.now() + this.#busyRetry };
    this.#saving = true;
    this.#request = "none";
    this.#stopSoon();
    this.#stopInterval();
    let retry: number | undefined;
    try {
      if (await this.#host.dirty() && this.#enabled) retry = await this.#saveOrPause(attempt);
    } catch {
      this.#failureInterval = Math.min(this.#failureInterval * 2, MAX_INTERVAL_MILLISECONDS);
    } finally {
      this.#saving = false;
    }
    const request = this.#takeRequest();
    if (!this.#enabled) return;
    const now = this.#host.now();
    if (retry !== undefined) {
      this.#armInterval(now + retry);
      return;
    }
    this.#armInterval(now + Math.max(this.#interval, this.#failureInterval));
    if (request === "hidden") void this.#fire("hidden");
    else if (request === "soon") this.#requestSoon(now, false);
  }

  async #saveOrPause(attempt: Attempt, run: () => Promise<void> = () => this.#saveOnce()): Promise<number | undefined> {
    try {
      await run();
    } catch (error) {
      const busy = this.#busyPause(error, attempt);
      if (busy !== undefined) return busy;
      if (!refusedForSpace(error)) throw error;
      await this.#host.collect();
      try {
        await run();
      } catch (again) {
        return this.#busyPause(again, attempt) ?? this.#quotaPause(again);
      }
    }
    this.#quotaRetry = QUOTA_RETRY_MILLISECONDS;
    return undefined;
  }

  #busyPause(error: unknown, attempt: Attempt): number | undefined {
    const cause = error instanceof VMError ? busyCause(error) : undefined;
    if (cause === undefined) return undefined;
    const retry = this.#busyWait(attempt);
    if (this.#busy !== cause) this.#emit({ type: "auto-save-paused", reason: "busy", cause, retryInMilliseconds: Math.ceil(retry) });
    this.#busy = cause;
    return retry;
  }

  #busyWait(attempt: Attempt): number {
    switch (attempt.kind) {
      case "timed": {
        const retry = this.#busyRetry;
        this.#busyRetry = Math.min(retry * 2, MAX_INTERVAL_MILLISECONDS);
        return retry;
      }
      case "hinted":
        return Math.max(0, attempt.retryAt - this.#host.now());
      case "preparation":
        return this.#busyRetry;
    }
  }

  #quotaPause(error: unknown): number {
    if (!refusedForSpace(error)) throw error;
    const retry = this.#quotaRetry;
    this.#quotaRetry = Math.min(retry * 2, MAX_QUOTA_RETRY_MILLISECONDS);
    this.#emit({ type: "auto-save-paused", reason: "quota", retryInMilliseconds: retry });
    return retry;
  }

  async #saveOnce(): Promise<void> {
    const startedAt = this.#host.now();
    const { pauseMilliseconds } = await this.#host.save(this.#reporter());
    const endedAt = this.#host.now();
    this.#record(endedAt, endedAt - startedAt, pauseMilliseconds);
  }

  #reporter(): (report: SaveReport) => void {
    let start: Extract<SaveReport, { readonly type: "save-started" }> | undefined;
    return (report) => {
      if (report.type === "save-started" && this.#busy !== undefined) {
        start = report;
        return;
      }
      if (report.type === "save-failed" && busyCause(report.error) !== undefined) return;
      if (start !== undefined) this.#emit(start);
      start = undefined;
      this.#emit(report);
    };
  }

  #emit(event: AutoSaveEvent): void {
    if (event.type !== "auto-save-paused" || event.reason !== "busy") this.#busy = undefined;
    this.#host.emit(event);
  }

  #record(endedAt: number, durationMilliseconds: number, pauseMilliseconds: number): void {
    this.#lastSaveEnd = endedAt;
    this.#lastSaveDuration = durationMilliseconds;
    this.#busy = undefined;
    this.#busyRetry = BUSY_RETRY_MILLISECONDS;
    this.#failureInterval = INTERVAL_MILLISECONDS;
    this.#pauses.push(pauseMilliseconds);
    if (this.#pauses.length > PAUSE_WINDOW) this.#pauses.shift();
    const p95 = Math.max(...this.#pauses);
    this.#interval = p95 > PAUSE_BUDGET_MILLISECONDS
      ? Math.min(this.#interval * 2, MAX_INTERVAL_MILLISECONDS)
      : INTERVAL_MILLISECONDS;
  }
}

function refusedForSpace(error: unknown): boolean {
  return error instanceof VMError && error.code === "QUOTA_EXCEEDED";
}

function busyCause(failure: {
  readonly code: VMErrorCode;
  readonly detail?: Readonly<Record<string, unknown>> | undefined;
}): AutoSaveBusyCause | undefined {
  if (failure.code === "FEATURE_NOT_AVAILABLE" && failure.detail?.["reason"] === "js-process-active") return "js-process-active";
  return checkpointFailureSummary(failure.detail)?.causes.includes("not-quiesced") === true ? "not-quiesced" : undefined;
}
