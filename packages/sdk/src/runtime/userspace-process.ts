import { VMError } from "./errors.js";
import type { LicenseStatus } from "../contracts.js";
import { rejectingTimeout } from "./disposal.js";
import { GuestProcessTransport } from "./guest-process.js";
import {
  type UserspaceOperations,
  type UserspaceExecutionProfile,
  type UserspaceTerminalSize,
  decodeAccelerationNoticeMessage,
  userspaceResponseDecoders,
} from "./userspace-protocol.js";
import type { AccelerationNotice } from "./js-process/late-failure.js";
import type { CopyKey, ModulePin } from "./protocol/userspace-module-files.js";
import type { ModuleStart } from "./vm-types.js";
import type { ModuleCommandsRequest, ModuleCommandsResult } from "./protocol/userspace-module-commands.js";
import type { UserspaceSyscallTraceSnapshot } from "./userspace-abi.js";
import type { ListeningPortsRead } from "./listening-ports.js";
import type { FileMount } from "./protocol/userspace-files.js";
import type { ProcessHandle } from "./vm-types.js";
import type { PreparedUserspaceRootfs } from "./protocol/storage.js";
import { PROTOCOL_VERSION, type ControlOperations } from "./protocol.js";
import type {NativeSpawnResult} from "./userspace-protocol.js";
import { createAttentionCounter } from "./host-attention.js";
import { createDirectUserspaceControl } from "./userspace-direct-control.js";
import { WorkerClient } from "./worker-client.js";

/** A JS process for the Userspace worker to admit. */
export interface JSProcessStart {
  readonly worker: string; readonly args: readonly string[]; readonly env: Readonly<Record<string, string>>; readonly cwd: string;
  readonly terminal?: UserspaceTerminalSize; readonly signal?: AbortSignal;
}
/** `spawnModule`'s start (ADR 0028): the Userspace worker chooses the runner and builds its launch from its copies. */
export interface ModuleProcessStart extends ModuleStart {
  readonly args: readonly string[]; readonly env: Readonly<Record<string, string>>; readonly cwd: string; readonly signal?: AbortSignal;
}

export class UserspaceProcessBackend {
  readonly #client: WorkerClient<UserspaceOperations>;
  readonly #control: WorkerClient<ControlOperations>;
  #mountedRootTree: string | undefined;
  #disposed = false;
  #disposePromise: Promise<void> | undefined;

  private constructor(client: WorkerClient<UserspaceOperations>, control: WorkerClient<ControlOperations>) {
    this.#client = client;
    this.#control = control;
  }

  /**
   * Starts the control worker, which starts the Userspace worker as soon as its script has loaded, so both scripts load
   * while `after` (the storage owner's initialize) settles. The Userspace worker receives `options`, with its storage
   * and network ports, only once `after` has succeeded. A failure of `after` is reported first, as soon as it happens,
   * and any failure ends both workers.
   */
  static async create(
    options: UserspaceOperations["initialize"]["request"],
    snapshotPort?: MessagePort,
    after: Promise<unknown> = Promise.resolve(),
  ): Promise<UserspaceProcessBackend> {
    const { backend, initialized } = this.start(options, snapshotPort, after);
    try { await initialized; return backend; }
    catch (error) { backend.terminate(); throw error; }
  }

  static start(
    options: UserspaceOperations["initialize"]["request"],
    snapshotPort: MessagePort | undefined,
    after: Promise<unknown>,
    signal?: AbortSignal,
  ): { readonly backend: UserspaceProcessBackend; readonly initialized: Promise<void>; readonly license: Promise<LicenseStatus | undefined> } {
    const { storagePort, networkPort, nativeExecutionPort } = options;
    const worker = new Worker(new URL("./workers/userspace.worker.js", import.meta.url), {
      name: "oxidevm-userspace",
      type: "module",
    });
    const attention = createAttentionCounter();
    const client = new WorkerClient<UserspaceOperations>(worker, userspaceResponseDecoders, "immediate", attention);
    const control = createDirectUserspaceControl(worker, attention, snapshotPort);
    const transfer = [storagePort, networkPort, nativeExecutionPort].filter((port): port is MessagePort => port !== undefined);
    const engineInitialized = client.request("initialize", options, { signal, transfer })
      .finally(() => { for (const port of transfer) port.close(); });
    // Run storage.initialize (`after`) and userspace.initialize concurrently at t=0 while keeping
    // storage failure precedence without triggering unhandled rejections when engine fails early.
    void engineInitialized.catch(() => undefined);
    const license = after.then(() => engineInitialized);
    const initialized = license.then(() => undefined);
    return { backend: new UserspaceProcessBackend(client, control), initialized, license };
  }

