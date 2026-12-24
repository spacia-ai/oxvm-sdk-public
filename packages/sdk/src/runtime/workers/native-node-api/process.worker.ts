import { checkNodeCaEnvironment } from "../../node-ca-wire.js";
import { decodeTransformCacheEntries, ModuleTransforms } from "../assistance/transform-cache.js";
import { exactKeys, record } from "../../decode.js";
import { serializeUnknownError, VMError } from "../../errors.js";
import { decodeJSIdentity, descriptor, decodeDetachedSpawnVersion, JS_PROCESS_PROTOCOL_VERSION, protocol } from "../../js-process/codec.js";
import { asyncFiles, syncFiles } from "../../js-process/files.js";
import { processSockets } from "../../../wasm/runner/net-ports.js";
import { datagramSockets } from "../../js-process/sockets.js";
import { atFiles } from "../../js-process/at-operations.js";
import { clockHost, randomHost } from "../../js-process/clock-random.js";
import { decodeTimerServicesVersion, guestTimerClock } from "../../js-process/timer-clock.js";
import { fileSystemStats } from "../../js-process/filesystem-stat.js";
import { nativeModuleCandidates, nativeModulePathInfo } from "./files.js";
import { process as linuxProcess, umaskOperation } from "../../js-process/process.js";
import { createProcessUmask } from "../assistance/node-process-umask.js";
import { LinuxClient } from "../../js-process/transport.js";
import { decodeNativeProcessProgram } from "../../userspace-command-abi.js";
import { createLazyJsLowererCompiler, initializeJsLowererCompiler } from "../assistance/module-lowerer-wasm.js";
import type { AssistanceCompiler } from "../assistance/compiler.js";
import { NATIVE_WORKER_PREWARM_VERSION } from "./standby-pool.js";
import { restrictProcessControls } from "../assistance/process-controls.js";
import { runLocalProcess } from "../assistance/process-runtime.js";
import { NativeBridge, type NativeTransportEvent } from "./bridge.js";
import { servedOperationSet } from "./codec.js";
import { attachProxySignals, proxySignalExit, proxyWatchSignal } from "./proxy-signals.js";
import { nativeScriptRunner } from "./scripts.js";
import { createNativeTty } from "./tty.js";
import { NativeProcessIO } from "./process-io.js";
import { decodeThreadMetadata, NATIVE_PROCESS_BOOTSTRAP_VERSION } from "./thread-metadata.js";
import { NativeWorkers } from "./worker-threads.js";
import { nativeArguments } from "./launch-context.js";
import { createNodePath } from "../assistance/node-path.js";
import { processCaEvidence } from "./android-system-ca.js";
import { nativeProcessBuild, nativeProcessVersions } from "./runtime-build.js";
import type { ExceptionOrigin } from "../assistance/node-exceptions.js";
import { nativePromiseCapability } from "../../promise-brand.js";
import { nativeErrorCapability } from "../../error-brand.js";

declare const ASSISTANCE_SYSTEM_SOURCE: string;
const post = self.postMessage.bind(self), diagnosticConsole = globalThis.console;
let started = false;
let prewarmedCompiler: AssistanceCompiler | undefined;
let applicationException: (error: unknown, origin: ExceptionOrigin, promise?: Promise<unknown>) => void = failed;
let diagnosticIdentity: { readonly generation: string; readonly process: string; readonly pid: number; readonly tid: number; readonly entry: string } | undefined;
function failed(error: unknown): void {
  const serialized = serializeUnknownError(error);
  if (typeof error === "object" && error !== null) {
    const field = (name: string): string | undefined => {
      const value: unknown = Object.getOwnPropertyDescriptor(error, name)?.value;
      return typeof value === "string" ? value.slice(0, 4096) : undefined;
    };
    const detail = Object.fromEntries(["api", "builtin", "specifier", "importer", "backend", "path"].flatMap(key => {
      const value: unknown = serialized.detail?.[key];
      return typeof value === "string" ? [[key, value.slice(0, 4096)]] : [];
    }));
    diagnosticConsole.error(JSON.stringify({ type: "native-js-failure", ...diagnosticIdentity, message: serialized.message, path: field("path"), detail }));
    try {
      const value: unknown = error instanceof Error ? error.stack : field("stack");
      const stack = typeof value === "string" ? value.slice(0, 4096) : undefined;
      if (stack !== undefined) diagnosticConsole.error(JSON.stringify({ type: "native-js-stack", ...diagnosticIdentity, stack }));
    } catch { /* Source-map formatting must not replace the original process failure. */ }
  }
  post({ version: JS_PROCESS_PROTOCOL_VERSION, type: "failure", error: serialized });
}
// A listener, not the `onmessage` slot: the program may assign that name (see restrictProcessControls).
self.addEventListener("message", (event: MessageEvent<unknown>) => {
  if (started) protocol("A native JS worker cannot serve another process");
  if (tryHandlePrewarm(event.data)) return;
  started = true;
  void run(event.data).catch(failed);
});
self.addEventListener("unhandledrejection", (event: PromiseRejectionEvent) => {
  event.preventDefault(); const error: unknown = event.reason; applicationException(error, "unhandledRejection", event.promise);
});
self.addEventListener("rejectionhandled", (event: PromiseRejectionEvent) => { applicationException(undefined, "rejectionHandled", event.promise); });
self.addEventListener("error", event => { event.preventDefault(); const error: unknown = event.error; applicationException(error ?? new Error(event.message), "uncaughtException"); });
// Signal module readiness once for the native broker's clean-slate warm standby slot.
post({ version: 1, type: "worker-ready" });

