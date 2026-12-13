import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { integer, record, string } from "./decode.js";
import { serializeUnknownError, VMError } from "./errors.js";
import { PROTOCOL_VERSION } from "./protocol.js";
import { ScriptedWorker } from "./system-vm.test-support.js";
import { createUserspaceRuntimeVM } from "./userspace-vm.js";
import { createManagedUserspaceRuntimeVM } from "./index.js";

/** Tracks direct Userspace checkpoint port operations sent via `connect-checkpoints`. */
const checkpoints = {
  received: new Array<string>(),
  inputs: new Array<Record<string, unknown>>(),
  ports: new Array<MessagePort>(),
  answers: new Map<string, (input: Record<string, unknown>) => unknown>(),
};

function attachCheckpointMock(worker: ScriptedWorker): void {
  const origPost = worker.postMessage.bind(worker);
  worker.postMessage = (value: unknown) => {
    const input = record(value, "userspace message");
    if (input["type"] === "connect-checkpoints") {
      const port = input["port"];
      if (!(port instanceof MessagePort)) throw new Error("connect-checkpoints missing port");
      checkpoints.ports.push(port);
      port.onmessage = async (event: MessageEvent<unknown>) => {
        const req = record(event.data, "checkpoint request");
        const type = string(req["type"], "checkpoint request type");
        const id = integer(req["id"], "checkpoint request id", 1);
        checkpoints.received.push(type);
        checkpoints.inputs.push(req);
        try {
          const override = checkpoints.answers.get(type);
          const result = override !== undefined
            ? await override(req)
            : type === "cold-start"
              ? { state: "in-sync", conflicts: [], omittedConflicts: 0 }
              : undefined;
          port.postMessage({ id, version: PROTOCOL_VERSION, ok: true, value: result });
        } catch (error) {
          port.postMessage({ id, version: PROTOCOL_VERSION, ok: false, error: serializeUnknownError(error) });
        }
      };
    }
    origPost(value);
  };
}

class UserspaceScriptedWorker extends ScriptedWorker {
  constructor(url: URL, options: WorkerOptions) {
    super(url, options);
    if (options.name === "oxidevm-userspace") attachCheckpointMock(this);
  }
}

async function arrive(): Promise<void> {
  for (let turn = 0; turn < 6; turn += 1) await new Promise(resolve => setImmediate(resolve));
}

const WORKERS = ["oxidevm-storage", "oxidevm-network", "oxidevm-userspace"] as const;
const runtime = { mode: "userspace", workspaceId: "start", memoryMiB: 256, network: "local" } as const;
const start = () => createUserspaceRuntimeVM(runtime);
const beforeReadyBoot = { trustedKeyId: "test", trustedPublicKey: new Uint8Array(32), imagePreparation: "before-ready" } as const;
const onDemandBoot = { trustedKeyId: "test", trustedPublicKey: new Uint8Array(32), imagePreparation: "on-demand" } as const;

function scriptManagedImage(): void {
  ScriptedWorker.answers.set("prepare-userspace-rootfs", () => ({
    id: "alpine", version: "1", rootTreeSha256: "a".repeat(64), cpuProfile: "x86-64-v2", fileCount: 1,
    totalBytes: 1, metadata: new Uint8Array(4), runtimes: { node: "usr/bin/node", bun: "usr/bin/bun", supportingFiles: [] },
  }));
  ScriptedWorker.answers.set("select-userspace-files", () => ({ sourceId: "123e4567-e89b-42d3-a456-426614174001" }));
}

