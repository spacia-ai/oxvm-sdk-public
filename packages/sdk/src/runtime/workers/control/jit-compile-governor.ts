/** Discriminated host Wasm compile pressure tiers owned by `JitCompileGovernor` (Pillar 4). */
export type CompilePressureTier = "normal" | "elevated" | "saturated";

/** Concrete batch-pacing parameters derived from the current `CompilePressureTier`. */
export interface CompilePacingDecision {
  readonly tier: CompilePressureTier;
  readonly maxInFlight: number;
  readonly minIdleBatch: number;
  readonly minPipelinedBatch: number;
  readonly shouldTrimReuse: boolean;
  /** Whether a new non-forced batch may be submitted given current in-flight count. */
  readonly allowSubmit: boolean;
}

export interface JitCompileGovernorSnapshot {
  readonly tier: CompilePressureTier;
  readonly emaMsPerKiB: number;
  readonly samples: number;
}

const EMA_ALPHA = 0.2;
const MIN_EMA_SAMPLES = 4;
const ELEVATED_EMA_MS_PER_KIB = 0.35;
const SATURATED_EMA_MS_PER_KIB = 0.80;
const ELEVATED_IN_FLIGHT_MS = 40;
const SATURATED_IN_FLIGHT_MS = 100;
const ELEVATED_DEAD_CODE_RATIO = 0.50;
const STEP_DOWN_COOLDOWN_MS = 250;

const NORMAL_MAX_IN_FLIGHT = 3;
const ELEVATED_MAX_IN_FLIGHT = 1;
const NORMAL_MIN_IDLE_BATCH = 32;
const NORMAL_MIN_PIPELINED_BATCH = 48;
const ELEVATED_MIN_IDLE_BATCH = 48;
const ELEVATED_MIN_PIPELINED_BATCH = 56;
const SATURATED_MIN_BATCH = 64;

function tierRank(tier: CompilePressureTier): number {
  switch (tier) {
    case "normal": return 0;
    case "elevated": return 1;
    case "saturated": return 2;
  }
}

function stepDown(tier: CompilePressureTier): CompilePressureTier {
  switch (tier) {
    case "saturated": return "elevated";
    case "elevated": return "normal";
    case "normal": return "normal";
  }
}

/**
 * Adaptive host WebAssembly compile-cost governor (Pillar 4, Option A — zero ABI bump).
 *
 * Tracks a rolling exponential moving average of `compileMilliseconds / KiB`, oldest in-flight
 * batch age, and `JitCodeBudget` dead-code pressure to pace batch submission and trigger bounded
 * reuse-cache trimming during bursty V8 code-generation storms without starving guest progress.
 */
export class JitCompileGovernor {
  readonly #now: () => number;
  #tier: CompilePressureTier = "normal";
  #emaMsPerKiB = 0;
  #samples = 0;
  #lastElevatedAt = Number.NEGATIVE_INFINITY;

  constructor(now: () => number = () => performance.now()) {
    this.#now = now;
  }

  get tier(): CompilePressureTier {
    return this.#tier;
  }

  snapshot(): JitCompileGovernorSnapshot {
    return {
      tier: this.#tier,
      emaMsPerKiB: this.#emaMsPerKiB,
      samples: this.#samples,
    };
  }

  /** Updates the rolling `compileMsPerKiB` EMA from one settled compiler or translator batch. */
  recordCompile(wasmBytes: number, compileMilliseconds: number): void {
    if (!Number.isFinite(wasmBytes) || !Number.isFinite(compileMilliseconds) || wasmBytes <= 0 || compileMilliseconds < 0) {
      return;
    }
    const kiB = Math.max(1, wasmBytes / 1_024);
    const rate = compileMilliseconds / kiB;
    if (this.#samples === 0) {
      this.#emaMsPerKiB = rate;
    } else {
      this.#emaMsPerKiB = this.#emaMsPerKiB * (1 - EMA_ALPHA) + rate * EMA_ALPHA;
    }
    this.#samples += 1;
  }

  /** Marks an `unreclaimed-code` budget refusal so the governor immediately steps to `"saturated"`. */
  recordUnreclaimedRefusal(): void {
    this.#tier = "saturated";
    this.#lastElevatedAt = this.#now();
  }

  /**
   * Evaluates current host compile pressure with hysteresis (`>= 250 ms` cooldown per step down)
   * and returns concrete pacing limits. Always permits at least 1 batch when `inFlight === 0` so
   * guest JIT compilation can never starve indefinitely.
   */
  evaluate(
    inFlight: number,
    oldestSubmittedAt: number | undefined,
    deadCodeRatio = 0,
  ): CompilePacingDecision {
    const now = this.#now();
    const inFlightAge = oldestSubmittedAt === undefined ? 0 : Math.max(0, now - oldestSubmittedAt);
    const hasEma = this.#samples >= MIN_EMA_SAMPLES;

    let observed: CompilePressureTier = "normal";
    if (
      inFlightAge >= SATURATED_IN_FLIGHT_MS
      || (hasEma && this.#emaMsPerKiB >= SATURATED_EMA_MS_PER_KIB)
    ) {
      observed = "saturated";
    } else if (
      inFlightAge >= ELEVATED_IN_FLIGHT_MS
      || deadCodeRatio >= ELEVATED_DEAD_CODE_RATIO
      || (hasEma && this.#emaMsPerKiB >= ELEVATED_EMA_MS_PER_KIB)
    ) {
      observed = "elevated";
    }

    if (tierRank(observed) >= tierRank(this.#tier)) {
      this.#tier = observed;
      if (observed !== "normal") {
        this.#lastElevatedAt = now;
      }
    } else if (now - this.#lastElevatedAt >= STEP_DOWN_COOLDOWN_MS) {
      this.#tier = stepDown(this.#tier);
      this.#lastElevatedAt = now;
    }

    switch (this.#tier) {
      case "normal":
        return {
          tier: "normal",
          maxInFlight: NORMAL_MAX_IN_FLIGHT,
          minIdleBatch: NORMAL_MIN_IDLE_BATCH,
          minPipelinedBatch: NORMAL_MIN_PIPELINED_BATCH,
          shouldTrimReuse: false,
          allowSubmit: inFlight < NORMAL_MAX_IN_FLIGHT,
        };
      case "elevated":
        return {
          tier: "elevated",
          maxInFlight: ELEVATED_MAX_IN_FLIGHT,
          minIdleBatch: ELEVATED_MIN_IDLE_BATCH,
          minPipelinedBatch: ELEVATED_MIN_PIPELINED_BATCH,
          shouldTrimReuse: true,
          allowSubmit: inFlight < ELEVATED_MAX_IN_FLIGHT,
        };
      case "saturated":
        return {
          tier: "saturated",
          maxInFlight: ELEVATED_MAX_IN_FLIGHT,
          minIdleBatch: SATURATED_MIN_BATCH,
          minPipelinedBatch: SATURATED_MIN_BATCH,
          shouldTrimReuse: true,
          allowSubmit: inFlight === 0,
        };
    }
  }

  reset(): void {
    this.#tier = "normal";
    this.#emaMsPerKiB = 0;
    this.#samples = 0;
    this.#lastElevatedAt = Number.NEGATIVE_INFINITY;
  }
}
