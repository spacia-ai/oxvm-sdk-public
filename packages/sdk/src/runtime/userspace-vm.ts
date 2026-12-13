import type { LicenseStatus, PreviewSiteAccess } from "../contracts.js";
import type { AdmissionInput } from "../license-admission.js";
import { watchHandleBlockedSites } from "../preview-blocked-sites.js";
import { NetworkClient, vmRelayScope } from "./network-client.js";
import { rejectingTimeout } from "./disposal.js";
import { openPreviewSession } from "./preview-session.js";
import type { PreviewKeeperHost } from "./preview-keeper.js";
import { requireGuestExecution } from "./assistance-admission.js";
import { validateSpawnSpec } from "./vm-options.js";
import { nativeGuestCommand } from "./guest-command.js";
import type { RuntimeVMOptions, DependencyInstallHandle, DependencyPreparationOptions, ListeningPort, ManagedImageBootOptions, SpawnSpec, ProcessHandle, PreviewHandle, PreviewIsolation, RuntimeVM, RuntimeVMDiagnostics } from "./vm-types.js";
import { decodeWatchOptions, pollDelay, watchListeningPorts } from "./listening-ports.js";
import { VMError, serializeUnknownError, withCleanupFailure } from "./errors.js";
import { UserspaceProcessBackend } from "./userspace-process.js";
import { UserspaceWorkspaceFiles } from "./userspace-workspace-files.js";
import { UserspaceManagedSession, type UserspaceManagedImageInfo } from "./userspace-managed-session.js";
import { SnapshotObserver } from "./snapshot-observer.js";
import type { RuntimeVMSnapshots } from "./snapshot-types.js";
import {
  storageResponseDecoders,
  type StorageOperations,
  type SnapshotInfo,
  type SnapshotRef,
  type RuntimeVMCapabilities,
  PROTOCOL_VERSION,
  validateRestorePointName,
  validateSnapshotLabel,
} from "./protocol.js";
import { RuntimeSnapshots } from "./snapshots.js";
import { WorkerClient } from "./worker-client.js";
import { BrowserWorkspace, type Workspace } from "./workspace.js";
import { encodeStorageScope, ORIGIN_STORAGE, type StorageScope } from "./storage-scope.js";
import { allowWorkspaceHandoff, type WorkspaceMovedAway } from "./workspace-handoff.js";
import { exactKeys, integer, record, string } from "./decode.js";
import type { ExecutionTimingMode } from "./protocol/common.js";
import type { SystemJitInstallMode } from "./protocol/system-trace-background-compile.js";
import type { UserspaceJitTier } from "./jit-tier-option.js";
import type { AccelerationNotice } from "./js-process/late-failure.js";
import type { CopyKey, ModulePin } from "./protocol/userspace-module-files.js";
import type { ModuleStart } from "./vm-types.js";
import type { ModuleCommandsRequest, ModuleCommandsResult } from "./protocol/userspace-module-commands.js";

const USERSPACE_PROFILE_OPTIONS = Symbol.for("oxidevm.internal.userspace-profile-options");
const USERSPACE_READ_PROFILE = Symbol.for("oxidevm.internal.userspace-read-profile");
const USERSPACE_READ_SYSCALL_TRACE = Symbol.for("oxidevm.internal.userspace-read-syscall-trace");

interface UserspaceProfileOptions {
  readonly executionTiming: ExecutionTimingMode;
  readonly syscallTraceCapacity?: number;
}

type UserspaceOptions = Extract<RuntimeVMOptions, { mode: "userspace" }>;

interface ManagedUserspaceBoot {
  readonly manifestUrl: string | URL;
  readonly options: ManagedImageBootOptions;
  readonly onCreated?: (vm: RuntimeVM) => void;
  readonly closeFailure?: (failure: unknown, cleanup: unknown) => unknown;
}

export interface BootedUserspaceRuntimeVM {
  readonly vm: RuntimeVM;
  readonly image: UserspaceManagedImageInfo;
  readonly license?: LicenseStatus;
}

export async function createUserspaceRuntimeVM(
  options: UserspaceOptions,
  profileOptions?: UserspaceProfileOptions,
  jitInstall?: SystemJitInstallMode,
  jitTier?: UserspaceJitTier,
  existingStorage?: WorkerClient<StorageOperations>,
): Promise<RuntimeVM> {
  const opening = openUserspaceRuntimeVM(options, profileOptions, jitInstall, jitTier, undefined, existingStorage);
  try {
    await opening.initialized;
    try { await opening.vm.connectRuntimeRelay(options); }
    catch (error) { await opening.vm.dispose().catch(() => undefined); throw error; }
    return opening.vm;
  } catch (error) {
    opening.terminate();
    throw error;
  }
}

