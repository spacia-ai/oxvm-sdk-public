import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import {
  decodeTransformCachePayload,
  encodeTransformCacheEnvelope,
  estimateTransformEntryBytes,
  TRANSFORM_CACHE_FORMAT,
  type TransformCacheBatch,
  type TransformCacheEntry,
} from "./assistance/transform-cache.js";
import { TRANSFORM_CACHE_FILE_MAX_BYTES } from "./transform-cache-files.js";

/**
 * The runtime's side of the transform cache (assistance/transform-cache.ts): before a fast-path program starts,
 * lowered ES modules are loaded from the workspace/shared/image-seed tiers and merged with this VM session's
 * bounded content-addressed entry pool.
 *
 * Entries are retained via a non-destructive bounded LRU union rather than overwritten by the latest run's `used`
 * list, so short restart wrappers (e.g. `react-router dev` re-execing with `--conditions=development`) never wipe
 * lowered server modules. Every entry is keyed by SHA-256(format, file, marker, exactSourceText), so edits always
 * miss cleanly by content key.
 */
export interface TransformFiles {
  readTransformCache(namespace: string, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer> | undefined>;
  writeTransformCache(namespace: string, data: Uint8Array<ArrayBuffer>, signal?: AbortSignal): Promise<void>;
}
/** What names a fast-path program across runs: its entry and the runtime the engine admitted it to. */
export interface TransformProgram {
  readonly entry: string;
  readonly profile: { readonly identity: string; readonly runtimeSHA256: string };
}

/** No-op backing store used by ephemeral VMs without durable storage: retains intra-session RAM pooling only. */
export const MEMORY_ONLY_TRANSFORM_FILES: TransformFiles = {
  readTransformCache: () => Promise.resolve(undefined),
  writeTransformCache: () => Promise.resolve(),
};

/** How long a start waits for its entries before it starts without them. */
const READ_LIMIT_MS = 10_000;
/** New entries wait this long for more before the file is written. */
const WRITE_DELAY_MS = 2_000;
/** Bounded in-memory namespaces kept hot to avoid repeated storage-worker IPC on repeat spawns. */
const MAX_KEPT_NAMESPACES = 64;
/** Maximum entries kept per program file (LRU-bounded). */
const MAX_ENTRIES_PER_PROGRAM = 1024;
/** Bounded cross-program session pool shared across entrypoints within the same VM instance. */
const MAX_SESSION_POOL_BYTES = 48 * 1024 * 1024;
const PROGRAM_DIGEST_SUFFIX = /-([0-9a-f]{64})$/u;
const encoder = new TextEncoder(), decoder = new TextDecoder();

/** Derives engine-release-independent, format-scoped image seed paths for a validated transform cache namespace. */
export function seedPathsForNamespace(namespace: string): readonly [string, string] | undefined {
  const match = PROGRAM_DIGEST_SUFFIX.exec(namespace);
  const digest = match?.[1];
  if (digest === undefined) return undefined;
  return [
    `/.oxvm-transform-seed/v${String(TRANSFORM_CACHE_FORMAT)}/${digest}.json`,
    `/.oxvm-transform-seed/v${String(TRANSFORM_CACHE_FORMAT)}/shared.json`,
  ];
}

interface Kept {
  readonly entries: Map<string, TransformCacheEntry>;
  loaded: boolean;
  dirty: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
  writing: Promise<void>;
}

export class TransformStore {
  readonly #kept = new Map<string, Kept>();
  readonly #pool = new Map<string, { readonly entry: TransformCacheEntry; readonly bytes: number }>();
  #poolBytes = 0;

  /** `release` is `<engine release id>-<SDK version>`. */
  constructor(readonly files: TransformFiles, readonly release: string, readonly warn: (error: unknown) => void) {}

  namespace(program: TransformProgram): string {
    const digest = bytesToHex(sha256(encoder.encode(JSON.stringify([program.entry, program.profile.identity, program.profile.runtimeSHA256]))));
    return `${this.release}-${digest}`;
  }

  /** Returns cached entries (including `[]` for a cached miss) when this namespace is already resident in memory. */
  peek(program: TransformProgram): readonly TransformCacheEntry[] | undefined {
    const namespace = this.namespace(program);
    const kept = this.#kept.get(namespace);
    if (kept === undefined || !kept.loaded) return undefined;
    this.#kept.delete(namespace);
    this.#kept.set(namespace, kept);
    return this.#mergedWithPool(kept);
  }

  /** Loads entries for `program` from storage (once per namespace), merged with this VM's cross-program session pool. */
  async load(program: TransformProgram): Promise<TransformCacheEntry[] | undefined> {
    const namespace = this.namespace(program);
    const cached = this.#kept.get(namespace);
    if (cached !== undefined && cached.loaded) {
      this.#kept.delete(namespace);
      this.#kept.set(namespace, cached);
      const merged = this.#mergedWithPool(cached);
      return merged.length === 0 ? undefined : merged;
    }
    let entries: TransformCacheEntry[] | undefined;
    let succeeded = false;
    try {
      const bytes = await this.files.readTransformCache(namespace, AbortSignal.timeout(READ_LIMIT_MS));
      entries = bytes === undefined ? undefined : decodeTransformCachePayload(JSON.parse(decoder.decode(bytes)));
      succeeded = true;
    } catch (error: unknown) {
      this.warn(error);
      entries = undefined;
    }
    const kept = this.#state(namespace);
    for (const entry of entries ?? []) {
      touchEntry(kept.entries, entry);
      this.#rememberPool(entry);
    }
    if (succeeded) kept.loaded = true;
    const merged = this.#mergedWithPool(kept);
    return merged.length === 0 ? undefined : merged;
  }

