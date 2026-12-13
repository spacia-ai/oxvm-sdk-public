import { describe, expect, it, vi } from "vitest";
import { DeferredWorkerBootstrap } from "./userspace-deferred-workers.js";

describe("DeferredWorkerBootstrap", () => {
  it("defers_worker_spawn_until_timer_fires_and_runs_once", () => {
    vi.useFakeTimers();
    const start = vi.fn();
    const bootstrap = new DeferredWorkerBootstrap(start, 20);

    bootstrap.schedule();
    expect(start).not.toHaveBeenCalled();

    vi.advanceTimersByTime(19);
    expect(start).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(start).toHaveBeenCalledTimes(1);

    // Subsequent triggers are idempotent until reset().
    bootstrap.startNow();
    bootstrap.schedule();
    vi.advanceTimersByTime(50);
    expect(start).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it("startNow_triggers_immediately_and_cancels_pending_timer", () => {
    vi.useFakeTimers();
    const start = vi.fn();
    const bootstrap = new DeferredWorkerBootstrap(start, 20);

    bootstrap.schedule();
    bootstrap.startNow();
    expect(start).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(50);
    expect(start).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it("cancel_prevents_spawn_on_freeze_or_dispose_and_reset_re_enables_after_restore", () => {
    vi.useFakeTimers();
    const start = vi.fn();
    const bootstrap = new DeferredWorkerBootstrap(start, 20);

    bootstrap.schedule();
    bootstrap.cancel();
    vi.advanceTimersByTime(50);
    expect(start).not.toHaveBeenCalled();

    bootstrap.startNow();
    expect(start).not.toHaveBeenCalled();

    bootstrap.reset();
    bootstrap.schedule();
    vi.advanceTimersByTime(20);
    expect(start).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });
});
