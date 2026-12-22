import { describe, expect, it } from "vitest";
import { JitCompileGovernor } from "./jit-compile-governor.js";

describe("JitCompileGovernor", () => {
  it("starts normal and stays normal for fast compile rates", () => {
    const clock = 1_000;
    const governor = new JitCompileGovernor(() => clock);
    for (let i = 0; i < 8; i += 1) {
      governor.recordCompile(64 * 1_024, 6); // ~0.094 ms/KiB
    }
    const decision = governor.evaluate(1, clock - 10, 0.1);
    expect(decision).toEqual({
      tier: "normal",
      maxInFlight: 3,
      minIdleBatch: 32,
      minPipelinedBatch: 48,
      shouldTrimReuse: false,
      allowSubmit: true,
    });
  });

  it("escalates to elevated and saturated on EMA compile latency, in-flight stall age, or dead-code ratio", () => {
    const clock = 2_000;
    const governor = new JitCompileGovernor(() => clock);

    // Dead-code ratio >= 50% triggers elevated pacing immediately.
    const elevated = governor.evaluate(0, undefined, 0.55);
    expect(elevated.tier).toBe("elevated");
    expect(elevated.maxInFlight).toBe(1);
    expect(elevated.shouldTrimReuse).toBe(true);
    expect(elevated.allowSubmit).toBe(true);
    expect(governor.evaluate(1, clock - 5, 0.55).allowSubmit).toBe(false);

    // Slow EMA >= 0.80 ms/KiB escalates to saturated and blocks pipelining while in-flight > 0.
    for (let i = 0; i < 6; i += 1) {
      governor.recordCompile(32 * 1_024, 40); // 1.25 ms/KiB
    }
    const saturatedBusy = governor.evaluate(1, clock - 20, 0.1);
    expect(saturatedBusy.tier).toBe("saturated");
    expect(saturatedBusy.minIdleBatch).toBe(64);
    expect(saturatedBusy.allowSubmit).toBe(false);

    // Never starves completely once all in-flight batches settle.
    expect(governor.evaluate(0, undefined, 0.1).allowSubmit).toBe(true);
  });

  it("enforces hysteresis cooldown (>= 250 ms per step) when stepping down from saturated to normal", () => {
    let clock = 5_000;
    const governor = new JitCompileGovernor(() => clock);

    governor.recordUnreclaimedRefusal();
    expect(governor.tier).toBe("saturated");

    // 100 ms later: still inside cooldown -> remains saturated.
    clock += 100;
    expect(governor.evaluate(0, undefined, 0).tier).toBe("saturated");

    // 250 ms after refusal -> steps down one tier to elevated (not straight to normal).
    clock += 150;
    expect(governor.evaluate(0, undefined, 0).tier).toBe("elevated");

    // 100 ms later: remains elevated.
    clock += 100;
    expect(governor.evaluate(0, undefined, 0).tier).toBe("elevated");

    // Another 150 ms (250 ms total in elevated) -> steps down cleanly to normal.
    clock += 150;
    expect(governor.evaluate(0, undefined, 0).tier).toBe("normal");

    // Reset clears EMA and tier cleanly.
    governor.recordCompile(10 * 1_024, 20);
    governor.reset();
    expect(governor.snapshot()).toEqual({ tier: "normal", emaMsPerKiB: 0, samples: 0 });
  });
});
