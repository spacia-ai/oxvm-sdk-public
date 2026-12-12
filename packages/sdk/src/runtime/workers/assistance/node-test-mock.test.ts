import { describe, expect, it } from "vitest";
import { MockTracker } from "./node-test-mock.ts";

describe("node:test MockTracker", () => {
  it("tracks fn calls, one-shot overrides, times limit, and restoration", () => {
    const tracker = new MockTracker();
    const base = (a: unknown, b: unknown) => Number(a) + Number(b);
    const fn = tracker.fn(base);

    expect(fn(2, 3)).toBe(5);
    fn.mock.mockImplementationOnce(() => 99);
    expect(fn(2, 3)).toBe(99);
    expect(fn(4, 5)).toBe(9);
    expect(fn.mock.callCount()).toBe(3);
    expect(fn.mock.calls[0]?.arguments).toEqual([2, 3]);
    expect(fn.mock.calls[1]?.result).toBe(99);

    const limited = tracker.fn(() => "base", () => "override", { times: 1 });
    expect(limited()).toBe("override");
    expect(limited()).toBe("base");

    fn.mock.resetCalls();
    expect(fn.mock.callCount()).toBe(0);
    tracker.restoreAll();
  });

  it("mocks methods, getters, setters, properties, and timers and restores cleanly", () => {
    const tracker = new MockTracker();
    const target = {
      value: 10,
      add(x: number) { return this.value + x; },
      get label() { return `v=${String(this.value)}`; },
    };

    const m = tracker.method(target, "add", () => 42);
    expect(target.add(5)).toBe(42);
    expect(m.mock.callCount()).toBe(1);

    tracker.getter(target, "label", () => "mocked");
    expect(target.label).toBe("mocked");

    const prop = tracker.property(target, "value", 99);
    expect(target.value).toBe(99);
    prop.restore();
    expect(target.value).toBe(10);

    tracker.timers.enable({ now: 1000 });
    const fired: number[] = [];
    setTimeout(() => { fired.push(Date.now()); }, 50);
    tracker.timers.tick(50);
    expect(fired).toEqual([1050]);

    tracker.restoreAll();
    expect(target.add(5)).toBe(15);
    expect(target.label).toBe("v=10");
  });

  it("refuses mock.module explicitly with FEATURE_NOT_AVAILABLE", () => {
    const tracker = new MockTracker();
    expect(() => tracker.module()).toThrow(/test\.mock\.module/u);
  });
});
