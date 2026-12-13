import { afterEach, expect, it, vi } from "vitest";
import { UserspaceProcessBackend } from "./userspace-process.js";
import { integer, record } from "./decode.js";
import { PROTOCOL_VERSION } from "./protocol.js";

/** A Userspace worker that answers a module-commands request only once the page cancels it. */
class AnsweringWorker extends EventTarget {
  static instance: AnsweringWorker | undefined;
  readonly received: Readonly<Record<string, unknown>>[] = [];
  #pending: number | undefined;
  constructor() { super(); AnsweringWorker.instance = this; }
  postMessage(input: unknown): void {
    const message = record(input, "runtime request");
    this.received.push(message);
    const reply = (id: number | undefined, value: unknown) => queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", { data: { id, version: PROTOCOL_VERSION, ok: true, value } })));
    if (message["type"] === "module-commands") { this.#pending = integer(message["id"], "id", 1); return; }
    // The owner had registered before the cancellation arrived, and answers the request with its registration.
    if (message["type"] === "cancel") { reply(this.#pending, { operation: "enable", registration: 7, commands: ["alpha"], skipped: [] }); return; }
    reply(integer(message["id"], "id", 1), undefined);
  }
  terminate(): void {}
}

afterEach(() => { AnsweringWorker.instance?.terminate(); AnsweringWorker.instance = undefined; vi.unstubAllGlobals(); });

// Engine ADR 0027: an enable the page cancels may already have registered; only the owner's answer says so.
it("waits for the owner's answer to a module-commands request the page cancelled", async () => {
  vi.stubGlobal("Worker", AnsweringWorker);
  const backend = await UserspaceProcessBackend.create({ wasmUrl: "https://example.test/core.wasm", memoryMiB: 64 });
  const worker = AnsweringWorker.instance;
  if (worker === undefined) throw new Error("Missing worker");
  const controller = new AbortController();
  const enabling = backend.moduleCommands({ operation: "enable", descriptor: "{}", commands: ["alpha"], concurrency: 4, files: {} }, controller.signal);
  await vi.waitFor(() => { expect(worker.received.some(message => message["type"] === "module-commands")).toBe(true); });
  controller.abort();
  await expect(enabling).resolves.toEqual({ operation: "enable", registration: 7, commands: ["alpha"], skipped: [] });
  const sent = worker.received.find(message => message["type"] === "module-commands");
  expect(sent).toEqual({ id: sent?.["id"], version: PROTOCOL_VERSION, type: "module-commands", operation: "enable", descriptor: "{}", commands: ["alpha"], concurrency: 4, files: {} });
  expect(worker.received.at(-1)).toEqual({ version: PROTOCOL_VERSION, type: "cancel", requestId: sent?.["id"] });
  await backend.dispose().catch(() => undefined);
  await expect(backend.moduleCommands({ operation: "status", registration: 7 })).rejects.toMatchObject({ code: "PROTOCOL_ERROR" });
});
