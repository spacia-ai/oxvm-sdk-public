import { describe, expect, it, vi } from "vitest";

import {
  createUserspaceWakeTimer,
  nativeExecutionPending,
  userspaceExecutionPending,
  failUserspaceRuntime,
  preparesAgainAfter,
  rearmsWakeTimer,
  shouldAcknowledgeOutputGeneration,
  shouldServicePendingWork,
  wakeTimerAction,
} from "./userspace-service.js";

describe("Userspace service boundaries", () => {
  it("schedules a Rust-requested background trial before it has a PID or attachment", () => {
    let pending = 1;
    const runtime = { instance: { exports: {
      oxidevm_userspace_live_process_count: () => 0,
      oxidevm_userspace_detached_io_pending: () => 0,
      oxidevm_userspace_pending_work: () => pending,
    } } };
    expect(userspaceExecutionPending(runtime, 0)).toBe(true);
    pending = 0;
    expect(userspaceExecutionPending(runtime, 0)).toBe(false);
    pending = 2 | 4 | 8;
    expect(userspaceExecutionPending(runtime, 0)).toBe(false);
    pending = 16;
    expect(() => userspaceExecutionPending(runtime, 0)).toThrow();
    expect(userspaceExecutionPending(undefined, 0)).toBe(false);
    expect(userspaceExecutionPending(runtime, 1)).toBe(true);
  });
  it("treats exited processes awaiting output ack as idle for guest-run continuation", () => {
    const runtime = { instance: { exports: {
      oxidevm_userspace_live_process_count: () => 0,
      oxidevm_userspace_detached_io_pending: () => 0,
      oxidevm_userspace_pending_work: () => 2 | 4,
    } } };
    expect(userspaceExecutionPending(runtime, 0)).toBe(false);
    expect(userspaceExecutionPending(runtime, 1)).toBe(true);
  });
  it("keeps Rust-owned kernel work scheduled after its final guest process exits", () => {
    expect(nativeExecutionPending(0, 1)).toBe(true);
    expect(nativeExecutionPending(0, 0)).toBe(false);
    expect(nativeExecutionPending(1, 0)).toBe(true);
  });

  it("rejects malformed native counts and detached-work flags", () => {
    for (const live of [-1, 0x1_0000_0000, 0.5, Number.NaN, "0", null]) {
      expect(() => nativeExecutionPending(live, 0)).toThrow();
    }
    for (const pending of [-1, 2, 0.5, Number.NaN, "1", null]) {
      expect(() => nativeExecutionPending(0, pending)).toThrow();
    }
  });
  it("reports a shared execution failure after its original process retired", () => {
    const original = { pid: 1, stopped: true };
    const running = [{ pid: 2, stopped: false }, { pid: 3, stopped: false }];
    const processes = new Map(running.map(process => [process.pid, process]));
    const error = new Error("directed module compilation failure");
    const failures: number[] = [];
    expect(processes.has(original.pid)).toBe(false);
    failUserspaceRuntime(processes, error, (process, observed) => {
      if (process.stopped) return;
      expect(observed).toBe(error);
      process.stopped = true;
      processes.delete(process.pid);
      failures.push(process.pid);
    });
    expect(failures).toEqual([2, 3]);
    expect(processes.size).toBe(0);
  });

  it.each(["step-limit", "native-yield"] as const)("polls after %s only at the end of a slice", result => {
    expect(shouldServicePendingWork(result, false)).toBe(false);
    expect(shouldServicePendingWork(result, true)).toBe(true);
  });

  it("services every true execution boundary", () => {
    expect(shouldServicePendingWork("blocked", false)).toBe(true);
    expect(shouldServicePendingWork("exit", false)).toBe(true);
    expect(shouldServicePendingWork("fault", false)).toBe(true);
  });

  it("does not acknowledge output while delivery is in flight", () => {
    expect(shouldAcknowledgeOutputGeneration(false, false)).toBe(true);
    expect(shouldAcknowledgeOutputGeneration(true, false)).toBe(false);
    expect(shouldAcknowledgeOutputGeneration(false, true)).toBe(false);
  });
});

describe("Userspace wake timer", () => {
  it("maps the runtime's next wake delay to one action", () => {
    expect(wakeTimerAction(0xffff_ffff)).toEqual({ kind: "none" });
    expect(wakeTimerAction(0)).toEqual({ kind: "run-now" });
    expect(wakeTimerAction(17)).toEqual({ kind: "arm", delayMs: 17 });
  });

  it("prepares again after an exit, which may leave another process runnable", () => {
    // The engine reports a resident loop's exit once; a signal or input delivered before the next
    // preparation can already have made another process runnable, and only a preparation runs it.
    expect(preparesAgainAfter("exit")).toBe(true);
    expect(preparesAgainAfter("blocked")).toBe(false);
    expect(preparesAgainAfter("step-limit")).toBe(false);
    expect(preparesAgainAfter("fault")).toBe(false);
  });

  it("re-arms at every blocked or exit boundary, even when no deadline changed", () => {
    expect(rearmsWakeTimer("blocked")).toBe(true);
    expect(rearmsWakeTimer("exit")).toBe(true);
    expect(rearmsWakeTimer("step-limit")).toBe(false);
    expect(rearmsWakeTimer("fault")).toBe(false);
  });

  it("keeps at most one pending wake and cancels it on demand", () => {
    vi.useFakeTimers();
    try {
      let wakes = 0;
      const timer = createUserspaceWakeTimer(
        { set: (callback, delayMs) => setTimeout(callback, delayMs), clear: (handle) => { clearTimeout(handle); } },
        () => { wakes += 1; },
      );
      timer.arm(10);
      timer.arm(30);
      expect(timer.armed).toBe(true);
      vi.advanceTimersByTime(29);
      expect(wakes).toBe(0);
      vi.advanceTimersByTime(1);
      expect(wakes).toBe(1);
      expect(timer.armed).toBe(false);

      timer.arm(5);
      timer.cancel();
      vi.advanceTimersByTime(100);
      expect(wakes).toBe(1);
      expect(timer.armed).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
