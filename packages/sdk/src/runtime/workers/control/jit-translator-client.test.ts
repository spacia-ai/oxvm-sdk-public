import { expect, it } from "vitest";
import { type JitTranslatorTransport, JitTranslatorClient } from "./jit-translator-client.js";
import { JIT_TRANSLATOR_PROTOCOL_VERSION, decodeJitTranslatorAttach, decodeJitTranslatorResponse } from "./jit-translator-protocol.js";

const EMPTY_MODULE = new WebAssembly.Module(Uint8Array.of(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0));

class FakeWorker implements JitTranslatorTransport {
  readonly listeners = new Map<string, (event: Event) => void>();
  readonly posted: unknown[] = [];
  terminated = false;
  refusePost = false;
  postMessage(message: unknown): void {
    if (this.refusePost) throw new Error("clone failed");
    this.posted.push(message);
  }
  terminate(): void { this.terminated = true; }
  addEventListener(type: string, listener: (event: Event) => void): void { this.listeners.set(type, listener); }
  removeEventListener(type: string): void { this.listeners.delete(type); }
  deliver(data: unknown): void { this.listeners.get("message")?.(new MessageEvent("message", { data })); }
}

function sharedParts() {
  return {
    ready: new Int32Array(new SharedArrayBuffer(4)),
    memory: new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true }),
  };
}

function client(worker: FakeWorker, ready: Int32Array<SharedArrayBuffer> | null) {
  return new JitTranslatorClient({ createTransport: () => worker, sharedCounter: () => ready, warmEntries: true });
}

const artifact = { cacheKey: 7n, moduleLength: 8 };
const contentKey = "8:1:2:3:4";
const translated = { version: JIT_TRANSLATOR_PROTOCOL_VERSION, type: "translated", members: [{ id: 3n, artifact, contentKey }], module: EMPTY_MODULE, linkedBytes: null, compileMilliseconds: 1.5 };

it("starts the worker and collects the translations it posts", () => {
  const worker = new FakeWorker();
  const { ready, memory } = sharedParts();
  const translator = client(worker, ready);

  expect(translator.start(EMPTY_MODULE, memory)).toBe(true);
  expect(translator.state).toBe("starting");
  expect(decodeJitTranslatorAttach(worker.posted[0])).toMatchObject({ type: "attach", warmEntries: true });

  Atomics.add(ready, 0, 1);
  expect(translator.resultReady()).toBe(true);
  worker.deliver({ version: JIT_TRANSLATOR_PROTOCOL_VERSION, type: "started" });
  expect(translator.state).toBe("running");
  expect(translator.resultReady()).toBe(false);

  worker.deliver(translated);
  worker.deliver({ version: JIT_TRANSLATOR_PROTOCOL_VERSION, type: "untranslated", id: 4n, artifact: null, errorName: "EmissionError", reason: "none" });
  expect(translator.take()).toEqual([
    { kind: "translated", members: [{ id: 3n, artifact, contentKey }], module: EMPTY_MODULE, linkedBytes: null, compileMilliseconds: 1.5 },
    { kind: "untranslated", id: 4n, artifact: null, errorName: "EmissionError", reason: "none" },
  ]);
  expect(translator.hasResults()).toBe(false);
});

it("falls back when the translator never ran engine code", () => {
  const { ready, memory } = sharedParts();
  const unshared = new FakeWorker();
  expect(client(unshared, null).start(EMPTY_MODULE, memory)).toBe(false);
  expect(unshared.posted).toEqual([]);

  // The worker's script failed to load: nothing was heard from it.
  const silent = new FakeWorker();
  const unloaded = client(silent, ready);
  unloaded.start(EMPTY_MODULE, memory);
  silent.listeners.get("error")?.(new Event("error"));
  expect(unloaded.state).toBe("unavailable");
  expect(silent.terminated).toBe(true);
  expect(unloaded.start(EMPTY_MODULE, memory)).toBe(false);

  const refusing = new FakeWorker();
  refusing.refusePost = true;
  const unsent = client(refusing, ready);
  expect(unsent.start(EMPTY_MODULE, memory)).toBe(false);
  expect(unsent.state).toBe("unavailable");

  const worker = new FakeWorker();
  const uninstantiated = client(worker, ready);
  uninstantiated.start(EMPTY_MODULE, memory);
  worker.deliver({ version: JIT_TRANSLATOR_PROTOCOL_VERSION, type: "failed", phase: "instantiate", errorName: "RangeError", reason: "out of memory" });
  expect(uninstantiated.state).toBe("unavailable");
});

