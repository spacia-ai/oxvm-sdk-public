import { expect, it, vi } from "vitest";

import { JS_PROCESS_PROTOCOL_VERSION, NATIVE_BROKER_PROCESS_VERSION } from "../../js-process/codec.js";
import { record } from "../../decode.js";
import { NATIVE_OPERATION_SET } from "./versions.js";

for (const beforeSpawn of [false, true]) it(`acknowledges bootstrap and retains compiler failure ${beforeSpawn ? "before" : "after"} spawn`, async () => {
  vi.resetModules();
  const loading = Promise.withResolvers<never>();
  vi.doMock("./compiler-modules.js", () => ({ modules: loading.promise }));
  const scope: { onmessage?: (event: MessageEvent<unknown>) => void } = {};
  const broker = new MessageChannel(), spawn = new MessageChannel();
  const worker = vi.fn();
  vi.stubGlobal("self", scope); vi.stubGlobal("crossOriginIsolated", true); vi.stubGlobal("Worker", worker);
  const next = (port: MessagePort): Promise<unknown> => new Promise(accept => { port.onmessage = (event: MessageEvent<unknown>) => { accept(event.data); }; port.start(); });
  try {
    await import("./broker.worker.js");
    if (scope.onmessage === undefined) throw new Error("Native broker did not install its bootstrap handler");
    const ready = next(broker.port2);
    scope.onmessage(new MessageEvent("message", { data: { version: 1, port: broker.port1, nonce: "bootstrap-fixture" } }));
    expect(await ready).toEqual({ version: 1, type: "native-ready", nonce: "bootstrap-fixture", operationSet: NATIVE_OPERATION_SET });
    if (beforeSpawn) { loading.reject(new Error("Fixture compiler download failed")); await new Promise<void>(accept => setImmediate(accept)); }
    const failure = next(spawn.port2);
    broker.port2.postMessage({ version: NATIVE_BROKER_PROCESS_VERSION, type: "spawn", pid: 1000, port: spawn.port1 }, [spawn.port1]);
    await new Promise<void>(accept => setImmediate(accept));
    expect(worker).not.toHaveBeenCalled();
    if (!beforeSpawn) loading.reject(new Error("Fixture compiler download failed"));
    expect(await failure).toEqual({ version: NATIVE_BROKER_PROCESS_VERSION, type: "error", message: "Fixture compiler download failed" });
  } finally {
    for (const port of [broker.port1, broker.port2, spawn.port1, spawn.port2]) port.close();
    vi.doUnmock("./compiler-modules.js");
    vi.unstubAllGlobals();
  }
});

const PROGRAM = { kind: "native-node", entry: "/workspace/server.js", source: { kind: "file" }, hostMode: { kind: "bridge", input: 3, output: 4, bridgeVersion: 16 }, context: { kind: "main" },
  profile: { runtime: "node", executable: "/usr/bin/node", runtimeSHA256: "af89883ff1f2dbe825aa7fd55004276e752da3c84391f2709692759bbb61a7ab", identity: "node24-bun1-v1", roots: [{ kind: "dependencies", path: "/workspace/node_modules" }], basis: "no-addons", dependencyGeneration: 1n, artifacts: [], moduleSearchPaths: [], requiredCapabilities: 0, operationSet: 0, sharedBufferBudget: 134217728, runtimeBuild: null } };
const PROXY_PROGRAM = { ...PROGRAM, hostMode: { kind: "proxy" } };

/** A bootstrapped broker with one spawned process whose worker this test plays. */
async function spawnedProcess() {
  vi.resetModules();
  const empty = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
  vi.doMock("./compiler-modules.js", () => ({ modules: Promise.resolve([empty, empty]) }));
  const scope: { onmessage?: (event: MessageEvent<unknown>) => void } = {};
  const booted: { bootstrap?: unknown } = {};
  class ProcessWorker {
    onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
    onerror: ((event: ErrorEvent) => void) | null = null;
    onmessageerror: (() => void) | null = null;
    postMessage(value: unknown): void { booted.bootstrap = value; }
    terminate(): void {}
  }
  vi.stubGlobal("self", scope); vi.stubGlobal("crossOriginIsolated", true); vi.stubGlobal("Worker", ProcessWorker);
  await import("./broker.worker.js");
  const broker = new MessageChannel(), connection = new MessageChannel();
  if (scope.onmessage === undefined) throw new Error("Native broker did not install its bootstrap handler");
  scope.onmessage(new MessageEvent("message", { data: { version: 1, port: broker.port1, nonce: "attention-fixture" } }));
  broker.port2.postMessage({ version: NATIVE_BROKER_PROCESS_VERSION, type: "spawn", pid: 1000, port: connection.port1 }, [connection.port1]);
  return { broker, connection, booted };
}

