import { expect, it } from "vitest";
import { NativeBridge } from "./bridge.js";
import { decodeNativeFrame, encodeNativeFrame, type NativeFrame } from "./codec.js";
import type { NativeBridgeVersion } from "../../native-bridge-version.js";

const readMin = Math.min;

function fixture(frames: readonly NativeFrame[], poll = false, uncaught?: (error: unknown) => void, deferException = false,
  options: { readonly readSize?: number; readonly merged?: boolean; readonly waitForAbort?: boolean; readonly runtime?: "node" | "bun"; readonly bridgeVersion?: NativeBridgeVersion } = {}) {
  const encoded = frames.map(frame => encodeNativeFrame(frame, options.bridgeVersion)), merged = new Uint8Array(encoded.reduce((size, bytes) => size + bytes.length, 0));
  let start = 0; for (const bytes of encoded) { merged.set(bytes, start); start += bytes.length; }
  const input = options.merged === true ? [merged] : encoded; let offset = 0, writes = 0, reads = 0;
  const failures: unknown[] = [], exceptions: unknown[] = [], signals: number[] = [], trace: NativeFrame[] = [], transport: { operation: string; bytes: number; milliseconds: number }[] = []; let polls = 0;
  let deliverException: (() => void) | undefined;
  const written: Uint8Array[] = [];
  const bridge = new NativeBridge({ call: (operation, signal) => {
    if (!poll) throw new Error("No asynchronous request expected");
    if (options.waitForAbort === true && polls++ === 0) return new Promise((_resolve, reject) => {
      if (signal === undefined) return;
      signal.addEventListener("abort", () => { reject(new Error("aborted")); }, { once: true });
    });
    // The input (3) is readable; the output (4), which a deferred turn grant polls, is writable.
    const reply = (fd: number, events: number) => {
      const bytes = new Uint8Array(8), view = new DataView(bytes.buffer);
      view.setInt32(0, fd, true); view.setUint16(4, events, true); view.setUint16(6, events, true);
      return operation.decode({ value: 1n, bytes });
    };
    if (polls++ !== 0) return new Promise(() => undefined);
    try { return Promise.resolve(reply(3, 1)); } catch { return Promise.resolve(reply(4, 4)); }
  } }, {
    read(_fd, count) {
      reads++;
      const bytes = input[0]; if (bytes === undefined) throw new Error("Unexpected native read");
      const result = bytes.slice(offset, offset + readMin(count, options.readSize ?? 3)); offset += result.length;
      if (offset === bytes.length) { input.shift(); offset = 0; } return result;
    },
    writeAll(_fd, bytes) { writes++; written[written.length] = bytes.slice(); },
  }, 3, 4, { ...(options.runtime === undefined ? {} : { runtime: options.runtime }), ...(options.bridgeVersion === undefined ? {} : { bridgeVersion: options.bridgeVersion }), changed: () => undefined, failed: error => { failures.push(error); }, uncaught: (error, around) => {
    const delivery = () => { around(() => { exceptions.push(error); uncaught?.(error); }); };
    if (deferException) deliverException = delivery; else delivery();
  }, signal: signal => { signals.push(signal); }, trace: frame => { trace[trace.length] = frame; }, transport: event => { transport[transport.length] = event; } });
  return { bridge, failures, exceptions, signals, trace, transport, written, reads: () => reads, writes: () => writes, deliverException: () => { if (deliverException === undefined) throw new Error("No queued exception"); deliverException(); } };
}
const completion: NativeFrame = { kind: 2, sequence: 1, scope: 1n, environment: 0n, operation: "load", status: 0, args: [0n], bytes: new Uint8Array() };

it("passes the caller's exports object through the guest add-on initializer", () => {
  const initial = { marker: {} };
  const test = fixture([{ ...completion, args: [1n] }]);
  expect(test.bridge.load("/addon.node", initial)).toBe(initial);
  expect(test.trace.find(frame => frame.kind === 1 && frame.operation === "load")?.args).toEqual([1n]);
});