describe("a Userspace VM start", () => {
  beforeEach(() => {
    vi.stubGlobal("Worker", UserspaceScriptedWorker);
    vi.stubGlobal("location", new URL("https://app.example.test/"));
  });
  afterEach(() => {
    for (const port of checkpoints.ports.splice(0)) port.close();
    checkpoints.received.length = 0;
    checkpoints.inputs.length = 0;
    checkpoints.answers.clear();
    ScriptedWorker.reset();
    vi.unstubAllGlobals();
  });

  it("spawns oxidevm-userspace directly without oxidevm-control and overlaps initialize with storage", async () => {
    const storage = Promise.withResolvers<undefined>();
    const engine = Promise.withResolvers<undefined>();
    ScriptedWorker.answers.set("initialize", input =>
      "workspaceId" in input ? storage.promise : engine.promise,
    );
    const starting = start();
    await arrive();
    expect(ScriptedWorker.instances.some(w => w.options.name === "oxidevm-control")).toBe(false);
    expect(ScriptedWorker.named("oxidevm-storage").operations).toEqual(["initialize"]);
    // Userspace worker receives initialize immediately at t=0 in parallel with storage.initialize!
    expect(ScriptedWorker.named("oxidevm-userspace").operations).toContain("initialize");
    storage.resolve(undefined);
    engine.resolve(undefined);
    const vm = await starting;
    await vm.dispose();
    expect(ScriptedWorker.named("oxidevm-userspace").operations).toContain("dispose");
  });

  it("releases the workspace reserve before the final Userspace publication", async () => {
    const vm = await start();
    const reserve = Promise.withResolvers<undefined>();
    ScriptedWorker.answers.set("release-workspace-reserve", () => reserve.promise);
    const disposed = vm.dispose();
    try {
      await arrive();
      expect(ScriptedWorker.named("oxidevm-storage").operations).toEqual(["initialize", "release-workspace-reserve"]);
      expect(ScriptedWorker.named("oxidevm-userspace").operations).not.toContain("dispose");
    } finally { reserve.resolve(undefined); await disposed; }
    expect(ScriptedWorker.named("oxidevm-userspace").operations).toContain("dispose");
    expect(ScriptedWorker.named("oxidevm-storage").operations).toEqual(["initialize", "release-workspace-reserve", "dispose"]);
  });

  it("identifies a failed reserve release while still disposing the execution and storage workers", async () => {
    const vm = await start();
    ScriptedWorker.answers.set("release-workspace-reserve", () => {
      throw new VMError("STORAGE_ERROR", "could not release the reserve", { name: "UnknownError" });
    });
    await expect(vm.dispose()).rejects.toMatchObject({
      code: "STORAGE_ERROR", message: "could not release the reserve",
      detail: { name: "UnknownError", disposalStage: "workspace-reserve" },
    });
    expect(ScriptedWorker.named("oxidevm-userspace").operations).toContain("dispose");
    expect(ScriptedWorker.named("oxidevm-storage").operations).toEqual(["initialize", "release-workspace-reserve", "dispose"]);
  });

  it("reports a failed storage initialize, not an earlier userspace failure, and ends every worker it started", async () => {
    const storage = Promise.withResolvers<undefined>();
    ScriptedWorker.answers.set("initialize", input => {
      if ("workspaceId" in input) return storage.promise;
      throw new VMError("CORE_LOAD_FAILED", "engine failed earlier");
    });
    const failed = expect(start()).rejects.toMatchObject({ code: "STORAGE_ERROR" });
    await arrive();
    storage.reject(new VMError("STORAGE_ERROR", "the workspace cannot be opened"));
    await failed;
    for (const name of WORKERS) expect(ScriptedWorker.named(name).terminated, name).toBe(true);
  });

  it("ends every worker it started when the Userspace worker cannot initialize", async () => {
    ScriptedWorker.answers.set("initialize", input => {
      if ("workspaceId" in input) return undefined;
      throw new VMError("CORE_LOAD_FAILED", "Userspace Wasm fetch failed");
    });
    await expect(start()).rejects.toMatchObject({ code: "CORE_LOAD_FAILED" });
    for (const name of WORKERS) expect(ScriptedWorker.named(name).terminated, name).toBe(true);
  });

  it("overlaps prepare-userspace-rootfs and select-userspace-files with engine initialize in on-demand mode", async () => {
    const engine = Promise.withResolvers<undefined>();
    ScriptedWorker.answers.set("initialize", input =>
      "workspaceId" in input ? undefined : engine.promise,
    );
    scriptManagedImage();
    const created = vi.fn();
    const booting = createManagedUserspaceRuntimeVM(runtime, "/rootfs.json", onDemandBoot, created);
    await arrive();
    const storage = ScriptedWorker.named("oxidevm-storage");
    expect(ScriptedWorker.instances.some(w => w.options.name === "oxidevm-control")).toBe(false);
    expect(storage.operations).toContain("prepare-userspace-rootfs");
    expect(storage.operations).toContain("select-userspace-files");
    expect(checkpoints.received).not.toContain("configure");
    expect(created).not.toHaveBeenCalled();
    engine.resolve(undefined);
    const { vm, image } = await booting;
    expect(created).toHaveBeenCalledWith(vm);
    expect(checkpoints.received).toEqual(["configure", "cold-start"]);
    expect(image.start.kind).toBe("booted");
    await vm.dispose();
  });

  it("starts durable installation during engine initialization in before-ready mode and waits for both before admitting the guest", async () => {
    const engine = Promise.withResolvers<undefined>();
    const installation = Promise.withResolvers<undefined>();
    ScriptedWorker.answers.set("initialize", input =>
      "workspaceId" in input ? undefined : engine.promise,
    );
    scriptManagedImage();
    checkpoints.answers.set("prepare-image", () => installation.promise);
    const created = vi.fn();
    const booting = createManagedUserspaceRuntimeVM(runtime, "/rootfs.json", beforeReadyBoot, created);
    await arrive();
    const storage = ScriptedWorker.named("oxidevm-storage");
    expect(checkpoints.inputs).toContainEqual(expect.objectContaining({ type: "prepare-image", reason: "first-install" }));
    expect(checkpoints.received).not.toContain("configure");
    expect(created).not.toHaveBeenCalled();
    engine.resolve(undefined);
    await arrive();
    expect(created).toHaveBeenCalledTimes(1);
    expect(checkpoints.received).toContain("configure");
    expect(storage.operations).not.toContain("select-userspace-files");
    expect(checkpoints.received).not.toContain("cold-start");
    installation.resolve(undefined);
    const { vm, image } = await booting;
    expect(created).toHaveBeenCalledWith(vm);
    expect(image.start.kind).toBe("booted");
    await vm.dispose();
  });
});
