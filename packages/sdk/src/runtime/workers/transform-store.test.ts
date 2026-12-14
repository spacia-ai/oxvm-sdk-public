import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TransformCacheEntry } from "./assistance/transform-cache.js";
import { TransformStore, type TransformFiles, type TransformProgram } from "./transform-store.js";
import { TRANSFORM_CACHE_NAMESPACE } from "./userspace-storage-channel.js";

const RELEASE = `${"e".repeat(64)}-0.1.0-alpha.408`;
const program: TransformProgram = { entry: "/workspace/site/build/server/index.js", profile: { identity: "node24", runtimeSHA256: "a".repeat(64) } };
const entry = (key: string): TransformCacheEntry => ({ key, module: {
  shape: { imports: [], exports: [], forwards: [], stars: [], dependencies: [], runtimeName: "r", factoryName: "f", topLevelAwait: false },
  registration: { code: `reg ${key}`, map: "{}" }, implementation: { code: `impl ${key}`, map: "{}" } } });

function memoryFiles(): TransformFiles & { readonly saved: Map<string, Uint8Array<ArrayBuffer>> } {
  const saved = new Map<string, Uint8Array<ArrayBuffer>>();
  return {
    saved,
    readTransformCache: namespace => Promise.resolve(saved.get(namespace)),
    writeTransformCache: (namespace, data) => { saved.set(namespace, data); return Promise.resolve(); },
  };
}

describe("TransformStore", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("names a program's file by release and program, in the storage channel's form", () => {
    const store = new TransformStore(memoryFiles(), RELEASE, () => undefined);
    const name = store.namespace(program);
    expect(name).toMatch(TRANSFORM_CACHE_NAMESPACE);
    expect(store.namespace({ ...program, entry: "/other.js" })).not.toBe(name);
    expect(store.namespace({ ...program, profile: { ...program.profile, runtimeSHA256: "b".repeat(64) } })).not.toBe(name);
  });

  it("writes what a run used once its batches stop, and the next run loads exactly that", async () => {
    const files = memoryFiles(), store = new TransformStore(files, RELEASE, () => undefined);
    expect(await store.load(program)).toBeUndefined();
    const a = "a".repeat(64), b = "b".repeat(64);
    store.keep(program, { entries: [entry(a)], used: [a] });
    store.keep(program, { entries: [entry(b)], used: [a, b] });
    expect(files.saved.size).toBe(0);
    await vi.runAllTimersAsync();
    expect(files.saved.size).toBe(1);
    const next = new TransformStore(files, RELEASE, () => undefined);
    expect((await next.load(program))?.map(item => item.key)).toEqual([a, b]);
  });

  it("retains previously lowered entries non-destructively when a restart wrapper uses only a subset", async () => {
    const files = memoryFiles(), store = new TransformStore(files, RELEASE, () => undefined);
    const a = "a".repeat(64), b = "b".repeat(64);
    store.keep(program, { entries: [entry(a), entry(b)], used: [a, b] });
    await vi.runAllTimersAsync();
    const later = new TransformStore(files, RELEASE, () => undefined);
    await later.load(program);
    later.keep(program, { entries: [], used: [b] });
    await vi.runAllTimersAsync();
    expect((await new TransformStore(files, RELEASE, () => undefined).load(program))?.map(item => item.key)).toEqual([a, b]);
  });

  it("reads an unreadable file as none and reports why", async () => {
    const files = memoryFiles(), warned: unknown[] = [];
    const store = new TransformStore(files, RELEASE, error => { warned.push(error); });
    files.saved.set(store.namespace(program), new TextEncoder().encode("[{\"key\":\"nope\"}]"));
    expect(await store.load(program)).toBeUndefined();
    expect(warned).toHaveLength(1);
    const failing = new TransformStore({ readTransformCache: () => Promise.reject(new Error("gone")), writeTransformCache: () => Promise.resolve() }, RELEASE, error => { warned.push(error); });
    expect(await failing.load(program)).toBeUndefined();
    expect(warned).toHaveLength(2);
    // Transient storage failures do not poison the in-memory cache.
    expect(failing.peek(program)).toBeUndefined();
  });

  it("serves repeat lookups from memory via peek without hitting storage again", async () => {
    let reads = 0;
    const saved = new Map<string, Uint8Array<ArrayBuffer>>();
    const files: TransformFiles = {
      readTransformCache: namespace => { reads += 1; return Promise.resolve(saved.get(namespace)); },
      writeTransformCache: (namespace, data) => { saved.set(namespace, data); return Promise.resolve(); },
    };
    const store = new TransformStore(files, RELEASE, () => undefined);
    expect(store.peek(program)).toBeUndefined();
    expect(await store.load(program)).toBeUndefined();
    expect(reads).toBe(1);
    // Cached miss stays resident in memory as [].
    expect(store.peek(program)).toEqual([]);
    expect(await store.load(program)).toBeUndefined();
    expect(reads).toBe(1);

    const a = "c".repeat(64);
    store.keep(program, { entries: [entry(a)], used: [a] });
    expect(store.peek(program)?.map(item => item.key)).toEqual([a]);
    expect((await store.load(program))?.map(item => item.key)).toEqual([a]);
    expect(reads).toBe(1);
  });
});
