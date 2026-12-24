import { afterEach, describe, expect, it, vi } from "vitest";
import { UserspaceVcpuPool } from "./userspace-vcpu-pool.js";
import {
  USERSPACE_VCPU_PROTOCOL_VERSION,
  decodeUserspaceVcpuAttach,
  decodeUserspaceVcpuCommand,
  wasmModuleContentKey,
} from "./userspace-vcpu-protocol.js";
import { JitCompilerClient } from "./control/jit-compiler-client.js";

class FakeWorker {
  readonly listeners = new Map<string, Set<EventListener>>();
  readonly messages: unknown[] = [];
  terminated = false;

  addEventListener(type: string, listener: EventListener): void {
    let set = this.listeners.get(type);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: EventListener): void {
    this.listeners.get(type)?.delete(listener);
  }

  postMessage(message: unknown): void {
    this.messages.push(message);
  }

  emitMessage(data: unknown): void {
    const event = new MessageEvent("message", { data });
    for (const listener of this.listeners.get("message") ?? []) listener(event);
  }

  terminate(): void {
    this.terminated = true;
  }
}

describe("UserspaceVcpuPool drain lifecycle", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("signals shutdown once, waits for secondary worker detach events, and terminates without fatal error", async () => {
    const created: FakeWorker[] = [];
    vi.stubGlobal("crossOriginIsolated", true);
    vi.stubGlobal("Worker", class MockWorker extends FakeWorker {
      constructor() {
        super();
        created.push(this);
      }
    });

    const onWake = vi.fn();
    const onFatal = vi.fn();
    const shutdown = vi.fn(() => 0);
    const pool = new UserspaceVcpuPool({
      module: new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])),
      memory: new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true }),
      source: "/oxidevm_userspace_shared.wasm",
      cpus: 3,
      target: "android-arm64",
      jitTier: "tier2",
      onWake,
      onFatal,
    });

    expect(pool.workerCount).toBe(2);
    expect(created).toHaveLength(2);
    for (const [index, worker] of created.entries()) {
      const attach = decodeUserspaceVcpuAttach(worker.messages[0]);
      expect(attach.vcpu).toBe(index + 1);
      worker.emitMessage({ version: USERSPACE_VCPU_PROTOCOL_VERSION, type: "started", vcpu: index + 1 });
    }

    let resolved = false;
    const draining = pool.drain({ exports: { oxidevm_userspace_smp_shutdown: shutdown } }, 1_000)
      .then(() => { resolved = true; });
    expect(shutdown).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    expect(resolved).toBe(false);

    created[0]?.emitMessage({ version: USERSPACE_VCPU_PROTOCOL_VERSION, type: "detached", vcpu: 1 });
    await Promise.resolve();
    expect(resolved).toBe(false);

    created[1]?.emitMessage({ version: USERSPACE_VCPU_PROTOCOL_VERSION, type: "detached", vcpu: 2 });
    await draining;
    expect(resolved).toBe(true);
    expect(shutdown).toHaveBeenCalledTimes(1);
    expect(onFatal).not.toHaveBeenCalled();
    expect(created.every(worker => worker.terminated)).toBe(true);
    expect(pool.workerCount).toBe(0);
  });

  it("records compiled WebAssembly.Module objects without eager broadcasts, advances moduleEpoch, serves pull-on-demand deltas, and skips duplicate compiles in JitCompilerClient", () => {
    const created: FakeWorker[] = [];
    vi.stubGlobal("crossOriginIsolated", true);
    vi.stubGlobal("Worker", class MockWorker extends FakeWorker {
      constructor() {
        super();
        created.push(this);
      }
    });

    const pool = new UserspaceVcpuPool({
      module: new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])),
      memory: new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true }),
      source: "/oxidevm_userspace_shared.wasm",
      cpus: 3,
      target: "x86_64",
      jitTier: "tier2",
      onWake: vi.fn(),
      onFatal: vi.fn(),
    });
    const attach1 = decodeUserspaceVcpuAttach(created[0]?.messages[0]);
    const attach2 = decodeUserspaceVcpuAttach(created[1]?.messages[0]);
    expect(attach1.moduleEpoch).toBe(attach2.moduleEpoch);
    expect(Atomics.load(attach1.moduleEpoch, 0)).toBe(0);

    // Publishing on vCPU 0 advances moduleEpoch with ZERO eager postMessages to idle workers.
    const bytesA = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
    const compiledA = new WebAssembly.Module(bytesA);
    pool.broadcastModule(bytesA, compiledA);
    expect(Atomics.load(attach1.moduleEpoch, 0)).toBe(1);
    expect(pool.lookupModule(bytesA)).toBe(compiledA);
    expect(created[0]?.messages).toHaveLength(1);
    expect(created[1]?.messages).toHaveLength(1);

    // Duplicate publish is a no-op (no epoch bump).
    pool.broadcastModule(bytesA, compiledA);
    expect(Atomics.load(attach1.moduleEpoch, 0)).toBe(1);

    // Module compiled on vCPU 1 updates the shared cache and watermark without eager broadcasts.
    const bytesB = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 0, 4, 116, 101, 115, 116]);
    const compiledB = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
    const keyB = wasmModuleContentKey(bytesB);
    created[0]?.emitMessage({
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "shared-module",
      vcpu: 1,
      key: keyB,
      module: compiledB,
    });
    expect(Atomics.load(attach1.moduleEpoch, 0)).toBe(2);
    expect(created[0]?.messages).toHaveLength(1);
    expect(created[1]?.messages).toHaveLength(1);
    expect(pool.lookupKey(keyB)).toBe(compiledB);

    // JitCompilerClient resolves cached bytes with zero worker compiles.
    const transportCreates = vi.fn();
    const client = new JitCompilerClient({
      createTransport: () => {
        transportCreates();
        throw new Error("should not spawn transport on shared module hit");
      },
      now: () => 0,
      timer: { arm: () => undefined, cancel: () => undefined },
      sharedCounter: () => null,
      sharedModules: pool,
    });
    const compileId = client.submit(bytesA.slice());
    expect(transportCreates).not.toHaveBeenCalled();
    expect(client.take()).toEqual([
      { kind: "compiled", id: compileId, module: compiledA, compileMilliseconds: 0 },
    ]);

    // Linked batch sharing stores member indices, keeps lookupKey standalone-only, and appends log.
    const linkedMod = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
    pool.publishLinkedBatch(["k0", "k1"], linkedMod, 256);
    expect(Atomics.load(attach1.moduleEpoch, 0)).toBe(3);
    expect(pool.lookupKey("k0")).toBeUndefined();
    expect(pool.lookupEntry("k0")).toEqual({
      kind: "linked",
      module: linkedMod,
      members: 2,
      memberIndex: 0,
      linkedBytes: 256,
    });
    expect(pool.lookupEntry("k1")).toEqual({
      kind: "linked",
      module: linkedMod,
      members: 2,
      memberIndex: 1,
      linkedBytes: 256,
    });
    expect(created[0]?.messages).toHaveLength(1);
    expect(created[1]?.messages).toHaveLength(1);

    // Pull-on-demand sync delivers only to the requesting worker from `fromIndex`.
    created[1]?.emitMessage({
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "sync-modules",
      vcpu: 2,
      fromIndex: 0,
    });
    expect(created[0]?.messages).toHaveLength(1);
    expect(created[1]?.messages).toHaveLength(2);
    expect(decodeUserspaceVcpuCommand(created[1]?.messages[1])).toEqual({
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "shared-module-delta",
      entries: [
        { kind: "standalone", key: wasmModuleContentKey(bytesA), module: compiledA },
        { kind: "standalone", key: keyB, module: compiledB },
        { kind: "linked", keys: ["k0", "k1"], module: linkedMod, linkedBytes: 256 },
      ],
      nextIndex: 3,
    });

    // Incremental pull from `nextIndex` returns an empty delta.
    created[1]?.emitMessage({
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "sync-modules",
      vcpu: 2,
      fromIndex: 3,
    });
    expect(decodeUserspaceVcpuCommand(created[1]?.messages[2])).toEqual({
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "shared-module-delta",
      entries: [],
      nextIndex: 3,
    });

    pool.dispose();
  });

  it("proactively hydrates started secondary workers when linked batches cross the watermark and skips duplicate sends", () => {
    const created: FakeWorker[] = [];
    vi.stubGlobal("crossOriginIsolated", true);
    vi.stubGlobal("Worker", class MockWorker extends FakeWorker {
      constructor() {
        super();
        created.push(this);
      }
    });

    const pool = new UserspaceVcpuPool({
      module: new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])),
      memory: new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true }),
      source: "/oxidevm_userspace_shared.wasm",
      cpus: 3,
      target: "android-arm64",
      jitTier: "tier2",
      onWake: vi.fn(),
      onFatal: vi.fn(),
    });
    const mod = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
    // Only vCPU 1 has sent `started`; vCPU 2 has not started yet.
    created[0]?.emitMessage({ version: USERSPACE_VCPU_PROTOCOL_VERSION, type: "started", vcpu: 1 });

    // 3 small linked batches stay below the batch (4) and member (128) watermarks.
    pool.publishLinkedBatch(["a0", "a1"], mod, 128);
    pool.publishLinkedBatch(["b0", "b1"], mod, 128);
    pool.publishLinkedBatch(["c0", "c1"], mod, 128);
    expect(created[0]?.messages).toHaveLength(1);
    expect(created[1]?.messages).toHaveLength(1);

    // 4th linked batch crosses the watermark and proactively hydrates vCPU 1 only.
    pool.publishLinkedBatch(["d0", "d1"], mod, 128);
    expect(created[0]?.messages).toHaveLength(2);
    expect(created[1]?.messages).toHaveLength(1);
    const delta1 = decodeUserspaceVcpuCommand(created[0]?.messages[1]);
    expect(delta1.type).toBe("shared-module-delta");
    if (delta1.type === "shared-module-delta") {
      expect(delta1.entries).toHaveLength(4);
      expect(delta1.nextIndex).toBe(4);
    }

    // Late-starting vCPU 2 receives the accumulated warm batches as soon as it reports `started`.
    created[1]?.emitMessage({ version: USERSPACE_VCPU_PROTOCOL_VERSION, type: "started", vcpu: 2 });
    expect(created[1]?.messages).toHaveLength(2);
    const delta2 = decodeUserspaceVcpuCommand(created[1]?.messages[1]);
    expect(delta2.type).toBe("shared-module-delta");
    if (delta2.type === "shared-module-delta") {
      expect(delta2.entries).toHaveLength(4);
      expect(delta2.nextIndex).toBe(4);
    }

    pool.dispose();
  });

  it("broadcasts AOT index and compiled packs to all active secondary vCPU workers", () => {
    const created: FakeWorker[] = [];
    vi.stubGlobal("crossOriginIsolated", true);
    vi.stubGlobal("Worker", class MockWorker extends FakeWorker {
      constructor() {
        super();
        created.push(this);
      }
    });

    const pool = new UserspaceVcpuPool({
      module: new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])),
      memory: new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true }),
      source: "/oxidevm_userspace_shared.wasm",
      cpus: 3,
      target: "android-arm64",
      jitTier: "tier2",
      onWake: vi.fn(),
      onFatal: vi.fn(),
    });
    const packMod = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
    const sha = "cd".repeat(32);
    const indexBytes = new Uint8Array(64);
    indexBytes.set([0x4f, 0x58, 0x41, 0x49]);
    pool.publishAotIndex(indexBytes, "aarch64", 1n);
    pool.publishAotPack({
      sha256: sha,
      sourceSha256: "ef".repeat(32),
      phase: "command",
      bytes: 512,
      memberCount: 2,
      score: 8,
      isa: "aarch64",
      module: packMod,
    });
    for (const worker of created) {
      expect(worker.messages).toHaveLength(3);
      expect(decodeUserspaceVcpuCommand(worker.messages[1]).type).toBe("aot-index-ready");
      expect(decodeUserspaceVcpuCommand(worker.messages[2]).type).toBe("aot-pack-ready");
    }

    const sha2 = "12".repeat(32);
    pool.publishAotPack({
      sha256: sha2,
      sourceSha256: "ef".repeat(32),
      phase: "ready",
      bytes: 256,
      memberCount: 1,
      score: 4,
      isa: "aarch64",
      module: packMod,
    });
    for (const worker of created) {
      expect(worker.messages).toHaveLength(4);
      const msg = decodeUserspaceVcpuCommand(worker.messages[3]);
      expect(msg.type).toBe("aot-pack-ready");
      if (msg.type === "aot-pack-ready") expect(msg.sha256).toBe(sha2);
    }

    pool.dispose();
  });
});