for (const key of ["Number", "BigInt", "DataView", "Uint8Array", "set", "subarray", "slice"] as const) for (const throwing of [false, true]) it("native transport ignores " + key + " allocation getters throwing=" + String(throwing), () => {
  const prototype = Reflect.getPrototypeOf(Uint8Array.prototype);
  if (prototype === null) throw new Error("Missing transport byte prototype");
  const owner = key === "set" || key === "subarray" || key === "slice" ? prototype : globalThis;
  const original = Object.getOwnPropertyDescriptor(owner, key), define = Object.defineProperty;
  if (original === undefined) throw new Error("Missing transport allocation intrinsic");
  const previous: unknown = original.value, bytes = encodeNativeFrame(completion), trace: NativeFrame[] = [];
  let reads = 0;
  const bridge = new NativeBridge({ call: () => { throw new Error("Unexpected asynchronous transport"); } }, {
    read: () => { if (reads++ !== 0) throw new Error("Unexpected native read"); return bytes; }, writeAll: () => undefined,
  }, 3, 4, { changed: () => undefined, failed: error => { throw error; }, uncaught: error => { throw error; }, trace: frame => { trace[trace.length] = frame; } });
  let effects = 0, failure: unknown, output: unknown;
  try {
    define(owner, key, { configurable: true, get(): unknown { effects++; if (throwing) throw new Error("Application transport allocator"); return previous; } });
    try { output = bridge.load("/fixture.node"); } catch (error) { failure = error; }
  } finally { define(owner, key, original); }
  expect(effects).toBe(0); expect(failure).toBeUndefined(); expect(output).toBeUndefined();
  expect(trace).toHaveLength(2); expect(bridge.pending).toBe(0);
});

for (const key of ["min", "max", "isSafeInteger", "getUint32", "setUint32", "getBigUint64", "setBigUint64", "push"] as const) for (const throwing of [false, true]) it("native prefix reads ignore " + key + " getters throwing=" + String(throwing), () => {
  const owner = key === "min" || key === "max" ? Math : key === "isSafeInteger" ? Number : key === "push" ? Array.prototype : DataView.prototype;
  const define = Object.defineProperty, original = Object.getOwnPropertyDescriptor(owner, key);
  if (original === undefined) throw new Error("Missing native prefix intrinsic");
  const previous: unknown = original.value, test = fixture([completion], false, undefined, false, { merged: true, readSize: 65536 });
  let effects = 0, failure: unknown, result: unknown;
  try {
    define(owner, key, { configurable: true, get(): unknown { effects++; if (throwing) throw new Error("Application prefix primitive"); return previous; } });
    try { result = test.bridge.load("/fixture.node"); } catch (error) { failure = error; }
  } finally { define(owner, key, original); }
  expect(effects).toBe(0); expect(failure).toBeUndefined(); expect(result).toBeUndefined(); expect(test.failures).toEqual([]);
  expect(test.bridge.pending).toBe(0); expect(test.trace).toHaveLength(2);
});

for (const poison of ["encoder-constructor", "decoder-constructor", "encode", "decode"] as const) for (const throwing of [false, true]) it("native registration ignores " + poison + " getters throwing=" + String(throwing), () => {
  const Encoder = TextEncoder, Decoder = TextDecoder, define = Object.defineProperty;
  const owner = poison === "encode" ? Encoder.prototype : poison === "decode" ? Decoder.prototype : globalThis;
  const key = poison === "encoder-constructor" ? "TextEncoder" : poison === "decoder-constructor" ? "TextDecoder" : poison;
  const original = Object.getOwnPropertyDescriptor(owner, key);
  if (original === undefined) throw new Error("Missing encoding intrinsic descriptor");
  const previousValue: unknown = original.value;
  const registration: NativeFrame = { kind: 3, sequence: 1, scope: 1n, environment: 1n, operation: "register-environment", status: 0, args: [8n], bytes: new Encoder().encode("/fixture.node") };
  const test = fixture([registration, completion]);
  let effects = 0, failure: unknown, result: unknown;
  try {
    define(owner, key, { configurable: true, get(): unknown { effects++; if (throwing) throw new Error("Application encoding getter"); return previousValue; } });
    try { result = test.bridge.load("/fixture.node"); } catch (error) { failure = error; }
  } finally { define(owner, key, original); }
  expect(effects).toBe(0); expect(failure).toBeUndefined(); expect(result).toBeUndefined();
  expect(test.failures).toEqual([]);
  expect(test.trace.find(frame => frame.kind === 4 && frame.operation === "register-environment")?.args).toEqual([0n, 0n]);
  expect(test.bridge.pending).toBe(0);
});

for (const runtime of ["node", "bun"] as const) it(`binds ${runtime} to the native environment registration acknowledgement`, () => {
  const registration: NativeFrame = { kind: 3, sequence: 1, scope: 1n, environment: 1n, operation: "register-environment", status: 0, args: [8n], bytes: new TextEncoder().encode("/fixture.node") };
  const test = fixture([registration, completion], false, undefined, false, { runtime });
  test.bridge.load("/fixture.node");
  expect(test.trace.find(frame => frame.kind === 4 && frame.operation === "register-environment")?.args).toEqual([0n, runtime === "bun" ? 1n : 0n]);
  expect(test.failures).toEqual([]);
});

