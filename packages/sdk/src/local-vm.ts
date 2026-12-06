import { typescriptInterceptor } from "./typescript-interceptor.js";
import { commandAccelerationSupport, NATIVE_EXECUTION_ABSENT_WARNING, openNativeExecution, type NativeExecutionOpen } from "./native-execution.js";
import type { BootProgress, LicenseStatus, VM } from "./contracts.js";
import { admitLicense } from "./license-admission.js";
import { defineImage, imagePublicKeyBytes, type ImageInfo } from "./image.js";
import { resolveProcessLimit } from "./vm-options.js";
import type { ValidatedVMOptions } from "./vm-options.js";
import { loadEngineAssets, requireEngineUrl, abortIfRequested, userspaceEngineName } from "./engine-assets.js";
import { defaultImage } from "./default-image.js";
import { inspectRetainedStart } from "./retained-start.js";
import { verifyImage } from "./verified-image.js";
import { adaptVM, toBootProgress } from "./vm-adapter.js";
import { browserModuleFrames } from "./module-frame-browser.js";
import { createUserspaceRuntimeVM } from "./runtime/userspace-vm.js";
import { createSystemRuntimeVM } from "./runtime/system-vm.js";
import type { RuntimeVM } from "./runtime/vm-types.js";
import type { PreviewKeeperHost } from "./runtime/preview-keeper.js";
import { VMError, withCleanupFailure } from "./runtime/errors.js";
import { ORIGIN_STORAGE, type StorageScope } from "./runtime/storage-scope.js";
import { openOnWorkspace } from "./workspace-selection.js";

/** What the runtime frame changes about a local VM: where preview keepers live. */
export interface LocalVMHosting {
  readonly previewKeeperHost?: PreviewKeeperHost;
  /** The page that embeds the runtime frame; a self-hosted VM is its own embedder. */
  readonly embedderOrigin?: string;
  /** Whose storage the VM uses: the runtime frame passes its embedder's scope; absent, this origin's own. */
  readonly storage?: StorageScope;
  /** Where `module-frame/` is served (ADR 0028): beside the engine release when self-hosted (the default), and beside
   * the runtime frame's own page, `/v/<sdk>/`, in the hosted frame, whose engine release is elsewhere. */
  readonly moduleFrameBase?: string;
}

/**
 * Creates the VM in this page, from the engine release at `baseUrl`, on the workspace its options
 * select (workspace-selection.ts). The runtime frame runs this too, in its embedder's storage scope.
 */
export function createLocalVM(options: ValidatedVMOptions, baseUrl: string, hosting: LocalVMHosting = {}): Promise<VM> {
  const storage = hosting.storage ?? ORIGIN_STORAGE;
  return openOnWorkspace(options, storage, selected => openLocalVM(selected, baseUrl, hosting, storage));
}