/** The storage worker can authenticate and prepare/install the image while the execution worker loads its engine. */
export async function bootUserspaceRuntimeVM(
  options: UserspaceOptions,
  boot: ManagedUserspaceBoot,
  profileOptions?: UserspaceProfileOptions,
  jitInstall?: SystemJitInstallMode,
  jitTier?: UserspaceJitTier,
  existingStorage?: WorkerClient<StorageOperations>,
  licenseAdmission?: AdmissionInput,
): Promise<BootedUserspaceRuntimeVM> {
  const stop = new AbortController();
  const signal = boot.options.signal === undefined ? stop.signal : AbortSignal.any([stop.signal, boot.options.signal]);
  const startup = openUserspaceRuntimeVM(options, profileOptions, jitInstall, jitTier, signal, existingStorage, licenseAdmission);
  const { vm } = startup;
  const ready = startup.initialized.then(async () => {
    await vm.connectRuntimeRelay(options);
    boot.onCreated?.(vm);
  }).catch((failure: unknown) => { stop.abort(); throw failure; });
  // Install/prepare can fail before the engine settles, or be cancelled by engine failure. In both cases preserve engine
  // failure precedence and wait for the storage owner's settled reply before closing its ports.
  void ready.catch(() => undefined);
  const selected = { ...boot.options, signal };
  try {
    const image = options.network === "local"
      ? await startup.stored.then(() => vm.bootDuringInitialization(boot.manifestUrl, selected, ready))
      : await ready.then(() => vm.bootManagedImage(boot.manifestUrl, selected));
    const license = await startup.license;
    return { vm, image, ...(license === undefined ? {} : { license }) };
  } catch (error) {
    const failure = await ready.then(() => error, (cause: unknown) => cause);
    try { await startup.initialized; }
    catch { startup.terminate(); throw failure; }
    try { await vm.dispose(); }
    catch (cleanup) { throw (boot.closeFailure ?? withCleanupFailure)(failure, cleanup); }
    throw failure;
  }
}

