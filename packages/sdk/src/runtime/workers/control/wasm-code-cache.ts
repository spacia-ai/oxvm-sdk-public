import { VMError } from "../../errors.js";

/** Prefix for all persistent V8 Wasm code cache buckets managed by OxVM. */
export const WASM_CODE_CACHE_PREFIX = "oxvm-wasm-code-v1:";
/** Owner-approved default LRU storage budget (128 MiB per runtime origin, ISS-002). */
export const WASM_CODE_CACHE_MAX_BYTES = 128 * 1024 * 1024;
/** Minimum dynamic JIT module size worth a CacheStorage round-trip (linked Tier-1 batches). */
export const WASM_CODE_CACHE_MIN_DYNAMIC_BYTES = 32 * 1024;

const SYNTHETIC_CACHE_ORIGIN = "https://oxvm-wasm-cache.invalid/";
const HEADER_BYTES = "X-OxVM-Bytes";
const HEADER_TOUCHED = "X-OxVM-Touched";
const HEADER_CPU_KEY = "X-OxVM-CpuKey";
const SAFE_SEGMENT = /^[A-Za-z0-9._:-]{1,128}$/u;

export interface WasmCodeCacheBucket {
  match(request: string): Promise<Response | undefined>;
  put(request: string, response: Response): Promise<void>;
  delete(request: string): Promise<boolean>;
  keys(): Promise<readonly Request[]>;
}

export interface WasmCodeCacheStorage {
  open(cacheName: string): Promise<WasmCodeCacheBucket>;
  keys(): Promise<readonly string[]>;
  delete(cacheName: string): Promise<boolean>;
}

export interface WasmCodeCacheScope {
  readonly engineReleaseId: string;
  readonly jitApiVersion: number;
  readonly cpuKey: string;
}

export interface WasmCodeCacheOptions {
  readonly scope: WasmCodeCacheScope;
  readonly maxBytes?: number;
  readonly storage?: WasmCodeCacheStorage | null;
  readonly compileStreaming?: (response: Response) => Promise<WebAssembly.Module>;
  readonly compileBytes?: (bytes: Uint8Array<ArrayBuffer>) => Promise<WebAssembly.Module>;
  readonly now?: () => number;
}

export interface WasmCodeCacheResult {
  readonly module: WebAssembly.Module;
  readonly hit: boolean;
  readonly compileMilliseconds: number;
}

export interface WasmCodeCacheMetrics {
  readonly hits: number;
  readonly misses: number;
  readonly evictions: number;
  readonly corruptedEntriesPurged: number;
  readonly storageErrors: number;
  readonly disabled: boolean;
}

/**
 * Returns the browser's `CacheStorage` wrapped behind `WasmCodeCacheStorage`, or `null` when
 * unavailable (Node test harnesses, opaque origins, or private browsing restrictions).
 */
export function browserWasmCodeCacheStorage(): WasmCodeCacheStorage | null {
  try {
    if (typeof caches === "undefined") return null;
    const storage = caches;
    return {
      open: async (name) => {
        const cache = await storage.open(name);
        return {
          match: (request) => cache.match(request),
          put: (request, response) => cache.put(request, response),
          delete: (request) => cache.delete(request),
          keys: () => cache.keys(),
        };
      },
      keys: () => storage.keys(),
      delete: (name) => storage.delete(name),
    };
  } catch {
    return null;
  }
}

export function wasmCodeCacheBucketName(scope: Pick<WasmCodeCacheScope, "engineReleaseId" | "jitApiVersion">): string {
  const release = sanitizeSegment(scope.engineReleaseId, "engineReleaseId");
  if (!Number.isInteger(scope.jitApiVersion) || scope.jitApiVersion < 1) {
    throw new VMError("INVALID_ARGUMENT", "WasmCodeCache jitApiVersion must be a positive integer");
  }
  return `${WASM_CODE_CACHE_PREFIX}${release}:${String(scope.jitApiVersion)}`;
}

