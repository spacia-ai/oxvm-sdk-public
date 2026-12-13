import { existsSync } from "node:fs";
import { join } from "node:path";

const OVERRIDES = {
  "oxidevm_core.wasm": "OXIDEVM_CORE_WASM",
  "oxidevm_userspace.wasm": "OXIDEVM_USERSPACE_WASM",
  "oxidevm_userspace_shared.wasm": "OXIDEVM_USERSPACE_SHARED_WASM",
  "oxidevm_userspace_x86_64.wasm": "OXIDEVM_USERSPACE_X86_64_WASM",
  "oxidevm_userspace_x86_64_shared.wasm": "OXIDEVM_USERSPACE_X86_64_SHARED_WASM",
  "oxidevm_userspace_arm64.wasm": "OXIDEVM_USERSPACE_ARM64_WASM",
  "oxidevm_userspace_arm64_shared.wasm": "OXIDEVM_USERSPACE_ARM64_SHARED_WASM",
  "oxidevm_tls.wasm": "OXIDEVM_TLS_WASM",
} as const;

const SCHEMA_7_FALLBACK: Readonly<Partial<Record<keyof typeof OVERRIDES, keyof typeof OVERRIDES>>> = {
  "oxidevm_userspace.wasm": "oxidevm_userspace_x86_64.wasm",
  "oxidevm_userspace_shared.wasm": "oxidevm_userspace_x86_64_shared.wasm",
  "oxidevm_userspace_x86_64.wasm": "oxidevm_userspace.wasm",
  "oxidevm_userspace_x86_64_shared.wasm": "oxidevm_userspace_shared.wasm",
  "oxidevm_userspace_arm64.wasm": "oxidevm_userspace.wasm",
  "oxidevm_userspace_arm64_shared.wasm": "oxidevm_userspace_shared.wasm",
};

/**
 * The engine module a core test executes. The SDK contains no engine binaries: a local engine
 * release supplies them through OXIDEVM_ENGINE_DIR (`pnpm engine:fetch` stages the pinned release
 * at .cache/engine/current), or one module through its older override variable.
 */
export function engineModulePath(name: keyof typeof OVERRIDES): string {
  const directory = process.env["OXIDEVM_ENGINE_DIR"];
  if (directory !== undefined && directory !== "") {
    const direct = join(directory, name);
    if (existsSync(direct)) return direct;
    const fallback = SCHEMA_7_FALLBACK[name];
    if (fallback !== undefined) {
      const alternate = join(directory, fallback);
      if (existsSync(alternate)) return alternate;
    }
    return direct;
  }
  const override = process.env[OVERRIDES[name]];
  if (override !== undefined && override !== "") return override;
  const fallback = SCHEMA_7_FALLBACK[name];
  if (fallback !== undefined) {
    const fallbackOverride = process.env[OVERRIDES[fallback]];
    if (fallbackOverride !== undefined && fallbackOverride !== "") return fallbackOverride;
  }
  throw new Error(`Core tests execute the real engine, which the SDK does not contain: set OXIDEVM_ENGINE_DIR to an engine release directory (the pinned one: OXIDEVM_ENGINE_DIR=$(node scripts/fetch-engine.ts --print-dir)) or ${OVERRIDES[name]} to ${name}`);
}
