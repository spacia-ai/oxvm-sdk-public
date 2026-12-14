import { CORE_JIT_REUSE_KEYS, jitReuseFromValues, type CoreJitReuseProfile } from "../protocol/core-jit-reuse.js";

/** Only counters are cumulative. A live cache may shrink between launches. */
export function reuseChanges(before: CoreJitReuseProfile, after: CoreJitReuseProfile): Readonly<Record<string, string>> {
  const values = CORE_JIT_REUSE_KEYS.map(key => {
    if (key.endsWith("RetainedBytes")) return after[key];
    if (after[key] < before[key]) throw new Error(`Reuse counter decreased during launch: ${key}`);
    return after[key] - before[key];
  });
  const changes = jitReuseFromValues(values);
  return Object.fromEntries(CORE_JIT_REUSE_KEYS.map(key => [key, String(changes[key])]));
}
