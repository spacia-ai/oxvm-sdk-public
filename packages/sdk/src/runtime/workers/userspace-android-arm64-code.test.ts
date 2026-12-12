import { expect, it } from "vitest";

import { JitCodeBudget } from "./control/jit-code-budget.js";
import { DEFAULT_JIT_POLICY } from "./control/jit-engine-policy.js";
import { Arm64CodeReuse } from "./userspace-android-arm64-code.js";

it("requires the full Wasm bytes and releases retained code at the byte limit", () => {
  const meter = new JitCodeBudget(DEFAULT_JIT_POLICY);
  const cache = new Arm64CodeReuse(meter, 138);
  const module = new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0));
  const member = () => {
    const instance = new WebAssembly.Instance(module);
    return { instance, exports: instance.exports, unit: meter.register(instance, 64) };
  };
  const first = member(), second = member(), third = member();
  const source = Uint8Array.of(56, 110, 16, 218, 41);
  const collision = Uint8Array.of(157, 123, 177, 68, 236);
  const another = Uint8Array.of(1, 2, 3, 4, 5);
  cache.remember(source, first);
  expect(cache.find(collision)).toBeUndefined();
  cache.remember(another, second);
  expect(cache.find(source.slice())).toBe(first);
  expect(meter.liveBytes).toBe(128);
  cache.remember(Uint8Array.of(6, 7, 8, 9, 10), third);
  expect(cache.find(another)).toBeUndefined();
  expect(cache.find(source)).toBe(first);
  expect(meter.liveBytes).toBe(128);
  cache.clear();
  expect(meter.liveBytes).toBe(0);
  expect(meter.deadBytes).toBe(192);
});

it("charges one compiled unit shared by two exact members", () => {
  const meter = new JitCodeBudget(DEFAULT_JIT_POLICY);
  const cache = new Arm64CodeReuse(meter, 70);
  const module = new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0));
  const instance = new WebAssembly.Instance(module);
  const unit = meter.register(instance, 64);
  const member = { instance, exports: instance.exports, unit };
  const first = Uint8Array.of(1, 2, 3), second = Uint8Array.of(4, 5, 6);
  cache.remember(first, member);
  cache.remember(second, member);
  expect(cache.find(first)).toBe(member);
  expect(cache.find(second)).toBe(member);
  expect(unit.members).toBe(2);
  expect(meter.liveBytes).toBe(64);
  cache.clear();
  expect(unit.members).toBe(0);
  expect(meter.deadBytes).toBe(64);
});
