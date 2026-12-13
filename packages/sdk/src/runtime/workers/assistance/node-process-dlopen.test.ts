import { expect, it, vi } from "vitest";
import { createProcessDlopen } from "./node-process-dlopen.js";

it("returns undefined and populates the caller's exports for the APK form", () => {
  const marker = {}, original = { marker }, module = { exports: original };
  const load = vi.fn((_path: string, value: object, record?: { filename: string | undefined }) => {
    expect(record).toEqual({ filename: undefined }); return Object.assign(value, { parseSync: () => 37 });
  });
  const invoke: (module: unknown, path: string) => unknown = createProcessDlopen(load);
  expect(invoke(module, "/apk/librolldown.so")).toBeUndefined(); expect(module.exports).toBe(original); expect(module.exports.marker).toBe(marker);
  expect(load).toHaveBeenCalledWith("/apk/librolldown.so", original, { filename: undefined });
  expect(module.exports).toHaveProperty("parseSync");
});

it("passes an independently supplied module filename and replaces exports if requested", () => {
  const module: { exports: unknown; filename: string } = { exports: {}, filename: "/workspace/binding.cjs" };
  const replacement = () => 37;
  const load = vi.fn(() => replacement), initial = module.exports;
  createProcessDlopen(load)(module, "/apk/libaddon.so", 1);
  expect(module.exports).toBe(replacement);
  expect(load).toHaveBeenCalledWith("/apk/libaddon.so", initial, { filename: "/workspace/binding.cjs" });
});

it("rejects unserved lookup forms or flags without calling the helper", () => {
  const load = vi.fn(), dlopen = createProcessDlopen(load);
  for (const [file, flag] of [["libaddon.so", 1], ["./addon.node", 1], ["/apk/addon.so", 256], ["/apk/bad\0.so", 1]]) {
    expect(() => dlopen({ exports: {} }, file, flag)).toThrow(expect.objectContaining({ code: "FEATURE_NOT_AVAILABLE" }));
  }
  const rejectsFilename = createProcessDlopen((_path, _initial, module) => module?.filename);
  expect(() => rejectsFilename({ exports: {}, filename: "relative.js" }, "/apk/addon.so")).toThrow();
  expect(load).not.toHaveBeenCalled();
});

it("applies Node's signed integer conversion to explicit loader flags", () => {
  const load = vi.fn((_path: string, value: object) => value), dlopen = createProcessDlopen(load);
  dlopen({ exports: {} }, "/apk/lib.so", "1");
  expect(load).toHaveBeenCalledOnce();
  expect(() => dlopen(null, "/apk/lib.so", Symbol())).toThrow(expect.objectContaining({ code: "ERR_INVALID_ARG_TYPE" }));
});

it("matches the missing-argument and null exports errors before registration", () => {
  const load = vi.fn(), dlopen = createProcessDlopen(load);
  expect(() => dlopen()).toThrow(expect.objectContaining({ code: "ERR_MISSING_ARGS" }));
  expect(() => dlopen({ exports: {} })).toThrow(expect.objectContaining({ code: "ERR_MISSING_ARGS" }));
  for (const module of [null, {}, { exports: null }]) expect(() => dlopen(module, "/apk/lib.so")).toThrow(TypeError);
  expect(load).not.toHaveBeenCalled();
});

it("does not read module.filename when native admission rejects the path", () => {
  let reads = 0;
  const module = { exports: {}, get filename() { reads++; return "/module.cjs"; } };
  const error = new Error("unregistered addon");
  const dlopen = createProcessDlopen(() => { throw error; });
  expect(() => dlopen(module, "/missing.so")).toThrow(error);
  expect(reads).toBe(0);
});
