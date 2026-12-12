import { exactKeys, integer, record } from "../../decode.js";
import { VMError } from "../../errors.js";
import { decodeJSIdentity, decodeDetachedSpawnVersion, JS_PROCESS_PROTOCOL_VERSION, NATIVE_BROKER_PROCESS_VERSION, protocol } from "../../js-process/codec.js";
import { createBrokerRelay } from "../../js-process/broker-relay.js";
import { isTrappableSignal } from "../../js-process/signals.js";
import { TaskSignals } from "../js-process/task-signals.js";
import { decodeNativeProcessProgram } from "../../userspace-command-abi.js";
import { systemCaStartup } from "./android-system-ca.js";
import { NativeThreadRouter } from "./thread-router.js";
import { NATIVE_PROCESS_BOOTSTRAP_VERSION } from "./thread-metadata.js";
import { decodeTimerServicesVersion } from "../../js-process/timer-clock.js";
import { NATIVE_OPERATION_SET } from "./versions.js";

const MAX_NATIVE_PROCESSES = 32;
const STANDBY_POOL_TARGET = 3;
// Keep the large compiler payload out of the bounded bootstrap handshake.
const modules = import("./compiler-modules.js").then(module => module.modules);
// Retain a prefetch failure for later spawns without an unhandled rejection.
void modules.catch(() => undefined);
let attached = false;

interface StandbyWorker {
  readonly worker: Worker;
  ready: boolean;
}

function isWorkerReady(input: Record<string, unknown>): boolean {
  if (input["version"] !== 1 || input["type"] !== "worker-ready") return false;
  exactKeys(input, ["version", "type"]);
  return true;
}

