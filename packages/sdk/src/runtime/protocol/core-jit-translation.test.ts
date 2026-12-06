import { describe, expect, it } from "vitest";
import {
  CORE_JIT_TRANSLATION_KEYS,
  decodeJitTranslation,
  isJitTranslationGauge,
  jitTranslationFromValues,
  jitTranslationKeysForSchema,
  jitTranslationReconciles,
} from "./core-jit-translation.js";

describe("translator counters", () => {
  const values = [28n, 2n, 3n, 40n, 4n, 1n, 2n, 3n, 4n, 5n, 6n];

  it("names the 11 fields of record 34 in wire order", () => {
    const counters = jitTranslationFromValues(values);
    expect(Object.keys(counters)).toEqual(CORE_JIT_TRANSLATION_KEYS);
    expect(CORE_JIT_TRANSLATION_KEYS).toHaveLength(11);
    expect(CORE_JIT_TRANSLATION_KEYS.map(key => counters[key])).toEqual(values);
    expect(CORE_JIT_TRANSLATION_KEYS.filter(isJitTranslationGauge)).toEqual(["jitTranslationOutstanding"]);
    expect(jitTranslationFromValues([])).toEqual(jitTranslationFromValues(Array<bigint>(11).fill(0n)));
  });

  it("requires submitted regions to equal cached plus discarded plus outstanding", () => {
    const counters = jitTranslationFromValues(values);
    expect(jitTranslationReconciles(counters)).toBe(true);
    expect(decodeJitTranslation({ ...counters }, 58)).toEqual(counters);
    for (const key of CORE_JIT_TRANSLATION_KEYS) {
      const changed = { ...counters, [key]: counters[key] + 1n };
      const outcome = key !== "jitTranslationQueueFull" && key !== "jitTranslationPendingInterprets";
      expect(jitTranslationReconciles(changed)).toBe(!outcome);
      if (outcome) expect(() => decodeJitTranslation(changed, 58)).toThrow("reconcile");
      else expect(decodeJitTranslation(changed, 58)).toEqual(changed);
    }
  });

  it("is empty before trace schema 58 and rejects counts there", () => {
    expect(jitTranslationKeysForSchema(57)).toEqual([]);
    expect(jitTranslationKeysForSchema(58)).toEqual(CORE_JIT_TRANSLATION_KEYS);
    expect(decodeJitTranslation({}, 57)).toEqual(jitTranslationFromValues([]));
    expect(decodeJitTranslation({ ...jitTranslationFromValues([]) }, 57)).toEqual(jitTranslationFromValues([]));
    expect(() => decodeJitTranslation({ jitTranslationPendingInterprets: 1n }, 57)).toThrow("historical");
    expect(() => decodeJitTranslation({}, 58)).toThrow();
    expect(() => decodeJitTranslation({ ...jitTranslationFromValues(values), jitTranslationCached: -1n }, 58)).toThrow();
  });
});