  get control(): WorkerClient<ControlOperations> { return this.#control; }

  markMounted(rootTreeSha256: string): void {
    this.#mountedRootTree = rootTreeSha256;
  }

  attachProcess(attachmentKey: number, terminal: boolean, tail: Uint8Array, signal?: AbortSignal): Promise<ProcessHandle & { readonly pid: number }> {
    return this.#spawn(signal, port => this.#client.request("attach-process", { attachmentKey, port }, { transfer: [port] }), terminal, tail);
  }

  async spawn(
    elf: Uint8Array,
    arguments_: readonly string[],
    rootfs: Uint8Array,
    signal?: AbortSignal,
    environment: Readonly<Record<string, string>> = {},
    cwd = "/",
    terminal?: UserspaceTerminalSize,
  ): Promise<ProcessHandle & { readonly pid: number }> {
    const elfCopy = elf.slice();
    const rootfsCopy = rootfs.slice();
    return this.#spawn(signal, (port) => this.#client.request(
        "spawn",
        {
          elf: elfCopy,
          arguments: arguments_,
          environment: encodeEnvironment(environment),
          cwd,
          rootfs: rootfsCopy,
          port,
          ...(terminal === undefined ? {} : { terminal }),
        },
        { transfer: [elfCopy.buffer, rootfsCopy.buffer, port] },
      ), terminal !== undefined);
  }

  async spawnManaged(
    rootfs: PreparedUserspaceRootfs,
    executable: string,
    arguments_: readonly string[],
    signal?: AbortSignal,
    environment: Readonly<Record<string, string>> = {},
    cwd = "/",
    terminal?: UserspaceTerminalSize,
  ): Promise<ProcessHandle & { readonly pid: number }> {
    const metadata = this.#rootMetadataForRequest(rootfs);
    const handle = await this.#spawn(signal, (port) => this.#client.request(
      "spawn-managed",
      {
        rootTreeSha256: rootfs.rootTreeSha256,
        workspaceBaseSha256: rootfs.workspaceBaseSha256 ?? rootfs.rootTreeSha256,
        cpuProfile: rootfs.cpuProfile,
        executable,
        arguments: arguments_,
        environment: encodeEnvironment(environment),
        cwd,
        rootfs: metadata,
        port,
        ...(terminal === undefined ? {} : { terminal }),
      },
      { transfer: [metadata.buffer, port] },
    ), terminal !== undefined);
    this.#mountedRootTree = rootfs.rootTreeSha256;
    return handle;
  }

  async spawnJS(rootfs: PreparedUserspaceRootfs, start: JSProcessStart): Promise<ProcessHandle & { readonly pid: number }> {
    const metadata = rootfs.metadata.slice(), { terminal } = start;
    const handle = await this.#spawn(start.signal, port => this.#client.request("spawn-js", { rootTreeSha256: rootfs.rootTreeSha256, workspaceBaseSha256: rootfs.workspaceBaseSha256 ?? rootfs.rootTreeSha256, cpuProfile: rootfs.cpuProfile, worker: start.worker, arguments: start.args, environment: encodeEnvironment(start.env), cwd: start.cwd, rootfs: metadata, port, ...(terminal === undefined ? {} : { terminal }) }, { transfer: [metadata.buffer, port] }), terminal !== undefined);
    this.#mountedRootTree = rootfs.rootTreeSha256;
    return handle;
  }

  async spawnModule(rootfs: PreparedUserspaceRootfs, start: ModuleProcessStart): Promise<ProcessHandle & { readonly pid: number }> {
    const metadata = rootfs.metadata.slice();
    const handle = await this.#spawn(start.signal, port => this.#client.request("spawn-module", { rootTreeSha256: rootfs.rootTreeSha256, workspaceBaseSha256: rootfs.workspaceBaseSha256 ?? rootfs.rootTreeSha256, cpuProfile: rootfs.cpuProfile, descriptor: start.descriptor, files: start.files, arguments: start.args, environment: encodeEnvironment(start.env), cwd: start.cwd, rootfs: metadata, port }, { transfer: [metadata.buffer, port] }), false);
    this.#mountedRootTree = rootfs.rootTreeSha256;
    return handle;
  }

  #rootMetadataForRequest(rootfs: PreparedUserspaceRootfs): Uint8Array<ArrayBuffer> {
    // Once the worker has mounted this exact root tree, `ensureManagedRuntime` returns the active
    // runtime without re-parsing rootfs metadata, avoiding a multi-megabyte copy on every spawn.
    return this.#mountedRootTree === rootfs.rootTreeSha256
      ? new Uint8Array(new ArrayBuffer(0))
      : rootfs.metadata.slice();
  }

  async attachModuleFrame(port: MessagePort): Promise<void> {
    if (this.#disposed) throw new VMError("PROTOCOL_ERROR", "Userspace backend is disposed");
    await this.#client.request("attach-module-frame", { port }, { transfer: [port] });
  }

  async detachModuleFrame(): Promise<void> {
    if (this.#disposed) throw new VMError("PROTOCOL_ERROR", "Userspace backend is disposed");
    await this.#client.request("detach-module-frame", undefined);
  }

  /** ADR 0028: the keys of `pins` the VM's verified-copy store lacks. */
  async moduleFiles(pins: readonly ModulePin[], signal?: AbortSignal): Promise<readonly CopyKey[]> {
    if (this.#disposed) throw new VMError("PROTOCOL_ERROR", "Userspace backend is disposed");
    return (await this.#client.request("module-files", { pins: pins.map(pin => ({ sha256: pin.sha256, bytes: pin.bytes })) }, { signal })).missing;
  }

  async #spawn(
    signal: AbortSignal | undefined,
    request: (port: MessagePort) => Promise<NativeSpawnResult>,
    terminal: boolean,
    initialStdout?: Uint8Array,
  ): Promise<ProcessHandle & { readonly pid: number }> {
    if (this.#disposed) throw new VMError("PROTOCOL_ERROR", "Userspace backend is disposed");
    if (creationCancelled(signal)) throw new VMError("ABORTED", "process creation cancelled");
    const channel = new MessageChannel();
    let spawned: NativeSpawnResult;
    try {
      spawned = await request(channel.port2);
    } catch (error) {
      channel.port1.close();
      throw error;
    }
    const process = new GuestProcessTransport(channel.port1, spawned.pid, spawned.sessionId, {
      snapshotKey:`process:${String(spawned.identityKey)}`,
      ...(initialStdout === undefined ? {} : { initialStdout }),
      lifetime: AbortSignal.any([this.#client.lifetime, this.#control.lifetime]),
      write: (data) => {
        const copy = data.slice();
        return this.#client.request("stdin", { pid: spawned.pid, sessionId: spawned.sessionId, data: copy }, { transfer: [copy.buffer] });
      },
      closeStdin: () => this.#client.request("close-stdin", { pid: spawned.pid, sessionId: spawned.sessionId }),
      resizeTerminal: terminal => this.#client.request("resize-terminal", { pid: spawned.pid, sessionId: spawned.sessionId, terminal }),
      signal: (requested) => this.#client.request("signal", { pid: spawned.pid, sessionId: spawned.sessionId, signal: requested }),
      signalNamed: (requested, scope) => this.#client.request("signal-named", { pid: spawned.pid, sessionId: spawned.sessionId, signal: requested, scope }),
      resize: size => this.#client.request("terminal-resize", { pid: spawned.pid, sessionId: spawned.sessionId, terminal: size }),
      interrupt: () => this.#client.request("terminal-interrupt", { pid: spawned.pid, sessionId: spawned.sessionId }),
    }, terminal);
    // Admission must return its PID before cancellation can retire the process.
    if (creationCancelled(signal)) {
      await Promise.all([process.stdout.cancel(), process.stderr.cancel()]);
      await process.sendSignal("SIGKILL", "process-group");
      await process.exit;
      throw new VMError("ABORTED", "process creation cancelled");
    }
    return process;
  }

  /**
   * ADR 0027: one request to the Userspace worker's module-command owner. Its cancellation is settled: the owner answers
   * a cancelled request too, because an enable may have registered before the cancellation reached it, and only its
   * answer lets the page turn that registration off again.
   */
  async moduleCommands(request: ModuleCommandsRequest, signal?: AbortSignal): Promise<ModuleCommandsResult> {
    if (this.#disposed) throw new VMError("PROTOCOL_ERROR", "Userspace backend is disposed");
    return this.#client.request("module-commands", request, { signal, cancellation: "settled" });
  }

  readJSProcessTrace(capacity?: number): Promise<Uint8Array> {
    if (this.#disposed) throw new VMError("PROTOCOL_ERROR", "Userspace backend is disposed");
    return this.#client.request("js-trace", capacity === undefined ? {} : { capacity });
  }

  /** ADR 0026: calls `listener` with each late fast-path failure until `signal` aborts or the
   * runtime ends. The request carries no signal, so the runtime always answers and never keeps
   * an orphaned subscription; a malformed notice or a throwing listener ends the watch with
   * that error. */
  async watchAccelerationNotices(listener: (notice: AccelerationNotice) => void, signal: AbortSignal): Promise<void> {
    if (this.#disposed) throw new VMError("PROTOCOL_ERROR", "Userspace backend is disposed");
    const port = await this.#client.request("acceleration-notices", undefined);
    const ended = AbortSignal.any([signal, this.#client.lifetime]);
    const { promise, resolve, reject } = Promise.withResolvers<undefined>();
    const finish = (error?: unknown): void => {
      ended.removeEventListener("abort", stop);
      port.onmessage = null;
      port.postMessage({ version: PROTOCOL_VERSION, type: "close" });
      port.close();
      if (error === undefined) resolve(undefined); else reject(error);
    };
    const stop = (): void => { finish(); };
    port.onmessage = event => {
      try { listener(decodeAccelerationNoticeMessage(event.data)); } catch (error) { finish(error); }
    };
    if (ended.aborted) finish(); else ended.addEventListener("abort", stop, { once: true });
    await promise;
  }

  async readSyscallTrace(pid: number): Promise<UserspaceSyscallTraceSnapshot> {
    if (this.#disposed) throw new VMError("PROTOCOL_ERROR", "Userspace backend is disposed");
    return this.#client.request("read-syscall-trace", { pid });
  }

  async readExecutionProfile(pid: number): Promise<UserspaceExecutionProfile> {
    if (this.#disposed) throw new VMError("PROTOCOL_ERROR", "Userspace backend is disposed");
    return this.#client.request("read-execution-profile", { pid });
  }

  /** The runtime's listeners; `ports` is null while the generation `known` stands. */
  async listeningPorts(known: bigint | null, signal?: AbortSignal): Promise<ListeningPortsRead> {
    if (this.#disposed) throw new VMError("PROTOCOL_ERROR", "Userspace backend is disposed");
    return this.#client.request("listening-ports", { known }, signal === undefined ? undefined : { signal });
  }

  /** Private native-file transport; wire records never leave the SDK. */
  async files(request: Uint8Array<ArrayBuffer>, mount?: FileMount, signal?: AbortSignal): Promise<Uint8Array> {
    if (this.#disposed) throw new VMError("PROTOCOL_ERROR", "Userspace backend is disposed");
    return this.#client.request("files", { request, ...(mount === undefined ? {} : { mount }) }, { signal, transfer: [request.buffer] });
  }

  async fileChanges(cursor: bigint, signal?: AbortSignal): Promise<Uint8Array> {
    if (this.#disposed) throw new VMError("PROTOCOL_ERROR", "Userspace backend is disposed");
    return this.#client.request("file-changes", { cursor }, { signal });
  }

  async revokeNetwork(): Promise<void> {
    if (!this.#disposed) await this.#client.request("network-revoke", undefined);
  }

  dispose(): Promise<void> {
    this.#disposePromise ??= this.#dispose();
    return this.#disposePromise;
  }

  terminate(): void {
    this.#client.terminate();
    this.#control.terminate();
  }

  async #dispose(): Promise<void> {
    this.#disposed = true;
    try { await rejectingTimeout(this.#retire()); }
    finally { this.terminate(); }
  }

  async #retire(): Promise<void> {
    try {
      await this.#client.request("dispose", undefined);
    } finally {
      this.#client.terminate();
      try {
        await this.#control.request("dispose", undefined);
      } finally {
        this.#control.terminate();
      }
    }
  }
}

function creationCancelled(signal: AbortSignal | undefined): boolean { return signal?.aborted === true; }

function encodeEnvironment(environment: Readonly<Record<string, string>>): string[] {
  return Object.entries(environment).map(([key, value]) => `${key}=${value}`);
}