for (const readSize of [3, 65536]) it(`ignores application Math.min during native reads of ${readSize} bytes`, () => {
  const test = fixture([completion], false, undefined, false, { readSize });
  const define = Object.defineProperty, previous = Object.getOwnPropertyDescriptor(Math, "min");
  if (previous === undefined) throw new Error("Missing Math.min descriptor");
  let effects = 0, failure: unknown, result: unknown;
  try {
    define(Math, "min", { configurable: true, get() { effects++; throw new Error("Application Math.min"); } });
    try { result = test.bridge.load("/addon.node"); } catch (error) { failure = error; }
  } finally { define(Math, "min", previous); }
  expect(effects).toBe(0); expect(failure).toBeUndefined(); expect(result).toBeUndefined();
  expect(test.failures).toEqual([]); expect(test.trace).toHaveLength(2);
});

it("retains an outer completion while its asynchronous callback re-enters the native host", () => {
  const asyncScope = 0x1_0000_0001n;
  const test = fixture([
    { kind: 3, sequence: 1, scope: 1n, environment: 0n, operation: "napi_create_object", status: 0, args: [], bytes: new Uint8Array() },
    { kind: 6, sequence: 1, scope: asyncScope, environment: 0n, operation: "async-queued", status: 0, args: [1n], bytes: new Uint8Array() },
    { kind: 3, sequence: 2, scope: asyncScope, environment: 0n, operation: "napi_call_function", status: 0, args: [2n, 1n], bytes: new Uint8Array() },
    { ...completion, args: [4n] },
    { ...completion, sequence: 2, scope: 2n },
    { kind: 5, sequence: 1, scope: asyncScope, environment: 0n, operation: "async-complete", status: 0, args: [1n], bytes: new Uint8Array() },
    { ...completion, sequence: 3, scope: 3n },
  ]);
  let callbackCalls = 0;
  test.bridge.values.add(() => {
    callbackCalls++;
    expect(test.bridge.load("/nested.node")).toBeUndefined();
    expect(test.bridge.values.get(4n)).toEqual({});
  });
  test.bridge.values.add({});
  expect(test.bridge.load("/outer.node")).toEqual({});
  expect(callbackCalls).toBe(1);
  expect(() => test.bridge.values.get(4n)).toThrow(/stale/u);
  expect(test.bridge.load("/after.node")).toBeUndefined();
  expect(test.bridge.pending).toBe(0); expect(test.failures).toEqual([]);
  expect(test.trace.filter(frame => frame.kind === 2).map(frame => frame.sequence)).toEqual([1, 2, 3]);
});

it("rejects foreign identities and malformed invocation completions", () => {
  const invalid: readonly Partial<NativeFrame>[] = [
    { sequence: 2, scope: 2n }, { operation: "call" },
    { status: 1 }, { args: [] }, { args: [0n, 0n] }, { bytes: new Uint8Array([1]) },
  ];
  for (const patch of invalid) {
    const test = fixture([{ ...completion, ...patch }]);
    expect(() => test.bridge.load("/fixture.node")).toThrow(/Stale native invocation completion/u);
    expect(test.failures).toHaveLength(1); expect(test.writes()).toBe(1);
  }
});

it("rejects a duplicate outer completion before delivering it to a nested call", () => {
  const request: NativeFrame = { kind: 3, sequence: 1, scope: 1n, environment: 0n, operation: "napi_call_function", status: 0, args: [2n, 1n], bytes: new Uint8Array() };
  const test = fixture([request, completion, completion]);
  test.bridge.values.add(() => { test.bridge.load("/nested.node"); });
  test.bridge.values.add({});
  expect(() => test.bridge.load("/outer.node")).toThrow(/Stale native invocation completion/u);
  expect(test.trace.filter(frame => frame.kind === 2)).toHaveLength(2);
});

it("bounds synchronous re-entry before sending an invocation that exceeds the native stack", () => {
  for (const depth of [64, 65]) {
    const frames: NativeFrame[] = [
      ...Array.from({ length: depth - 1 }, (_, index) => ({ kind: 3, sequence: index + 1, scope: BigInt(index + 1), environment: 0n, operation: "napi_call_function", status: 0, args: [2n, 1n], bytes: new Uint8Array() })),
      ...Array.from({ length: depth }, (_, index) => ({ ...completion, sequence: depth - index, scope: BigInt(depth - index) })),
    ];
    const test = fixture(frames);
    test.bridge.values.add(() => test.bridge.load("/nested.node")); test.bridge.values.add({});
    if (depth === 64) {
      expect(test.bridge.load("/outer.node")).toBeUndefined(); expect(test.failures).toEqual([]);
    } else {
      expect(() => test.bridge.load("/outer.node")).toThrow(/Native invocation depth bound/u);
      expect(() => test.bridge.load("/after.node")).toThrow(/Native invocation depth bound/u);
    }
    expect(test.trace.filter(frame => frame.kind === 1)).toHaveLength(64);
  }
});