it("transfers the direct service port, signal port, and attention port to the process worker without broker request relay", async () => {
  const { broker, connection, booted } = await spawnedProcess();
  const upstream = new MessageChannel(), sync = new MessageChannel(), notices = new MessageChannel();
  const received: unknown[] = [];
  let noticed = 0;
  notices.port2.onmessage = () => { noticed += 1; }; notices.port2.start();
  upstream.port2.onmessage = (event: MessageEvent<unknown>) => { received.push(event.data); }; upstream.port2.start();
  try {
    await new Promise<void>(accept => setImmediate(accept));
    connection.port2.postMessage({ version: NATIVE_BROKER_PROCESS_VERSION, type: "start", port: upstream.port1, syncPort: sync.port1, attention: notices.port1,
      value: { version: JS_PROCESS_PROTOCOL_VERSION, type: "start", port: upstream.port1, generation: 1n, id: 1n, detachedSpawnVersion: 1, timerServicesVersion: 1, program: PROGRAM } }, [upstream.port1, sync.port1, notices.port1]);
    await vi.waitFor(() => expect(booted.bootstrap).toBeDefined());
    const bootstrap = record(booted.bootstrap, "native process bootstrap");
    expect([bootstrap["version"], bootstrap["systemCa"], bootstrap["detachedSpawnVersion"], bootstrap["timerServicesVersion"]]).toEqual([22, null, 1, 1]);
    const local = bootstrap["port"], signalPort = bootstrap["signalPort"], attention = bootstrap["attention"], mailbox = bootstrap["mailbox"];
    if (!(local instanceof MessagePort) || !(signalPort instanceof MessagePort) || !(attention instanceof MessagePort) || !(mailbox instanceof SharedArrayBuffer)) {
      throw new Error("The process worker did not receive direct service, signal, attention, or mailbox channels");
    }
    for (const sequence of [1, 2, 3]) {
      attention.postMessage(null);
      local.postMessage({ version: JS_PROCESS_PROTOCOL_VERSION, type: "request", sequence, sync: false, operation: 79, payload: new Uint8Array() });
    }
    await vi.waitFor(() => expect(received).toHaveLength(3));
    await vi.waitFor(() => expect(noticed).toBe(3));
    // Sync replies arrive on syncPort and wake the broker-owned shared mailbox on the execution origin.
    sync.port2.postMessage({ version: JS_PROCESS_PROTOCOL_VERSION, type: "reply", sequence: 1, errno: 0, value: 42n, payload: Uint8Array.of(9, 8) });
    const header = new Int32Array(mailbox, 0, 4);
    await vi.waitFor(() => expect(Atomics.load(header, 0)).toBe(1));
    expect(Atomics.load(header, 1)).toBe(14);
    expect(new DataView(mailbox, 16).getBigUint64(4, true)).toBe(42n);
    local.close(); signalPort.close(); attention.close();
  } finally {
    for (const port of [broker.port1, broker.port2, connection.port2, upstream.port2, sync.port2, notices.port2]) port.close();
    vi.doUnmock("./compiler-modules.js"); vi.unstubAllGlobals();
  }
});

