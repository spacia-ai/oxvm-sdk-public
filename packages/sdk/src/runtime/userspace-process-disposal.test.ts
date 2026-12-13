import { afterEach, describe, expect, it, vi } from "vitest";
import { UserspaceProcessBackend } from "./userspace-process.js";
import { integer, record } from "./decode.js";
import { PROTOCOL_VERSION } from "./protocol.js";
import { createRuntimeVM } from "./index.js";
import { ScriptedWorker } from "./system-vm.test-support.js";
import { VMError } from "./errors.js";

class SilentUserspaceWorker extends EventTarget {
  static instance: SilentUserspaceWorker | undefined;
  terminated = false;
  constructor() { super(); SilentUserspaceWorker.instance = this; }
  postMessage(value: unknown): void {
    const input = record(value, "runtime request");
    if (input["type"] === "initialize") {
      const id = integer(input["id"], "request id", 1);
      queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", { data: { id, version: PROTOCOL_VERSION, ok: true, value: undefined } })));
    }
    // The execution worker stays silent on disposal, as a failed worker can.
  }
  terminate(): void { this.terminated = true; }
}

describe("Userspace backend retirement", () => {
  afterEach(() => { SilentUserspaceWorker.instance?.terminate(); SilentUserspaceWorker.instance = undefined; ScriptedWorker.reset(); vi.useRealTimers(); vi.unstubAllGlobals(); });
  it("bounds a silent execution worker and shares its complete disposal outcome", async () => {
    vi.stubGlobal("Worker", SilentUserspaceWorker);
    const backend = await UserspaceProcessBackend.create({ wasmUrl: "https://example.test/core.wasm", memoryMiB: 64 });
    vi.useFakeTimers();
    const first = backend.dispose();
    const second = backend.dispose();
    const results = Promise.allSettled([first, second]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(second).toBe(first);
    expect((await results)[0]).toMatchObject({ status: "rejected" });
    expect((await results)[1]).toEqual((await results)[0]);
    expect(SilentUserspaceWorker.instance?.terminated).toBe(true);
  });
  it("requires real storage initialization for persistent system files and propagates unavailability", async () => {
    vi.stubGlobal("Worker", ScriptedWorker);
    ScriptedWorker.answers.set("initialize", input => {
      if ("workspaceId" in input) throw new VMError("FEATURE_NOT_AVAILABLE", "Durable storage is unavailable");
      return undefined;
    });
    await expect(createRuntimeVM({ mode: "userspace", workspaceId: "example", memoryMiB: 1536, network: "local", initialUser: "root", rootPersistence: "persistent" }))
      .rejects.toMatchObject({ code: "FEATURE_NOT_AVAILABLE" });
    expect(ScriptedWorker.named("oxidevm-storage").operations).toContain("initialize");
  });
});
