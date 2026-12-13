import { expect, it } from "vitest";
import { initializeNativeAddon } from "./node-addon-initializer.js";

it("keeps the existing exports when Node-API returns them, including the module's accessors", () => {
  const initial = { marker: "kept" }, module = { get exports() { return initial; }, set exports(_next) { throw new Error("unexpected replacement"); } };
  initializeNativeAddon(module, "/binding.so", (path, target) => {
    expect(path).toBe("/binding.so"); expect(target).toBe(initial);
    return Object.assign(target, { registered: true });
  });
  expect(module.exports).toEqual({ marker: "kept", registered: true });
});

it("installs a replacement and propagates an initializer failure without a second write", () => {
  const replacement = () => 37, module: { exports: unknown } = { exports: {} };
  initializeNativeAddon(module, "/binding.node", () => replacement);
  expect(module.exports).toBe(replacement);
  const own = new Error("initializer failed");
  expect(() => initializeNativeAddon(module, "/binding.node", () => { throw own; })).toThrow(own);
  expect(module.exports).toBe(replacement);
});

it("boxes primitive exports as Node does and refuses null before native code runs", () => {
  const module: { exports: unknown } = { exports: 2 };
  initializeNativeAddon(module, "/a.node", (_path, initial) => { expect(initial.valueOf()).toBe(2); return initial; });
  expect(module.exports).toBe(2);
  for (const empty of [null, undefined]) {
    expect(() => initializeNativeAddon({ exports: empty }, "/a.node", () => { throw new Error("loaded"); })).toThrow(TypeError);
  }
});