  /** Records lowered entries and LRU-touches `used` keys non-destructively; writes once batches settle. */
  keep(program: TransformProgram, batch: TransformCacheBatch): void {
    const namespace = this.namespace(program), kept = this.#state(namespace);
    kept.loaded = true;
    for (const entry of batch.entries) {
      touchEntry(kept.entries, entry);
      this.#rememberPool(entry);
    }
    for (const key of batch.used) {
      const existing = kept.entries.get(key) ?? this.#pool.get(key)?.entry;
      if (existing !== undefined) {
        touchEntry(kept.entries, existing);
        this.#rememberPool(existing);
      }
    }
    trimEntries(kept.entries, MAX_ENTRIES_PER_PROGRAM);
    kept.dirty = true;
    if (kept.timer !== undefined) clearTimeout(kept.timer);
    kept.timer = setTimeout(() => {
      kept.timer = undefined;
      kept.writing = kept.writing.then(() => this.#write(namespace, kept)).catch((error: unknown) => { this.warn(error); });
    }, WRITE_DELAY_MS);
  }

  /** Immediately flushes all pending debounced writes (useful on shutdown and deterministic tests). */
  async flush(): Promise<void> {
    const pending: Promise<void>[] = [];
    for (const [namespace, kept] of this.#kept) {
      if (kept.timer !== undefined) {
        clearTimeout(kept.timer);
        kept.timer = undefined;
      }
      if (kept.dirty) {
        kept.writing = kept.writing.then(() => this.#write(namespace, kept)).catch((error: unknown) => { this.warn(error); });
      }
      pending.push(kept.writing);
    }
    await Promise.all(pending);
  }

  async #write(namespace: string, kept: Kept): Promise<void> {
    if (!kept.dirty) return;
    kept.dirty = false;
    // Evict oldest entries if serialized envelope exceeds the single-file byte ceiling.
    const entries = [...kept.entries.values()];
    let data = encodeTransformCacheEnvelope(entries);
    while (data.byteLength > TRANSFORM_CACHE_FILE_MAX_BYTES && entries.length > 1) {
      const evicted = entries.shift();
      if (evicted !== undefined) kept.entries.delete(evicted.key);
      data = encodeTransformCacheEnvelope(entries);
    }
    if (data.byteLength > TRANSFORM_CACHE_FILE_MAX_BYTES) return;
    await this.files.writeTransformCache(namespace, data);
  }

  #mergedWithPool(kept: Kept): TransformCacheEntry[] {
    if (this.#pool.size === 0) return [...kept.entries.values()];
    if (kept.entries.size === 0) return [...this.#pool.values()].map(item => item.entry);
    const merged = new Map<string, TransformCacheEntry>();
    for (const item of this.#pool.values()) merged.set(item.entry.key, item.entry);
    for (const entry of kept.entries.values()) merged.set(entry.key, entry);
    return [...merged.values()];
  }

  #rememberPool(entry: TransformCacheEntry): void {
    const bytes = estimateTransformEntryBytes(entry);
    if (bytes > MAX_SESSION_POOL_BYTES) return;
    const previous = this.#pool.get(entry.key);
    if (previous !== undefined) {
      this.#poolBytes -= previous.bytes;
      this.#pool.delete(entry.key);
    }
    this.#pool.set(entry.key, { entry, bytes });
    this.#poolBytes += bytes;
    while (this.#poolBytes > MAX_SESSION_POOL_BYTES && this.#pool.size > 1) {
      const oldest = this.#pool.entries().next().value;
      if (oldest === undefined) break;
      this.#pool.delete(oldest[0]);
      this.#poolBytes -= oldest[1].bytes;
    }
  }

  #state(namespace: string): Kept {
    let kept = this.#kept.get(namespace);
    if (kept !== undefined) {
      this.#kept.delete(namespace);
      this.#kept.set(namespace, kept);
      return kept;
    }
    kept = { entries: new Map(), loaded: false, dirty: false, timer: undefined, writing: Promise.resolve() };
    this.#kept.set(namespace, kept);
    if (this.#kept.size > MAX_KEPT_NAMESPACES) {
      for (const [oldestKey, oldest] of this.#kept) {
        if (oldestKey !== namespace && oldest.timer === undefined && !oldest.dirty) {
          this.#kept.delete(oldestKey);
          break;
        }
      }
    }
    return kept;
  }
}

function touchEntry(map: Map<string, TransformCacheEntry>, entry: TransformCacheEntry): void {
  map.delete(entry.key);
  map.set(entry.key, entry);
}

function trimEntries(map: Map<string, TransformCacheEntry>, limit: number): void {
  while (map.size > limit) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}
