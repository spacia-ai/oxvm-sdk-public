import { expect, it, vi } from "vitest";
import { VMError } from "../../errors.js";
import type { TrialFailure } from "../../js-process/late-failure.js";
import { probeAddon } from "./trial-load.js";

function probe(load: (path: string) => unknown): { code: number; reports: TrialFailure[]; paths: string[] } {
  const reports: TrialFailure[] = [], paths: string[] = [];
  const code = probeAddon(path => { paths.push(path); return load(path); }, "/workspace/app/node_modules/pkg/pkg.node", failure => { reports.push(failure); });
  return { code, reports, paths };
}

it("opens the one add-on and passes when its initializer returns", () => {
  expect(probe(() => ({ answer: 42 }))).toEqual({ code: 0, reports: [], paths: ["/workspace/app/node_modules/pkg/pkg.node"] });
});

it("initializes each Android trial with fresh exports and no N-API module filename", () => {
  const values: object[] = [];
  const load = vi.fn((_path: string, initial: object, module: unknown) => {
    expect(module).toEqual({ filename: undefined });
    expect(initial).toEqual({});
    values.push(initial);
  });
  const report = vi.fn();
  for (let i = 0; i < 2; i++) expect(probeAddon(vi.fn(), "/apk/mod.so", report, load)).toBe(0);
  expect(report).not.toHaveBeenCalled();
  expect(values).toHaveLength(2);
  expect(values[0]).not.toBe(values[1]);
});

it("opens only the sealed .so through the native loader and keeps .node on require", () => {
  const calls: string[] = [], reports: TrialFailure[] = [];
  const require = (path: string) => { calls.push(`require ${path}`); };
  const load = (path: string) => { calls.push(`native ${path}`); return {}; };
  const report = (failure: TrialFailure) => { reports.push(failure); };
  expect(probeAddon(require, "/apk/lib/mod.so", report, load)).toBe(0);
  expect(probeAddon(require, "/workspace/node_modules/m.node", report, load)).toBe(0);
  expect(probeAddon(require, "/apk/lib/mod.so", report, () => { throw new TypeError(); })).toBe(1);
  expect(probeAddon(require, "/apk/lib/mod.so", report)).toBe(1);
  expect(calls).toEqual(["native /apk/lib/mod.so", "require /workspace/node_modules/m.node"]);
  expect(reports).toHaveLength(2);
});

it("reports the limitation an error names, else the class of what the initializer threw", () => {
  expect(probe(() => { throw new VMError("FEATURE_NOT_AVAILABLE", "Unsupported Node-API operation: napi_x", { lateFailure: "unsupported-node-api", subject: "napi_x" }); }))
    .toMatchObject({ code: 1, reports: [{ kind: "unsupported-node-api", detail: "napi_x" }] });
  expect(probe(() => { throw new TypeError("secret value /home/user"); })).toMatchObject({ code: 1, reports: [{ kind: "addon-init-threw", detail: "TypeError" }] });
  expect(probe(() => { throw Object.assign(new Error("x"), { name: "" }); })).toMatchObject({ reports: [{ detail: "Error" }] });
  // eslint-disable-next-line @typescript-eslint/only-throw-error -- an initializer may throw anything
  expect(probe(() => { throw "text"; })).toMatchObject({ code: 1, reports: [{ kind: "addon-init-threw", detail: "string" }] });
});