it("fails for good when the translator dies after engine code ran", () => {
  const { ready, memory } = sharedParts();
  const reported = new FakeWorker();
  const trapped = client(reported, ready);
  trapped.start(EMPTY_MODULE, memory);
  reported.deliver({ version: JIT_TRANSLATOR_PROTOCOL_VERSION, type: "started" });
  reported.deliver({ version: JIT_TRANSLATOR_PROTOCOL_VERSION, type: "failed", phase: "engine", errorName: "RuntimeError", reason: "unreachable" });
  expect(trapped.state).toBe("failed");
  expect(trapped.failure).toEqual({ errorName: "RuntimeError", reason: "unreachable" });
  expect(reported.terminated).toBe(true);

  // Boundary: the worker dies without a report after it was heard from.
  const worker = new FakeWorker();
  const killed = client(worker, ready);
  killed.start(EMPTY_MODULE, memory);
  worker.deliver({ version: JIT_TRANSLATOR_PROTOCOL_VERSION, type: "started" });
  worker.listeners.get("error")?.(new Event("error"));
  expect(killed.state).toBe("failed");
  expect(killed.failure).toBeUndefined();

  // A translation cannot precede the worker's start, and an undecodable message ends it.
  const early = new FakeWorker();
  const beforeStart = client(early, ready);
  beforeStart.start(EMPTY_MODULE, memory);
  early.deliver(translated);
  expect(beforeStart.state).toBe("failed");
  expect(beforeStart.take()).toEqual([]);
});

it("rejects malformed translator messages", () => {
  const { ready, memory } = sharedParts();
  const attach = { version: JIT_TRANSLATOR_PROTOCOL_VERSION, type: "attach", module: EMPTY_MODULE, memory, ready, warmEntries: false };
  expect(decodeJitTranslatorAttach(attach)).toEqual(attach);
  expect(() => decodeJitTranslatorAttach({ ...attach, memory: new WebAssembly.Memory({ initial: 1 }) })).toThrow("not shared");
  expect(() => decodeJitTranslatorAttach({ ...attach, version: 0 })).toThrow("version or type");
  expect(() => decodeJitTranslatorAttach({ ...attach, extra: 1 })).toThrow();

  expect(decodeJitTranslatorResponse(translated)).toEqual(translated);
  const linked = { ...translated, members: [{ id: 3n, artifact, contentKey }, { id: 4n, artifact, contentKey: "8:5:6:7:8" }], linkedBytes: 64 };
  expect(decodeJitTranslatorResponse(linked)).toEqual(linked);
  expect(() => decodeJitTranslatorResponse({ ...translated, members: [{ id: 3, artifact, contentKey }] })).toThrow("result id");
  expect(() => decodeJitTranslatorResponse({ ...translated, members: [{ id: -1n, artifact, contentKey }] })).toThrow("result id");
  expect(() => decodeJitTranslatorResponse({ ...translated, members: [{ id: 3n, artifact, contentKey: "" }] })).toThrow("content key");
  expect(() => decodeJitTranslatorResponse({ ...translated, members: [] })).toThrow("members are invalid");
  expect(() => decodeJitTranslatorResponse({ ...translated, members: [{ id: 3n, artifact: { cacheKey: 7n, moduleLength: 0 }, contentKey }] })).toThrow();
  // One member has its own module; several share a linked one.
  expect(() => decodeJitTranslatorResponse({ ...translated, linkedBytes: 64 })).toThrow("do not match");
  expect(() => decodeJitTranslatorResponse({ ...linked, linkedBytes: null })).toThrow("do not match");
  expect(() => decodeJitTranslatorResponse({ ...translated, module: {} })).toThrow("module is invalid");
  expect(() => decodeJitTranslatorResponse({ ...translated, compileMilliseconds: -1 })).toThrow("compile time");
  expect(() => decodeJitTranslatorResponse({ ...translated, type: "other" })).toThrow("response type");
  const failed = { version: JIT_TRANSLATOR_PROTOCOL_VERSION, type: "failed", phase: "engine", errorName: "RuntimeError", reason: "unreachable" };
  expect(decodeJitTranslatorResponse(failed)).toEqual(failed);
  expect(() => decodeJitTranslatorResponse({ ...failed, phase: "later" })).toThrow("failure phase");
  expect(() => decodeJitTranslatorResponse({ ...failed, errorName: "x".repeat(65) })).toThrow("too long");
});
