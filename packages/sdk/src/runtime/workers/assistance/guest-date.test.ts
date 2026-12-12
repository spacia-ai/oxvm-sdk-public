import { expect, it, vi } from "vitest";
import { installGuestDate } from "./guest-date.js";

it("reads the guest clock only for the current Date and preserves the native Date brand", () => {
  const native = Date;
  const nativeNow = Date.now;
  const nativeDateString = new Date(1_700_000_000_123).toString();
  const realtime = vi.fn(() => 1_700_000_000_123_456_789n);
  const restore = installGuestDate(realtime);
  try {
    class DerivedDate extends Date {}
    expect(Date.now()).toBe(1_700_000_000_123);
    expect(Date()).toBe(nativeDateString);
    expect(Reflect.apply(Date, undefined, [Symbol()])).toBe(nativeDateString);
    expect(new Date().getTime()).toBe(1_700_000_000_123);
    const derived = new DerivedDate();
    expect(derived.getTime()).toBe(1_700_000_000_123);
    expect(derived).toBeInstanceOf(DerivedDate);
    expect(derived).toBeInstanceOf(native);
    expect(new Date().constructor).toBe(Date);
    expect(realtime).toHaveBeenCalledTimes(6);

    expect(new Date(10).getTime()).toBe(10);
    expect(new Date("2026-01-01T00:00:00Z").getTime()).toBe(Date.UTC(2026, 0, 1));
    expect(Date.parse("2026-01-01T00:00:00Z")).toBe(Date.UTC(2026, 0, 1));
    expect(realtime).toHaveBeenCalledTimes(6);
  } finally { restore(); }
  expect(Date).toBe(native);
  expect(Date.now).toBe(nativeNow);
  expect(Date.prototype.constructor).toBe(native);
});