function tryHandlePrewarm(input: unknown): boolean {
  if (typeof input !== "object" || input === null || Reflect.get(input, "type") !== "prewarm") return false;
  if (prewarmedCompiler !== undefined) protocol("A native JS worker cannot pre-warm twice");
  const message = record(input, "native process prewarm");
  exactKeys(message, ["version", "type", "compilerModule", "httpParserModule"], ["brotliModule", "sqliteModule", "zstdModule", "fastCodecsModule"]);
  const compilerModule = message["compilerModule"];
  const httpParserModule = message["httpParserModule"];
  const brotliModule = message["brotliModule"];
  const sqliteModule = message["sqliteModule"];
  const zstdModule = message["zstdModule"];
  const fastCodecsModule = message["fastCodecsModule"];
  if (
    message["version"] !== NATIVE_WORKER_PREWARM_VERSION
    || !(compilerModule instanceof WebAssembly.Module)
    || !(httpParserModule instanceof WebAssembly.Module)
    || (brotliModule !== undefined && !(brotliModule instanceof WebAssembly.Module))
    || (sqliteModule !== undefined && !(sqliteModule instanceof WebAssembly.Module))
    || (zstdModule !== undefined && !(zstdModule instanceof WebAssembly.Module))
    || (fastCodecsModule !== undefined && !(fastCodecsModule instanceof WebAssembly.Module))
  ) protocol("Invalid native process prewarm");
  // Pre-instantiate only the JS lowerer Wasm used by every admitted process; keep optional
  // codecs lazy so short `spawnSync` children do not allocate 512 KiB codec scratch buffers.
  prewarmedCompiler = initializeJsLowererCompiler(compilerModule);
  post({ version: NATIVE_WORKER_PREWARM_VERSION, type: "worker-warm" });
  return true;
}

