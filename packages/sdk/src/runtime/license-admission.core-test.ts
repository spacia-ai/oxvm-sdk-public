import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { admitLicense } from "../license-admission.js";
import { engineModulePath } from "./workers/engine-wasm.test-support.js";

it("admits a compiled native engine without compiling it again", async () => {
  const module = await WebAssembly.compile(await readFile(engineModulePath("oxidevm_userspace.wasm")));
  const compile = vi.spyOn(WebAssembly, "compile");
  try {
    await expect(admitLicense(module, { runtimeOrigin: "http://localhost:5173", embedderOrigin: "http://localhost:5173", nowSeconds: 1_800_000_000 })).resolves.toEqual({ tier: "development" });
    expect(compile).not.toHaveBeenCalled();
  } finally { compile.mockRestore(); }
});

// The pinned engine's own admission rules, through the module the SDK verifies (ADR 0021).
it.each(["oxidevm_core.wasm", "oxidevm_userspace.wasm"] as const)("%s admits the frame, development and refuses an unlicensed mirror", async name => {
  const bytes = await readFile(engineModulePath(name));
  const admit = (runtimeOrigin: string, embedderOrigin: string, token?: string) =>
    admitLicense(bytes, { runtimeOrigin, embedderOrigin, ...(token === undefined ? {} : { token }), nowSeconds: 1_800_000_000 });
  for (const origin of ["https://run.oxidevm.dev", "https://run.oxvm.dev"]) {
    await expect(admit(origin, "https://shop.example.net")).rejects.toMatchObject({ code: "PERMISSION_DENIED", detail: { reason: "license-required", rejected: "public-requires-license" } });
    await expect(admit(origin, "https://shop.example.net", "oxl1.AQ.AA")).rejects.toMatchObject({ code: "PERMISSION_DENIED", detail: { reason: "license-invalid", rejected: "malformed" } });
  }
  await expect(admit("http://localhost:5173", "http://localhost:5173")).resolves.toEqual({ tier: "development" });
  await expect(admit("https://vm.example.com", "https://vm.example.com")).rejects.toMatchObject({ code: "PERMISSION_DENIED", detail: { reason: "license-required" } });
});

// The shared Userspace engine is a separate build that only a schema-6 release carries.
const SHARED_ENGINE = (() => {
  try { const path = engineModulePath("oxidevm_userspace_shared.wasm"); return existsSync(path) ? path : undefined; }
  catch { return undefined; }
})();
it.skipIf(SHARED_ENGINE === undefined)("admits on the shared Userspace build, which imports its memory", async () => {
  if (SHARED_ENGINE === undefined) throw new Error("the shared Userspace engine is not staged");
  const module = await WebAssembly.compile(await readFile(SHARED_ENGINE));
  expect(WebAssembly.Module.imports(module).some(entry => entry.kind === "memory")).toBe(true);
  const admit = (origin: string) => admitLicense(module, { runtimeOrigin: origin, embedderOrigin: origin, nowSeconds: 1_800_000_000 });
  await expect(admit("http://localhost:5173")).resolves.toEqual({ tier: "development" });
  await expect(admit("https://vm.example.com")).rejects.toMatchObject({ code: "PERMISSION_DENIED", detail: { reason: "license-required" } });
});