function openUserspaceRuntimeVM(
  options: UserspaceOptions,
  profileOptions: UserspaceProfileOptions | undefined,
  jitInstall: SystemJitInstallMode | undefined,
  jitTier: UserspaceJitTier | undefined,
  signal?: AbortSignal,
  existingStorage?: WorkerClient<StorageOperations>,
  licenseAdmission?: AdmissionInput,
): { readonly vm: BrowserUserspaceVM; readonly stored: Promise<void>; readonly initialized: Promise<void>; readonly license: Promise<LicenseStatus | undefined>; terminate(): void } {
  const storage = existingStorage ?? new WorkerClient<StorageOperations>(
    new Worker(new URL("./workers/storage.worker.js", import.meta.url), {
      name: "oxidevm-storage",
      type: "module",
    }),
    storageResponseDecoders,
    "settled",
  );
  const network = new Worker(new URL("./workers/network.worker.js", import.meta.url), {
    name: "oxidevm-network",
    type: "module",
  });
  const networkChannel = new MessageChannel();
  const linuxStorage = new MessageChannel();
  const linuxNetwork = new MessageChannel();
  const snapshot = new MessageChannel();
  network.postMessage(
    { version: PROTOCOL_VERSION, type: "connect", port: networkChannel.port1 },
    [networkChannel.port1],
  );
  network.postMessage(
    {
      version: PROTOCOL_VERSION,
      type: "connect-userspace",
      port: linuxNetwork.port1,
      ...(options.target === "android-arm64" ? { target: options.target } : {}),
    },
    [linuxNetwork.port1],
  );
  let backend: UserspaceProcessBackend | undefined;
  const terminate = () => {
    backend?.terminate();
    storage.terminate();
    network.terminate();
    snapshot.port2.close();
  };
  try {
    // The backend's workers load their scripts while storage initializes; its Userspace worker initializes after.
    const stored = storage.request(
      "initialize",
      {
        workspaceId: options.workspaceId,
        ...encodeStorageScope(options.storage ?? ORIGIN_STORAGE),
        machine: { mode: "userspace", memoryMiB: options.memoryMiB, vcpus: 1 },
        ...(options.ephemeral === undefined ? {} : { ephemeral: options.ephemeral }),
        snapshotPort: snapshot.port1,
        rootfsNetworkPort: networkChannel.port2,
        userspaceStoragePort: linuxStorage.port1,
      },
      { transfer: [snapshot.port1, networkChannel.port2, linuxStorage.port1] },
    );
    const defaultUrl = options.userspaceWasmUrl ?? "/oxidevm_userspace.wasm";
    const wasmUrl = typeof SharedArrayBuffer === "function" && globalThis.crossOriginIsolated
      ? options.userspaceSharedWasmUrl ?? defaultUrl
      : defaultUrl;
    const starting = UserspaceProcessBackend.start(
      {
        wasmUrl, memoryMiB: options.memoryMiB,
        ...(options.target === undefined ? {} : { target: options.target }),
        ...(options.cpus === undefined ? {} : { cpus: options.cpus }),
        ...(options.userspaceWasmModule === undefined ? {} : { wasmModule: options.userspaceWasmModule }),
        ...(licenseAdmission === undefined ? {} : { licenseAdmission }),
        storagePort: linuxStorage.port2, networkPort: linuxNetwork.port2,
        ...(options.limits?.maxProcesses === undefined ? {} : { maxProcesses: options.limits.maxProcesses }),
        ...(profileOptions?.syscallTraceCapacity === undefined ? {} : { syscallTraceCapacity: profileOptions.syscallTraceCapacity }),
        ...(profileOptions?.executionTiming === undefined ? {} : { executionTiming: profileOptions.executionTiming }),
        ...(jitInstall === undefined ? {} : { jitInstall }),
        ...(jitTier === undefined ? {} : { jitTier }),
        ...(options.interceptors === undefined ? {} : { interceptors: options.interceptors }),
        ...(options.nativeExecutionPort === undefined ? {} : { nativeExecutionPort: options.nativeExecutionPort }),
        ...(options.nativeOperationSet === undefined ? {} : { nativeOperationSet: options.nativeOperationSet }),
        ...(options.initialUser === undefined ? {} : { initialUser: options.initialUser }),
        ...(options.rootPersistence === undefined ? {} : { rootPersistence: options.rootPersistence }),
      }, snapshot.port2, stored, signal,
    );
    backend = starting.backend;
    void starting.initialized.catch(() => undefined);
    void starting.license.catch(() => undefined);
    return { vm: new BrowserUserspaceVM(options, storage, network, backend), stored, initialized: starting.initialized, license: starting.license, terminate };
  } catch (error) {
    terminate();
    throw error;
  }
}

class BrowserUserspaceVM implements RuntimeVM {
  readonly mode = "userspace" as const;
  readonly capabilities: RuntimeVMCapabilities = {
    execution: "serialized",
    vcpus: 1,
    sharedMemory: false,
  };
  readonly workspace: Workspace;
  readonly diagnostics: RuntimeVMDiagnostics;
  readonly network: NetworkClient;
  readonly snapshots: RuntimeVMSnapshots;
  readonly #storage: WorkerClient<StorageOperations>;
  readonly #network: Worker;
  readonly #backend: UserspaceProcessBackend;
  readonly #previewOrigin: URL | undefined;
  readonly #previewIsolation: PreviewIsolation;
  readonly #previewKeeperHost: PreviewKeeperHost | undefined;
  readonly #previews = new Map<number, Promise<PreviewHandle>>();
  readonly #managed: UserspaceManagedSession;
  #earlyBoot: Promise<UserspaceManagedImageInfo> | undefined;
  #disposed = false;
  #disposePromise: Promise<void> | undefined;
  /** Aborted when disposal starts, so a disposing VM no longer hands its workspace over. */
  readonly #disposing = new AbortController();
  readonly #workspaceId: string;
  readonly #storageScope: StorageScope;

