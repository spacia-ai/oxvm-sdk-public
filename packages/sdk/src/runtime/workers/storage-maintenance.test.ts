import { describe, expect, it } from "vitest";
import { StorageMaintenanceScheduler } from "./storage-maintenance.js";

function createManualTimer(): {
  readonly schedule: (callback: () => void, delayMs: number) => () => void;
  readonly pendingCount: () => number;
  readonly fireNext: () => boolean;
} {
  let nextId = 1;
  const timers = new Map<number, () => void>();
  return {
    schedule(callback) {
      const id = nextId++;
      timers.set(id, callback);
      return () => { timers.delete(id); };
    },
    pendingCount() {
      return timers.size;
    },
    fireNext() {
      const first = timers.entries().next();
      if (first.done === true) return false;
      timers.delete(first.value[0]);
      first.value[1]();
      return true;
    },
  };
}

describe("StorageMaintenanceScheduler", () => {
  it("defers_maintenance_while_foreground_boot_requests_are_active_then_runs_when_idle", async () => {
    const timer = createManualTimer();
    const events: string[] = [];
    let queue: Promise<void> = Promise.resolve();
    const enqueue = <T>(turn: () => Promise<T>): Promise<T> => {
      const work = queue.then(turn);
      queue = work.then(() => undefined, () => undefined);
      return work;
    };
    const activeStore = { id: "store-1" };
    const scheduler = new StorageMaintenanceScheduler<{ readonly id: string }>({
      idleDelayMs: 50,
      enqueue,
      isCurrent: store => store === activeStore,
      run: (store, holdWorkspaceReserve) => {
        events.push(`maintain:${store.id}:reserve=${String(holdWorkspaceReserve)}`);
        return Promise.resolve();
      },
      scheduleTimer: timer.schedule,
    });

    // Foreground request 1 (initialize) schedules maintenance with holdWorkspaceReserve=false
    scheduler.enterForeground();
    scheduler.schedule(activeStore, false);
    scheduler.leaveForeground();

    // Foreground request 2 (prepare-userspace-rootfs) arrives immediately before idle timer fires
    scheduler.enterForeground();
    await enqueue(() => {
      events.push("prepare-userspace-rootfs");
      return Promise.resolve();
    });
    scheduler.leaveForeground();

    // Foreground request 3 (complete-native-cold) schedules maintenance with holdWorkspaceReserve=true
    scheduler.enterForeground();
    scheduler.schedule(activeStore, true);
    scheduler.leaveForeground();

    // Foreground request 4 (initial-start-retire) arrives before idle timer fires
    scheduler.enterForeground();
    await enqueue(() => {
      events.push("initial-start-retire");
      return Promise.resolve();
    });
    scheduler.leaveForeground();

    expect(events).toEqual(["prepare-userspace-rootfs", "initial-start-retire"]);
    expect(timer.pendingCount()).toBe(1);

    // Idle timer fires after boot burst completes
    expect(timer.fireNext()).toBe(true);
    await queue;
    expect(events).toEqual([
      "prepare-userspace-rootfs",
      "initial-start-retire",
      "maintain:store-1:reserve=true",
    ]);
  });

  it("cancels_armed_timer_on_enterForeground_and_yields_if_foreground_arrives_while_queued", async () => {
    const timer = createManualTimer();
    const events: string[] = [];
    let releaseBlocker!: () => void;
    const blocker = new Promise<void>(resolve => { releaseBlocker = resolve; });
    let queue: Promise<void> = blocker;
    const enqueue = <T>(turn: () => Promise<T>): Promise<T> => {
      const work = queue.then(turn);
      queue = work.then(() => undefined, () => undefined);
      return work;
    };
    const store = { id: "s" };
    const scheduler = new StorageMaintenanceScheduler<{ readonly id: string }>({
      idleDelayMs: 50,
      enqueue,
      isCurrent: candidate => candidate === store,
      run: () => { events.push("maintain"); return Promise.resolve(); },
      scheduleTimer: timer.schedule,
    });

    scheduler.schedule(store, true);
    expect(timer.pendingCount()).toBe(1);
    scheduler.enterForeground();
    // Entering foreground immediately cancels the armed idle timer.
    expect(timer.pendingCount()).toBe(0);
    scheduler.leaveForeground();
    expect(timer.pendingCount()).toBe(1);

    // Timer fires and queues behind blocker; a new foreground request arrives before it starts!
    expect(timer.fireNext()).toBe(true);
    scheduler.enterForeground();
    releaseBlocker();
    await queue;
    expect(events).toEqual([]);
    expect(timer.pendingCount()).toBe(0);

    // Once foreground finishes, idle timer re-arms and maintenance executes.
    scheduler.leaveForeground();
    expect(timer.pendingCount()).toBe(1);
    expect(timer.fireNext()).toBe(true);
    await queue;
    expect(events).toEqual(["maintain"]);
  });

  it("cancelReserve_clears_pending_reserve_hold_and_cancelAll_prevents_post_dispose_runs", async () => {
    const timer = createManualTimer();
    const calls: Array<{ readonly storeId: string; readonly holdReserve: boolean }> = [];
    let queue: Promise<void> = Promise.resolve();
    const enqueue = <T>(turn: () => Promise<T>): Promise<T> => {
      const work = queue.then(turn);
      queue = work.then(() => undefined, () => undefined);
      return work;
    };
    const store = { id: "s1" };
    const scheduler = new StorageMaintenanceScheduler<{ readonly id: string }>({
      idleDelayMs: 50,
      enqueue,
      isCurrent: candidate => candidate === store,
      run: (s, holdReserve) => { calls.push({ storeId: s.id, holdReserve }); return Promise.resolve(); },
      scheduleTimer: timer.schedule,
    });

    scheduler.schedule(store, true);
    scheduler.cancelReserve();
    expect(timer.fireNext()).toBe(true);
    await queue;
    expect(calls).toEqual([{ storeId: "s1", holdReserve: false }]);

    // After dispose (cancelAll), nothing ever runs
    scheduler.schedule(store, true);
    scheduler.cancelAll();
    expect(timer.pendingCount()).toBe(0);
    expect(timer.fireNext()).toBe(false);
    await queue;
    expect(calls).toHaveLength(1);
  });

  it("cancels_queued_turn_if_store_changes_before_execution", async () => {
    const timer = createManualTimer();
    const calls: string[] = [];
    let releaseBlocker!: () => void;
    const blocker = new Promise<void>(resolve => { releaseBlocker = resolve; });
    let queue: Promise<void> = blocker;
    const enqueue = <T>(turn: () => Promise<T>): Promise<T> => {
      const work = queue.then(turn);
      queue = work.then(() => undefined, () => undefined);
      return work;
    };
    let current: { readonly id: string } | undefined = { id: "old" };
    const scheduler = new StorageMaintenanceScheduler<{ readonly id: string }>({
      idleDelayMs: 50,
      enqueue,
      isCurrent: candidate => candidate === current,
      run: s => { calls.push(s.id); return Promise.resolve(); },
      scheduleTimer: timer.schedule,
    });

    scheduler.schedule(current, true);
    expect(timer.fireNext()).toBe(true); // Enqueued behind blocker
    current = undefined;
    scheduler.cancelAll();
    releaseBlocker();
    await queue;
    expect(calls).toEqual([]);
  });
});