self.onmessage = (event: MessageEvent<unknown>) => {
  if (attached) protocol("Native broker is already attached"); attached = true;
  const input = record(event.data, "native broker bootstrap"); exactKeys(input, ["version", "port", "nonce"], ["target"]);
  const target = input["target"];
  if (target !== undefined && target !== "android-arm64") protocol("Invalid native broker target");
  if (input["version"] !== 1 || !(input["port"] instanceof MessagePort) || typeof input["nonce"] !== "string" || !crossOriginIsolated) protocol("Invalid native broker bootstrap");
  const broker = input["port"], workers = new Set<Worker>(), threads = new NativeThreadRouter();
  let reserved = 0, open = true, modulesReady = false;
  const standby: StandbyWorker[] = [];

  /** Prepares up to STANDBY_POOL_TARGET clean, unassigned process workers so back-to-back
   * `node`/`bun` launches avoid cold Worker creation and module evaluation. Before assignment
   * every standby worker receives zero guest state and is capped by MAX_NATIVE_PROCESSES. */
  const fillStandby = (): void => {
    while (open && modulesReady && standby.length < STANDBY_POOL_TARGET && reserved + standby.length < MAX_NATIVE_PROCESSES) {
      let worker: Worker;
      try { worker = new Worker(new URL("./process.worker.ts", import.meta.url), { type: "module", name: "oxidevm-native-js-standby" }); }
      catch { return; }
      const slot: StandbyWorker = { worker, ready: false };
      standby.push(slot);
      const discard = (): void => {
        const index = standby.indexOf(slot);
        if (index === -1) return;
        standby.splice(index, 1);
        worker.terminate();
      };
      worker.onmessage = (message: MessageEvent<unknown>) => {
        try {
          const payload = record(message.data, "native standby event");
          if (slot.ready || !isWorkerReady(payload)) { discard(); return; }
          slot.ready = true;
        } catch { discard(); }
      };
      worker.onerror = (error: ErrorEvent) => { error.preventDefault(); discard(); };
      worker.onmessageerror = discard;
    }
  };

  const claimWorker = (pid: number): Worker => {
    if (standby.length > 0) {
      const readyIndex = standby.findIndex(slot => slot.ready);
      const [claimed] = standby.splice(readyIndex === -1 ? 0 : readyIndex, 1);
      if (claimed !== undefined) return claimed.worker;
    }
    return new Worker(new URL("./process.worker.ts", import.meta.url), { type: "module", name: `oxidevm-native-js-${String(pid)}` });
  };

  void modules.then(() => {
    modulesReady = true;
    fillStandby();
  }).catch(() => undefined);

  broker.onmessage = (event: MessageEvent<unknown>) => {
    const command = record(event.data, "native execution command"); exactKeys(command, ["version", "type", "pid", "port"]);
    if (!(command["port"] instanceof MessagePort)) protocol("Native process channel is absent");
    const connection = command["port"];
    try {
      if (command["version"] !== NATIVE_BROKER_PROCESS_VERSION || command["type"] !== "spawn" || reserved >= MAX_NATIVE_PROCESSES) protocol("Invalid native process launch");
      const pid = integer(command["pid"], "native PID", 1, 0x7fff_ffff);
      reserved++;
      void modules.then(([compiler, parser]) => {
        if (!open) { reserved--; connection.close(); return; }
        modulesReady = true;
        const worker = claimWorker(pid);
        serve(connection, pid, worker, workers, compiler, parser, threads, () => { reserved--; fillStandby(); });
        fillStandby();
      }).catch((error: unknown) => { reserved--; connection.postMessage({ version: NATIVE_BROKER_PROCESS_VERSION, type: "error", message: error instanceof Error ? error.message : "Native runtime initialization failed" }); connection.close(); });
    } catch (error) { connection.postMessage({ version: NATIVE_BROKER_PROCESS_VERSION, type: "error", message: error instanceof Error ? error.message : "Native broker failed" }); connection.close(); }
  };
  broker.onmessageerror = () => {
    open = false;
    for (const slot of standby.splice(0)) slot.worker.terminate();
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
  threads: NativeThreadRouter,
  retired: () => void,
): void {
  workers.add(worker);
  let stopped = false, started = false;
  let routing: ReturnType<NativeThreadRouter["attach"]> | undefined;
  let signals: TaskSignals | undefined;
  const stop = () => {
    if (stopped) return; stopped = true; routing?.dispose(); retired(); worker.terminate();
    workers.delete(worker); relay.close(); connection.close();
  };
  const fail = (error: unknown) => { connection.postMessage({ version: NATIVE_BROKER_PROCESS_VERSION, type: "error", message: error instanceof Error ? error.message : "Native transport failed" }); stop(); };
  // Shared memory stays on this origin: the relay core forwards each Linux request asynchronously (broker-relay.ts).
  // For proxy-backed `NoAddons` launches, host-caught signals arrive as `signal-notice` messages on the service port
  // and signal exits travel upstream as `signaled` (matching the module frame broker).
  const relay = createBrokerRelay({
    fail,
    control: message => {
      if (signals === undefined || message["type"] !== "signal-notice") return false;
      exactKeys(message, ["version", "type", "signal", "interrupt", "code", "sender", "uid", "value"]);
      const signal = message["signal"], interrupt = message["interrupt"], value = message["value"];
      if (message["version"] !== JS_PROCESS_PROTOCOL_VERSION || !isTrappableSignal(signal) || typeof interrupt !== "boolean" || typeof value !== "bigint" || value < 0n || value > 0xffff_ffff_ffff_ffffn) protocol("Malformed native signal notice");
      const details = { code: integer(message["code"], "signal code", -0x8000_0000, 0x7fff_ffff), sender: integer(message["sender"], "signal sender", 0, 0x7fff_ffff), uid: integer(message["uid"], "signal uid", 0, 0xffff_ffff), value };
      signals.deliver({ signal, interrupt, details });
      relay.post({ version: JS_PROCESS_PROTOCOL_VERSION, type: "signal" });
      return true;
    },
    local: message => {
      if (signals === undefined || message["type"] !== "signaled") return false;
      exactKeys(message, ["version", "type", "signal"]);
      if (message["version"] !== JS_PROCESS_PROTOCOL_VERSION || !isTrappableSignal(message["signal"])) protocol("Malformed native signal exit");
      return true;
    },
  });
  worker.onmessage = (event: MessageEvent<unknown>) => {
    try {
      const input = record(event.data, "native process event");
      if (isWorkerReady(input)) return;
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
      exactKeys(request, ["version", "type", "value", "port", "attention"]);
      const notices = request["attention"];
      if (request["version"] !== NATIVE_BROKER_PROCESS_VERSION || request["type"] !== "start" || !(request["port"] instanceof MessagePort) || notices !== null && !(notices instanceof MessagePort) || started) protocol("Invalid native startup");
      started = true; relay.attach(request["port"], notices);
      const bootstrap = record(request["value"], "native worker startup"); exactKeys(bootstrap, ["version", "type", "port", "generation", "id", "program"], ["transforms", "detachedSpawnVersion", "timerServicesVersion"]);
      if (bootstrap["version"] !== JS_PROCESS_PROTOCOL_VERSION || bootstrap["type"] !== "start" || bootstrap["port"] !== request["port"]) protocol("Invalid native worker startup");
      decodeDetachedSpawnVersion(bootstrap["detachedSpawnVersion"]);
      decodeTimerServicesVersion(bootstrap["timerServicesVersion"]);
      const identity = decodeJSIdentity(bootstrap["generation"], bootstrap["id"]), program = decodeNativeProcessProgram(bootstrap["program"]);
      if (program.hostMode.kind === "proxy") signals = new TaskSignals();
      routing = threads.attach(identity, program.context, (threadControl, threadData, systemCa) => {
        if (stopped) return;
        worker.postMessage({ ...bootstrap, version: NATIVE_PROCESS_BOOTSTRAP_VERSION, port: relay.port, mailbox: relay.mailbox, signals: signals?.buffer ?? null, compilerModule, httpParserModule, threadControl, threadData, systemCa }, [relay.port, threadControl, ...(threadData === null ? [] : [threadData.port, ...threadData.transfers])]);
      }, fail, systemCaStartup(program.profile));
    } catch (error) { fail(error); }
  };
  connection.onmessageerror = fail; connection.start();
}
