import { describe, expect, it, vi } from "vitest";
import {
  WASM_CODE_CACHE_PREFIX,
  WasmCodeCache,
  type WasmCodeCacheBucket,
  type WasmCodeCacheStorage,
  wasmCodeCacheBucketName,
} from "./wasm-code-cache.js";

const VALID_WASM_A = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
const VALID_WASM_B = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x00, 0x03, 0x01, 0x61, 0x00,
]);

class MemoryBucket implements WasmCodeCacheBucket {
  readonly entries = new Map<string, { readonly bytes: Uint8Array; readonly headers: Record<string, string>; readonly status: number }>();
  putFailure: Error | undefined;

  match(request: string): Promise<Response | undefined> {
    const entry = this.entries.get(request);
    if (entry === undefined) return Promise.resolve(undefined);
    return Promise.resolve(new Response(entry.bytes.slice(), { status: entry.status, headers: entry.headers }));
  }

  async put(request: string, response: Response): Promise<void> {
    if (this.putFailure !== undefined) throw this.putFailure;
    const bytes = new Uint8Array(await response.arrayBuffer());
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => { headers[key] = value; });
    this.entries.set(request, { bytes, headers, status: response.status });
  }

  delete(request: string): Promise<boolean> {
    return Promise.resolve(this.entries.delete(request));
  }

  keys(): Promise<readonly Request[]> {
    return Promise.resolve([...this.entries.keys()].map((url) => new Request(url)));
  }
}

class MemoryCacheStorage implements WasmCodeCacheStorage {
  readonly buckets = new Map<string, MemoryBucket>();

  openBucket(cacheName: string): MemoryBucket {
    let bucket = this.buckets.get(cacheName);
    if (bucket === undefined) {
      bucket = new MemoryBucket();
      this.buckets.set(cacheName, bucket);
    }
    return bucket;
  }

  open(cacheName: string): Promise<WasmCodeCacheBucket> {
    return Promise.resolve(this.openBucket(cacheName));
  }

  keys(): Promise<readonly string[]> {
    return Promise.resolve([...this.buckets.keys()]);
  }

  delete(cacheName: string): Promise<boolean> {
    return Promise.resolve(this.buckets.delete(cacheName));
  }
}

describe("WasmCodeCache (SL-12 / ISS-002)", () => {
  it("compiles via compileStreaming on miss, caches across instances, and hits without reloading bytes", async () => {
    const storage = new MemoryCacheStorage();
    const compileStreaming = vi.fn(async (response: Response) => WebAssembly.compile(await response.arrayBuffer()));
    let clock = 1_000;
    const scope = { engineReleaseId: "rel-2026-12", jitApiVersion: 165, cpuKey: "x86-64-v3" };

    const first = new WasmCodeCache({ scope, storage, compileStreaming, now: () => clock });
    const loadFirst = vi.fn(() => Promise.resolve(VALID_WASM_A.slice()));
    const miss = await first.compileOrLoad("pack-a", VALID_WASM_A.byteLength, loadFirst);
    expect(miss.hit).toBe(false);
    expect(miss.module).toBeInstanceOf(WebAssembly.Module);
    expect(loadFirst).toHaveBeenCalledTimes(1);
    expect(compileStreaming).toHaveBeenCalledTimes(1);

    // Second cache instance (simulating page reload) hits CacheStorage without calling loadBytes.
    clock = 2_000;
    const second = new WasmCodeCache({ scope, storage, compileStreaming, now: () => clock });
    const loadSecond = vi.fn(() => Promise.reject(new Error("should not fetch bytes on cache hit")));
    const hit = await second.compileOrLoad("pack-a", VALID_WASM_A.byteLength, loadSecond);
    expect(hit.hit).toBe(true);
    expect(hit.module).toBeInstanceOf(WebAssembly.Module);
    expect(loadSecond).not.toHaveBeenCalled();
    expect(compileStreaming).toHaveBeenCalledTimes(2);
    expect(second.metrics().hits).toBe(1);
  });

  it("purges older engine-release buckets on open while preserving unrelated caches", async () => {
    const storage = new MemoryCacheStorage();
    await storage.open(`${WASM_CODE_CACHE_PREFIX}old-release:164`);
    await storage.open("unrelated-app-cache");

    const scope = { engineReleaseId: "new-release", jitApiVersion: 165, cpuKey: "x86-64-v3" };
    const cache = new WasmCodeCache({
      scope,
      storage,
      compileStreaming: async (response) => WebAssembly.compile(await response.arrayBuffer()),
    });
    await cache.compileBytesOrLoad("pack-a", VALID_WASM_A.slice());

    expect([...storage.buckets.keys()].sort()).toEqual([
      wasmCodeCacheBucketName(scope),
      "unrelated-app-cache",
    ]);
  });

  it("enforces bounded LRU eviction under maxBytes", async () => {
    const storage = new MemoryCacheStorage();
    let clock = 100;
    const scope = { engineReleaseId: "rel-1", jitApiVersion: 165, cpuKey: "x86-64-v3" };
    const cache = new WasmCodeCache({
      scope,
      maxBytes: VALID_WASM_A.byteLength + VALID_WASM_B.byteLength - 1,
      storage,
      compileStreaming: async (response) => WebAssembly.compile(await response.arrayBuffer()),
      now: () => clock,
    });

    await cache.compileBytesOrLoad("pack-a", VALID_WASM_A.slice());
    clock = 200;
    await cache.compileBytesOrLoad("pack-b", VALID_WASM_B.slice());

    expect(cache.metrics().evictions).toBe(1);
    const bucket = storage.buckets.get(cache.bucketName);
    expect(bucket?.entries.size).toBe(1);
    expect([...(bucket?.entries.keys() ?? [])][0]).toContain("/pack-b/");
  });

  it("self-heals corrupted entries and fails open on QuotaExceededError", async () => {
    const storage = new MemoryCacheStorage();
    const scope = { engineReleaseId: "rel-1", jitApiVersion: 165, cpuKey: "x86-64-v3" };
    const bucket = storage.openBucket(wasmCodeCacheBucketName(scope));
    bucket.entries.set("https://oxvm-wasm-cache.invalid/pack-a/x86-64-v3", {
      bytes: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
      headers: {
        "Content-Type": "application/wasm",
        "X-OxVM-Bytes": String(VALID_WASM_A.byteLength),
        "X-OxVM-Touched": "10",
        "X-OxVM-CpuKey": scope.cpuKey,
      },
      status: 200,
    });

    const cache = new WasmCodeCache({
      scope,
      storage,
      compileStreaming: async (response) => WebAssembly.compile(await response.arrayBuffer()),
    });
    const healed = await cache.compileBytesOrLoad("pack-a", VALID_WASM_A.slice());
    expect(healed.hit).toBe(false);
    expect(healed.module).toBeInstanceOf(WebAssembly.Module);
    expect(cache.metrics().corruptedEntriesPurged).toBe(1);

    // QuotaExceededError on put degrades cleanly to WebAssembly.compile without throwing.
    bucket.putFailure = new DOMException("quota exceeded", "QuotaExceededError");
    const fallback = await cache.compileBytesOrLoad("pack-b", VALID_WASM_B.slice());
    expect(fallback.hit).toBe(false);
    expect(fallback.module).toBeInstanceOf(WebAssembly.Module);
    expect(cache.metrics().storageErrors).toBe(1);
  });
});