it.each([1, 2, 3, 4])("rejects a process launch on stale broker protocol %s", async version => {
  vi.resetModules();
  vi.doMock("./compiler-modules.js", () => ({ modules: new Promise(() => {}) }));
  const scope: { onmessage?: (event: MessageEvent<unknown>) => void } = {};
  vi.stubGlobal("self", scope); vi.stubGlobal("crossOriginIsolated", true); vi.stubGlobal("Worker", vi.fn());
  const broker = new MessageChannel(), spawn = new MessageChannel();
  try {
    await import("./broker.worker.js");
    if (scope.onmessage === undefined) throw new Error("Native broker did not install its bootstrap handler");
    scope.onmessage(new MessageEvent("message", { data: { version: 1, port: broker.port1, nonce: "stale-fixture" } }));
    const failure = new Promise<unknown>(accept => { spawn.port2.onmessage = (event: MessageEvent<unknown>) => { accept(event.data); }; spawn.port2.start(); });
    broker.port2.postMessage({ version, type: "spawn", pid: 1000, port: spawn.port1 }, [spawn.port1]);
    expect(await failure).toEqual({ version: NATIVE_BROKER_PROCESS_VERSION, type: "error", message: "Invalid native process launch" });
  } finally {
    for (const port of [broker.port1, broker.port2, spawn.port2]) port.close();
    vi.doUnmock("./compiler-modules.js"); vi.unstubAllGlobals();
  }
});

it.each([["detachedSpawnVersion", "Invalid detached spawn version"], ["timerServicesVersion", "Invalid timer service version"]])(
  "rejects an unknown %s before starting a native process", async (field, message) => {
  const { broker, connection, booted } = await spawnedProcess();
  const upstream = new MessageChannel(), sync = new MessageChannel();
  try {
    const failure = new Promise<unknown>(accept => { connection.port2.onmessage = (event: MessageEvent<unknown>) => { accept(event.data); }; connection.port2.start(); });
    connection.port2.postMessage({ version: NATIVE_BROKER_PROCESS_VERSION, type: "start", port: upstream.port1, syncPort: sync.port1, attention: null,
      value: { version: JS_PROCESS_PROTOCOL_VERSION, type: "start", port: upstream.port1, generation: 1n, id: 1n, [field]: 2, program: PROGRAM } }, [upstream.port1, sync.port1]);
    await expect(failure).resolves.toMatchObject({ type: "error", message });
    expect(booted.bootstrap).toBeUndefined();
  } finally {
    for (const port of [broker.port1, broker.port2, connection.port2, upstream.port2, sync.port2]) port.close();
    vi.doUnmock("./compiler-modules.js"); vi.unstubAllGlobals();
  }
});