/**
 * Persistent `CacheStorage`-backed `WebAssembly.compileStreaming` code cache (SL-12 / ISS-002).
 *
 * Keyed by `(engineReleaseId, jitApiVersion, moduleKey, cpuKey)` with a bounded 128 MiB LRU
 * eviction policy. Automatically purges older `oxvm-wasm-code-v1:*` buckets when the engine
 * release or JIT ABI changes, heals corrupted entries on header/compile errors, and fails open
 * on `QuotaExceededError` or restricted storage environments without blocking guest execution.
 */
export class WasmCodeCache {
  readonly #scope: WasmCodeCacheScope;
  readonly #bucketName: string;
  readonly #maxBytes: number;
  readonly #storage: WasmCodeCacheStorage | null;
  readonly #compileStreaming: (response: Response) => Promise<WebAssembly.Module>;
  readonly #compileBytes: (bytes: Uint8Array<ArrayBuffer>) => Promise<WebAssembly.Module>;
  readonly #now: () => number;
  #bucketPromise: Promise<WasmCodeCacheBucket | null> | undefined;
  #entriesPromise: Promise<Map<string, { readonly bytes: number; readonly touched: number }>> | undefined;
  #entries: Map<string, { readonly bytes: number; readonly touched: number }> | undefined;
  #totalCachedBytes = 0;
  #disabled = false;
  #hits = 0;
  #misses = 0;
  #evictions = 0;
  #corruptedEntriesPurged = 0;
  #storageErrors = 0;

  constructor(options: WasmCodeCacheOptions) {
    this.#scope = {
      engineReleaseId: sanitizeSegment(options.scope.engineReleaseId, "engineReleaseId"),
      jitApiVersion: options.scope.jitApiVersion,
      cpuKey: sanitizeSegment(options.scope.cpuKey, "cpuKey"),
    };
    this.#bucketName = wasmCodeCacheBucketName(this.#scope);
    this.#maxBytes = options.maxBytes ?? WASM_CODE_CACHE_MAX_BYTES;
    if (!Number.isInteger(this.#maxBytes) || this.#maxBytes < 0) {
      throw new VMError("INVALID_ARGUMENT", "WasmCodeCache maxBytes must be a non-negative integer");
    }
    this.#storage = options.storage === undefined ? browserWasmCodeCacheStorage() : options.storage;
    this.#compileStreaming = options.compileStreaming ?? defaultCompileStreaming;
    this.#compileBytes = options.compileBytes ?? ((bytes) => WebAssembly.compile(bytes));
    this.#now = options.now ?? (() => Date.now());
  }

  get bucketName(): string {
    return this.#bucketName;
  }

  metrics(): WasmCodeCacheMetrics {
    return {
      hits: this.#hits,
      misses: this.#misses,
      evictions: this.#evictions,
      corruptedEntriesPurged: this.#corruptedEntriesPurged,
      storageErrors: this.#storageErrors,
      disabled: this.#disabled,
    };
  }

  /**
   * Resolves a compiled `WebAssembly.Module` from the persistent streaming code cache when
   * present and valid; otherwise invokes `loadBytes`, persists the validated `application/wasm`
   * `Response` under the LRU budget, and compiles via `compileStreaming` so V8 retains native
   * machine code across reloads.
   */
  async compileOrLoad(
    moduleKey: string,
    expectedBytes: number,
    loadBytes: () => Promise<Uint8Array<ArrayBuffer>>,
  ): Promise<WasmCodeCacheResult> {
    const safeKey = sanitizeSegment(moduleKey, "moduleKey");
    if (!Number.isInteger(expectedBytes) || expectedBytes <= 0) {
      throw new VMError("INVALID_ARGUMENT", "WasmCodeCache expectedBytes must be a positive integer");
    }
    const url = `${SYNTHETIC_CACHE_ORIGIN}${encodeURIComponent(safeKey)}/${encodeURIComponent(this.#scope.cpuKey)}`;
    const bucket = await this.#openBucket();
    if (bucket !== null) {
      const cached = await this.#tryLoadCached(bucket, url, expectedBytes);
      if (cached !== undefined) return cached;
    }

    const bytes = await loadBytes();
    if (bytes.byteLength !== expectedBytes) {
      throw new VMError("PROTOCOL_ERROR", "WasmCodeCache module length does not match expected byte length");
    }
    this.#misses += 1;
    if (bucket !== null && expectedBytes <= this.#maxBytes) {
      const storedModule = await this.#storeAndCompile(bucket, url, bytes);
      if (storedModule !== undefined) return storedModule;
    }
    const started = performance.now();
    const module = await this.#compileBytes(bytes);
    return { module, hit: false, compileMilliseconds: performance.now() - started };
  }

