import { afterEach, describe, expect, it, vi } from "vitest";
import { UserspaceVcpuPool } from "./userspace-vcpu-pool.js";
import { USERSPACE_VCPU_PROTOCOL_VERSION, decodeUserspaceVcpuAttach } from "./userspace-vcpu-protocol.js";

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
});
