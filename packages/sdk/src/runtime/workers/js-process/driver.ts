import { decodeTransformCacheEntries, type TransformCacheBatch, type TransformCacheEntry } from "../assistance/transform-cache.js";
import type { TransformStore } from "../transform-store.js";
import { exactKeys, integer, record } from "../../decode.js";
import { decodeSerializedError, deserializeError, VMError } from "../../errors.js";
import { decodeCommandNotice, encodeCommandExit, encodeCommandIo, encodeCommandNoticeRequest, encodeCommandSignalExit, type ModuleCommandProgram, type UserspaceCommandHostRequest } from "../../userspace-command-abi.js";
import {
  decodeJSCompletion,
  decodeJSSubmitImmediate,
  encodeJSRequest,
  JS_SUBMIT_FLAG_HAS_MORE_RECONCILE,
  JS_SUBMIT_FLAG_NEEDS_WAKE,
  JS_SUBMIT_FLAG_TASK_ACTIVE,
  type JSCompletion,
} from "../../js-process/native-abi.js";
import {
  JS_CHILD_SERVICES_VERSION,
  JS_COMPOUND_READ_DIR_STAT,
  JS_COMPOUND_READ_FILE,
  JS_DETACHED_SPAWN,
  JS_DETACHED_SPAWN_VERSION,
  JS_FILE_BATCH,
  JS_FILE_MAX_OPERATION,
  JS_FILE_SERVICES_VERSION,
  JS_LEGACY_MAX_OPERATION,
  JS_MAILBOX_BYTES,
  JS_MAX_OPERATION,
  JS_PROCESS_PROTOCOL_VERSION,
  JS_SLEEP_UNTIL,
  JS_SOCKET_RECV_DRAIN,
  jsMailboxAttention,
  postOwnedPayload,
  protocol,
  Writer,
} from "../../js-process/codec.js";
import { JS_TIMER_SERVICES_VERSION } from "../../js-process/timer-clock.js";
import { createAttentionCounter, type AttentionCounter, type AttentionWatch } from "../../host-attention.js";
import { AttentionNotices, browserAttentionNoticesWorker, type AttentionNoticesWorker } from "../attention-notices.js";
import { callUserspaceU32 as call } from "../userspace-exports.js";
import { callUserspaceRecord } from "../userspace-record.js";
import { localWorkerProcess, isolatedWorkerProcess, type WorkerProcess } from "./worker-process.js";
import { writeWorkerMailbox } from "../../js-process/worker-mailbox.js";
import { THREAD_WAIT_OPERATION, threadAllowance } from "../../js-process/operation-budget.js";
import { decodeLateFailure, decodeLateFailureNotice, decodeTrialFailure, encodeLateFailureReport, encodeTrialDeadline, encodeTrialReport, encodeTrialSuspend, lateFailureOf, lateFailureSentence, type LateFailure, type LateFailureNotice, type TrialFailure } from "../../js-process/late-failure.js";
import type { RunnerCommandLaunch, RunnerHostLaunch, RunnerLaunch, RunnerVerifiedFile } from "../../js-process/launch.js";
import { MODULE_BROKER_VERSION } from "../../protocol/module-frame.js";
import { isolationUnavailable } from "../../protocol/module-isolation.js";
import { copyKey, type CopyKey } from "../../protocol/userspace-module-files.js";
import { parseLaunchArgument } from "../../../wasm/runner/descriptor.js";
import { moduleReach, moduleReachCode } from "../../../wasm/reach.js";
import { tlsPin } from "../../../wasm/net/tls-file.js";
import { isTrappableSignal } from "../../js-process/signals.js";
import { TaskSignals } from "./task-signals.js";
import type { ModuleLease } from "./module-leases.js";

/** Host time a launch waits for a trial load before it runs in Linux, and the trial's own limit
 * (ADR 0026). The trial continues past the first, so its verdict serves the next launch. */
export const TRIAL_DEADLINES = { first: 20_000, hard: 300_000 } as const;