  get imageIdentity() { return this.#managed.rootfs?.identity; }

  constructor(
    options: UserspaceOptions,
    storage: WorkerClient<StorageOperations>,
    network: Worker,
    backend: UserspaceProcessBackend,
  ) {
    this.#storage = storage;
    this.#network = network;
    this.network = new NetworkClient(() => network, vmRelayScope(options), undefined, () => backend.revokeNetwork());
    this.#workspaceId = options.workspaceId;
    this.#storageScope = options.storage ?? ORIGIN_STORAGE;
    this.#backend = backend;
    this.#previewOrigin = options.previewOrigin === undefined ? undefined : new URL(options.previewOrigin);
    this.#previewIsolation = options.previewIsolation ?? "per-session";
    this.#previewKeeperHost = options.previewKeeperHost;
    const observer = new SnapshotObserver(backend.control);
    const files = new UserspaceWorkspaceFiles(backend, () => this.#managed.rootfs, AbortSignal.any([this.#disposing.signal, storage.lifetime]));
    this.#managed = new UserspaceManagedSession({
      control: backend.control, storage, rootPersistence: options.rootPersistence ?? "ephemeral",
      ...(options.target === undefined ? {} : { target: options.target }),
      observe: (listener, signal) => observer.listen(listener, signal),
      attachProcess: (key, terminal, tail, signal) => backend.attachProcess(key, terminal, tail, signal),
      restored: () => { files.restored(); return this.#closePreviews(); },
      onConfigured: rootTreeSha256 => { files.markMounted(rootTreeSha256); backend.markMounted(rootTreeSha256); },
    });
    this.snapshots = new RuntimeSnapshots({ control: backend.control, storage, observer,
      restore: async (snapshot, onProgress, signal) => {
        this.#ensureActive();
        await this.network.disconnect();
        return this.#managed.restore(snapshot, onProgress, signal);
      },
    });
    this.workspace = new BrowserWorkspace(options.workspaceId, {
      files,
      readFile: (path, signal) => files.readFile(path, signal),
      writeFile: (path, data, signal) => files.writeFile(path, data, signal),
      list: (path, signal) => files.list(path, signal),
      remove: (path, recursive, signal) => files.remove(path, recursive, signal),
    });
    const unsupported = <T>() => unavailable<T>("System diagnostics are unavailable in Userspace mode", 7);
    this.diagnostics = {
      runCoreProbe: unsupported,
      runSystemProbe: unsupported,
      bootSystem: unsupported,
      runSystemSlice: unsupported,
      startSystem: unsupported,
      writeSystemConsole: unsupported,
      resizeSystemConsole: unsupported,
      configureSystemTrace: unsupported,
      readSystemTrace: unsupported,
      readInstallationProfile: unsupported,
    };
  }

  async bootManagedImage(
    manifestUrl: string | URL,
    options: ManagedImageBootOptions = {},
  ): Promise<UserspaceManagedImageInfo> {
    this.#ensureActive();
    await this.network.disconnect();
    return this.#managed.boot(manifestUrl, options);
  }

  connectRuntimeRelay(options: UserspaceOptions): Promise<void> {
    if (options.network !== "relay" || options.relayUrl === undefined) return Promise.resolve();
    return this.network.connect({ kind: "server", url: options.relayUrl });
  }

  async bootDuringInitialization(manifestUrl: string | URL, options: ManagedImageBootOptions, ready: Promise<void>): Promise<UserspaceManagedImageInfo> {
    this.#ensureActive();
    const signal = options.signal === undefined ? this.#disposing.signal : AbortSignal.any([options.signal, this.#disposing.signal]);
    const networkLocal = ready.then(() => this.network.disconnect());
    void networkLocal.catch(() => undefined);
    this.#earlyBoot = this.#managed.boot(manifestUrl, { ...options, signal }, networkLocal);
    try {
      const booted = await this.#earlyBoot;
      await networkLocal;
      return booted;
    } finally { this.#earlyBoot = undefined; }
  }

  async spawn(spec: SpawnSpec): Promise<ProcessHandle> {
    return this.#spawn(spec, false);
  }

  checkForUpdate(options:{readonly signal?:AbortSignal}={}):Promise<{readonly id:string;readonly version:string}|null> {
    this.#ensureActive();
    return this.#managed.checkForUpdate(AbortSignal.any([this.#disposing.signal,...(options.signal===undefined?[]:[options.signal])]));
  }

  prepareImage(options: {readonly signal?:AbortSignal} = {}): Promise<void> {
    this.#ensureActive();
    return this.#managed.prepareImage(AbortSignal.any([this.#disposing.signal,...(options.signal===undefined?[]:[options.signal])]));
  }

  async spawnGuest(spec: SpawnSpec): Promise<ProcessHandle> {
    return this.#spawn(spec, true);
  }
  readJSProcessTrace(capacity?: number): Promise<Uint8Array> { this.#ensureActive(); return this.#backend.readJSProcessTrace(capacity); }
  watchAccelerationNotices(listener: (notice: AccelerationNotice) => void, options: { readonly signal: AbortSignal }): Promise<void> {
    this.#ensureActive();
    return this.#backend.watchAccelerationNotices(listener, AbortSignal.any([options.signal, this.#disposing.signal]));
  }

  /** ADR 0027: the VM's module commands, owned by its Userspace worker. */
  async moduleCommands(request: ModuleCommandsRequest, options: { readonly signal?: AbortSignal } = {}): Promise<ModuleCommandsResult> {
    this.#ensureActive();
    return this.#backend.moduleCommands(request, options.signal);
  }

  async spawnJS(spec: Omit<SpawnSpec, "command"> & { readonly worker: string }): Promise<ProcessHandle> {
    this.#ensureActive();
    const rootfs = this.#managed.rootfs;
    if (rootfs === undefined) throw new VMError("FEATURE_NOT_AVAILABLE", "Install a Userspace image before spawning a JS process");
    const { worker, ...native } = spec;
    const { args, env, cwd, terminal, signal } = validateSpawnSpec({ ...native, command: "/js-process" }, true);
    return this.#backend.spawnJS(rootfs, { worker, args, env, cwd, ...(terminal === undefined ? {} : { terminal }), ...(signal === undefined ? {} : { signal }) });
  }

  /** ADR 0028: the VM's module frame broker, for its Userspace worker; every module process runs behind it. */
  async attachModuleFrame(port: MessagePort): Promise<void> {
    this.#ensureActive();
    await this.#backend.attachModuleFrame(port);
  }

  /** ADR 0028: the module frame is gone; the Userspace worker ends its module processes with status 125. */
  async detachModuleFrame(): Promise<void> {
    this.#ensureActive();
    await this.#backend.detachModuleFrame();
  }

  /** ADR 0028: the keys of `pins` the VM's verified-copy store lacks. */
  async moduleFiles(pins: readonly ModulePin[], options: { readonly signal?: AbortSignal } = {}): Promise<readonly CopyKey[]> {
    this.#ensureActive();
    return this.#backend.moduleFiles(pins, options.signal);
  }

  /** ADR 0028: `spawnModule`'s runner, started by the Userspace worker from the VM's verified copies. */
  async spawnModule(spec: Omit<SpawnSpec, "command" | "terminal"> & ModuleStart): Promise<ProcessHandle> {
    this.#ensureActive();
    const rootfs = this.#managed.rootfs;
    if (rootfs === undefined) throw new VMError("FEATURE_NOT_AVAILABLE", "Install a Userspace image before spawning a JS process");
    const { descriptor, files, ...native } = spec;
    const { args, env, cwd, signal } = validateSpawnSpec({ ...native, command: "/js-process" }, true);
    return this.#backend.spawnModule(rootfs, { descriptor, files, args, env, cwd, ...(signal === undefined ? {} : { signal }) });
  }

  async #spawn(spec: SpawnSpec, guestPaths: boolean): Promise<ProcessHandle> {
    this.#ensureActive();
    const rootfs = this.#managed.rootfs;
    if (rootfs === undefined) {
      throw new VMError("FEATURE_NOT_AVAILABLE", "Install a Userspace rootfs before spawning", { phase: 7 });
    }
    const validated = validateSpawnSpec(spec, guestPaths);
    requireGuestExecution(validated.execution);
    const admitted = guestPaths ? nativeGuestCommand(validated.command, validated.args)
      : { executable: validated.command, arguments: [validated.command, ...validated.args] };
    return this.#backend.spawnManaged(
      rootfs,
      admitted.executable,
      admitted.arguments,
      validated.signal,
      validated.env,
      validated.cwd,
      validated.terminal,
    );
  }

  storagePersistence(): Promise<"opfs" | "indexeddb"> {
    this.#ensureActive();
    return this.#storage.request("workspace-persistence", undefined);
  }

  async [USERSPACE_READ_PROFILE](pid: unknown): Promise<unknown> {
    this.#ensureActive();
    return this.#backend.readExecutionProfile(integer(pid, "Userspace profile PID", 1));
  }

  async [USERSPACE_READ_SYSCALL_TRACE](pid: unknown): Promise<unknown> {
    this.#ensureActive();
    return this.#backend.readSyscallTrace(integer(pid, "Userspace syscall trace PID", 1));
  }

  prepareDependencies(_options?: DependencyPreparationOptions): Promise<DependencyInstallHandle> {
    void _options;
    this.#ensureActive();
    return Promise.reject(new VMError("FEATURE_NOT_AVAILABLE", "Dependency preparation requires system assistance"));
  }

  /** One preview session per exposed port on its own origin below `previewOrigin`;
   * Userspace listeners are reached through the same session transport as
   * system-mode ones. */
  async exposePort(port: number, options?: { readonly signal?: AbortSignal; readonly siteAccess?: PreviewSiteAccess }): Promise<PreviewHandle> {
    this.#ensureActive();
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new VMError("INVALID_ARGUMENT", "preview port must be an integer from 1 through 65535");
    }
    const previewOrigin = this.#previewOrigin;
    if (previewOrigin === undefined) {
      throw new VMError("FEATURE_NOT_AVAILABLE", "previewOrigin is required for isolated port exposure", { phase: 8 });
    }
    if (this.#previews.has(port)) throw new VMError("INVALID_ARGUMENT", "This port already has an active preview session");
    // Closing frees the VM for the next session at once; the old one finishes closing on its own.
    const opening = openPreviewSession({ previewOrigin, isolation: this.#previewIsolation, ...(this.#previewKeeperHost === undefined ? {} : { host: this.#previewKeeperHost }), runtime: "userspace", port, network: this.#network,
      ...(options?.siteAccess === undefined ? {} : { siteAccess: options.siteAccess }), signal: AbortSignal.any([this.#disposing.signal, ...(options?.signal === undefined ? [] : [options.signal])]) }).then((session): PreviewHandle => {
      const closed = new AbortController(), ends = { closed: closed.signal, lifetime: this.#disposing.signal };
      return {
        url: session.url,
        fetch: (path, request) => session.fetch(path, request),
        setSiteAccess: (access, request) => session.setSiteAccess(access, request),
        watchBlockedSites: (listener, request) => watchHandleBlockedSites(session.url.origin, ends, listener, request),
        close: () => { closed.abort(); if (this.#previews.get(port) === opening) this.#previews.delete(port); return session.close(); },
      };
    });
    this.#previews.set(port, opening);
    opening.catch(() => { if (this.#previews.get(port) === opening) this.#previews.delete(port); });
    return opening;
  }

  async listeningPorts(options: { readonly signal?: AbortSignal } = {}): Promise<readonly ListeningPort[]> {
    this.#ensureActive();
    return (await this.#backend.listeningPorts(null, options.signal)).ports ?? [];
  }

  async watchListeningPorts(onChange: (ports: readonly ListeningPort[]) => void, options: { readonly signal: AbortSignal }): Promise<void> {
    const { signal } = decodeWatchOptions(options);
    if (typeof onChange !== "function") throw new VMError("INVALID_ARGUMENT", "watchListeningPorts needs an onChange function");
    // Disposal ends the wait at once; the next read then rejects with PROTOCOL_ERROR.
    const disposing = this.#disposing.signal;
    await watchListeningPorts((known, readSignal) => {
      this.#ensureActive();
      return this.#backend.listeningPorts(known, readSignal);
    }, onChange, signal, (ms, waitSignal) => pollDelay(ms, AbortSignal.any([waitSignal, disposing])));
  }

  snapshot(label?: string): Promise<SnapshotRef> {
    this.#ensureActive();
    return this.#backend.control.request("snapshot", label === undefined ? {} : { label: validateSnapshotLabel(label) }, { cancellation: "settled" });
  }

  async restore(snapshot: SnapshotRef): Promise<void> {
    this.#ensureActive();
    await this.network.disconnect();
    await this.#managed.restore(snapshot);
  }

  async suspend(options: { readonly label: string; readonly signal?: AbortSignal }): Promise<SnapshotInfo> {
    this.#ensureActive();
    const label = validateRestorePointName(options.label);
    if (!this.#managed.active) throw new VMError("INVALID_ARGUMENT", "only a VM running a managed image can be suspended", { reason: "not-running" });
    const signal = AbortSignal.any([this.#disposing.signal, ...(options.signal === undefined ? [] : [options.signal])]);
    await this.#backend.control.request("flush-userspace", undefined, { signal, cancellation: "settled" });
    const saved = await this.snapshots.capture({ label, kind: "automatic", signal });
    void this.dispose().catch(() => undefined);
    return saved;
  }

  allowWorkspaceHandoff(onMovedAway: (moved: WorkspaceMovedAway) => void, options: { readonly signal: AbortSignal }): void {
    allowWorkspaceHandoff(
      { scope: this.#storageScope, id: this.#workspaceId },
      AbortSignal.any([this.#disposing.signal, this.#storage.lifetime]),
      () => this.#handOff(),
      onMovedAway,
      options,
    );
  }

  async #handOff(): Promise<WorkspaceMovedAway> {
    if (this.#managed.active) {
      try {
        await this.#backend.control.request("flush-userspace", undefined);
        await this.#backend.control.request("snapshot", {}, { cancellation: "settled" });
      } catch (error) {
        const failure = error instanceof VMError ? error : new VMError("GUEST_CRASH", String(error));
        try { await this.snapshots.autoSave.configure({ enabled: true }); }
        catch (cleanup) { throw withCleanupFailure(failure, cleanup); }
        throw failure;
      }
    }
    const saved = this.#managed.active;
    await this.dispose().catch(() => undefined);
    return { saved };
  }

  async #closePreviews(): Promise<void> {
    const previews = [...this.#previews.values()]; this.#previews.clear();
    // A committed restore remains committed even when an old preview origin stopped answering.
    await Promise.allSettled(previews.map(preview => rejectingTimeout(preview.then(handle => handle.close(), () => undefined))));
  }

  dispose(): Promise<void> {
    this.#disposing.abort();
    this.#disposePromise ??= this.#dispose();
    return this.#disposePromise;
  }

  async #dispose(): Promise<void> {
    this.#disposed = true;
    const previews = [...this.#previews.values()]; this.#previews.clear();
    const operations = [
      // Let an early install settle cancellation before we retire its storage and checkpoint ports.
      ["early-boot", () => this.#earlyBoot?.catch(() => undefined) ?? Promise.resolve()],
      ["network", () => this.network.dispose()],
      ["workspace-reserve", () => this.#storage.request("release-workspace-reserve", undefined)],
      ["userspace", () => this.#backend.dispose()],
      ["storage", () => this.#storage.request("dispose", undefined)],
    ] as const;
    let failure: { stage: typeof operations[number][0] | "preview"; error: unknown } | undefined;
    try {
      for (const [stage, operation] of operations) {
        try { await rejectingTimeout(operation()); }
        catch (error: unknown) { failure ??= { stage, error }; }
      }
      // Each close is bounded, so one silent preview cannot keep the workers alive.
      const closed = await Promise.allSettled(previews.map(preview => rejectingTimeout(preview.then(handle => handle.close(), () => undefined))));
      const failed = closed.find(result => result.status === "rejected");
      if (failed?.status === "rejected") failure ??= { stage: "preview", error: failed.reason };
    } finally {
      this.#storage.terminate();
      this.#network.terminate();
    }
    if (failure !== undefined) {
      const serialized = serializeUnknownError(failure.error);
      throw new VMError(serialized.code, serialized.message, { ...serialized.detail, disposalStage: failure.stage });
    }
  }

  #ensureActive(): void {
    if (this.#disposed) throw new VMError("PROTOCOL_ERROR", "Userspace VM is disposed");
  }
}

export function decodeUserspaceProfileOptions(
  options: RuntimeVMOptions,
): UserspaceProfileOptions | undefined {
  const value: unknown = Reflect.get(options, USERSPACE_PROFILE_OPTIONS);
  if (value === undefined) return undefined;
  const profile = record(value, "Userspace profile options");
  exactKeys(profile, ["executionTiming"], ["syscallTraceCapacity"]);
  const rawTiming = record(profile["executionTiming"], "Userspace execution timing mode");
  exactKeys(rawTiming, ["kind"]);
  const kind = string(rawTiming["kind"], "Userspace execution timing mode kind");
  if (kind !== "disabled" && kind !== "sampled" && kind !== "exact") {
    throw new VMError("INVALID_ARGUMENT", "Userspace execution timing mode is invalid");
  }
  return {
    executionTiming: { kind },
    ...(profile["syscallTraceCapacity"] === undefined
      ? {}
      : {
          syscallTraceCapacity: integer(
            profile["syscallTraceCapacity"],
            "Userspace syscall trace capacity",
            1,
            4_096,
          ),
        }),
  };
}

function unavailable<T>(message: string, phase: number): Promise<T> {
  return Promise.reject(
    new VMError("FEATURE_NOT_AVAILABLE", message, { phase }),
  );
}
