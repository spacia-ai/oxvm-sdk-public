import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { VMError } from "../errors.js";
import { inlineTranslatorClient } from "./control/jit-translator.test-support.js";
import { engineModulePath } from "./engine-wasm.test-support.js";
import type { CheckpointInput } from "./userspace-checkpoint.js";
import { instantiateRuntime } from "./userspace-runtime.js";
import { mountTestRuntime, runRingTurn, spawnRing, termination, traceRingElf } from "./userspace-tier2.test-support.js";

// The shared Userspace engine is a separate build; without it these tests have nothing to run.
const SHARED_ENGINE = (() => {
  try {
    const path = engineModulePath("oxidevm_userspace_shared.wasm");
    return existsSync(path) ? path : undefined;
  } catch {
    return undefined;
  }
})();
const RING_EXIT = Number(4_000_000n * 4_000_001n / 2n & 255n);

async function sharedRuntime() {
  if (SHARED_ENGINE === undefined) throw new Error("the shared Userspace engine is not staged");
  const bytes = new Uint8Array(await readFile(SHARED_ENGINE));
  const { translator, client } = inlineTranslatorClient();
  const runtime = await instantiateRuntime(await WebAssembly.compile(bytes.buffer), "translator", { kind: "disabled" }, "batched", undefined, client);
  mountTestRuntime(runtime, 1);
  return { runtime, translator };
}

type SharedRuntime = Awaited<ReturnType<typeof sharedRuntime>>["runtime"];

/** Offload counters of `oxidevm_jit_emission_metric`; 16 and up are the discards by reason. */
function offload(runtime: SharedRuntime) {
  const metric = runtime.instance.exports["oxidevm_jit_emission_metric"];
  if (typeof metric !== "function") throw new Error("the engine has no offload counters");
  const read = (selector: number): bigint => {
    const value: unknown = Reflect.apply(metric, undefined, [selector]);
    if (typeof value !== "bigint") throw new Error("offload counter is not a bigint");
    return value;
  };
  let discarded = 0n;
  for (let selector = 16; read(selector) !== -1n; selector += 1) discarded += read(selector);
  return { submitted: read(0), cached: read(2), outstanding: read(4), discarded };
}

function runRing(runtime: SharedRuntime, betweenTurns: () => void): void {
  const pid = spawnRing(runtime, traceRingElf());
  for (let turns = 0; turns < 100_000 && termination(runtime, pid) === 0xffff_ffff; turns += 1) {
    runRingTurn(runtime);
    betweenTurns();
  }
  expect(termination(runtime, pid)).toBe(RING_EXIT);
}

it.skipIf(SHARED_ENGINE === undefined)("installs the modules a translator instance wrote and compiled", async () => {
  const { runtime, translator } = await sharedRuntime();
  try {
    expect(runtime.memory.buffer).toBeInstanceOf(SharedArrayBuffer);
    translator.start();
    runRing(runtime, () => { translator.pump(); });
    const counters = offload(runtime);
    expect(translator.translated).toBeGreaterThan(0);
    expect(counters.cached).toBeGreaterThan(0n);
    expect(counters.submitted).toBe(counters.cached + counters.discarded + counters.outstanding);
    expect(runtime.core.jitHealth.state).toBe("active");
    // Every module the guest ran came from the translator: none was compiled on its thread.
    expect(runtime.core.traceProfile.worker.synchronousCompiles).toBe(0);
    expect(runtime.core.jitBlocks.size).toBeGreaterThan(0);
  } finally { await runtime.jitRuntime.dispose(); }
}, 60_000);

it.skipIf(SHARED_ENGINE === undefined)("installs the members of a linked module from one instance", async () => {
  const { runtime, translator } = await sharedRuntime();
  try {
    translator.start();
    let turns = 0;
    // Regions pile up while the translator is away, so its next run links them.
    runRing(runtime, () => { if (++turns % 8 === 0) translator.pump(); });
    expect(translator.linkedBatches).toBeGreaterThan(0);
    const linked = [...runtime.core.jitBlocks.values()].filter(block => block.artifact.kind === "linked");
    expect(linked.length).toBeGreaterThan(1);
    const counters = offload(runtime);
    expect(counters.submitted).toBe(counters.cached + counters.discarded + counters.outstanding);
    expect(runtime.core.traceProfile.worker.synchronousCompiles).toBe(0);
  } finally { await runtime.jitRuntime.dispose(); }
}, 60_000);

it.skipIf(SHARED_ENGINE === undefined)("installs standalone modules when the translator takes one region at a time", async () => {
  const { runtime, translator } = await sharedRuntime();
  try {
    translator.start();
    runRing(runtime, () => { translator.pump(1); });
    expect(translator.translated).toBeGreaterThan(0);
    expect(translator.linkedBatches).toBe(0);
    expect(runtime.core.traceProfile.worker.synchronousCompiles).toBe(0);
  } finally { await runtime.jitRuntime.dispose(); }
}, 60_000);