interface Runtime { readonly instance: WebAssembly.Instance; readonly memory: WebAssembly.Memory }
interface Ports {
  readonly runtime: Runtime; readonly interceptor?: string; readonly nativeExecution?: MessagePort;
  /** ADR 0028: the VM's module frame broker, once the page has opened the frame; every module process runs behind it. */
  readonly moduleFrame?: () => MessagePort | undefined;
  /** Watches a process's request count, so the execution worker's guest slices end to receive its requests. */
  readonly attention?: { watch(counter: AttentionCounter): AttentionWatch };
  /** Starts the worker that counts a native process's notices (default: the browser's). */
  readonly startNotices?: () => AttentionNoticesWorker;
  /** Persists the record Rust returned for a late failure and announces it (ADR 0026). */
  readonly knowledge?: { remember(notice: LateFailureNotice, failure: LateFailure): void };
  /** ADR 0027: the VM's registration owner, which resolves a module command to the copies its registration verified. */
  readonly commands?: { launch(program: ModuleCommandProgram): RunnerCommandLaunch | undefined };
  /** The workspace's lowered ES modules of fast-path programs (transform-store.ts); without it every start lowers them. */
  readonly transforms?: Pick<TransformStore, "load" | "keep"> & Partial<Pick<TransformStore, "peek">>;
  active(): boolean; wake(outputPid?: number): void;
}
/** How the execution worker learns that one process posted Linux requests it has not received yet. */
interface TaskAttention { delivered(): void; close(): void; readonly noticePort: MessagePort | null }
const NO_ATTENTION: TaskAttention = { delivered: () => {}, close: () => {}, noticePort: null };
/** Where a process's worker runs: a same-origin worker of the page, the native execution origin, or the module frame. */
type Isolation = "local" | "native" | "module";
interface Running {
  readonly request: UserspaceCommandHostRequest; readonly worker: WorkerProcess; readonly port: MessagePort; readonly syncPort: MessagePort | undefined; readonly isolation: Isolation;
  readonly header: Int32Array; readonly body: Uint8Array;
  readonly maxOperation: number;
  readonly detachedSpawnVersion: typeof JS_DETACHED_SPAWN_VERSION | undefined;
  readonly timerServicesVersion: typeof JS_TIMER_SERVICES_VERSION | undefined;
  /** JS process protocol 5: the signal buffer of a local process (engine ADR 0027); a broker owns an isolated one's. */
  readonly signals: TaskSignals | undefined;
  readonly pending: Map<number, boolean>;
  /** True while a proxy native signal notice was sent on `syncPort` in this reconcile turn, so async replies stay ordered after it. */
  signalFenced: boolean;
  /** The thread waits the process sent in its life, as its transport counts them: each lets three more requests be
   * pending (`threadAllowance`), and the limit never comes down while the process lives. */
  threadWaits: number;
  sequence: number; closing: boolean; stop(): void;
  /** Ends the process with status 125 and a diagnostic line, as a failed worker does. */
  fail(error: unknown): void;
}
/** Notices one reconcile takes at most; the rest stay pending work for the next. */
const NOTICES_PER_RECONCILE = 64;
const NEXT_SIGNAL_NOTICE = encodeCommandNoticeRequest();
const EMPTY_REPLY_PAYLOAD = new Uint8Array(0);

/** A module launch as it crosses into the frame: the copies without compiled modules, which never cross the frame
 * boundary, and each artifact's copy key, so the broker compiles each core module once per VM (ADR 0028). */
function crossing(launch: RunnerLaunch): { readonly launch: RunnerLaunch; readonly keys: Readonly<Record<string, CopyKey>>; readonly tls: CopyKey | null; readonly reach: number } {
  const parsed = parseLaunchArgument(launch.descriptor), pins = parsed.artifacts, keys: Record<string, CopyKey> = {}, artifacts: Record<string, RunnerVerifiedFile> = {};
  for (const [name, file] of Object.entries(launch.artifacts)) {
    const pin = pins[name];
    if (pin === undefined) protocol("A module copy is not pinned by its launch description");
    keys[name] = copyKey(pin); artifacts[name] = { blob: file.blob, module: null };
  }
  // The broker checks the reach first (ADR 0029, defence in depth) and compiles the TLS module once per frame by its key.
  const reach = moduleReach(parsed.manifest.requires.host);
  return { launch: { ...launch, artifacts, tls: launch.tls === null ? null : { blob: launch.tls.blob, module: null } }, keys, tls: launch.tls === null ? null : copyKey(tlsPin()), reach: moduleReachCode(reach) };
}

function probe(request: UserspaceCommandHostRequest): boolean {
  return request.program.kind === "native-node" && request.program.source.kind === "probe";
}

function esbuildWorker(): string {
  const url = new URL("../../../../assets/compilers/esbuild.worker.js", import.meta.url);
  url.searchParams.set("module", new URL("../../../../assets/compilers/esbuild.wasm", import.meta.url).href);
  return url.href;
}

