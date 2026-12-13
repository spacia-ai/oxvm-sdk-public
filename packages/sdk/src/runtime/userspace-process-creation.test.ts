import { afterEach, expect, it, vi } from "vitest";
import { UserspaceProcessBackend } from "./userspace-process.js";
import { integer, record } from "./decode.js";
import { PROTOCOL_VERSION } from "./protocol.js";
import { decodeUserspaceRequest } from "./userspace-protocol.js";

class CreationWorker extends EventTarget {
  static instance: CreationWorker | undefined;
  readonly admitted = Promise.withResolvers<undefined>();
  readonly ports: MessagePort[] = [];
  alive = 0;
  cancelled = false;
  publish: () => void = () => {};
  constructor() { super(); CreationWorker.instance = this; }
  postMessage(input: unknown): void {
    const operation = record(input, "runtime request");
    if (operation["type"] === "cancel") { this.cancelled = true; return; }
    const requestId = integer(operation["id"], "id", 1);
    const reply = (value: unknown) => queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", { data: { id: requestId, version: PROTOCOL_VERSION, ok: true, value } })));
    if (operation["type"] === "spawn-js") {
      const output = operation["port"];
      if (!(output instanceof MessagePort)) throw new Error("Missing process port");
      this.ports.push(output); this.alive++;
      this.publish = () => { if (!this.cancelled) reply({ pid: 7, sessionId: 3, identityKey: 1 }); };
      this.admitted.resolve(undefined);
    } else if (operation["type"] === "signal-named") {
      expect(operation["signal"]).toBe("SIGKILL"); expect(operation["scope"]).toBe("process-group"); this.alive--;
      this.ports.at(-1)?.postMessage({ version: PROTOCOL_VERSION, sessionId: 3, sequence: 1, type: "exit", termination: { kind: "signal", signal: 9 } });
      reply(undefined);
    } else reply(undefined);
  }
  terminate(): void { for (const port of this.ports) port.close(); }
}

afterEach(() => { CreationWorker.instance?.terminate(); CreationWorker.instance = undefined; vi.unstubAllGlobals(); });

it("retires an admitted JS process before creation cancellation settles", async () => {
  vi.stubGlobal("Worker", CreationWorker);
  const backend = await UserspaceProcessBackend.create({ wasmUrl: "https://example.test/core.wasm", memoryMiB: 64 });
  const worker = CreationWorker.instance;
  if (worker === undefined) throw new Error("Missing worker");
  const cancellation = new AbortController();
  const creating = backend.spawnJS({ id: "fixture", version: "1", fileCount: 0, totalBytes: 0, runtimes: { supportingFiles: [] }, metadata: new Uint8Array(), rootTreeSha256: "a".repeat(64), cpuProfile: "x86-64-v2" }, { worker: "https://example.test/process.js", args: [], env: {}, cwd: "/workspace", signal: cancellation.signal });
  const rejected = expect(creating).rejects.toMatchObject({ code: "ABORTED" });
  await worker.admitted.promise; cancellation.abort();
  await new Promise<void>(ready => setTimeout(ready, 10)); worker.publish();
  await rejected;
  expect(worker.alive).toBe(0);
  expect(worker.cancelled).toBe(false);
});

it("keeps valid FileMount rootfs bytes for spawnJS and spawnModule after spawnManaged mounts the rootfs", async () => {
  const seen: { readonly type: string; readonly bytes: number }[] = [];
  class DecodeCheckingWorker extends EventTarget {
    static instance: DecodeCheckingWorker | undefined;
    readonly ports: MessagePort[] = [];
    #nextPid = 10;
    constructor() { super(); DecodeCheckingWorker.instance = this; }
    postMessage(input: unknown): void {
      const operation = record(input, "runtime request");
      const requestId = integer(operation["id"], "id", 1);
      const type = operation["type"];
      const reply = (value: unknown) => queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", { data: { id: requestId, version: PROTOCOL_VERSION, ok: true, value } })));
      if (type === "spawn-managed" || type === "spawn-js" || type === "spawn-module") {
        const decoded = decodeUserspaceRequest(input);
        if (decoded.type !== "spawn-managed" && decoded.type !== "spawn-js" && decoded.type !== "spawn-module") {
          throw new Error(`Unexpected decoded type: ${decoded.type}`);
        }
        seen.push({ type: decoded.type, bytes: decoded.rootfs.byteLength });
        this.ports.push(decoded.port);
        const pid = this.#nextPid++;
        reply({ pid, sessionId: pid, identityKey: pid });
        return;
      }
      reply(undefined);
    }
    terminate(): void { for (const port of this.ports) port.close(); }
  }
  vi.stubGlobal("Worker", DecodeCheckingWorker);
  try {
    const backend = await UserspaceProcessBackend.create({ wasmUrl: "https://example.test/core.wasm", memoryMiB: 64 });
    const rootfs = {
      id: "fixture",
      version: "1",
      fileCount: 1,
      totalBytes: 8,
      runtimes: { supportingFiles: [] },
      metadata: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
      rootTreeSha256: "a".repeat(64),
      cpuProfile: "x86-64-v2" as const,
    };
    await backend.spawnManaged(rootfs, "/bin/sh", ["sh"]);
    await backend.spawnManaged(rootfs, "/bin/sh", ["sh"]);
    await backend.spawnJS(rootfs, { worker: "https://example.test/process.js", args: [], env: {}, cwd: "/workspace" });
    await backend.spawnModule(rootfs, { descriptor: "{\"v\":1}", files: {}, args: [], env: {}, cwd: "/workspace" });
    expect(seen).toEqual([
      { type: "spawn-managed", bytes: 8 },
      { type: "spawn-managed", bytes: 0 },
      { type: "spawn-js", bytes: 8 },
      { type: "spawn-module", bytes: 8 },
    ]);
  } finally {
    DecodeCheckingWorker.instance?.terminate();
    DecodeCheckingWorker.instance = undefined;
  }
});
