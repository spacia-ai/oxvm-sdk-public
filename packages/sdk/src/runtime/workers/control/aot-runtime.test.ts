import { describe, expect, it } from "vitest";

import {
  AOT_COMPILER_PROTOCOL_VERSION,
  type AotCompilerRequest,
  decodeAotCompilerRequest,
} from "./aot-compiler-protocol.js";
import { AotRuntime, compareAotPackPriority } from "./aot-runtime.js";
import { recordingCore } from "./core.test-support.js";

const EMPTY_WASM = new WebAssembly.Module(new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
]));

class FakeCompilerWorker {
  readonly sent: AotCompilerRequest[] = [];
  terminated = false;
  readonly #listeners = new Map<string, Set<(event: Event) => void>>();

  postMessage(message: unknown): void {
    this.sent.push(decodeAotCompilerRequest(message));
  }

  terminate(): void {
    this.terminated = true;
  }

  addEventListener(type: "message" | "error" | "messageerror", listener: (event: Event) => void): void {
    let set = this.#listeners.get(type);
    if (set === undefined) {
      set = new Set();
      this.#listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: "message" | "error" | "messageerror", listener: (event: Event) => void): void {
    this.#listeners.get(type)?.delete(listener);
  }

  emitCompiled(request: AotCompilerRequest): void {
    const event = new MessageEvent("message", {
      data: {
        version: AOT_COMPILER_PROTOCOL_VERSION,
        type: "compiled",
        id: request.id,
        runtimeEpoch: request.runtimeEpoch,
        catalogGeneration: request.catalogGeneration,
        sha256: request.sha256,
        module: EMPTY_WASM,
        fetchMilliseconds: 1,
        hashMilliseconds: 1,
        compileMilliseconds: 2,
      },
    });
    for (const listener of this.#listeners.get("message") ?? []) listener(event);
  }

  emitError(): void {
    const event = new Event("error");
    for (const listener of this.#listeners.get("error") ?? []) listener(event);
  }
}

function buildUserspaceOxaiIndex(
  packDigests: readonly string[],
  packBytes: number,
  sharedMemory: boolean,
): Uint8Array {
  const packCount = packDigests.length;
  const sourceOffset = 64;
  const packOffset = sourceOffset + 40;
  const memberOffset = packOffset + packCount * 48;
  const spanOffset = memberOffset + packCount * 64;
  const dataOffset = spanOffset + packCount * 48;
  const sourceAnchorLength = 64;
  const bytes = new Uint8Array(dataOffset + sourceAnchorLength + 1);
  const view = new DataView(bytes.buffer);
  bytes.set([0x4f, 0x58, 0x41, 0x49]);
  view.setUint16(4, 3, true); // OXAI v3
  view.setUint16(6, 64, true);
  view.setUint32(8, bytes.byteLength, true);
  view.setUint16(12, 1, true);
  view.setUint16(14, packCount, true);
  view.setUint32(16, packCount, true);
  view.setUint32(20, packCount, true);
  view.setUint32(24, sourceAnchorLength + 1, true);
  view.setUint32(28, sourceOffset, true);
  view.setUint32(32, packOffset, true);
  view.setUint32(36, memberOffset, true);
  view.setUint32(40, spanOffset, true);
  view.setUint32(44, dataOffset, true);
  view.setUint8(48, 1); // userspace
  view.setUint8(49, sharedMemory ? 0x05 : 0x01); // flatWindow + optional sharedMemory
  bytes.fill(1, sourceOffset, sourceOffset + 32);
  view.setUint32(sourceOffset + 32, 0, true);
  view.setUint16(sourceOffset + 36, sourceAnchorLength, true);
  view.setUint16(sourceOffset + 38, 1, true);
  bytes.set([0x7f, 0x45, 0x4c, 0x46], dataOffset);
  bytes[dataOffset + sourceAnchorLength] = 0x90;

  let fnv = 0xcbf29ce484222325n;
  fnv = ((fnv ^ 0x90n) * 0x100000001b3n) & 0xffff_ffff_ffff_ffffn;

  for (let i = 0; i < packCount; i += 1) {
    const pOff = packOffset + i * 48;
    const sha = packDigests[i] ?? "00".repeat(32);
    for (let b = 0; b < 32; b += 1) {
      bytes[pOff + b] = Number.parseInt(sha.slice(b * 2, b * 2 + 2), 16);
    }
    view.setUint16(pOff + 32, 0, true); // sourceIndex
    view.setUint8(pOff + 34, 0); // phase: command
    view.setUint32(pOff + 36, i, true); // memberStart
    view.setUint16(pOff + 40, 1, true); // memberCount
    view.setUint32(pOff + 44, packBytes, true);

    const mOff = memberOffset + i * 64;
    view.setUint16(mOff, 0, true); // sourceIndex
    view.setUint16(mOff + 2, i, true); // packIndex
    view.setUint16(mOff + 4, 0, true); // packMemberIndex
    view.setUint8(mOff + 6, 3); // profile
    view.setUint8(mOff + 7, 1); // capabilityRevision
    view.setUint32(mOff + 8, 1, true); // codeAttributes
    const entryOffset = BigInt(0x100 + i * 0x10);
    view.setBigUint64(mOff + 12, entryOffset, true);
    view.setBigUint64(mOff + 20, fnv, true);
    view.setUint16(mOff + 28, 1, true); // instructionCount
    view.setUint16(mOff + 30, 1, true); // spanCount
    view.setUint32(mOff + 32, i, true); // spanStart
    view.setBigUint64(mOff + 36, BigInt(10 + i), true);

    const sOff = spanOffset + i * 48;
    view.setBigUint64(sOff, entryOffset, true);
    view.setUint32(sOff + 8, sourceAnchorLength, true);
    view.setUint16(sOff + 12, 1, true);
    view.setUint32(sOff + 16, 1, true);
    view.setUint16(sOff + 20, 2, true);
    view.setBigUint64(sOff + 24, entryOffset + 1n, true);
    view.setBigUint64(sOff + 40, entryOffset, true);
  }
  return bytes;
}

describe("AOT prewarm priority", () => {
  it("compiles the hottest pack within a phase before colder content", () => {
    const packs = [
      { phase: "first-request" as const, score: 100, sha256: "a".repeat(64) },
      { phase: "ready" as const, score: 10, sha256: "b".repeat(64) },
      { phase: "ready" as const, score: 50, sha256: "c".repeat(64) },
    ];

    expect(packs.toSorted(compareAotPackPriority).map((pack) => pack.sha256[0])).toEqual([
      "c",
      "b",
      "a",
    ]);
  });

  it("fans out pack compilation across a bounded worker pool, propagates sharedMemory, and terminates idle workers", () => {
    const workers: FakeCompilerWorker[] = [];
    const runtime = new AotRuntime({
      mode: "userspace",
      maxWorkers: 2,
      codeCacheScope: null,
      factory: () => {
        const worker = new FakeCompilerWorker();
        workers.push(worker);
        return worker;
      },
    });
    const { core } = recordingCore();
    const digests = ["11".repeat(32), "22".repeat(32), "33".repeat(32), "44".repeat(32)];
    const sourceSha256 = "01".repeat(32);
    const index = buildUserspaceOxaiIndex(digests, 1024, true);

    runtime.configure(core, {
      kind: "ready",
      catalogUrl: "https://example.test/aot/catalog.json",
      catalogSha256: "aa".repeat(32),
      machineSha256: "bb".repeat(32),
      indexSha256: "cc".repeat(32),
      coreRuntimeKey: core.runtimeKey,
      keyId: "test-key",
      signatureVerified: true as const,
      index,
      packs: digests.map((sha256, idx) => ({
        url: `https://example.test/aot/pack-${String(idx)}.wasm`,
        sha256,
        sourceSha256,
        phase: "command" as const,
        bytes: 1024,
        memberCount: 1,
        score: (idx + 1) * 10,
      })),
    }, { flatWindowMode: true, sharedMemory: true });

    expect(workers).toHaveLength(2);
    // Round-robin dispatch across 2 workers: highest scores ("44", "33") go first to worker 0 and worker 1.
    expect(workers[0]?.sent.map((req) => req.sha256.slice(0, 2))).toEqual(["44", "22"]);
    expect(workers[1]?.sent.map((req) => req.sha256.slice(0, 2))).toEqual(["33", "11"]);
    expect(workers[0]?.sent.every((req) => req.sharedMemory)).toBe(true);
    expect(workers[1]?.sent.every((req) => req.sharedMemory)).toBe(true);
    expect(workers.every((worker) => !worker.terminated)).toBe(true);

    for (const worker of workers) {
      for (const req of worker.sent) worker.emitCompiled(req);
    }

    const status = runtime.status();
    expect(status.kind).toBe("configured");
    expect(status.packs.every((pack) => pack.state === "compiled")).toBe(true);
    expect(workers.every((worker) => worker.terminated)).toBe(true);
  });

  it("terminates the entire worker pool and marks pending packs failed on a worker error", () => {
    const workers: FakeCompilerWorker[] = [];
    const runtime = new AotRuntime({
      mode: "userspace",
      maxWorkers: 2,
      codeCacheScope: null,
      factory: () => {
        const worker = new FakeCompilerWorker();
        workers.push(worker);
        return worker;
      },
    });
    const { core } = recordingCore();
    const digests = ["11".repeat(32), "22".repeat(32)];
    const sourceSha256 = "01".repeat(32);
    const index = buildUserspaceOxaiIndex(digests, 1024, false);

    runtime.configure(core, {
      kind: "ready",
      catalogUrl: "https://example.test/aot/catalog.json",
      catalogSha256: "aa".repeat(32),
      machineSha256: "bb".repeat(32),
      indexSha256: "cc".repeat(32),
      coreRuntimeKey: core.runtimeKey,
      keyId: "test-key",
      signatureVerified: true as const,
      index,
      packs: digests.map((sha256, idx) => ({
        url: `https://example.test/aot/pack-${String(idx)}.wasm`,
        sha256,
        sourceSha256,
        phase: "command" as const,
        bytes: 1024,
        memberCount: 1,
        score: (idx + 1) * 10,
      })),
    }, { flatWindowMode: true, sharedMemory: false });

    expect(workers).toHaveLength(2);
    workers[0]?.emitError();

    expect(workers.every((worker) => worker.terminated)).toBe(true);
    expect(runtime.status().packs.every((pack) => pack.state === "failed")).toBe(true);
  });

  it("enforces monotonic smpCoherent compatibility and broadcasts compiled packs to shadow secondary runtimes", () => {
    const workers: FakeCompilerWorker[] = [];
    const compiledBroadcasts: string[] = [];
    const runtime = new AotRuntime({
      mode: "userspace",
      maxWorkers: 1,
      codeCacheScope: null,
      factory: () => {
        const worker = new FakeCompilerWorker();
        workers.push(worker);
        return worker;
      },
    });
    runtime.setOnPackCompiled((pack) => compiledBroadcasts.push(pack.sha256));
    const { core } = recordingCore();
    const digests = ["11".repeat(32)];
    const sourceSha256 = "01".repeat(32);

    // Non-SMP index MUST fail closed on an SMP-coherent (4-CPU) runtime.
    const nonSmpIndex = buildUserspaceOxaiIndex(digests, 1024, true);
    const makeConfig = (index: Uint8Array) => ({
      kind: "ready" as const,
      catalogUrl: "https://example.test/aot/catalog.json",
      catalogSha256: "aa".repeat(32),
      machineSha256: "bb".repeat(32),
      indexSha256: "cc".repeat(32),
      coreRuntimeKey: core.runtimeKey,
      keyId: "test-key",
      signatureVerified: true as const,
      index,
      packs: digests.map((sha256) => ({
        url: `https://example.test/aot/${sha256}.wasm`,
        sha256,
        sourceSha256,
        phase: "command" as const,
        bytes: 1024,
        memberCount: 1,
        score: 10,
      })),
    });
    runtime.configure(core, makeConfig(nonSmpIndex), {
      isa: "x86_64",
      flatWindowMode: true,
      smpCoherent: true,
      sharedMemory: true,
    });
    expect(runtime.status().kind).toBe("disabled");
    expect(runtime.status().reason).toBe("invalid-catalog");

    // Monotonic: an smpCoherent=true index IS accepted on BOTH 1-CPU (smpCoherent: false) and 4-CPU.
    const smpIndex = buildUserspaceOxaiIndex(digests, 1024, true);
    smpIndex[49] = 0x07; // flatWindow + smpCoherent + sharedMemory
    runtime.configure(core, makeConfig(smpIndex), {
      isa: "x86_64",
      flatWindowMode: true,
      smpCoherent: false,
      sharedMemory: true,
    });
    expect(runtime.status().kind).toBe("configured");
    const req = workers[0]?.sent[0];
    if (req === undefined) throw new Error("expected compile request");
    workers[0]?.emitCompiled(req);
    expect(compiledBroadcasts).toEqual(digests);
    expect(runtime.lookupCompiledModule(digests[0] ?? "")).toBe(EMPTY_WASM);

    // Secondary vCPU shadow hydration receives the broadcast index + compiled pack.
    const broadcast = runtime.catalogBroadcast();
    if (broadcast === undefined) throw new Error("expected catalog broadcast");
    expect(broadcast.isa).toBe("x86_64");
    expect(broadcast.packs).toHaveLength(1);
    const secondary = new AotRuntime({ mode: "userspace", codeCacheScope: null });
    expect(secondary.configureSecondaryShadow(broadcast.indexBytes, broadcast.isa, broadcast.catalogGeneration)).toBe(true);
    for (const pack of broadcast.packs) secondary.receiveBroadcastPack(pack);
    expect(secondary.lookupCompiledModule(digests[0] ?? "")).toBe(EMPTY_WASM);
  });

  it("synchronizes catalogGeneration from Rust oxidevm_jit_aot_catalog_generation export", () => {
    const workers: FakeCompilerWorker[] = [];
    const runtime = new AotRuntime({
      mode: "userspace",
      maxWorkers: 1,
      codeCacheScope: null,
      factory: () => {
        const worker = new FakeCompilerWorker();
        workers.push(worker);
        return worker;
      },
    });
    const { core } = recordingCore();
    const exportsWithGen: Readonly<Record<string, unknown>> = new Proxy(core.exports, {
      get(target, prop, receiver): unknown {
        if (prop === "oxidevm_jit_aot_catalog_generation") return () => 7n;
        return Reflect.get(target, prop, receiver);
      },
    });
    const coreWithGen = { ...core, exports: exportsWithGen };
    const digests = ["11".repeat(32)];
    const index = buildUserspaceOxaiIndex(digests, 1024, false);
    runtime.configure(coreWithGen, {
      kind: "ready",
      catalogUrl: "https://example.test/aot/catalog.json",
      catalogSha256: "aa".repeat(32),
      machineSha256: "bb".repeat(32),
      indexSha256: "cc".repeat(32),
      coreRuntimeKey: coreWithGen.runtimeKey,
      keyId: "test-key",
      signatureVerified: true as const,
      index,
      packs: [{
        url: "https://example.test/aot/pack-0.wasm",
        sha256: digests[0] ?? "",
        sourceSha256: "01".repeat(32),
        phase: "command" as const,
        bytes: 1024,
        memberCount: 1,
        score: 10,
      }],
    }, { isa: "x86_64", flatWindowMode: true, sharedMemory: false });

    const req = workers[0]?.sent[0];
    if (req === undefined) throw new Error("expected compile request");
    expect(req.catalogGeneration).toBe(7n);
    workers[0]?.emitCompiled(req);
    expect(runtime.catalogBroadcast()?.catalogGeneration).toBe(7n);
  });

  it("hydrates Tier A packs at full depth then throttles Tier B background packs and releases excess workers", () => {
    const workers: FakeCompilerWorker[] = [];
    const compiled: string[] = [];
    const runtime = new AotRuntime({
      mode: "userspace",
      maxWorkers: 6,
      codeCacheScope: null,
      factory: () => {
        const worker = new FakeCompilerWorker();
        workers.push(worker);
        return worker;
      },
    });
    runtime.setOnPackCompiled((pack) => compiled.push(pack.sha256));
    const { core } = recordingCore();
    const digests = Array.from({ length: 20 }, (_, i) => i.toString(16).padStart(2, "0").repeat(32));
    const sourceSha256 = "01".repeat(32);
    const index = buildUserspaceOxaiIndex(digests, 1024, true);

    runtime.configure(core, {
      kind: "ready",
      catalogUrl: "https://example.test/aot/catalog.json",
      catalogSha256: "aa".repeat(32),
      machineSha256: "bb".repeat(32),
      indexSha256: "cc".repeat(32),
      coreRuntimeKey: core.runtimeKey,
      keyId: "test-key",
      signatureVerified: true as const,
      index,
      packs: digests.map((sha256, idx) => ({
        url: `https://example.test/aot/pack-${String(idx)}.wasm`,
        sha256,
        sourceSha256,
        phase: "command" as const,
        bytes: 1024,
        memberCount: 1,
        score: (idx + 1) * 10,
      })),
    }, { flatWindowMode: true, sharedMemory: true });

    // 6 workers spawned for Tier A (top 16), 2 inflight per worker = 12 dispatched immediately.
    expect(workers).toHaveLength(6);
    expect(runtime.tierAReady()).toBe(false);
    expect(workers.reduce((sum, w) => sum + w.sent.length, 0)).toBe(12);

    // Finish all Tier A requests (top 16 packs).
    const tierAShas = new Set(digests.slice(-16));
    const completed = new Set<number>();
    while (!runtime.tierAReady()) {
      for (const worker of workers) {
        for (const req of [...worker.sent]) {
          if (!completed.has(req.id) && tierAShas.has(req.sha256)) {
            completed.add(req.id);
            worker.emitCompiled(req);
          }
        }
      }
    }
    expect(runtime.tierAReady()).toBe(true);
    // Excess workers 4 and 5 are terminated once idle in Tier B.
    for (const worker of workers) {
      for (const req of [...worker.sent]) {
        if (!completed.has(req.id)) {
          completed.add(req.id);
          worker.emitCompiled(req);
        }
      }
    }
    expect(compiled).toHaveLength(20);
    expect(workers.every((worker) => worker.terminated)).toBe(true);
  });
});
