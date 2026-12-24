import { exactKeys, integer, record } from "../../decode.js";
import { VMError } from "../../errors.js";
import { decodeJSIdentity, decodeDetachedSpawnVersion, JS_PROCESS_PROTOCOL_VERSION, NATIVE_BROKER_PROCESS_VERSION, protocol } from "../../js-process/codec.js";
import { TaskSignals } from "../js-process/task-signals.js";
import { decodeNativeProcessProgram } from "../../userspace-command-abi.js";
import { systemCaStartup } from "./android-system-ca.js";
import { createNativeSyncChannel } from "./native-sync-channel.js";
import { NativeThreadRouter } from "./thread-router.js";
import { NATIVE_PROCESS_BOOTSTRAP_VERSION } from "./thread-metadata.js";
import { decodeTimerServicesVersion } from "../../js-process/timer-clock.js";
import { NATIVE_OPERATION_SET } from "./versions.js";
import { isWorkerReady, isWorkerWarm, NativeStandbyPool, type PrewarmModules } from "./standby-pool.js";

const MAX_NATIVE_PROCESSES = 32;
// Keep the large compiler and optional codec payloads out of the bounded bootstrap handshake.
const modules = import("./compiler-modules.js").then(module => module.modules);
const optionalCodecs: Promise<readonly [WebAssembly.Module | null, WebAssembly.Module | null, WebAssembly.Module | null, WebAssembly.Module | null]> = import("./codec-modules.js")
  .then(module => module.codecModules)
  .catch(() => [null, null, null, null] as const);
// Retain a prefetch failure for later spawns without an unhandled rejection.
void modules.catch(() => undefined);
void optionalCodecs.catch(() => undefined);
let attached = false;

self.onmessage = (event: MessageEvent<unknown>) => {
  if (attached) protocol("Native broker is already attached"); attached = true;
  const input = record(event.data, "native broker bootstrap"); exactKeys(input, ["version", "port", "nonce"], ["target"]);
  const target = input["target"];
  if (target !== undefined && target !== "android-arm64") protocol("Invalid native broker target");
  if (input["version"] !== 1 || !(input["port"] instanceof MessagePort) || typeof input["nonce"] !== "string" || !crossOriginIsolated) protocol("Invalid native broker bootstrap");
  const broker = input["port"], workers = new Set<Worker>(), threads = new NativeThreadRouter();
  let reserved = 0, open = true;
  const standby = new NativeStandbyPool(
    name => new Worker(new URL("./process.worker.ts", import.meta.url), { type: "module", name }),
    MAX_NATIVE_PROCESSES,
  );

  void Promise.all([modules, optionalCodecs]).then(([[compilerModule, httpParserModule], [brotliModule, sqliteModule, zstdModule, fastCodecsModule]]) => {
    if (!open) return;
    const prewarm: PrewarmModules = { compilerModule, httpParserModule, brotliModule, sqliteModule, zstdModule, fastCodecsModule };
    standby.enable(reserved, prewarm);
  }).catch(() => undefined);

  broker.onmessage = (event: MessageEvent<unknown>) => {
    const command = record(event.data, "native execution command"); exactKeys(command, ["version", "type", "pid", "port"]);
    if (!(command["port"] instanceof MessagePort)) protocol("Native process channel is absent");
    const connection = command["port"];
    try {
      if (command["version"] !== NATIVE_BROKER_PROCESS_VERSION || command["type"] !== "spawn" || reserved >= MAX_NATIVE_PROCESSES) protocol("Invalid native process launch");
      const pid = integer(command["pid"], "native PID", 1, 0x7fff_ffff);
      reserved++;
      void Promise.all([modules, optionalCodecs]).then(([[compiler, parser], [brotliModule, sqliteModule, zstdModule, fastCodecsModule]]) => {
        if (!open) { reserved--; connection.close(); return; }
        standby.enable(reserved, { compilerModule: compiler, httpParserModule: parser, brotliModule, sqliteModule, zstdModule, fastCodecsModule });
        const worker = standby.claim(pid);
        serve(connection, pid, worker, workers, compiler, parser, brotliModule, sqliteModule, zstdModule, fastCodecsModule, threads, () => { reserved--; standby.fill(reserved); });
        standby.fill(reserved);
      }).catch((error: unknown) => { reserved--; connection.postMessage({ version: NATIVE_BROKER_PROCESS_VERSION, type: "error", message: error instanceof Error ? error.message : "Native runtime initialization failed" }); connection.close(); });
    } catch (error) { connection.postMessage({ version: NATIVE_BROKER_PROCESS_VERSION, type: "error", message: error instanceof Error ? error.message : "Native broker failed" }); connection.close(); }
  };
  broker.onmessageerror = () => {
    open = false;
    standby.dispose();
    for (const worker of workers) worker.terminate();
    workers.clear();
    broker.close();
  };
  broker.start(); broker.postMessage({ version: 1, type: "native-ready", nonce: input["nonce"], operationSet: NATIVE_OPERATION_SET, ...(target === undefined ? {} : { target }) });
};