it("pre-warms a bounded standby worker pool after modules load, claims ready workers first, discards malformed ones, and replenishes", async () => {
  vi.resetModules();
  const empty = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
  vi.doMock("./compiler-modules.js", () => ({ modules: Promise.resolve([empty, empty]) }));
  const scope: { onmessage?: (event: MessageEvent<unknown>) => void } = {};
  const created: FakeWorker[] = [];
  class FakeWorker {
    onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
    onerror: ((event: ErrorEvent) => void) | null = null;
    onmessageerror: (() => void) | null = null;
    terminated = false;
    posted: unknown[] = [];
    constructor() { created.push(this); }
    postMessage(value: unknown): void { this.posted.push(value); }
    terminate(): void { this.terminated = true; }
  }
  vi.stubGlobal("self", scope); vi.stubGlobal("crossOriginIsolated", true); vi.stubGlobal("Worker", FakeWorker);
  const broker = new MessageChannel(), conn1 = new MessageChannel(), upstream1 = new MessageChannel();
  const received1: unknown[] = [];
  conn1.port2.onmessage = (event: MessageEvent<unknown>) => { received1.push(event.data); }; conn1.port2.start();
  try {
    await import("./broker.worker.js");
    if (scope.onmessage === undefined) throw new Error("Native broker did not install its bootstrap handler");
    scope.onmessage(new MessageEvent("message", { data: { version: 1, port: broker.port1, nonce: "standby-fixture" } }));
    // Once modules resolve, 6 unassigned standby workers are prepared with zero guest data.
    await vi.waitFor(() => expect(created).toHaveLength(6));
    const [standby0, standby1, standby2] = created;
    if (standby0 === undefined || standby1 === undefined || standby2 === undefined) throw new Error("Expected 6 standby workers");
    expect(standby0.posted).toEqual([]);
    expect(standby1.posted).toEqual([]);
    expect(standby2.posted).toEqual([]);
    // Unexpected message before assignment discards and terminates that standby slot.
    standby0.onmessage?.(new MessageEvent("message", { data: { version: 1, type: "forged" } }));
    expect(standby0.terminated).toBe(true);
    // Mark standby2 ready (receiving stateless Wasm prewarm) and warm; claim prefers warm first.
    standby2.onmessage?.(new MessageEvent("message", { data: { version: 1, type: "worker-ready" } }));
    expect(standby2.terminated).toBe(false);
    expect(standby2.posted).toEqual([{ version: 1, type: "prewarm", compilerModule: empty, httpParserModule: empty }]);
    standby2.onmessage?.(new MessageEvent("message", { data: { version: 1, type: "worker-warm" } }));
    expect(standby2.terminated).toBe(false);
    // A spawn claims warm standby2 and replenishes the pool back up to 6 standby workers (2 new workers: total 8).
    broker.port2.postMessage({ version: NATIVE_BROKER_PROCESS_VERSION, type: "spawn", pid: 1000, port: conn1.port1 }, [conn1.port1]);
    await vi.waitFor(() => expect(created).toHaveLength(8));
    // Active worker's own duplicate/late worker-ready or worker-warm is absorbed and never forwarded upstream.
    standby2.onmessage?.(new MessageEvent("message", { data: { version: 1, type: "worker-ready" } }));
    standby2.onmessage?.(new MessageEvent("message", { data: { version: 1, type: "worker-warm" } }));
    await new Promise<void>(accept => setImmediate(accept));
    expect(received1).toEqual([]);
    // Stopping active standby2 terminates it permanently (never recycled).
    conn1.port2.postMessage({ version: NATIVE_BROKER_PROCESS_VERSION, type: "stop" });
    await vi.waitFor(() => expect(standby2.terminated).toBe(true));
    // Next spawn claims standby1 (oldest remaining) and replenishes back to 6 (total 9).
    const conn2 = new MessageChannel(), sync1 = new MessageChannel();
    broker.port2.postMessage({ version: NATIVE_BROKER_PROCESS_VERSION, type: "spawn", pid: 1001, port: conn2.port1 }, [conn2.port1]);
    await vi.waitFor(() => expect(created).toHaveLength(9));
    conn2.port2.postMessage({ version: NATIVE_BROKER_PROCESS_VERSION, type: "start", port: upstream1.port1, syncPort: sync1.port1, attention: null,
      value: { version: JS_PROCESS_PROTOCOL_VERSION, type: "start", port: upstream1.port1, generation: 1n, id: 1n, program: PROGRAM } }, [upstream1.port1, sync1.port1]);
    await vi.waitFor(() => expect(standby1.posted).toHaveLength(1));
    // Broker message error terminates active and every standby worker cleanly.
    broker.port1.onmessageerror?.(new MessageEvent("messageerror"));
    for (const worker of created) expect(worker.terminated).toBe(true);
    conn2.port2.close(); sync1.port2.close();
  } finally {
    for (const port of [broker.port1, broker.port2, conn1.port2, upstream1.port2]) port.close();
    vi.doUnmock("./compiler-modules.js"); vi.unstubAllGlobals();
  }
});