it("acknowledges native retirement after finalization and disposes only once", () => {
  const test = fixture([
    { ...completion, operation: "cleanup" },
    { ...completion, sequence: 2, scope: 2n, operation: "finalize-environments" },
    { ...completion, sequence: 3, scope: 3n, operation: "retire-environment" },
  ]);
  test.bridge.dispose(); test.bridge.dispose();
  expect(test.trace.filter(frame => frame.kind === 1).map(frame => frame.operation)).toEqual(["cleanup", "finalize-environments", "retire-environment"]);
  expect(test.writes()).toBe(3); expect(test.bridge.pending).toBe(0);
  expect(() => test.bridge.load("/fixture.node")).toThrow(/retired/u);
  expect(test.failures).toEqual([]);
});

it("keeps the application exit status separate from Node-API completion status", () => {
  const test = fixture([
    { ...completion, operation: "cleanup" },
    { ...completion, sequence: 2, scope: 2n, operation: "finalize-environments" },
    { ...completion, sequence: 3, scope: 3n, operation: "retire-environment" },
  ]);
  test.bridge.dispose(23);
  expect(test.trace.find(frame => frame.kind === 1 && frame.operation === "retire-environment")).toMatchObject({ status: 0, args: [23n] });
  expect(test.failures).toEqual([]);
});

it("rejects invalid application exit statuses before native cleanup", () => {
  for (const code of [-1, 256, 1.5, NaN]) {
    const test = fixture([]);
    expect(() => test.bridge.dispose(code)).toThrow(); expect(test.writes()).toBe(0);
  }
});

it("preserves a pending application exception across internal callback ownership messages", () => {
  const add: NativeFrame = { kind: 3, sequence: 1, scope: 1n, environment: 0n, operation: "napi_add_finalizer", status: 0, args: [1n, 0x10_0007n, 1n], bytes: new Uint8Array() };
  const test = fixture([
    add, { ...completion, operation: "claim-callback", sequence: 2, scope: 2n },
    { ...add, sequence: 2, operation: "napi_delete_reference", args: [0x10_0000n] },
    { ...completion, operation: "retire-callback", sequence: 3, scope: 3n }, completion,
  ]);
  test.bridge.values.add({}); const error = new Error("pending application error");
  test.bridge.values.dispatch("napi_throw", [test.bridge.values.add(error)], new Uint8Array());
  expect(() => test.bridge.load("/fixture.node")).toThrow(error);
  expect(test.failures).toEqual([]);
  expect(test.trace.filter(frame => frame.kind === 4).map(frame => [frame.operation, frame.status])).toEqual([["napi_add_finalizer", 0], ["napi_delete_reference", 0]]);
});

it("binds each module registration to its active load before accepting operations", () => {
  const registration: NativeFrame = { kind: 3, sequence: 1, scope: 1n, environment: 1n, operation: "register-environment", status: 0, args: [10n], bytes: new TextEncoder().encode("/fixture.node") };
  const request: NativeFrame = { ...registration, sequence: 2, operation: "napi_get_undefined", args: [], bytes: new Uint8Array() };
  const valid = fixture([registration, request, completion]);
  valid.bridge.load("/fixture.node"); expect(valid.failures).toEqual([]);
  expect(valid.trace.filter(frame => frame.kind === 4).map(frame => frame.environment)).toEqual([1n, 1n]);
  for (const patch of [{ environment: 0n }, { environment: 0x1_0000_0001n }, { args: [11n] }, { bytes: new TextEncoder().encode("/different.node") }]) {
    const invalid = fixture([{ ...registration, ...patch }, completion]);
    expect(() => invalid.bridge.load("/fixture.node")).toThrow(/registration/u);
    expect(invalid.writes()).toBe(1);
  }
  const unknown = fixture([{ ...request, sequence: 1 }, completion]);
  expect(() => unknown.bridge.load("/fixture.node")).toThrow(/environment/u);
  expect(unknown.writes()).toBe(1);
});

it("reads a small frame in one crossing and preserves consecutive buffered frames", () => {
  const test = fixture([completion, { ...completion, sequence: 2, scope: 2n }], false, undefined, false, { readSize: 65536, merged: true });
  test.bridge.load("/fixture.node");
  test.bridge.load("/fixture.node");
  expect(test.reads()).toBe(1);
  expect(test.transport.map(event => event.operation)).toEqual(["write", "read", "write"]);
  expect(test.transport.find(event => event.operation === "read")?.bytes).toBe(encodeNativeFrame(completion).length * 2);
  expect(test.transport.every(event => event.milliseconds >= 0)).toBe(true);
  expect(test.failures).toEqual([]);
});