async function openLocalVM(options: ValidatedVMOptions, baseUrl: string, hosting: LocalVMHosting, storage: StorageScope): Promise<VM> {
  abortIfRequested(options.signal);
  if (typeof Worker !== "function" || typeof globalThis.location !== "object") throw new VMError("FEATURE_NOT_AVAILABLE", "VM creation requires a browser with module workers", { reason: "browser-unsupported" });
  if (options.mode === "system" && options.vcpus !== 1) throw new VMError("FEATURE_NOT_AVAILABLE", "this SDK release qualifies one System vCPU", { reason: "release-gate-open" });
  const requestedImage = options.image ?? defaultImage(options.mode);
  const pinnedCache = options.mode === "userspace" && options.imagePreparation !== "before-ready"
    ? "reserve-workspace" : "ordinary";
  // Without a retained image the pinned manifest is fetched and verified while the engine loads; its progress is held
  // until the engine's is done, and failures keep their order: retained inspection, then engine, then image.
  const inspecting = inspectRetainedStart(options, requestedImage, location.href, storage), imageProgress = heldProgress(options.onProgress);
  const [inspection, loading, verification] = await Promise.allSettled([
    inspecting,
    loadEngineAssets(options.mode, new URL(baseUrl, location.href).href, options.signal, options.onProgress, pinnedCache),
    inspecting.then((retained): Promise<StartImage> | StartImage => retained === null ? verifyImage(requestedImage, location.href, options.signal, imageProgress.report, pinnedCache)
      : {info:retained.image,memoryMiB:retained.memoryMiB,...(retained.maxProcesses===undefined?{}:{maxProcesses:retained.maxProcesses})}),
  ]);
  if (inspection.status === "rejected") { if (loading.status === "fulfilled") loading.value.dispose(); const failure: unknown = inspection.reason; throw failure; }
  if (loading.status === "rejected") { const failure: unknown = loading.reason; throw failure; }
  const retained = inspection.value, assets = loading.value;
  try { imageProgress.release(); } catch (error) { assets.dispose(); throw error; }
  if (verification.status === "rejected") { assets.dispose(); const failure: unknown = verification.reason; throw failure; }
  const image = retained === null ? requestedImage : defineImage({mode:options.mode,manifestUrl:retained.manifestUrl,manifestSHA256:retained.image.manifestSHA256,trust:requestedImage.trust});
  const verified = verification.value;
  // The engine admits this use before anything runs (ADR 0021); a refusal stops here.
  let license: LicenseStatus;
  let userspaceWasmModule: WebAssembly.Module | undefined;
  // The one Userspace engine build the assets hold: the shared-memory build in an isolated context when the release has it.
  const userspaceEngine = userspaceEngineName();
  try {
    const engine = requireEngineUrl(assets, options.mode === "system" ? "oxidevm_core.wasm" : userspaceEngine);
    if (options.mode === "userspace") userspaceWasmModule = await assets.compile(userspaceEngine);
    license = await admitLicense(userspaceWasmModule ?? engine, {
      runtimeOrigin: location.origin, embedderOrigin: hosting.embedderOrigin ?? location.origin,
      ...(options.runtime.license === undefined ? {} : { token: options.runtime.license }), nowSeconds: Date.now() / 1000,
    });
  } catch (error) { assets.dispose(); throw error; }
  let runtime: RuntimeVM | undefined;
  let nativeExecution: NativeExecutionOpen | undefined;
  try {
    abortIfRequested(options.signal);
    const native = options.mode === "userspace" && options.acceleration === "auto" ? await openNativeExecution(baseUrl, options.signal) : undefined;
    if (native?.status === "open") nativeExecution = native;
    if (native?.status === "absent") console.warn(NATIVE_EXECUTION_ABSENT_WARNING);
    const commandAcceleration = commandAccelerationSupport(options.mode === "system" ? "not-applicable" : options.acceleration, native);
    const common = {
      workspaceId: options.workspaceId, ephemeral: options.ephemeral !== false, storage, memoryMiB: options.memoryMiB ?? verified.memoryMiB,
      ...(hosting.embedderOrigin === undefined ? {} : { embedderOrigin: hosting.embedderOrigin }),
      // Every boot first revokes relay access, so the runtime starts local and relay options
      // connect through the VM's own network owner below, once the VM is ready.
      network: "local" as const,
      ...(options.preview === undefined ? {} : { previewOrigin: String(options.preview.origin), previewIsolation: options.preview.isolation }),
      ...(hosting.previewKeeperHost === undefined ? {} : { previewKeeperHost: hosting.previewKeeperHost }),
    };
    runtime = options.mode === "system" ? await createSystemRuntimeVM({ ...common, mode: "system", vcpus: options.vcpus,
      coreWasmUrl: requireEngineUrl(assets, "oxidevm_core.wasm"), sharedCoreWasmUrl: requireEngineUrl(assets, "oxidevm_core_shared.wasm"), netstackWasmUrl: requireEngineUrl(assets, "oxidevm_netstack.wasm") })
      : await createUserspaceRuntimeVM({ ...common, mode: "userspace", limits: { maxProcesses: resolveProcessLimit(options, verified.maxProcesses) },
        ...(nativeExecution === undefined ? {} : { nativeExecutionPort: nativeExecution.port, nativeOperationSet: nativeExecution.operationSet }),
        ...(options.acceleration === "off" || options.interceptors === false || options.interceptors === undefined && !globalThis.crossOriginIsolated ? {} : { interceptors: options.interceptors ?? [{ command: "tsc", worker: typescriptInterceptor().worker.href }] }),
        ...(options.initialUser === undefined ? {} : { initialUser: options.initialUser }), ...(options.rootPersistence === undefined ? {} : { rootPersistence: options.rootPersistence }),
        ...(userspaceWasmModule === undefined ? {} : { userspaceWasmModule }),
        userspaceWasmUrl: requireEngineUrl(assets, userspaceEngine), userspaceSharedWasmUrl: requireEngineUrl(assets, userspaceEngine) });
    if (nativeExecution !== undefined) {
      const disposeRuntime = runtime.dispose.bind(runtime), execution = nativeExecution;
      runtime.dispose = async () => { try { await disposeRuntime(); } finally { execution.dispose(); } };
    }
    abortIfRequested(options.signal);
    const booted = await runtime.bootManagedImage(image.manifestUrl, {
      trustedKeyId: image.trust.keyId, trustedPublicKey: imagePublicKeyBytes(image.trust), manifestSHA256: image.manifestSHA256,
      // The storage owner checks these against the pin and key, as it checks a download, instead of fetching them again.
      ...(options.mode === "userspace" && verified.manifest !== undefined ? { manifestBytes: verified.manifest } : {}),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      resume: options.resume,
      imagePreparation: options.imagePreparation,
      ...(options.shipped===undefined?{}:{shipped:options.shipped}),
      ...(retained===null?{}:{cachedOnly:true}),
      onProgress: progress => options.onProgress?.(toBootProgress(options.mode, progress)),
    });
    const actual=booted.identity??verified.info;
    if(actual.mode!==options.mode||actual.id!==booted.id||actual.version!==booted.version) throw new VMError("PROTOCOL_ERROR","runtime did not supply the verified identity of its actual image");
    // This enters the existing Rust VFS owner and forces Userspace mount before ready.
    await runtime.workspace.entries("/", options.signal);
    abortIfRequested(options.signal);
    const vm = await adaptVM(runtime, options, actual, assets, license, commandAcceleration, {...booted,...(booted.update!==undefined||retained?.update===undefined?{}:{update:retained.update}), moduleFrames: browserModuleFrames(hosting.moduleFrameBase ?? baseUrl)});
    if (options.network.mode === "relay") await vm.network.connect(options.network.connection, options.signal === undefined ? {} : { signal: options.signal });
    options.onProgress?.({ phase: "ready" }); return vm;
  } catch (error) {
    nativeExecution?.dispose();
    try { await runtime?.dispose(); }
    catch (cleanupError: unknown) { throw withCleanupFailure(error, cleanupError); }
    finally { assets.dispose(); }
    throw error;
  }
}

/** The image a start runs: verified from its pinned manifest, whose bytes it keeps, or retained by an earlier start. */
interface StartImage { readonly info: ImageInfo; readonly memoryMiB: number; readonly maxProcesses?: number; readonly manifest?: Uint8Array<ArrayBuffer> }

/**
 * Progress of a step that runs alongside another, held until `release()` so it is reported after that step's: the
 * latest event of each phase waits and is reported in the order it last arrived; later events go straight through.
 */
function heldProgress(report: ((progress: BootProgress) => void) | undefined): { readonly report: (progress: BootProgress) => void; release(): void } {
  const held = new Map<BootProgress["phase"], BootProgress>();
  let released = false;
  return {
    report: progress => {
      if (released) { report?.(progress); return; }
      held.delete(progress.phase); held.set(progress.phase, progress);
    },
    release: () => {
      if (released) return;
      released = true;
      for (const progress of held.values()) report?.(progress);
      held.clear();
    },
  };
}