  /** Convenience helper when raw Wasm bytes are already materialized in memory. */
  async compileBytesOrLoad(
    moduleKey: string,
    bytes: Uint8Array<ArrayBuffer>,
  ): Promise<WasmCodeCacheResult> {
    return this.compileOrLoad(moduleKey, bytes.byteLength, () => Promise.resolve(bytes));
  }

  async #openBucket(): Promise<WasmCodeCacheBucket | null> {
    if (this.#disabled || this.#storage === null || this.#maxBytes === 0) return null;
    this.#bucketPromise ??= this.#initializeBucket(this.#storage);
    return this.#bucketPromise;
  }

  async #initializeBucket(storage: WasmCodeCacheStorage): Promise<WasmCodeCacheBucket | null> {
    try {
      const names = await storage.keys();
      for (const name of names) {
        if (name.startsWith(WASM_CODE_CACHE_PREFIX) && name !== this.#bucketName) {
          await storage.delete(name);
        }
      }
      return await storage.open(this.#bucketName);
    } catch {
      this.#storageErrors += 1;
      this.#disabled = true;
      return null;
    }
  }

  async #tryLoadCached(
    bucket: WasmCodeCacheBucket,
    url: string,
    expectedBytes: number,
  ): Promise<WasmCodeCacheResult | undefined> {
    let response: Response | undefined;
    try {
      response = await bucket.match(url);
    } catch {
      this.#storageErrors += 1;
      return undefined;
    }
    if (response === undefined) return undefined;
    if (!this.#headersValid(response, expectedBytes)) {
      await this.#purgeCorrupt(bucket, url);
      return undefined;
    }
    const started = performance.now();
    try {
      const module = await this.#compileStreaming(response);
      this.#hits += 1;
      return { module, hit: true, compileMilliseconds: performance.now() - started };
    } catch {
      await this.#purgeCorrupt(bucket, url);
      return undefined;
    }
  }

  async #storeAndCompile(
    bucket: WasmCodeCacheBucket,
    url: string,
    bytes: Uint8Array<ArrayBuffer>,
  ): Promise<WasmCodeCacheResult | undefined> {
    try {
      await this.#evictToFit(bucket, bytes.byteLength);
      const touched = Math.floor(this.#now());
      const response = new Response(bytes, {
        status: 200,
        headers: {
          "Content-Type": "application/wasm",
          [HEADER_BYTES]: String(bytes.byteLength),
          [HEADER_TOUCHED]: String(touched),
          [HEADER_CPU_KEY]: this.#scope.cpuKey,
        },
      });
      await bucket.put(url, response);
      this.#recordEntry(url, bytes.byteLength, touched);
      const stored = await bucket.match(url);
      if (stored === undefined || !this.#headersValid(stored, bytes.byteLength)) {
        return undefined;
      }
      const started = performance.now();
      const module = await this.#compileStreaming(stored);
      return { module, hit: false, compileMilliseconds: performance.now() - started };
    } catch {
      this.#storageErrors += 1;
      return undefined;
    }
  }

  async #ensureEntries(bucket: WasmCodeCacheBucket): Promise<Map<string, { readonly bytes: number; readonly touched: number }>> {
    if (this.#entries !== undefined) return this.#entries;
    this.#entriesPromise ??= this.#scanEntries(bucket);
    return this.#entriesPromise;
  }

  async #scanEntries(bucket: WasmCodeCacheBucket): Promise<Map<string, { readonly bytes: number; readonly touched: number }>> {
    const map = new Map<string, { readonly bytes: number; readonly touched: number }>();
    let totalBytes = 0;
    const keys = await bucket.keys();
    for (const request of keys) {
      const match = await bucket.match(request.url);
      if (match === undefined) continue;
      const bytes = parsePositiveHeaderInt(match.headers.get(HEADER_BYTES));
      const touched = parseNonNegativeHeaderInt(match.headers.get(HEADER_TOUCHED));
      if (bytes === undefined || touched === undefined) {
        await this.#purgeCorrupt(bucket, request.url);
        continue;
      }
      totalBytes += bytes;
      map.set(request.url, { bytes, touched });
    }
    this.#entries = map;
    this.#totalCachedBytes = totalBytes;
    return map;
  }

  #recordEntry(url: string, bytes: number, touched: number): void {
    if (this.#entries === undefined) return;
    const previous = this.#entries.get(url);
    if (previous !== undefined) this.#totalCachedBytes -= previous.bytes;
    this.#entries.set(url, { bytes, touched });
    this.#totalCachedBytes += bytes;
  }

  #forgetEntry(url: string): void {
    if (this.#entries === undefined) return;
    const previous = this.#entries.get(url);
    if (previous !== undefined) {
      this.#totalCachedBytes -= previous.bytes;
      this.#entries.delete(url);
    }
  }

  async #evictToFit(bucket: WasmCodeCacheBucket, incomingBytes: number): Promise<void> {
    const map = await this.#ensureEntries(bucket);
    if (map.size === 0 || this.#totalCachedBytes + incomingBytes <= this.#maxBytes) return;
    const entries = [...map.entries()].map(([url, meta]) => ({
      url,
      bytes: meta.bytes,
      touched: meta.touched,
    }));
    entries.sort((left, right) => left.touched - right.touched || left.url.localeCompare(right.url));
    for (const entry of entries) {
      if (this.#totalCachedBytes + incomingBytes <= this.#maxBytes) break;
      await bucket.delete(entry.url);
      this.#forgetEntry(entry.url);
      this.#evictions += 1;
    }
  }

  #headersValid(response: Response, expectedBytes: number): boolean {
    const contentType = response.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase();
    return response.ok
      && contentType === "application/wasm"
      && response.headers.get(HEADER_BYTES) === String(expectedBytes)
      && response.headers.get(HEADER_CPU_KEY) === this.#scope.cpuKey;
  }

  async #purgeCorrupt(bucket: WasmCodeCacheBucket, url: string): Promise<void> {
    this.#corruptedEntriesPurged += 1;
    this.#forgetEntry(url);
    try {
      await bucket.delete(url);
    } catch {
      this.#storageErrors += 1;
    }
  }
}

async function defaultCompileStreaming(response: Response): Promise<WebAssembly.Module> {
  if (typeof WebAssembly.compileStreaming === "function") {
    return WebAssembly.compileStreaming(response);
  }
  return WebAssembly.compile(await response.arrayBuffer());
}

function sanitizeSegment(value: string, name: string): string {
  if (!SAFE_SEGMENT.test(value)) {
    throw new VMError("INVALID_ARGUMENT", `WasmCodeCache ${name} is invalid`);
  }
  return value;
}

function parsePositiveHeaderInt(value: string | null): number | undefined {
  if (value === null || !/^[1-9][0-9]*$/u.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function parseNonNegativeHeaderInt(value: string | null): number | undefined {
  if (value === null || !/^[0-9]+$/u.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}
