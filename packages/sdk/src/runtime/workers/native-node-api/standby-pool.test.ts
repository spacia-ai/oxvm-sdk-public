import { expect, it } from "vitest";

import {
  isWorkerReady,
  isWorkerWarm,
  NATIVE_WORKER_PREWARM_VERSION,
  NativeStandbyPool,
  STANDBY_POOL_TARGET,
  type PrewarmModules,
} from "./standby-pool.js";

class FakeWorker {
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  terminated = false;
  readonly posted: unknown[] = [];
  readonly name: string;

  constructor(name: string) {
    this.name = name;
  }

  postMessage(value: unknown): void {
    this.posted.push(value);
  }

  terminate(): void {
    this.terminated = true;
  }

  emit(data: unknown): void {
    this.onmessage?.(new MessageEvent("message", { data }));
  }
}

function emptyModules(): PrewarmModules {
  const empty = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
  return {
    compilerModule: empty,
    httpParserModule: empty,
    brotliModule: null,
    sqliteModule: null,
    zstdModule: null,
    fastCodecsModule: empty,
  };
}

it("fills up to STANDBY_POOL_TARGET, completes 2-phase prewarm, prefers warm > warming > ready > booting, and respects maxProcesses", () => {
  const created: FakeWorker[] = [];
  const pool = new NativeStandbyPool(name => {
    const worker = new FakeWorker(name);
    created.push(worker);
    return worker;
  }, 8);

  expect(STANDBY_POOL_TARGET).toBe(6);
  const modules = emptyModules();
  pool.enable(0, modules);
  expect(created).toHaveLength(6);
  expect(pool.size).toBe(6);
  for (const worker of created) expect(worker.posted).toEqual([]);

  // Slot 4 becomes warm, slot 3 becomes warming, slot 2 stays booting.
  const slot2 = created[2];
  const slot3 = created[3];
  const slot4 = created[4];
  if (slot2 === undefined || slot3 === undefined || slot4 === undefined) throw new Error("Missing standby slots");

  slot3.emit({ version: 1, type: "worker-ready" });
  expect(slot3.posted).toEqual([
    {
      version: NATIVE_WORKER_PREWARM_VERSION,
      type: "prewarm",
      compilerModule: modules.compilerModule,
      httpParserModule: modules.httpParserModule,
      fastCodecsModule: modules.fastCodecsModule,
    },
  ]);

  slot4.emit({ version: 1, type: "worker-ready" });
  slot4.emit({ version: NATIVE_WORKER_PREWARM_VERSION, type: "worker-warm" });

  // Warm slot 4 is claimed first.
  expect(pool.claim(100)).toBe(slot4);
  // Warming slot 3 is claimed second (before booting slots).
  expect(pool.claim(101)).toBe(slot3);
  // Filling with reserved=5 respects maxProcesses=8 (only 3 standby slots total allowed).
  pool.fill(5);
  expect(pool.size).toBe(4); // already had 4 slots; does not exceed target or spawn extra
  expect(pool.claim(102)).toBe(created[0]);
  expect(pool.claim(103)).toBe(created[1]);
  pool.fill(5);
  expect(pool.size).toBe(3); // 5 reserved + 3 standby == maxProcesses 8

  pool.dispose();
  expect(pool.size).toBe(0);
  expect(slot2.terminated).toBe(true);
});

it("discards and terminates standby workers on forged, duplicate, or out-of-order messages", () => {
  const created: FakeWorker[] = [];
  const pool = new NativeStandbyPool(name => {
    const worker = new FakeWorker(name);
    created.push(worker);
    return worker;
  }, 16, 3);

  const modules = emptyModules();
  pool.enable(0, modules);
  const [w0, w1, w2] = created;
  if (w0 === undefined || w1 === undefined || w2 === undefined) throw new Error("Missing slots");

  // Forged message while booting terminates immediately.
  w0.emit({ version: 1, type: "worker-warm" });
  expect(w0.terminated).toBe(true);

  // Unexpected message while warming terminates immediately.
  w1.emit({ version: 1, type: "worker-ready" });
  w1.emit({ version: 1, type: "worker-ready" });
  expect(w1.terminated).toBe(true);

  // Duplicate message after warm terminates immediately.
  w2.emit({ version: 1, type: "worker-ready" });
  w2.emit({ version: NATIVE_WORKER_PREWARM_VERSION, type: "worker-warm" });
  expect(w2.terminated).toBe(false);
  w2.emit({ version: NATIVE_WORKER_PREWARM_VERSION, type: "worker-warm" });
  expect(w2.terminated).toBe(true);
  expect(pool.size).toBe(0);

  // Claiming from an empty pool spawns a fresh cold worker named for the PID.
  const cold = pool.claim(4242);
  expect(cold.name).toBe("oxidevm-native-js-4242");
});

it("validates worker-ready and worker-warm frames with exact keys", () => {
  expect(isWorkerReady({ version: 1, type: "worker-ready" })).toBe(true);
  expect(isWorkerWarm({ version: 1, type: "worker-warm" })).toBe(true);
  expect(() => isWorkerReady({ version: 1, type: "worker-ready", extra: true })).toThrow();
  expect(() => isWorkerWarm({ version: 1, type: "worker-warm", extra: true })).toThrow();
  expect(isWorkerWarm({ version: 2, type: "worker-warm" })).toBe(false);
});