function serve(
  connection: MessagePort,
  pid: number,
  worker: Worker,
  workers: Set<Worker>,
  compilerModule: WebAssembly.Module,
  httpParserModule: WebAssembly.Module,
  brotliModule: WebAssembly.Module | null,
  sqliteModule: WebAssembly.Module | null,
  zstdModule: WebAssembly.Module | null,
  fastCodecsModule: WebAssembly.Module | null,
  threads: NativeThreadRouter,
  retired: () => void,
): void {
  workers.add(worker);
  let stopped = false, started = false, postedToWorker = false;
  let routing: ReturnType<NativeThreadRouter["attach"]> | undefined;
  let pendingServicePort: MessagePort | undefined;
  let pendingAttentionPort: MessagePort | null = null;
  const stop = () => {
    if (stopped) return; stopped = true; routing?.dispose(); retired(); worker.terminate();
    workers.delete(worker);
    if (!postedToWorker) {
      pendingServicePort?.close();
      pendingAttentionPort?.close();
      syncChannel.signalPort.close();
    }
    syncChannel.close(); connection.close();
  };
  const fail = (error: unknown) => { connection.postMessage({ version: NATIVE_BROKER_PROCESS_VERSION, type: "error", message: error instanceof Error ? error.message : "Native transport failed" }); stop(); };
  // Shared memory stays on this origin: `process.worker` talks directly to the Userspace worker on `servicePort`
  // (zero broker hop on requests and normal async replies), while sync replies and proxy signal notices arrive
  // FIFO on `syncPort` to write `mailbox` / `TaskSignals` here (`native-sync-channel.ts`).
  const syncChannel = createNativeSyncChannel(fail);
  worker.onmessage = (event: MessageEvent<unknown>) => {
    try {
      const input = record(event.data, "native process event");
      if (isWorkerReady(input) || isWorkerWarm(input)) return;
      if (input["version"] === 1 && input["type"] === "thread-online") { exactKeys(input, ["version", "type"]); routing?.online(); }
      else if (input["version"] === 1 && input["type"] === "thread-error") { exactKeys(input, ["version", "type", "error"]); routing?.error(input["error"]); }
      else if (input["version"] === 1 && input["type"] === "thread-exception") { exactKeys(input, ["version", "type", "error"]); routing?.exception(input["error"]); }
      else connection.postMessage({ version: NATIVE_BROKER_PROCESS_VERSION, type: "message", value: input });
    } catch (error) { fail(error); }
  };
  worker.onerror = event => {
    event.preventDefault();
    console.error(JSON.stringify({ type: "native-worker-error", pid, message: event.message, file: event.filename, line: event.lineno, column: event.colno }));
    fail(new VMError("VM_FAULT", event.message));
  };
  worker.onmessageerror = fail;
  connection.onmessage = (event: MessageEvent<unknown>) => {
    try {
      const request = record(event.data, "native worker command");
      if (request["type"] === "stop") { exactKeys(request, ["version", "type"]); if (request["version"] !== NATIVE_BROKER_PROCESS_VERSION) protocol("Native stop version mismatch"); stop(); return; }
      exactKeys(request, ["version", "type", "value", "port", "syncPort", "attention"]);
      const servicePort = request["port"], syncPort = request["syncPort"], notices = request["attention"];
      if (request["version"] !== NATIVE_BROKER_PROCESS_VERSION || request["type"] !== "start" || !(servicePort instanceof MessagePort) || !(syncPort instanceof MessagePort) || notices !== null && !(notices instanceof MessagePort) || started) protocol("Invalid native startup");
      started = true;
      pendingServicePort = servicePort;
      pendingAttentionPort = notices;
      const bootstrap = record(request["value"], "native worker startup"); exactKeys(bootstrap, ["version", "type", "port", "generation", "id", "program"], ["transforms", "detachedSpawnVersion", "timerServicesVersion"]);
      if (bootstrap["version"] !== JS_PROCESS_PROTOCOL_VERSION || bootstrap["type"] !== "start" || bootstrap["port"] !== servicePort) protocol("Invalid native worker startup");
      decodeDetachedSpawnVersion(bootstrap["detachedSpawnVersion"]);
      decodeTimerServicesVersion(bootstrap["timerServicesVersion"]);
      const identity = decodeJSIdentity(bootstrap["generation"], bootstrap["id"]), program = decodeNativeProcessProgram(bootstrap["program"]);
      const signals = program.hostMode.kind === "proxy" ? new TaskSignals() : undefined;
      syncChannel.attach(syncPort, signals);
      routing = threads.attach(identity, program.context, (threadControl, threadData, systemCa) => {
        if (stopped) return;
        postedToWorker = true;
        pendingServicePort = undefined;
        pendingAttentionPort = null;
        const transfer: Transferable[] = [
          servicePort,
          syncChannel.signalPort,
          ...(notices === null ? [] : [notices]),
          threadControl,
          ...(threadData === null ? [] : [threadData.port, ...threadData.transfers]),
        ];
        worker.postMessage({
          ...bootstrap,
          version: NATIVE_PROCESS_BOOTSTRAP_VERSION,
          port: servicePort,
          signalPort: syncChannel.signalPort,
          attention: notices,
          mailbox: syncChannel.mailbox,
          signals: signals?.buffer ?? null,
          compilerModule,
          httpParserModule,
          ...(brotliModule === null ? {} : { brotliModule }),
          ...(sqliteModule === null ? {} : { sqliteModule }),
          ...(zstdModule === null ? {} : { zstdModule }),
          ...(fastCodecsModule === null ? {} : { fastCodecsModule }),
          threadControl,
          threadData,
          systemCa,
        }, transfer);
      }, fail, systemCaStartup(program.profile));
    } catch (error) { fail(error); }
  };
  connection.onmessageerror = fail; connection.start();
}
