import { expect, it, vi } from "vitest";
import { createAsyncContext } from "./async-context.js";
import { GuestTimerScheduler, installGuestAbortTimeout } from "./guest-timers.js";
import { createProcessTimers } from "./process-timers.js";

const millisecond = 1_000_000n;

function fixture() {
  let now = 0n;
  const sleeps: { deadline: bigint; signal: AbortSignal; reply: PromiseWithResolvers<bigint> }[] = [];
  const failed = vi.fn();
  const guest = new GuestTimerScheduler({
    monotonic: () => now,
    sleepUntil: (deadline, signal) => {
      const reply = Promise.withResolvers<bigint>();
      sleeps.push({ deadline, signal, reply });
      return reply.promise;
    },
  }, failed);
  const timers = createProcessTimers(guest, createAsyncContext());
  function advance(milliseconds: number): void { now = BigInt(milliseconds) * millisecond; }
  async function complete(milliseconds: number): Promise<void> {
    advance(milliseconds);
    const sleeping = sleeps.at(-1);
    if (sleeping === undefined) throw new Error("Missing guest timer wait");
    sleeping.reply.resolve(now);
    await Promise.resolve();
  }
  return { sleeps, failed, guest, timers, advance, complete };
}

it("keeps one native wait and ignores a cancelled reply before arming an earlier timer", async () => {
  const { guest, timers, sleeps, failed, complete } = fixture();
  const called: string[] = [];
  try {
    timers.setTimeout(() => { called.push("later"); }, 100);
    timers.setTimeout(() => { called.push("earlier"); }, 20);
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]?.signal.aborted).toBe(true);
    // Rust can complete the old wait just before receiving its cancellation.
    await complete(20);
    expect(called).toEqual([]);
    expect(sleeps.map(sleeping => sleeping.deadline)).toEqual([100n * millisecond, 20n * millisecond]);
    await complete(20);
    expect(called).toEqual(["earlier"]);
    await complete(100);
    expect(called).toEqual(["earlier", "later"]);
    await timers.idle();
    expect(failed).not.toHaveBeenCalled();
  } finally { timers.dispose(); guest.dispose(); }
});

it("uses guest time for refresh and repeat, and leaves no pending timer on disposal", async () => {
  const { guest, timers, sleeps, complete, advance } = fixture();
  const called: string[] = [];
  try {
    const first = timers.setTimeout(() => { called.push("refreshed"); }, 20);
    advance(10);
    first.refresh();
    expect(sleeps[0]?.signal.aborted).toBe(true);
    await complete(10);
    const interval = timers.setInterval(() => { called.push("interval"); }, 20).unref();
    await complete(30);
    expect(called).toEqual(["refreshed", "interval"]);
    expect(sleeps.at(-1)?.deadline).toBe(50n * millisecond);
    await timers.idle();
    timers.clear(interval);
    expect(sleeps.at(-1)?.signal.aborted).toBe(true);
    await complete(50);
    expect(called).toEqual(["refreshed", "interval"]);
  } finally { timers.dispose(); guest.dispose(); }
});

it("uses the same guest deadline for AbortSignal.timeout without holding the process open", async () => {
  const { guest, timers, complete } = fixture();
  const restore = installGuestAbortTimeout(timers);
  try {
    const signal = AbortSignal.any([AbortSignal.timeout(5)]);
    expect(() => AbortSignal.timeout(-1)).toThrow(RangeError);
    const survivor = new AbortController();
    expect(AbortSignal.any([survivor.signal]).aborted).toBe(false);
    await timers.idle();
    expect(signal.aborted).toBe(false);
    await complete(5);
    expect(signal.aborted).toBe(true);
    expect(signal.reason).toMatchObject({ name: "TimeoutError" });
  } finally { restore(); timers.dispose(); guest.dispose(); }
});
