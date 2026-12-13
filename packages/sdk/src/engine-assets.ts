import type { BootProgress } from "./contracts.js";
import type { RuntimeMode } from "./values.js";
import { engineRelease, engineReleaseId } from "./engine.generated.js";
import { VMError } from "./runtime/errors.js";
import { abortIfRequested, fetchPinnedBytes, type PinnedAssetCache } from "./pinned-assets.js";
import { pinnedEngineCompliance } from "./engine-compliance.js";
import { retainEngineCompliance } from "./engine-assets-compliance.js";
import { engineLoad, inOrder } from "./engine-load.js";
export { abortIfRequested, fetchPinnedBytes } from "./pinned-assets.js";

export interface LoadedEngineAssets {
  readonly urls: ReadonlyMap<string, string>;
  compile(name: string): Promise<WebAssembly.Module>;
  /**
   * A module the release loads only when something needs it (`LAZY_ENGINE_ARTIFACTS`): fetched and verified against its
   * pin on the first call, once for the VM.
   */
  lazy(name: string, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer>>;
  dispose(): void;
}

/**
 * Engine modules a VM fetches only on first use, not at boot: the TLS module (engine ADR 0029), which only a WebAssembly
 * module with a network reach starts with.
 */
export const LAZY_ENGINE_ARTIFACTS: ReadonlySet<string> = new Set(["oxidevm_tls.wasm"]);
const USERSPACE_ENGINE = "oxidevm_userspace.wasm";
const SHARED_USERSPACE_ENGINE = "oxidevm_userspace_shared.wasm";
const USERSPACE_X86_ENGINE = "oxidevm_userspace_x86_64.wasm";
const SHARED_USERSPACE_X86_ENGINE = "oxidevm_userspace_x86_64_shared.wasm";
const USERSPACE_ARM64_ENGINE = "oxidevm_userspace_arm64.wasm";
const SHARED_USERSPACE_ARM64_ENGINE = "oxidevm_userspace_arm64_shared.wasm";
const ALL_USERSPACE_ENGINES: ReadonlySet<string> = new Set([
  USERSPACE_ENGINE,
  SHARED_USERSPACE_ENGINE,
  USERSPACE_X86_ENGINE,
  SHARED_USERSPACE_X86_ENGINE,
  USERSPACE_ARM64_ENGINE,
  SHARED_USERSPACE_ARM64_ENGINE,
]);
/** The pinned release's modules, by name as release.json gives it. */
function pinnedArtifacts(): readonly { readonly name: string; readonly mode: string; readonly bytes: number; readonly sha256: string }[] { return engineRelease.artifacts; }

function hasPinnedUserspaceArtifact(name: string): boolean {
  return pinnedArtifacts().some(artifact => artifact.name === name && artifact.mode === "userspace");
}

/**
 * The build of the Userspace engine this context and target run, the only one a Userspace VM downloads:
 * on schema 7 releases, the single-ISA build (`oxidevm_userspace_x86_64[_shared].wasm` or
 * `oxidevm_userspace_arm64[_shared].wasm`); on schema 5/6 releases, the combined build
 * (`oxidevm_userspace[_shared].wasm`), selecting `_shared` when cross-origin isolated with `SharedArrayBuffer`.
 */
export function userspaceEngineName(target?: "android-arm64"): string {
  const isolated = globalThis.crossOriginIsolated && typeof SharedArrayBuffer === "function";
  if (target === "android-arm64") {
    if (isolated && hasPinnedUserspaceArtifact(SHARED_USERSPACE_ARM64_ENGINE)) return SHARED_USERSPACE_ARM64_ENGINE;
    if (hasPinnedUserspaceArtifact(USERSPACE_ARM64_ENGINE)) return USERSPACE_ARM64_ENGINE;
  } else {
    if (isolated && hasPinnedUserspaceArtifact(SHARED_USERSPACE_X86_ENGINE)) return SHARED_USERSPACE_X86_ENGINE;
    if (hasPinnedUserspaceArtifact(USERSPACE_X86_ENGINE)) return USERSPACE_X86_ENGINE;
  }
  return isolated && hasPinnedUserspaceArtifact(SHARED_USERSPACE_ENGINE) ? SHARED_USERSPACE_ENGINE : USERSPACE_ENGINE;
}
/**
 * Fetches the pinned engine release's modules for `mode` from `base` (the application's `runtime.baseUrl`), with one
 * build of the Userspace engine (`userspaceEngineName(target)`), together
 * with its pinned compliance materials (`retainEngineCompliance`): every file downloads at once and is verified
 * against its pinned size and SHA-256 before any Blob URL exists, so a failed load leaves nothing a worker could
 * execute. A failure is reported in a fixed order, the compliance materials first and then the modules in release
 * order, and stops the downloads still running.
 */
export async function loadEngineAssets(
  mode: RuntimeMode,
  base: string,
  signal?: AbortSignal,
  progress?: (progress: BootProgress) => void,
  cache: PinnedAssetCache = "ordinary",
  target?: "android-arm64",
): Promise<LoadedEngineAssets> {
  abortIfRequested(signal);
  const compliance = pinnedEngineCompliance(), load = engineLoad(signal, progress, cache);
  // The compliance manifest goes first: it is small and names four more files, and a server may answer requests of one
  // priority in the order they arrive, so behind the modules it would wait for all of them.
  const retained = retainEngineCompliance(base, compliance, engineReleaseId, load);
  const engine = userspaceEngineName(target);
  const modules = pinnedArtifacts().filter(artifact =>
    artifact.mode === mode
    && !LAZY_ENGINE_ARTIFACTS.has(artifact.name)
    && (!ALL_USERSPACE_ENGINES.has(artifact.name) || artifact.name === engine)
  ).map(artifact =>
    load.fetchWasm(new URL(artifact.name, base), artifact.sha256, artifact.bytes).then(asset => ({ name: artifact.name, bytes: asset.bytes, module: asset.module }), (error: unknown) => { throw ofArtifact(error, artifact.name); }));
  load.seal();
  try { await inOrder<unknown>([retained, ...modules]); }
  catch (error: unknown) { await load.cancel(); throw error; }
  const verified = await Promise.all(modules);
  const urls = new Map(verified.map(({ name, bytes }) => [name, URL.createObjectURL(new Blob([bytes], { type: "application/wasm" }))]));
  const compiled = new Map<string, Promise<WebAssembly.Module>>(), lazy = new Map<string, Promise<Uint8Array<ArrayBuffer>>>();
  const fetchLazy = (name: string, signal: AbortSignal | undefined): Promise<Uint8Array<ArrayBuffer>> => {
    const artifact = pinnedArtifacts().find(entry => entry.name === name && entry.mode === mode);
    if (artifact === undefined || !LAZY_ENGINE_ARTIFACTS.has(name)) return Promise.reject(new VMError("CORE_LOAD_FAILED", `SDK release does not contain ${name}`));
    let loading = lazy.get(name);
    if (loading === undefined) {
      loading = fetchPinnedBytes(new URL(artifact.name, base), artifact.sha256, "engine", signal, undefined, { expectedBytes: artifact.bytes, cache });
      lazy.set(name, loading);
      // A failed or cancelled load is tried again by the next caller.
      loading.catch(() => { if (lazy.get(name) === loading) lazy.delete(name); });
    }
    return loading;
  };
  return { urls, lazy: fetchLazy, compile: name => {
    let module = compiled.get(name);
    if (module === undefined) {
      const source = verified.find(artifact => artifact.name === name);
      if (source === undefined) throw new VMError("CORE_LOAD_FAILED", `SDK release does not contain ${name}`);
      module = source.module === undefined
        ? WebAssembly.compile(source.bytes)
        : source.module.catch(() => WebAssembly.compile(source.bytes));
      compiled.set(name, module);
    }
    return module;
  }, dispose: () => { for (const url of urls.values()) URL.revokeObjectURL(url); urls.clear(); compiled.clear(); lazy.clear(); verified.length = 0; } };
}

/** A module's failure names the module and its engine release; a cancellation stays as it is. */
function ofArtifact(error: unknown, name: string): unknown {
  if (!(error instanceof VMError) || error.code === "ABORTED") return error;
  return new VMError(error.code, `${error.message}: ${name} of engine release ${engineReleaseId}`, { ...error.detail, asset: name, engineRelease: engineReleaseId });
}

export function requireEngineUrl(assets: LoadedEngineAssets, name: string): string {
  const url = assets.urls.get(name);
  if (url === undefined) throw new VMError("CORE_LOAD_FAILED", `SDK release does not contain ${name}`);
  return url;
}