it("retires a stale readiness wait and services a prefetched async frame without another wake", async () => {
  const reference: NativeFrame = { kind: 7, sequence: 5, scope: 0x1_0000_0005n, environment: 0n, operation: "async-reference", status: 0, args: [5n, 1n], bytes: new Uint8Array() };
  const test = fixture([completion, reference], true, undefined, false, { readSize: 65536, merged: true, waitForAbort: true });
  test.bridge.watch();
  test.bridge.load("/fixture.node");
  for (let index = 0; index < 6; index++) await Promise.resolve();
  expect(test.bridge.pending).toBe(1);
  expect(test.reads()).toBe(1);
  expect(test.failures).toEqual([]);
});

it("admits hundreds of live thread-safe functions and queued work items, as one bundler build holds", () => {
  const live = (kind: 6 | 7, identity: number): NativeFrame => ({ kind, sequence: identity, scope: 0x1_0000_0000n | BigInt(identity), environment: 0n, operation: kind === 6 ? "async-queued" : "async-reference", status: 0, args: kind === 6 ? [BigInt(identity)] : [BigInt(identity), 1n], bytes: new Uint8Array() });
  const frames = [...Array.from({ length: 300 }, (_, index) => live(7, index + 1)), ...Array.from({ length: 300 }, (_, index) => live(6, index + 301))];
  const test = fixture([...frames, completion]); test.bridge.load("/fixture.node");
  expect(test.failures).toEqual([]);
  expect(test.bridge.pending).toBe(600);
});

it("traces actual invocation and result frames with their original scope identity", () => {
  const test = fixture([completion]); test.bridge.load("/fixture.node");
  expect(test.trace.map(frame => [frame.kind, frame.sequence, frame.scope, frame.operation])).toEqual([[1, 1, 1n, "load"], [2, 1, 1n, "load"]]);
  expect(test.writes()).toBe(1);
});

it("traces a Node-API reply only after its control write completes", () => {
  const request: NativeFrame = { kind: 3, sequence: 1, scope: 1n, environment: 0n, operation: "napi_get_undefined", status: 0, args: [], bytes: new Uint8Array() };
  const test = fixture([request, completion]);
  test.bridge.load("/fixture.node");
  expect(test.trace.map(frame => [frame.kind, frame.sequence, frame.operation])).toEqual([
    [1, 1, "load"], [3, 1, "napi_get_undefined"], [4, 1, "napi_get_undefined"], [2, 1, "load"],
  ]);
  expect(test.writes()).toBe(2);
});

it("delivers native Linux signals once without treating them as Node-API callbacks", () => {
  const signal = { kind: 8, sequence: 1, scope: 0x1_0000_0001n, environment: 0n, operation: "signal", status: 0, args: [2n], bytes: new Uint8Array() };
  const test = fixture([signal, completion, signal, { ...completion, sequence: 2, scope: 2n }]);
  test.bridge.load("/fixture.node"); expect(test.signals).toEqual([2]);
  expect(() => test.bridge.load("/fixture.node")).toThrow(/signal/u);
  expect(test.failures).toHaveLength(1);
});

it("handles short control reads and retires a stale completion without replay", () => {
  const test = fixture([{ ...completion, sequence: 2, scope: 2n }]);
  expect(() => test.bridge.load("/fixture.node")).toThrow(/Stale/u);
  expect(test.failures).toHaveLength(1);
  expect(() => test.bridge.load("/fixture.node")).toThrow(/Stale/u);
  expect(test.writes()).toBe(1);
});

it("keeps a native application exception separate from transport failure", () => {
  const test = fixture([completion, { ...completion, sequence: 2, scope: 2n }]), error = new Error("application");
  test.bridge.values.dispatch("napi_throw", [test.bridge.values.add(error)], new Uint8Array());
  expect(() => test.bridge.load("/fixture.node")).toThrow(error);
  expect(test.bridge.load("/fixture.node")).toBeUndefined();
  expect(test.failures).toEqual([]); expect(test.writes()).toBe(2);
});

it("delivers a fatal exception through the process exception owner without leaving a pending value", () => {
  const fatal: NativeFrame = { kind: 3, sequence: 1, scope: 1n, environment: 0n, operation: "napi_fatal_exception", status: 0, args: [1n], bytes: new Uint8Array() };
  const test = fixture([fatal, completion]), error = new Error("fatal native callback");
  test.bridge.values.add(error);
  expect(() => test.bridge.load("/fixture.node")).not.toThrow();
  expect(test.exceptions).toEqual([error]); expect(test.failures).toEqual([]);
  expect(test.bridge.values.dispatch("napi_is_exception_pending", [], new Uint8Array()).args).toEqual([0n]);
  expect(test.trace.find(frame => frame.kind === 4)?.status).toBe(0);
});

