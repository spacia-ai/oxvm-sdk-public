import { VMError } from "../errors.js";
import { nonnegativeBigint } from "./decoders.js";

/**
 * Tier-1 regions the guest's engine instance handed to a translator instance on the same memory
 * (the core's `wasm_api/jit/emission.rs`): core runtime profile record v34 fields 310–320 and
 * System trace schema 58, in record order. The discards follow the core's `EmissionDiscard` in
 * enum order. Outstanding regions are a gauge. While a region waits, its blocks are interpreted
 * with the reason `translation-pending`, which `jitTranslationPendingInterprets` counts.
 */
export interface CoreJitTranslationProfile {
  /** Regions queued for a translator. */
  readonly jitTranslationSubmitted: bigint;
  /** Regions the guest's instance wrote itself because the queue was full; not submitted. */
  readonly jitTranslationQueueFull: bigint;
  /** Results cached, each then waiting for the host's compile as a deferred module does. */
  readonly jitTranslationCached: bigint;
  /** Interpreted actions that started at a block of a waiting region. */
  readonly jitTranslationPendingInterprets: bigint;
  /** Submitted regions whose result is not settled yet. */
  readonly jitTranslationOutstanding: bigint;
  /** The JIT runtime was cleared, or the translator was turned off, while the region waited. */
  readonly jitTranslationDiscardedRuntimeCleared: bigint;
  readonly jitTranslationDiscardedEmissionFailed: bigint;
  /** Another address space ran when the result arrived. */
  readonly jitTranslationDiscardedAddressSpaceInactive: bigint;
  /** The code the region was prepared from changed. */
  readonly jitTranslationDiscardedCodeChanged: bigint;
  readonly jitTranslationDiscardedNotCached: bigint;
  readonly jitTranslationDiscardedInternalError: bigint;
}

/** Every field in core record order. */
export const CORE_JIT_TRANSLATION_KEYS = [
  "jitTranslationSubmitted",
  "jitTranslationQueueFull",
  "jitTranslationCached",
  "jitTranslationPendingInterprets",
  "jitTranslationOutstanding",
  "jitTranslationDiscardedRuntimeCleared",
  "jitTranslationDiscardedEmissionFailed",
  "jitTranslationDiscardedAddressSpaceInactive",
  "jitTranslationDiscardedCodeChanged",
  "jitTranslationDiscardedNotCached",
  "jitTranslationDiscardedInternalError",
] as const satisfies readonly (keyof CoreJitTranslationProfile)[];

/** Whether `key` is a gauge rather than a counter: a delta keeps a gauge's end value. */
export function isJitTranslationGauge(key: keyof CoreJitTranslationProfile): boolean {
  return key === "jitTranslationOutstanding";
}

/** The first core runtime profile record that carries the translation profile. */
export const CORE_JIT_TRANSLATION_RECORD = 34;
/** The first System trace schema that carries the translation profile. */
export const CORE_JIT_TRANSLATION_SCHEMA = 58;

/** Builds the profile from values in `CORE_JIT_TRANSLATION_KEYS` order; a missing value is zero. */
export function jitTranslationFromValues(values: readonly bigint[]): CoreJitTranslationProfile {
  const at = (index: number): bigint => values[index] ?? 0n;
  return {
    jitTranslationSubmitted: at(0),
    jitTranslationQueueFull: at(1),
    jitTranslationCached: at(2),
    jitTranslationPendingInterprets: at(3),
    jitTranslationOutstanding: at(4),
    jitTranslationDiscardedRuntimeCleared: at(5),
    jitTranslationDiscardedEmissionFailed: at(6),
    jitTranslationDiscardedAddressSpaceInactive: at(7),
    jitTranslationDiscardedCodeChanged: at(8),
    jitTranslationDiscardedNotCached: at(9),
    jitTranslationDiscardedInternalError: at(10),
  };
}

export const EMPTY_CORE_JIT_TRANSLATION = jitTranslationFromValues([]);

/** Every submitted region was cached, was discarded for one reason, or is still outstanding. */
export function jitTranslationReconciles(profile: CoreJitTranslationProfile): boolean {
  return profile.jitTranslationSubmitted
    === profile.jitTranslationCached
      + profile.jitTranslationDiscardedRuntimeCleared
      + profile.jitTranslationDiscardedEmissionFailed
      + profile.jitTranslationDiscardedAddressSpaceInactive
      + profile.jitTranslationDiscardedCodeChanged
      + profile.jitTranslationDiscardedNotCached
      + profile.jitTranslationDiscardedInternalError
      + profile.jitTranslationOutstanding;
}

/** The translation fields a System trace schema carries. */
export function jitTranslationKeysForSchema(
  schemaVersion: number,
): readonly (keyof CoreJitTranslationProfile)[] {
  return schemaVersion >= CORE_JIT_TRANSLATION_SCHEMA ? CORE_JIT_TRANSLATION_KEYS : [];
}

/**
 * Decodes the fields of a System trace core profile; all are absent before schema 58, where a
 * present field must be zero.
 */
export function decodeJitTranslation(
  profile: Readonly<Record<string, unknown>>,
  schemaVersion: number,
): CoreJitTranslationProfile {
  if (schemaVersion < CORE_JIT_TRANSLATION_SCHEMA) {
    if (
      CORE_JIT_TRANSLATION_KEYS.some(
        (key) => profile[key] !== undefined && nonnegativeBigint(profile[key], key) !== 0n,
      )
    ) {
      throw new VMError("PROTOCOL_ERROR", "historical JIT translation counters are not empty");
    }
    return EMPTY_CORE_JIT_TRANSLATION;
  }
  const decoded = jitTranslationFromValues(
    CORE_JIT_TRANSLATION_KEYS.map((key) => nonnegativeBigint(profile[key], key)),
  );
  if (!jitTranslationReconciles(decoded)) {
    throw new VMError("PROTOCOL_ERROR", "JIT translation counters do not reconcile");
  }
  return decoded;
}