it.skipIf(SHARED_ENGINE === undefined)("translates on the guest's thread until the translator has started", async () => {
  const { runtime, translator } = await sharedRuntime();
  try {
    // Expected failure: the worker never reports that it started.
    runRing(runtime, () => { translator.pump(); });
    expect(offload(runtime).submitted).toBe(0n);
    expect(runtime.core.traceProfile.worker.synchronousCompiles).toBeGreaterThan(0);
  } finally { await runtime.jitRuntime.dispose(); }
}, 60_000);

it.skipIf(SHARED_ENGINE === undefined)("stops the machine when the translator dies after engine code ran in it", async () => {
  const { runtime, translator } = await sharedRuntime();
  try {
    translator.start();
    let turns = 0;
    // Boundary: the translator answers nothing, then dies while regions wait for it.
    let failure: unknown;
    try { runRing(runtime, () => { if (++turns === 40) translator.crash(); }); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(VMError);
    expect(failure instanceof VMError ? [failure.code, failure.detail?.["reason"]] : []).toEqual(["VM_FAULT", "jit-translator-failed"]);
    expect(offload(runtime).submitted).toBeGreaterThan(0n);
    expect(translator.terminated).toBe(true);
  } finally { await runtime.jitRuntime.dispose(); }
}, 60_000);

it.skipIf(SHARED_ENGINE === undefined)("translates on the guest's thread when the translator's instance cannot be created", async () => {
  const { runtime, translator } = await sharedRuntime();
  try {
    translator.failToInstantiate();
    runRing(runtime, () => { translator.pump(); });
    expect(offload(runtime).submitted).toBe(0n);
    expect(runtime.core.traceProfile.worker.synchronousCompiles).toBeGreaterThan(0);
    expect(translator.terminated).toBe(true);
  } finally { await runtime.jitRuntime.dispose(); }
}, 60_000);

it.skipIf(SHARED_ENGINE === undefined)("degrades the JIT when the browser refuses a translated module", async () => {
  const { runtime, translator } = await sharedRuntime();
  try {
    translator.start();
    translator.refuseCompiles = true;
    runRing(runtime, () => { translator.pump(); });
    expect(runtime.core.jitHealth.state).not.toBe("active");
    expect(offload(runtime).outstanding).toBe(0n);
  } finally { await runtime.jitRuntime.dispose(); }
}, 60_000);

function input(chunks: readonly Uint8Array[]): CheckpointInput {
  return { bytes: chunks.reduce((total, bytes) => total + bytes.length, 0),
    frames: (async function* () { for (const chunk of chunks) yield await Promise.resolve(chunk); })(), retire: () => Promise.resolve() };
}

it.skipIf(SHARED_ENGINE === undefined)("drops the regions a translator holds when a restore point replaces the machine", async () => {
  const { runtime, translator } = await sharedRuntime();
  try {
    translator.start();
    const pid = spawnRing(runtime, traceRingElf());
    // The translator answers nothing, so regions are pending when the machine is captured.
    for (let turns = 0; turns < 200 && offload(runtime).outstanding === 0n; turns += 1) runRingTurn(runtime);
    expect(offload(runtime).outstanding).toBeGreaterThan(0n);
    expect(termination(runtime, pid)).toBe(0xffff_ffff);

    runtime.checkpoints.pauseClock();
    const capture = runtime.checkpoints.beginCapture(new Uint8Array(32));
    const chunks: { graph: Uint8Array[]; payloads: Uint8Array[] } = { graph: [], payloads: [] };
    await capture.transfer((area, _index, bytes) => { chunks[area].push(bytes); return Promise.resolve(); });
    capture.finish(true);
    runtime.checkpoints.resumeClock();
    runtime.checkpoints.pauseClock();
    const restore = runtime.checkpoints.beginRestore(new Uint8Array(32));
    await restore.read(input(chunks.graph), input(chunks.payloads));
    restore.complete();
    runtime.checkpoints.resumeClock();

    // The restored machine waits on none of them, and their late results change nothing.
    const restored = offload(runtime);
    expect(restored.outstanding).toBe(0n);
    expect(restored.submitted).toBe(restored.cached + restored.discarded);
    translator.pump();
    for (let turns = 0; turns < 100_000 && termination(runtime, pid) === 0xffff_ffff; turns += 1) {
      runRingTurn(runtime);
      translator.pump();
    }
    expect(termination(runtime, pid)).toBe(RING_EXIT);
    const counters = offload(runtime);
    expect(counters.cached).toBeGreaterThan(0n);
    expect(counters.submitted).toBe(counters.cached + counters.discarded + counters.outstanding);
    expect(runtime.core.jitHealth.state).toBe("active");
  } finally { await runtime.jitRuntime.dispose(); }
}, 60_000);