it("delivers async completion exceptions before idle and clears them before another call", async () => {
  const scope = 0x1_0000_0001n;
  const error = new Error("async completion error");
  const test = fixture([
    { kind: 6, sequence: 1, scope, environment: 0n, operation: "async-queued", status: 0, args: [1n], bytes: new Uint8Array() }, completion,
    { kind: 3, sequence: 1, scope, environment: 0n, operation: "napi_throw", status: 0, args: [1n], bytes: new Uint8Array() },
    { kind: 5, sequence: 1, scope, environment: 0n, operation: "async-complete", status: 0, args: [1n], bytes: new Uint8Array() },
    { ...completion, sequence: 2, scope: 2n },
  ], true, caught => { expect(caught).toBe(error); expect(() => test.bridge.load("/fixture.node")).toThrow(error); });
  test.bridge.values.add(error);
  test.bridge.load("/fixture.node"); test.bridge.watch();
  await new Promise(done => setTimeout(done, 0));
  expect(test.exceptions).toEqual([error]); expect(test.failures).toEqual([]);
  expect(test.bridge.pending).toBe(0);
  expect(test.bridge.load("/fixture.node")).toBeUndefined();
});

it("references thread-safe functions independently from queued native callbacks", () => {
  const reference = { kind: 7, sequence: 5, scope: 0x1_0000_0005n, environment: 0n, operation: "async-reference", status: 0, args: [5n, 1n], bytes: new Uint8Array() };
  const test = fixture([reference, completion, { ...reference, args: [5n, 0n] }, { ...completion, sequence: 2, scope: 2n }, { ...reference, args: [5n, 1n] }, { ...completion, sequence: 3, scope: 3n }, { ...reference, args: [5n, 2n] }, { ...completion, sequence: 4, scope: 4n }]);
  test.bridge.load("/fixture.node"); expect(test.bridge.pending).toBe(1);
  test.bridge.load("/fixture.node"); expect(test.bridge.pending).toBe(0);
  test.bridge.load("/fixture.node"); expect(test.bridge.pending).toBe(1);
  test.bridge.load("/fixture.node"); expect(test.bridge.pending).toBe(0);
  expect(test.failures).toEqual([]);
});

it("keeps exception re-entry rules while delivery waits in the process scheduler", async () => {
  const scope = 0x1_0000_0001n, error = new Error("scheduled native error");
  const test = fixture([
    { kind: 6, sequence: 1, scope, environment: 0n, operation: "async-queued", status: 0, args: [1n], bytes: new Uint8Array() }, completion,
    { kind: 3, sequence: 1, scope, environment: 0n, operation: "napi_throw", status: 0, args: [1n], bytes: new Uint8Array() },
    { kind: 5, sequence: 1, scope, environment: 0n, operation: "async-complete", status: 0, args: [1n], bytes: new Uint8Array() },
    { ...completion, sequence: 2, scope: 2n, environment: 0n, operation: "cleanup" },
    { ...completion, sequence: 3, scope: 3n, environment: 0n, operation: "finalize-environments" },
    { ...completion, sequence: 4, scope: 4n, environment: 0n, operation: "retire-environment" },
  ], true, caught => {
    expect(caught).toBe(error); expect(() => test.bridge.load("/fixture.node")).toThrow(error);
    test.bridge.dispose();
  }, true);
  test.bridge.values.add(error); test.bridge.load("/fixture.node"); test.bridge.watch();
  await new Promise(done => setTimeout(done, 0));
  test.deliverException();
  expect(() => test.bridge.load("/fixture.node")).toThrow(/retired/u); expect(test.failures).toEqual([]);
});

/** The version word of a written frame: its length prefix, then "OXNA", then the version. */
const versionOf = (bytes: Uint8Array | undefined): number => bytes === undefined ? -1 : new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(8, true);
const signalFrame = (signal: bigint, sequence = 1): NativeFrame => ({ kind: 8, sequence, scope: 0x1_0000_0000n + BigInt(sequence), environment: 0n, operation: "signal", status: 0, args: [signal], bytes: new Uint8Array() });
const watched = (operation: "watch-signal" | "unwatch-signal", status = 0, sequence = 1): NativeFrame => ({ kind: 2, sequence, scope: BigInt(sequence), environment: 0n, operation, status, args: [0n], bytes: new Uint8Array() });