it("attaches a shared signal buffer and orders signal-notice ahead of relayed-reply for proxy launches, and refuses signal-notice on bridge launches", async () => {
  const { broker, connection, booted } = await spawnedProcess();
  const upstream = new MessageChannel(), sync = new MessageChannel();
  const upstreamMessages: unknown[] = [];
  upstream.port2.onmessage = (event: MessageEvent<unknown>) => { upstreamMessages.push(event.data); }; upstream.port2.start();
  try {
    await new Promise<void>(accept => setImmediate(accept));
    connection.port2.postMessage({ version: NATIVE_BROKER_PROCESS_VERSION, type: "start", port: upstream.port1, syncPort: sync.port1, attention: null,
      value: { version: JS_PROCESS_PROTOCOL_VERSION, type: "start", port: upstream.port1, generation: 1n, id: 1n, program: PROXY_PROGRAM } }, [upstream.port1, sync.port1]);
    await vi.waitFor(() => expect(booted.bootstrap).toBeDefined());
    const start = record(booted.bootstrap, "proxy bootstrap");
    expect(start["signals"]).toBeInstanceOf(SharedArrayBuffer);
    const local = start["port"], signalPort = start["signalPort"];
    if (!(local instanceof MessagePort) || !(signalPort instanceof MessagePort)) throw new Error("Missing local or signal port");
    const signalMessages: unknown[] = [];
    signalPort.onmessage = (event: MessageEvent<unknown>) => { signalMessages.push(event.data); }; signalPort.start();
    // Upstream signal-notice and relayed-reply arrive FIFO on syncPort: TaskSignals updates and nudge precedes reply.
    sync.port2.postMessage({ version: JS_PROCESS_PROTOCOL_VERSION, type: "signal-notice", signal: 2, interrupt: true, code: 0, sender: 1, uid: 1000, value: 0n });
    sync.port2.postMessage({ version: JS_PROCESS_PROTOCOL_VERSION, type: "relayed-reply", sequence: 7, errno: 4, value: 0n, payload: new Uint8Array() });
    await vi.waitFor(() => expect(signalMessages).toEqual([
      { version: JS_PROCESS_PROTOCOL_VERSION, type: "signal" },
      { version: JS_PROCESS_PROTOCOL_VERSION, type: "reply", sequence: 7, errno: 4, value: 0n, payload: new Uint8Array() },
    ]));
    // Local signaled message travels directly upstream to driver.ts on servicePort (which enforces proxy-only op 7).
    local.postMessage({ version: JS_PROCESS_PROTOCOL_VERSION, type: "signaled", signal: 15 });
    await vi.waitFor(() => expect(upstreamMessages).toEqual([{ version: JS_PROCESS_PROTOCOL_VERSION, type: "signaled", signal: 15 }]));
    local.close(); signalPort.close();
  } finally {
    for (const port of [broker.port1, broker.port2, connection.port2, upstream.port2, sync.port2]) port.close();
    vi.doUnmock("./compiler-modules.js"); vi.unstubAllGlobals();
  }

  // Bridge launches get signals: null and fail closed if a signal-notice arrives on syncPort.
  const bridgeCase = await spawnedProcess();
  const bridgeUpstream = new MessageChannel(), bridgeSync = new MessageChannel();
  const bridgeErrors: unknown[] = [];
  bridgeCase.connection.port2.onmessage = (event: MessageEvent<unknown>) => { bridgeErrors.push(event.data); }; bridgeCase.connection.port2.start();
  try {
    await new Promise<void>(accept => setImmediate(accept));
    bridgeCase.connection.port2.postMessage({ version: NATIVE_BROKER_PROCESS_VERSION, type: "start", port: bridgeUpstream.port1, syncPort: bridgeSync.port1, attention: null,
      value: { version: JS_PROCESS_PROTOCOL_VERSION, type: "start", port: bridgeUpstream.port1, generation: 1n, id: 1n, program: PROGRAM } }, [bridgeUpstream.port1, bridgeSync.port1]);
    await vi.waitFor(() => expect(bridgeCase.booted.bootstrap).toBeDefined());
    const start = record(bridgeCase.booted.bootstrap, "bridge bootstrap");
    expect(start["signals"]).toBeNull();
    bridgeSync.port2.postMessage({ version: JS_PROCESS_PROTOCOL_VERSION, type: "signal-notice", signal: 2, interrupt: false, code: 0, sender: 1, uid: 1000, value: 0n });
    await vi.waitFor(() => expect(bridgeErrors).toHaveLength(1));
    const local = start["port"], signalPort = start["signalPort"];
    if (local instanceof MessagePort) local.close();
    if (signalPort instanceof MessagePort) signalPort.close();
  } finally {
    for (const port of [bridgeCase.broker.port1, bridgeCase.broker.port2, bridgeCase.connection.port2, bridgeUpstream.port2, bridgeSync.port2]) port.close();
    vi.doUnmock("./compiler-modules.js"); vi.unstubAllGlobals();
  }
});