/** Worker lifetime and transport only. Rust owns process identity and Linux services. */
export class JsProcessWorkers {
  readonly #running = new Map<bigint, Running>();
  /** Registered workers by token, with the module runner's launch when `spawnModule` registered one. */
  readonly #launches = new Map<number, { readonly url: string | undefined; readonly launch: RunnerHostLaunch | undefined; readonly lease: ModuleLease | undefined }>();
  #notices: AttentionNotices | undefined;
  #token = 0;
  #guestActive = false;
  constructor(readonly ports: Ports) {}
  /** Updates whether the Userspace worker is actively stepping guest ELF slices; when idle, native
   * processes skip redundant cross-origin `attentionPort.postMessage(null)` wakeups (SL-13). */
  setGuestActive(active: boolean): void {
    if (this.#guestActive === active) return;
    this.#guestActive = active;
    for (const task of this.#running.values()) {
      if (task.isolation === "native" && !task.closing && task.syncPort !== undefined) {
        task.syncPort.postMessage({ version: JS_PROCESS_PROTOCOL_VERSION, type: "attention", active });
      }
    }
  }
  register(worker: string): number {
    const url = new URL(worker);
    if (url.origin !== self.location.origin || !["http:", "https:"].includes(url.protocol)) throw new VMError("FEATURE_NOT_AVAILABLE", "JS processes require same-origin workers and cross-origin isolation");
    return this.#registered(url.href, undefined, undefined);
  }
  /** `spawnModule`'s start (ADR 0028): the SDK's module runner, in the module frame, with the copies the VM's store
   * verified, and the workspace lease of an exclusive service, which ends with the process. */
  registerModule(launch: RunnerHostLaunch, lease?: ModuleLease): number { return this.#registered(undefined, launch, lease); }
  #registered(url: string | undefined, launch: RunnerHostLaunch | undefined, lease: ModuleLease | undefined): number {
    try {
      if (!self.crossOriginIsolated) throw new VMError("FEATURE_NOT_AVAILABLE", "JS processes require same-origin workers and cross-origin isolation");
      const token = integer(++this.#token, "worker launch token", 1, 0xffff_ffff); this.#launches.set(token, { url, launch, lease }); return token;
    } catch (error) { lease?.release(); throw error; }
  }
  retireLaunch(token: number): void { this.#launches.get(token)?.lease?.release(); this.#launches.delete(token); }
  #native(name: string, bytes?: Uint8Array): Uint8Array<ArrayBuffer> { return callUserspaceRecord(this.ports.runtime, name, bytes); }
  #active(request: UserspaceCommandHostRequest): boolean { return this.ports.active() && callUserspaceRecord(this.ports.runtime, "oxidevm_userspace_command", encodeCommandIo(request, 0))[0] === 1; }
  /** A save or suspend begins: Rust cancels trial loads and answers whether any still runs. The
   * runtime runs until their processes have exited, so the checkpoint holds none. */
  async suspendTrials(signal?: AbortSignal): Promise<void> {
    for (let turn = 0; callUserspaceRecord(this.ports.runtime, "oxidevm_userspace_command", encodeTrialSuspend(true))[0] !== 0; turn++) {
      if (turn === 200 || signal?.aborted === true) throw new VMError("FEATURE_NOT_AVAILABLE", "A trial load did not stop for the save", { reason: "trial-active" });
      this.ports.wake(); await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
  /** The save or suspend ended; trial loads may start again. */
  resumeTrials(): void { callUserspaceRecord(this.ports.runtime, "oxidevm_userspace_command", encodeTrialSuspend(false)); }
  assertIdle(): void {
    if (callUserspaceRecord(this.ports.runtime, "oxidevm_userspace_command", encodeCommandIo({ generation: 0n, id: 0n }, 4))[0] !== 0) throw new VMError("FEATURE_NOT_AVAILABLE", "Snapshots and suspend cannot capture a live JS process", { reason: "js-process-active" });
  }
  retireInactive(): void {
    for (const task of this.#running.values()) if (!this.#active(task.request)) task.stop();
  }
  reconcile(): void {
    this.retireInactive();
    // Notices before completions: a request a caught signal interrupted reaches a worker whose signal buffer says why.
    this.#signalNotices();
    try {
      for (let count = 0; count < 40 && this.ports.active(); count++) {
        const bytes = callUserspaceRecord(this.ports.runtime, "oxidevm_userspace_js_next"); if (bytes.byteLength === 0) break;
        const reply = decodeJSCompletion(bytes), task = this.#running.get(reply.id);
        if (task === undefined || task.request.generation !== reply.generation) continue;
        if (task.request.pid !== reply.pid) protocol("JS completion process mismatch");
        this.#reply(task, reply);
      }
    } finally {
      for (const task of this.#running.values()) task.signalFenced = false;
    }
    this.retireInactive();
  }
  /** ADR 0028: the VM's module frame is gone. Its module processes end with status 125; others run on. */
  moduleFrameLost(): void {
    for (const task of [...this.#running.values()]) if (task.isolation === "module") task.fail(isolationUnavailable("module-frame-lost", "The module frame is gone"));
  }
  dispose(): void { for (const task of this.#running.values()) task.stop(); for (const entry of this.#launches.values()) entry.lease?.release(); this.#launches.clear(); this.#notices?.dispose(); this.#notices = undefined; }
  /** Command operation 6 (ADR 0027): each signal Rust caught for a worker sets its words, and the worker gets one nudge. */
  #signalNotices(): void {
    for (const task of this.#running.values()) task.signals?.offerInterrupts();
    let nudged: Set<Running> | undefined;
    for (let count = 0; count < NOTICES_PER_RECONCILE && this.ports.active(); count++) {
      const notice = decodeCommandNotice(this.#native("oxidevm_userspace_command", NEXT_SIGNAL_NOTICE));
      if (notice === null) break;
      const task = this.#running.get(notice.id);
      if (task === undefined || task.request.generation !== notice.generation || task.closing) continue;
      if (task.request.pid !== notice.pid) protocol("Signal notice process mismatch");
      // A module process or proxy-backed native Node process owns its signal buffer in its broker:
      // the notice travels on the service port, ahead of any completion.
      const details = { code: notice.code, sender: notice.sender, uid: notice.uid, value: notice.value };
      const brokerSignals = task.isolation === "module"
        || (task.request.program.kind === "native-node" && task.request.program.hostMode.kind === "proxy");
      if (brokerSignals) {
        const target = task.isolation === "native" ? task.syncPort : task.port;
        if (target === undefined) protocol("Native signal channel is absent");
        if (task.isolation === "native") task.signalFenced = true;
        target.postMessage({ version: JS_PROCESS_PROTOCOL_VERSION, type: "signal-notice", signal: notice.signal, interrupt: notice.interrupt, ...details });
        continue;
      }
      if (task.signals === undefined) protocol("A native JS process has no host signal dispositions");
      task.signals.deliver({ signal: notice.signal, interrupt: notice.interrupt, details });
      (nudged ??= new Set()).add(task);
    }
    if (nudged !== undefined) {
      for (const task of nudged) task.port.postMessage({ version: JS_PROCESS_PROTOCOL_VERSION, type: "signal" });
    }
  }
  /** The worker ends its process killed by a signal (command operation 7); Rust reports the exit, so none follows. */
  #signaled(task: Running, value: Readonly<Record<string, unknown>>): void {
    exactKeys(value, ["version", "type", "signal"]);
    const signal = value["signal"];
    const bridgeNative = task.request.program.kind === "native-node" && task.request.program.hostMode.kind === "bridge";
    if (value["version"] !== JS_PROCESS_PROTOCOL_VERSION || !isTrappableSignal(signal) || bridgeNative) protocol("Malformed JS process signal exit");
    task.closing = true;
    if (this.#native("oxidevm_userspace_command", encodeCommandSignalExit(task.request, signal)).byteLength !== 0) protocol("Invalid JS process signal exit result");
    this.reconcile(); this.ports.wake();
  }
  /** A same-origin worker counts its posted requests in the shared mailbox. A broker on another origin (the native
   * execution origin, or the module frame) sends one notice per request to the notices worker, which counts them here. */
  #attention(isolation: Isolation, mailbox: SharedArrayBuffer): TaskAttention {
    const watcher = this.ports.attention;
    if (watcher === undefined) return NO_ATTENTION;
    if (isolation === "local") {
      const watch = watcher.watch(jsMailboxAttention(mailbox));
      return { delivered: () => { watch.delivered(); }, close: () => { watch.close(); }, noticePort: null };
    }
    const counter = createAttentionCounter();
    const notices = counter === null ? undefined : (this.#notices ??= new AttentionNotices(this.ports.startNotices ?? browserAttentionNoticesWorker)).open(counter);
    if (counter === null || notices === undefined) return NO_ATTENTION;
    const watch = watcher.watch(counter);
    return { delivered: () => { watch.delivered(); }, close: () => { watch.close(); notices.release(); }, noticePort: notices.port };
  }
  #exit(request: UserspaceCommandHostRequest, code: number): void {
    if (!this.#active(request)) return;
    const bytes = encodeCommandExit(request, code), { runtime } = this.ports;
    if (call(runtime.instance, "oxidevm_userspace_staging_resize", bytes.byteLength) !== 0) protocol("JS exit staging failed");
    new Uint8Array(runtime.memory.buffer, call(runtime.instance, "oxidevm_userspace_staging_ptr"), bytes.byteLength).set(bytes);
    if (call(runtime.instance, "oxidevm_userspace_host_complete", bytes.byteLength) !== 0) protocol("JS exit completion failed");
    this.ports.wake();
  }
  /** Rust records a late failure of a live launch; the next run of the program uses Linux. A
   * trial load's failure becomes its add-on's verdict instead, with no notice. */
  #remember(request: UserspaceCommandHostRequest, failure: LateFailure): boolean {
    if (!this.#active(request)) return false;
    if (probe(request)) { this.#reportTrial(request, failure); return true; }
    let notice: LateFailureNotice;
    try { notice = decodeLateFailureNotice(callUserspaceRecord(this.ports.runtime, "oxidevm_userspace_command", encodeLateFailureReport(request, failure))); }
    catch { return false; }
    this.ports.knowledge?.remember(notice, failure);
    return true;
  }
  #reportTrial(request: UserspaceCommandHostRequest, failure: TrialFailure): void {
    if (!this.#active(request)) return;
    try { callUserspaceRecord(this.ports.runtime, "oxidevm_userspace_command", encodeTrialReport(request, failure)); } catch { /* The exit status still fails the trial. */ }
  }
  /** Rust measures no host time; the SDK tells it when a trial's deadlines pass. */
  #deadline(request: UserspaceCommandHostRequest, expired: boolean): void {
    if (!this.#active(request)) return;
    try { callUserspaceRecord(this.ports.runtime, "oxidevm_userspace_command", encodeTrialDeadline(request, expired)); } catch { return; }
    this.ports.wake();
  }
  #diagnostic(request: UserspaceCommandHostRequest, sequence: number, error: unknown): void {
    if (!this.#active(request)) return;
    const failure = lateFailureOf(error);
    const message = error instanceof Error ? error.message.slice(0, 1024) : "unknown worker failure";
    const line = failure !== undefined && this.#remember(request, failure) ? lateFailureSentence(failure) : `JS process failed: ${message}`;
    const payload = new Writer().u64(2).blob(new TextEncoder().encode(`${line}\n`)).finish();
    // This independent write uses the same Rust service. Its result is retired with the exit.
    // Never retry a failed or ambiguous application operation.
    try { callUserspaceRecord(this.ports.runtime, "oxidevm_userspace_js_submit", encodeJSRequest(request, sequence, 1, payload)); } catch { /* Failure reporting cannot prevent retirement. */ }
  }
  #reply(task: Running, reply: JSCompletion): void {
    const sync = task.pending.get(reply.sequence); if (sync === undefined) protocol("Unexpected JS completion sequence"); task.pending.delete(reply.sequence);
    if (task.isolation === "native") {
      const payload = reply.payload.byteLength === 0 ? EMPTY_REPLY_PAYLOAD : reply.payload;
      const send = (target: MessagePort, type: "reply" | "relayed-reply"): void => {
        const message = { version: JS_PROCESS_PROTOCOL_VERSION, type, sequence: reply.sequence,
          errno: reply.errno, value: reply.value, payload };
        if (payload.byteLength === 0) target.postMessage(message);
        else postOwnedPayload(target, message, payload);
      };
      if (sync) {
        if (task.syncPort === undefined) protocol("Native sync reply port is absent");
        send(task.syncPort, "reply");
      } else if (task.signalFenced || reply.errno === 4) {
        if (task.syncPort === undefined) protocol("Native sync reply port is absent");
        send(task.syncPort, "relayed-reply");
      } else {
        send(task.port, "reply");
      }
      return;
    }
    if (sync) {
      writeWorkerMailbox(task.header, task.body, reply.sequence, reply.errno, reply.value, reply.payload);
    } else {
      // The completion decoder reads a private copy of the engine's staging record.
      const message = { version: JS_PROCESS_PROTOCOL_VERSION, type: "reply", sequence: reply.sequence,
        errno: reply.errno, value: reply.value, payload: reply.payload };
      postOwnedPayload(task.port, message, reply.payload);
    }
  }
  #message(task: Running, input: unknown): void {
    const value = record(input, "JS Linux request");
    if (value["type"] === "signaled") { if (this.#active(task.request)) this.#signaled(task, value); }
    else this.#request(task, value);
  }
  #request(task: Running, value: Readonly<Record<string, unknown>>): void {
    exactKeys(value, ["version", "type", "sequence", "sync", "operation", "payload"]);
    if (value["version"] !== JS_PROCESS_PROTOCOL_VERSION || value["type"] !== "request" || typeof value["sync"] !== "boolean" || !(value["payload"] instanceof Uint8Array) || value["payload"].byteLength > 16 * 1024 ** 2 + 128) protocol("Malformed JS Linux request");
    if (task.isolation === "module" && value["sync"]) protocol("Module shared memory must remain in the module frame");
    if (task.isolation === "native" && value["sync"] && task.syncPort === undefined) protocol("Native sync reply port is absent");
    const sequence = integer(value["sequence"], "JS request sequence", 1, 0x7fff_ffff);
    const operation = integer(value["operation"], "JS operation", 0, JS_MAX_OPERATION);
    const isCompoundFile = operation >= JS_COMPOUND_READ_FILE && operation <= JS_COMPOUND_READ_DIR_STAT;
    if (operation > task.maxOperation && operation !== JS_FILE_BATCH && !isCompoundFile
      && operation !== JS_SOCKET_RECV_DRAIN
      && !(operation === JS_DETACHED_SPAWN && task.detachedSpawnVersion !== undefined)
      && !(operation === JS_SLEEP_UNTIL && task.timerServicesVersion !== undefined)) protocol("Unadvertised JS operation");
    if (sequence !== task.sequence + 1 || task.closing || task.pending.size >= 38 + threadAllowance(task.threadWaits + (operation === THREAD_WAIT_OPERATION ? 1 : 0))) protocol("Invalid JS operation sequence or lifecycle");
    task.sequence = sequence; task.pending.set(sequence, value["sync"]);
    if (operation === THREAD_WAIT_OPERATION) task.threadWaits++;
    const payload = value["payload"];
    const immediate = decodeJSSubmitImmediate(
      callUserspaceRecord(
        this.ports.runtime,
        "oxidevm_userspace_js_submit_immediate",
        encodeJSRequest(task.request, sequence, operation, payload),
      ),
    );
    const taskActive = (immediate.flags & JS_SUBMIT_FLAG_TASK_ACTIVE) !== 0;
    if (immediate.inlineCompletion !== undefined) {
      const reply = immediate.inlineCompletion;
      if (reply.generation !== task.request.generation || reply.id !== task.request.id || reply.pid !== task.request.pid) {
        protocol("JS completion process mismatch");
      }
      if (reply.sequence !== sequence) protocol("Inline JS completion sequence mismatch");
      this.#reply(task, reply);
    } else if (immediate.submitErrno !== 0 && taskActive) {
      this.#reply(task, { ...task.request, sequence, errno: immediate.submitErrno, value: 0n, payload: new Uint8Array() });
    }
    if ((immediate.flags & JS_SUBMIT_FLAG_HAS_MORE_RECONCILE) !== 0) {
      this.reconcile();
    } else if (!taskActive) {
      task.stop();
    }
    if (immediate.submitErrno === 0 && operation === 1 && task.isolation === "module" && task.request.program.kind === "worker" && payload.byteLength >= 12) {
      const fd = new DataView(payload.buffer, payload.byteOffset, 8).getBigUint64(0, true);
      if (fd === 1n || fd === 2n) { this.ports.wake(task.request.pid); return; }
    }
    if ((immediate.flags & JS_SUBMIT_FLAG_NEEDS_WAKE) !== 0) {
      this.ports.wake();
    }
  }
  /** ADR 0027: the copies of the command's registration. One turned off since Rust admitted the exec has nothing left to run. */
  #commandLaunch(program: ModuleCommandProgram): RunnerCommandLaunch {
    const launch = this.ports.commands?.launch(program);
    if (launch === undefined) throw new VMError("FEATURE_NOT_AVAILABLE", `${program.name} is no longer turned on in this VM`);
    return launch;
  }
  run(request: UserspaceCommandHostRequest, signal: AbortSignal): Promise<void> {
    if (!this.ports.active() || signal.aborted) return Promise.resolve();
    const { program } = request, registered = program.kind === "worker" ? this.#launches.get(Number(program.token)) : undefined;
    // An exclusive service's workspace lease (ADR 0028) ends with its process, however it ends.
    const lease = registered?.lease;
    let worker: WorkerProcess, mailbox: SharedArrayBuffer, attention: TaskAttention = NO_ATTENTION, launch: RunnerLaunch | undefined, signals: TaskSignals | undefined, isolation: Isolation;
    let detachedSpawnVersion: typeof JS_DETACHED_SPAWN_VERSION | undefined;
    let timerServicesVersion: typeof JS_TIMER_SERVICES_VERSION | undefined;
    let fileServicesVersion: typeof JS_FILE_SERVICES_VERSION | undefined;
    let childServicesVersion: typeof JS_CHILD_SERVICES_VERSION | undefined;
    try {
      if (program.kind === "worker") this.#launches.delete(Number(program.token));
      launch = program.kind === "module-command" ? this.#commandLaunch(program) : registered?.launch;
      isolation = program.kind === "native-node" ? "native" : launch === undefined ? "local" : "module";
      mailbox = new SharedArrayBuffer(isolation === "local" ? JS_MAILBOX_BYTES : 16);
      signals = isolation === "local" ? new TaskSignals() : undefined;
      if (isolation === "native") {
        if (this.ports.nativeExecution === undefined) throw new VMError("FEATURE_NOT_AVAILABLE", "Native execution origin is unavailable");
        const { instance } = this.ports.runtime;
        const getter = "oxidevm_userspace_js_detached_spawn_version";
        if (typeof instance.exports[getter] === "function" && call(instance, getter) === JS_DETACHED_SPAWN_VERSION) {
          detachedSpawnVersion = JS_DETACHED_SPAWN_VERSION;
        }
        const timerGetter = "oxidevm_userspace_js_timer_services_version";
        if (typeof instance.exports[timerGetter] === "function" && call(instance, timerGetter) === JS_TIMER_SERVICES_VERSION) {
          timerServicesVersion = JS_TIMER_SERVICES_VERSION;
        }
        attention = this.#attention(isolation, mailbox);
        worker = isolatedWorkerProcess(this.ports.nativeExecution, request.pid, attention.noticePort);
      } else if (isolation === "module") {
        // ADR 0028: a module runs only in the VM's module frame; there is no page-origin fallback.
        const frame = this.ports.moduleFrame?.();
        if (frame === undefined) throw isolationUnavailable("module-frame-lost", "The module frame is gone");
        const { instance } = this.ports.runtime;
        const getter = "oxidevm_userspace_js_file_services_version";
        if (typeof instance.exports[getter] === "function" && call(instance, getter) === JS_FILE_SERVICES_VERSION) {
          fileServicesVersion = JS_FILE_SERVICES_VERSION;
        }
        const childGetter = "oxidevm_userspace_js_child_services_version";
        if (typeof instance.exports[childGetter] === "function" && call(instance, childGetter) === JS_CHILD_SERVICES_VERSION) {
          childServicesVersion = JS_CHILD_SERVICES_VERSION;
        }
        attention = this.#attention(isolation, mailbox);
        worker = isolatedWorkerProcess(frame, request.pid, attention.noticePort, MODULE_BROKER_VERSION);
      } else {
        const url = program.kind === "typescript" ? this.ports.interceptor : program.kind === "esbuild" ? esbuildWorker() : registered?.url;
        if (url === undefined) throw new VMError("FEATURE_NOT_AVAILABLE", "JS worker launch is unavailable");
        worker = localWorkerProcess(url, request.pid);
        attention = this.#attention(isolation, mailbox);
      }
    } catch (error) { lease?.release(); attention.close(); this.#diagnostic(request, 1, error); this.#exit(request, 125); return Promise.resolve(); }
    return new Promise<void>((resolve, reject) => {
      const channel = new MessageChannel();
      const syncChannel = isolation === "native" ? new MessageChannel() : undefined;
      let finished = false, portsTransferred = false;
      const deadlines = probe(request) ? [setTimeout(() => { this.#deadline(request, false); }, TRIAL_DEADLINES.first), setTimeout(() => { this.#deadline(request, true); }, TRIAL_DEADLINES.hard)] : [];
      const stop = () => {
        if (finished) return; finished = true; lease?.release(); for (const timer of deadlines) clearTimeout(timer); attention.close(); worker.stop();
        // Wake a synchronous mailbox wait after requesting worker termination.
        Atomics.notify(task.header, 0);
        channel.port1.close(); syncChannel?.port1.close();
        if (!portsTransferred) { channel.port2.close(); syncChannel?.port2.close(); }
        signal.removeEventListener("abort", stop); this.#running.delete(request.id); resolve();
      };
      const fatal = (error: unknown) => { reject(error instanceof Error ? error : new VMError("VM_FAULT", "JS process transport failed")); stop(); };
      const fail = (error: unknown) => {
        if (finished || task.closing) return;
        task.closing = true; this.#diagnostic(request, ++task.sequence, error); worker.stop();
        try { this.#exit(request, 125); this.reconcile(); } catch (failure) { fatal(failure); }
      };
      const task: Running = { request, worker, port: channel.port1, syncPort: syncChannel?.port1, signalFenced: false, isolation, header: new Int32Array(mailbox, 0, 4), body: new Uint8Array(mailbox, 16),
        maxOperation: fileServicesVersion === undefined ? JS_LEGACY_MAX_OPERATION : JS_FILE_MAX_OPERATION, detachedSpawnVersion, timerServicesVersion,
        signals, pending: new Map(), threadWaits: 0, sequence: 0, closing: false, stop, fail: error => { fail(error); } };
      channel.port1.onmessage = event => {
        attention.delivered();
        // A signal exit closes the task first, so its failure is the VM's, like a failed exit.
        try { if (!finished && !task.closing && this.ports.active()) this.#message(task, event.data); } catch (error) { if (task.closing) fatal(error); else fail(error); }
      };
      channel.port1.onmessageerror = () => { attention.delivered(); fail(new VMError("PROTOCOL_ERROR", "JS Linux request could not be decoded")); };
      channel.port1.start();
      worker.listen(input => {
        if (finished || task.closing) return;
        try {
          const value = record(input, "JS process result"); if (value["version"] !== JS_PROCESS_PROTOCOL_VERSION) protocol("JS process version mismatch");
          if (value["type"] === "failure") { exactKeys(value, ["version", "type", "error"]); throw deserializeError(decodeSerializedError(value["error"])); }
          // The process printed its own explanation and exits; Rust remembers the program.
          if (value["type"] === "late-failure") { exactKeys(value, ["version", "type", "failure"]); this.#remember(request, decodeLateFailure(value["failure"])); return; }
          if (value["type"] === "trial-failure" && probe(request)) { exactKeys(value, ["version", "type", "failure"]); this.#reportTrial(request, decodeTrialFailure(value["failure"])); return; }
          if (value["type"] === "transform-cache" && request.program.kind === "native-node") {
            exactKeys(value, ["version", "type", "entries", "used"]);
            this.ports.transforms?.keep(request.program, decodeTransformCacheBatch(value["entries"], value["used"]));
            return;
          }
          exactKeys(value, ["version", "type", "code"]); if (value["type"] !== "exit") protocol("Unknown JS process result");
          const code = integer(value["code"], "JS exit status", 0, 255);
          task.closing = true; this.#exit(request, code); this.reconcile();
        } catch (error) { if (task.closing) fatal(error); else fail(error); }
      }, fail);
      signal.addEventListener("abort", stop, { once: true }); this.#running.set(request.id, task);
      try {
        if (isolation === "module" && launch !== undefined) {
          const prepared = {
            ...launch,
            ...(fileServicesVersion === undefined ? {} : { fileServicesVersion }),
            ...(childServicesVersion === undefined ? {} : { childServicesVersion }),
          };
          portsTransferred = true;
          worker.send({ version: JS_PROCESS_PROTOCOL_VERSION, type: "start", ...crossing(prepared) }, [channel.port2]);
        }
        else {
          const start = (transforms?: readonly TransformCacheEntry[]): void => {
            if (finished || task.closing) return;
            try {
              portsTransferred = true;
              worker.send({ version: JS_PROCESS_PROTOCOL_VERSION, type: "start", port: channel.port2,
                ...(signals === undefined ? {} : { mailbox, signals: signals.buffer }),
                ...(request.program.kind === "native-node" ? { program: request.program, generation: request.generation, id: request.id } : {}),
                ...(detachedSpawnVersion === undefined ? {} : { detachedSpawnVersion }),
                ...(timerServicesVersion === undefined ? {} : { timerServicesVersion }),
                ...(transforms === undefined ? {} : { transforms }) }, syncChannel === undefined ? [channel.port2] : [channel.port2, syncChannel.port2]);
              syncChannel?.port1.postMessage({ version: JS_PROCESS_PROTOCOL_VERSION, type: "attention", active: this.#guestActive });
            } catch (error) { fail(error); }
          };
          // A trial load runs no application code, so it neither needs nor feeds the transform cache (ADR 0026).
          const store = this.ports.transforms;
          // An empty list still asks the process to report what it lowers: the first run is the one that fills the cache.
          if (request.program.kind === "native-node" && store !== undefined && !probe(request)) {
            const skipEvalCache = request.program.source.kind === "eval"
              && !request.args.some(arg => arg === "--input-type=module" || arg === "--input-type");
            if (skipEvalCache) start([]);
            else {
              const cached = store.peek?.(request.program);
              if (cached !== undefined) start(cached);
              else void store.load(request.program).then(entries => { start(entries ?? []); }, () => { start([]); });
            }
          } else start();
        }
      }
      catch (error) { fail(error); }
    });
  }
}

/** A process's report of what it lowered; a malformed one fails the process like any other malformed result. */
function decodeTransformCacheBatch(entries: unknown, used: unknown): TransformCacheBatch {
  if (!Array.isArray(used) || !used.every((key: unknown) => typeof key === "string" && /^[0-9a-f]{64}$/u.test(key))) protocol("Invalid transform cache keys");
  return { entries: decodeTransformCacheEntries(entries), used: used.filter((key: unknown): key is string => typeof key === "string") };
}