it("writes and reads legacy loads at every supported helper version", () => {
  for (const bridgeVersion of [15, 16, 17, 18, 19] as const) {
    const test = fixture([completion], false, undefined, false, { bridgeVersion });
    test.bridge.load("/fixture.node");
    expect(versionOf(test.written[0])).toBe(bridgeVersion);
    expect(test.trace[0]).toMatchObject({ args: [1n], bytes: new TextEncoder().encode("/fixture.node") });
    expect(test.failures).toEqual([]);
  }
  // A frame at another version than the profile names is a protocol failure, never reinterpreted.
  const other = new NativeBridge({ call: () => Promise.reject(new Error("unused")) }, { read: () => encodeNativeFrame(completion, 15), writeAll: () => undefined }, 3, 4, { changed: () => undefined, failed: () => undefined, uncaught: () => undefined, bridgeVersion: 16 });
  expect(() => other.load("/fixture.node")).toThrow(/version mismatch/u);
});

it("binds a load to its library and passes the caller's exports handle with the optional filename", () => {
  const path = "/π.node", bytes = new TextEncoder().encode(path), initialExports = { marker: true };
  const registration = { ...completion, kind: 3, environment: 1n, operation: "register-environment", args: [10n], bytes };
  for (const moduleFilename of [undefined, "/alias #.node", path]) {
    const test = fixture([registration, { ...completion, args: [1n] }]);
    expect(test.bridge.loadModule(path, initialExports, moduleFilename)).toBe(initialExports);
    expect(test.trace[0]).toMatchObject({ operation: "load", args: [1n, 8n], bytes: new TextEncoder().encode(path + (moduleFilename ?? "")) });
    expect(test.failures).toEqual([]);
  }
  const substituted = fixture([{ ...registration, bytes: new TextEncoder().encode("/alias.node") }]);
  expect(() => substituted.bridge.loadModule(path, initialExports, "/alias.node")).toThrow(/registration/u);
  expect(substituted.writes()).toBe(1);
});

it("refuses an unrepresentable process.dlopen before writing to an older helper", () => {
  const path = "/fixture.node", initialExports = { marker: true };
  for (const bridgeVersion of [15, 16, 17, 18] as const) {
    const test = fixture([{ ...completion, args: [1n] }], false, undefined, false, { bridgeVersion });
    for (const filename of [undefined, "/alias.node"]) {
      expect(thrown(() => test.bridge.loadModule(path, initialExports, filename))).toMatchObject({
        code: "FEATURE_NOT_AVAILABLE", detail: { lateFailure: "unavailable-builtin", subject: "process.dlopen" },
      });
    }
    expect(test.writes()).toBe(0);
    expect(test.bridge.loadModule(path, initialExports, path)).toBe(initialExports);
    expect(test.trace[0]).toMatchObject({ args: [1n], bytes: new TextEncoder().encode(path) });
    expect(test.failures).toEqual([]);
  }
});

it("bounds both UTF-8 paths before sending a load", () => {
  const path = "/fixture.node", limit = "/" + "λ".repeat(2047), test = fixture([completion]);
  for (const invalid of ["", "relative", "/a\0b", limit + "a"]) {
    expect(() => test.bridge.loadModule(invalid, {}, undefined)).toThrow();
    expect(() => test.bridge.loadModule(path, {}, invalid)).toThrow();
  }
  expect(() => test.bridge.loadModule("/bad\ud800", {}, undefined)).toThrow();
  expect(test.writes()).toBe(0);
  test.bridge.loadModule(limit, {}, limit.slice(0, -1) + "é");
  expect(test.trace[0]?.args).toEqual([1n, 4095n]);
  expect(test.trace[0]?.bytes.length).toBe(8190);
});

it("bridge 16: watch-signal and unwatch-signal install a listenable signal's handler, refusals arrive as the result's EINVAL status, and every listenable signal is delivered", () => {
  const test = fixture([watched("watch-signal"), signalFrame(10n), watched("unwatch-signal", 0, 2), watched("watch-signal", 22, 3)], false, undefined, false, { bridgeVersion: 16 });
  test.bridge.watchSignal(10, true);
  expect(test.signals).toEqual([]);
  test.bridge.watchSignal(10, false);
  expect(test.signals).toEqual([10]);
  expect(thrown(() => { test.bridge.watchSignal(28, true); })).toMatchObject({ code: "INVALID_ARGUMENT", detail: { reason: "native-signal-refused", signal: 28 } });
  // KILL, STOP and the synchronous fault signals are refused before the host is asked.
  for (const signal of [9, 19, 11, 4, 0, 32]) expect(() => { test.bridge.watchSignal(signal, true); }).toThrow(/cannot be listened/u);
});

