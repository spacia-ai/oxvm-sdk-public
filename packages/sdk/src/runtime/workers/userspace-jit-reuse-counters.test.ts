import { expect, it } from "vitest";
import { EMPTY_CORE_JIT_REUSE } from "../protocol/core-jit-reuse.js";
import { reuseChanges } from "./userspace-jit-reuse-counters.test-support.js";

it("attributes both tiers to the current process and reports retained bytes as a gauge", () => {
  const before = { ...EMPTY_CORE_JIT_REUSE, jitTierOneReuseAttempts: 1n, jitTierOneReuseRejectedMissing: 1n, jitTierTwoReuseRetainedBytes: 512n };
  const after = { ...before, jitTierOneReuseAttempts: 2n, jitTierOneReuseAdoptions: 1n, jitTierTwoReuseAttempts: 1n,
    jitTierTwoReuseRejectedCodeChanged: 1n, jitTierTwoReuseRetainedBytes: 8n };
  expect(reuseChanges(before, after)).toMatchObject({
    jitTierOneReuseAttempts: "1", jitTierOneReuseAdoptions: "1", jitTierOneReuseRejectedMissing: "0",
    jitTierTwoReuseAttempts: "1", jitTierTwoReuseRejectedCodeChanged: "1", jitTierTwoReuseRetainedBytes: "8",
  });
  expect(() => reuseChanges(after, before)).toThrow(/decreased/u);
  expect(() => reuseChanges(before, { ...after, jitTierOneReuseAttempts: 3n })).toThrow(/reconcile/u);
});