async function run(input: unknown): Promise<void> {
  const start = record(input, "native process bootstrap"); exactKeys(start, ["version", "type", "port", "signalPort", "attention", "mailbox", "signals", "generation", "id", "program", "compilerModule", "httpParserModule", "threadControl", "threadData", "systemCa"], ["transforms", "detachedSpawnVersion", "timerServicesVersion", "brotliModule", "sqliteModule", "zstdModule", "fastCodecsModule"]);
  const detached = decodeDetachedSpawnVersion(start["detachedSpawnVersion"]);
  const timerVersion = decodeTimerServicesVersion(start["timerServicesVersion"]);
  const attention = start["attention"];
  const brotliModule = start["brotliModule"];
  const sqliteModule = start["sqliteModule"];
  const zstdModule = start["zstdModule"];
  const fastCodecsModule = start["fastCodecsModule"];
  if (
    start["version"] !== NATIVE_PROCESS_BOOTSTRAP_VERSION
    || start["type"] !== "start"
    || !(start["port"] instanceof MessagePort)
    || !(start["signalPort"] instanceof MessagePort)
    || (attention !== null && !(attention instanceof MessagePort))
    || !(start["mailbox"] instanceof SharedArrayBuffer)
    || !(start["compilerModule"] instanceof WebAssembly.Module)
    || !(start["httpParserModule"] instanceof WebAssembly.Module)
    || (brotliModule !== undefined && !(brotliModule instanceof WebAssembly.Module))
    || (sqliteModule !== undefined && !(sqliteModule instanceof WebAssembly.Module))
    || (zstdModule !== undefined && !(zstdModule instanceof WebAssembly.Module))
    || (fastCodecsModule !== undefined && !(fastCodecsModule instanceof WebAssembly.Module))
    || !(start["threadControl"] instanceof MessagePort)
  ) protocol("Invalid native process bootstrap");
  const identity = decodeJSIdentity(start["generation"], start["id"]), program = decodeNativeProcessProgram(start["program"]);
  const signalShared = start["signals"];
  if (program.hostMode.kind === "proxy") {
    if (!(signalShared instanceof SharedArrayBuffer)) protocol("Proxy native process requires a signal buffer");
  } else if (signalShared !== null) {
    protocol("Bridge native process cannot take a host signal buffer");
  }
  servedOperationSet(program.profile.operationSet);
  if ((program.profile.requiredCapabilities & 1) !== 0 && nativePromiseCapability !== 1) protocol("Admitted native Promise capability is unavailable in this worker");
  if ((program.profile.requiredCapabilities & 2) !== 0 && nativeErrorCapability !== 2) protocol("Admitted native Error capability is unavailable in this worker");
  restrictProcessControls(self);
  const processBuild = nativeProcessBuild(program.profile);
  const thread = program.context.kind === "thread" ? program.context : null;
  const client = new LinuxClient(start["port"], start["mailbox"], signalShared ?? undefined, { signalPort: start["signalPort"], attention }), files = syncFiles(client), info = await linuxProcess(client).info();
  diagnosticIdentity = { generation: `${identity.generation}`, process: `${identity.id}`, pid: info.pid, tid: thread?.tid ?? info.pid, entry: program.entry };
  if (program.profile.nodeCa !== undefined) checkNodeCaEnvironment(program.profile.nodeCa, info.environment, thread !== null);
  const environment = Object.fromEntries(info.environment.map(entry => { const split = entry.indexOf("="); if (split <= 0) protocol("Invalid native environment"); return [entry.slice(0, split), entry.slice(split + 1)]; }));
  const traceEnabled = environment["OXIDEVM_NODE_API_TRACE"] === "1";
  const threadData = start["threadData"] === null ? null : decodeThreadMetadata(start["threadData"], program.context.kind === "fork" ? "fork" : "thread");
  const threadControl = start["threadControl"];
  const nodeCa = processCaEvidence(program.profile, start["systemCa"], files, thread !== null);
  if ((program.context.kind === "main") !== (threadData === null)) protocol("Native worker environment metadata mismatch");
  if (program.profile.runtime === "node" && threadData?.autoSelectFamily != null) protocol("Node workers cannot share socket defaults");
  if (program.context.kind === "fork" && threadData?.autoSelectFamily != null) protocol("Fork socket defaults must be independent");
  const autoSelectFamily = program.profile.runtime !== "bun" ? undefined : thread === null ? new SharedArrayBuffer(4) : threadData?.autoSelectFamily ?? protocol("Bun worker socket defaults are absent");
  if (autoSelectFamily !== undefined && thread === null) Atomics.store(new Int32Array(autoSelectFamily), 0, 1);
  let flushTransforms = (): void => {};
  let bridge: NativeBridge | null = null;
  const isProxy = program.hostMode.kind === "proxy";
  const io = new NativeProcessIO(client, { ...(detached === undefined ? {} : { detachedSpawnVersion: detached }), post: value => {
    // What the process lowered reaches its runtime before its exit does.
    if (typeof value === "object" && value !== null && Reflect.get(value, "type") === "exit") flushTransforms();
    if (traceEnabled && typeof value === "object" && value !== null && Reflect.get(value, "type") === "exit") {
      const code: unknown = Reflect.get(value, "code");
      diagnosticConsole.info(JSON.stringify({ type: "native-js-exit", ...diagnosticIdentity, code, stack: new Error("JavaScript process exit").stack?.slice(0, 4096) }));
    }
    post(value);
  }, failed, externalPending: () => bridge !== null && bridge.pending !== 0, ...(isProxy ? {} : { exiting: (code: number) => bridge?.dispose(code) }), signalExit: signal => { if (bridge !== null) bridge.raiseSignal(signal); else proxySignalExit(client, signal); }, watchSignal: (signal, watching) => { if (bridge !== null) bridge.watchSignal(signal, watching); else proxyWatchSignal(client, signal, watching); }, fork: { control: threadControl, executable: program.profile.executable } }, thread?.stdio);
  applicationException = (error, origin, promise) => io.applicationException(error, origin, promise);
  if (program.hostMode.kind === "bridge") {
    bridge = new NativeBridge(client, files, program.hostMode.input, program.hostMode.output, {
      environment: thread?.tid ?? info.pid,
      runtime: program.profile.runtime,
      bridgeVersion: program.hostMode.bridgeVersion,
      operationSet: program.profile.operationSet,
      sharedBufferBudget: program.profile.sharedBufferBudget,
      signal: signal => io.receiveSignal(signal), changed: () => io.changed(), failed: error => io.fail(error), uncaught: (error, deliver) => io.applicationException(error, "uncaughtException", undefined, deliver),
      trace: frame => { if (traceEnabled) diagnosticConsole.info(JSON.stringify({ type: "native-node-api", generation: `${identity.generation}`, process: `${identity.id}`, pid: info.pid, sequence: frame.sequence, scope: `${frame.scope}`, environment: `${frame.environment}`, kind: frame.kind, operation: frame.operation })); },
      ...(traceEnabled ? { transport: (event: NativeTransportEvent) => {
        diagnosticConsole.info(JSON.stringify({ type: "native-node-api-transport", ...diagnosticIdentity, ...event }));
      } } : {}),
    });
  } else {
    attachProxySignals(client, signal => io.receiveSignal(signal));
  }
  const allowed = new Set(program.profile.artifacts.filter(artifact => artifact.kind === "node-api").map(artifact => artifact.path)), launch = nativeArguments(info.args, program.profile.runtime);
  const compiler = prewarmedCompiler ?? createLazyJsLowererCompiler(start["compilerModule"]);
  // A program's main thread reuses the lowered ES modules of its earlier runs; its runtime keeps what it lowers anew.
  const transforms = thread === null && start["transforms"] !== undefined
    ? new ModuleTransforms(decodeTransformCacheEntries(start["transforms"]), batch => { post({ version: JS_PROCESS_PROTOCOL_VERSION, type: "transform-cache", entries: batch.entries, used: batch.used }); })
    : undefined;
  if (transforms !== undefined) flushTransforms = () => { transforms.flush(); };
  bridge?.values.bindScriptRunner(nativeScriptRunner(compiler));
  const versions = nativeProcessVersions(program.profile), nodeVersion = versions.node;
  let workers: NativeWorkers | undefined;
  try {
    if (traceEnabled) diagnosticConsole.info(JSON.stringify({ type: "native-node-api-js", generation: `${identity.generation}`, process: `${identity.id}`, pid: info.pid, entry: program.entry, hostMode: program.hostMode.kind, profile: program.profile.identity, dependencies: `${program.profile.dependencyGeneration}`, runtime: program.profile.runtime, runtimeSHA256: program.profile.runtimeSHA256 }));
    bridge?.watch();
    post({ version: 1, type: "thread-online" });
    // A trial load opens its one add-on and exits; no application code runs (ADR 0026).
    const processEntry = program.source.kind === "eval"
      ? (thread === null
        ? (() => {
            if (launch.kind !== "eval" || launch.code !== program.source.code) protocol("Native eval launch does not match its source");
            return { kind: "eval" as const, code: program.source.code, print: launch.print, filename: program.entry };
          })()
        : program.source)
      : program.source.kind === "test"
      ? { kind: "test" as const, patterns: launch.args }
      : { kind: program.source.kind === "probe" ? "probe" as const : "file" as const, path: program.entry };
    const argvEntry = thread === null && program.source.kind === "file"
      ? (() => {
          if (launch.kind !== "file") protocol("Native file launch missing script entry");
          return createNodePath(() => info.cwd).resolve(launch.entry);
        })()
      : undefined;
    await runLocalProcess({ entry: processEntry, cwd: info.cwd, args: launch.args, ...(argvEntry === undefined ? {} : { argvEntry }), execArgv: threadData?.execArgv ?? launch.execArgv, env: environment, ...(program.context.kind === "fork" && threadData !== null ? { ipc: threadData.port } : {}), dependencies: { generation: program.profile.dependencyGeneration, profile: program.profile.identity, roots: program.profile.roots, runtime: program.profile.runtime, moduleSearchPaths: program.profile.moduleSearchPaths } }, io, {
      ...(nodeCa === undefined ? {} : { nodeCa }),
      socketRuntime: { runtime: program.profile.runtime, ...(autoSelectFamily === undefined ? {} : { autoSelectFamily: new Int32Array(autoSelectFamily) }) },
      ...(timerVersion === undefined ? {} : { timerClock: guestTimerClock(client) }),
      contextScripts: "data", tty: createNativeTty(client),
      exactPromiseQueries: (program.profile.requiredCapabilities & 1) !== 0,
      umask: createProcessUmask(mask => client.sync(umaskOperation(mask)), program.profile.runtime, thread === null),
      modulePathInfo: path => nativeModulePathInfo(client, path),
      moduleCandidates: nativeModuleCandidates(client),
      wasiHost: { fs: files, at: atFiles(client), clock: clockHost(client), random: randomHost(client) },
      fileSystems: fileSystemStats(client),
      dnsSockets: processSockets(client, asyncFiles(client)),
      dgramSockets: datagramSockets(client),
      onReplyTurn: hook => { client.setReplyTurnHook(hook); },
      ownership: { callSync: operation => { client.sync(operation); }, call: operation => client.call(operation) },
      workerThreads: (context, scheduler, process) => {
        if (bridge !== null) { bridge.values.bindAsyncContext(context); bridge.values.bindNativeImmediate(run => { scheduler.nativeImmediate(run); }); }
        return workers = new NativeWorkers({ client, bridge, identity, control: threadControl, thread, metadata: thread === null ? null : threadData, ...(autoSelectFamily === undefined ? {} : { autoSelectFamily }) }, context, scheduler, process);
      },
      compiler, ...(transforms === undefined ? {} : { transforms }), systemSource: ASSISTANCE_SYSTEM_SOURCE, httpParser: start["httpParserModule"],
      ...(brotliModule === undefined ? {} : { brotli: brotliModule }),
      ...(sqliteModule === undefined ? {} : { sqlite: { module: sqliteModule, files } }),
      ...(zstdModule === undefined ? {} : { zstd: zstdModule }),
      ...(fastCodecsModule === undefined ? {} : { fastCodecs: fastCodecsModule }),
      metadata: { nodeVersion, execPath: program.profile.executable, argv0: program.profile.runtime === "bun" ? "node" : info.args[0] ?? program.profile.executable, versions, processBuild, isMainThread: thread === null,
        ...(program.profile.runtimeBuild?.target === undefined ? {} : { target: program.profile.runtimeBuild.target }) },
      trialFailure: failure => { post({ version: JS_PROCESS_PROTOCOL_VERSION, type: "trial-failure", failure }); },
      ...(thread === null ? { lateFailure: failure => { post({ version: JS_PROCESS_PROTOCOL_VERSION, type: "late-failure", failure }); } } : { unhandledException: (error: unknown) => { if (workers === undefined) protocol("Native worker runtime is absent"); post({ version: 1, type: "thread-exception", error: workers.serializeException(error) }); } }),
      loadNative: (path, initialExports, module) => {
        if (!allowed.has(path)) throw new VMError("PROTOCOL_ERROR", `Unqualified native addon: ${path}`, { lateFailure: "unqualified-addon", subject: path.slice(path.lastIndexOf("/") + 1) });
        if (bridge === null) protocol("Native bridge is absent");
        return module === undefined ? bridge.load(path, initialExports) : bridge.loadModule(path, initialExports, module.filename);
      },
    });
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && ["PROTOCOL_ERROR", "VM_FAULT", "ABORTED"].includes(String(error.code))) throw error;
    const serialized = serializeUnknownError(error);
    if (thread !== null) post({ version: 1, type: "thread-error", error: serialized });
    let text = serialized.message;
    if (error instanceof Error && typeof error.stack === "string") text = error.stack;
    files.writeAll(descriptor(thread?.stdio[2] ?? 2), new TextEncoder().encode(`${text}\n`));
    io.terminate(1);
  }
}