it("bridge 15: SIGHUP, SIGINT and SIGTERM stay caught, a listener for any other signal is refused with a typed reason, and only those three are delivered", () => {
  const test = fixture([signalFrame(1n), completion], false, undefined, false, { bridgeVersion: 15 });
  for (const signal of [1, 2, 15]) { test.bridge.watchSignal(signal, true); test.bridge.watchSignal(signal, false); }
  expect(test.writes()).toBe(0);
  for (const signal of [3, 10, 12, 28]) {
    expect(thrown(() => { test.bridge.watchSignal(signal, true); })).toMatchObject({ code: "FEATURE_NOT_AVAILABLE", detail: { reason: "native-bridge-signal-listener", signal, bridgeVersion: 15 } });
  }
  test.bridge.load("/fixture.node");
  expect(test.signals).toEqual([1]);
  const stale = fixture([signalFrame(10n), completion], false, undefined, false, { bridgeVersion: 15 });
  expect(() => stale.bridge.load("/fixture.node")).toThrow(/signal/u);
});

/** What `run` throws, for matching its typed code and detail. */
function thrown(run: () => unknown): unknown {
  try { run(); } catch (error: unknown) { return error; }
  throw new Error("expected a throw");
}

// Bridge 17 (engine ADR 0026, crossed calls): the helper asks for a turn before it runs an asynchronous completion.
const queuedScope = 0x1_0000_0001n, turnScope = 0x1_0000_0002n, nothing = new Uint8Array();
const queuedWork: NativeFrame = { kind: 6, sequence: 1, scope: queuedScope, environment: 0n, operation: "async-queued", status: 0, args: [1n], bytes: nothing };
const completedWork: NativeFrame = { kind: 5, sequence: 1, scope: queuedScope, environment: 0n, operation: "async-complete", status: 0, args: [1n], bytes: nothing };
const turn = (state: bigint): NativeFrame => ({ kind: 10, sequence: 2, scope: turnScope, environment: 0n, operation: "turn", status: 0, args: [state], bytes: nothing });
const sent = (test: ReturnType<typeof fixture>) => test.written.map(bytes => decodeNativeFrame(bytes.subarray(4))).map(frame => `${String(frame.kind)}:${frame.operation}:${frame.args.join(",")}`);
const settle = async (): Promise<void> => { for (let round = 0; round < 8; round++) await Promise.resolve(); };

it("grants a turn at once while JavaScript is idle and serves the completion inside it", async () => {
  const test = fixture([
    queuedWork, turn(1n),
    { kind: 3, sequence: 1, scope: queuedScope, environment: 0n, operation: "napi_create_object", status: 0, args: [], bytes: nothing },
    completedWork, turn(0n),
  ], true);
  test.bridge.watch(); await settle();
  expect(sent(test)).toEqual(["10:turn:1", expect.stringMatching(/^4:napi_create_object:/u)]);
  expect(test.bridge.pending).toBe(0); expect(test.failures).toEqual([]);
});

it("does not grant a turn asked for during a synchronous call until JavaScript is idle again", async () => {
  const test = fixture([queuedWork, turn(1n), completion, completedWork, turn(0n)], true);
  expect(test.bridge.load("/fixture.node")).toBeUndefined();
  // The call returned to JavaScript: only its own invocation has been written, and the work is still pending.
  expect(sent(test).map(frame => frame.split(":").slice(0, 2).join(":"))).toEqual(["1:load"]);
  expect(test.bridge.pending).toBe(1);
  test.bridge.watch();
  // Idle is a later task, not the rest of this one.
  expect(test.written).toHaveLength(1);
  await settle();
  expect(sent(test).slice(1)).toEqual(["10:turn:1"]);
  expect(test.bridge.pending).toBe(0); expect(test.failures).toEqual([]);
});

it("refuses a turn request from an older helper, a second request and a malformed one", async () => {
  expect(() => fixture([turn(1n), completion], false, undefined, false, { bridgeVersion: 16 })).toThrow();
  const twice = fixture([turn(1n), { ...turn(1n), sequence: 3, scope: 0x1_0000_0003n }, completion]);
  expect(() => twice.bridge.load("/fixture.node")).toThrow(/turn/u);
  for (const patch of [{ args: [2n] }, { args: [] }, { status: 1 }, { operation: "grant" }, { bytes: new Uint8Array([1]) }] satisfies Partial<NativeFrame>[]) {
    const test = fixture([{ ...turn(1n), ...patch }, completion]);
    expect(() => test.bridge.load("/fixture.node")).toThrow();
  }
  const ended = fixture([queuedWork, turn(1n), completedWork, { ...turn(0n), sequence: 3, scope: 0x1_0000_0003n }], true);
  ended.bridge.watch(); await settle();
  expect(ended.failures).toHaveLength(1);
});
