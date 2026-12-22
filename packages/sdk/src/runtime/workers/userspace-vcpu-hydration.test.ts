import { describe, expect, it } from "vitest";
import {
  HYDRATION_BATCH_WATERMARK,
  HYDRATION_MEMBER_WATERMARK,
  UserspaceVcpuHydration,
} from "./userspace-vcpu-hydration.js";

describe("UserspaceVcpuHydration", () => {
  it("triggers proactive hydration at the linked-batch or linked-member watermark", () => {
    const hydration = new UserspaceVcpuHydration();
    expect(hydration.hasLinkedBatches).toBe(false);

    // Three small batches stay below both batch (4) and member (128) watermarks.
    for (let i = 0; i < HYDRATION_BATCH_WATERMARK - 1; i += 1) {
      expect(hydration.noteLinkedBatch(16)).toBe(false);
    }
    expect(hydration.hasLinkedBatches).toBe(true);
    // Fourth batch reaches the batch watermark and resets pending counters.
    expect(hydration.noteLinkedBatch(16)).toBe(true);
    expect(hydration.noteLinkedBatch(16)).toBe(false);

    // A single large batch crossing the member watermark triggers immediately.
    expect(hydration.noteLinkedBatch(HYDRATION_MEMBER_WATERMARK)).toBe(true);
  });

  it("plans non-overlapping deltas only for registered workers and deduplicates pull-on-demand deliveries", () => {
    const hydration = new UserspaceVcpuHydration();
    hydration.registerWorker(1);
    hydration.registerWorker(2);

    // Worker 2 already pulled entries 0..3 via explicit `sync-modules`.
    hydration.recordDelivered(2, 3);
    // Worker 3 is not registered (e.g. not yet started or detached) and must be skipped.
    const plans = hydration.planDeltas([1, 2, 3], 0, 5, 4_096);
    expect(plans).toEqual([
      { vcpu: 1, fromIndex: 0, nextIndex: 5 },
      { vcpu: 2, fromIndex: 3, nextIndex: 5 },
    ]);
    expect(hydration.hydratedIndex(1)).toBe(5);
    expect(hydration.hydratedIndex(2)).toBe(5);

    // Repeating without new log entries yields no redundant pushes.
    expect(hydration.planDeltas([1, 2], 0, 5, 4_096)).toEqual([]);
  });

  it("clamps stale worker indices to logBase after log rotation and respects chunkLimit", () => {
    const hydration = new UserspaceVcpuHydration();
    hydration.registerWorker(1);
    hydration.recordDelivered(1, 10);

    const first = hydration.planDeltas([1], 100, 10, 4);
    expect(first).toEqual([{ vcpu: 1, fromIndex: 100, nextIndex: 104 }]);

    const second = hydration.planDeltas([1], 100, 10, 4);
    expect(second).toEqual([{ vcpu: 1, fromIndex: 104, nextIndex: 108 }]);

    hydration.removeWorker(1);
    expect(hydration.planDeltas([1], 100, 10, 4)).toEqual([]);

    hydration.clear();
    expect(hydration.hasLinkedBatches).toBe(false);
  });
});
