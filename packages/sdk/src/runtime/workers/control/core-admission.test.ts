import { expect, it } from "vitest";
import { JIT_API_VERSION } from "../../core-abi/jit.js";
import { JIT_CACHE_BYTES } from "../../jit-cache.js";
import { CORE_API_VERSION, createCore } from "./core.js";

/** Loads a core that reports the given identities; every other export succeeds. */
function load(coreApi: number, jitApi: number): () => unknown {
  const reported: Record<string, unknown> = { oxidevm_api_version: () => coreApi, oxidevm_jit_api_version: () => jitApi };
  const exports = new Proxy(reported, {
    get: (target, key) => typeof key === "string" ? target[key] ?? (() => 0) : undefined,
  });
  return () => createCore(exports, new WebAssembly.Memory({ initial: 2 }), "admission-test", JIT_CACHE_BYTES);
}

it("admits only the merged engine's core API and JIT ABI", () => {
  expect(load(CORE_API_VERSION, JIT_API_VERSION)).not.toThrow();
  // Engine main and the extracted SDK each shipped a different core API 15; the SDK also kept JIT ABI 58.
  // Core API 16 predates the license admission export (ADR 0021).
  for (const coreApi of [14, 15, 16, 17, 18, 20]) expect(load(coreApi, JIT_API_VERSION)).toThrow(/unsupported core ABI version/u);
  for (const jitApi of [58, 59, 60, 61, 62, 84, 85, 86, 87, 89, 105, 106, 108]) {
    expect(load(CORE_API_VERSION, jitApi)).toThrow(`unsupported JIT ABI version ${jitApi}; expected ${JIT_API_VERSION}`);
  }
});

it("scopes required core exports to system, userspace-x86_64, and userspace-arm64 profiles", () => {
  const memory = new WebAssembly.Memory({ initial: 2 });
  const arm64Minimal: Record<string, unknown> = {
    oxidevm_api_version: () => CORE_API_VERSION,
    oxidevm_jit_api_version: () => JIT_API_VERSION,
    oxidevm_staging_resize: () => 0,
    oxidevm_staging_ptr: () => 0,
    oxidevm_result_ptr: () => 0,
    oxidevm_result_len: () => 0,
  };
  expect(() => createCore(arm64Minimal, memory, "arm64-minimal", JIT_CACHE_BYTES, undefined, "userspace-arm64")).not.toThrow();
  expect(() => createCore(arm64Minimal, memory, "arm64-as-x86", JIT_CACHE_BYTES, undefined, "userspace-x86_64")).toThrow(/oxidevm_read_memory is missing/u);

  const withoutSystem = new Proxy<Record<string, unknown>>(
    { oxidevm_api_version: () => CORE_API_VERSION, oxidevm_jit_api_version: () => JIT_API_VERSION },
    {
      get: (target, key) => {
        if (typeof key !== "string") return undefined;
        if (
          key === "oxidevm_reset"
          || key === "oxidevm_load_memory"
          || key === "oxidevm_load_cpu_state"
          || key.startsWith("oxidevm_entropy_")
          || key.startsWith("oxidevm_system_")
          || key.startsWith("oxidevm_vcpu_jit_")
        ) return undefined;
        return target[key] ?? (() => 0);
      },
    },
  );
  expect(() => createCore(withoutSystem, memory, "x86-no-sys", JIT_CACHE_BYTES, undefined, "userspace-x86_64")).not.toThrow();
  expect(() => createCore(withoutSystem, memory, "sys-missing", JIT_CACHE_BYTES, undefined, "system")).toThrow(/oxidevm_reset is missing/u);
});
