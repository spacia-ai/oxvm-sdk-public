import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { decodeTransformCacheEntries, type TransformCacheBatch, type TransformCacheEntry } from "./assistance/transform-cache.js";
import { TRANSFORM_CACHE_FILE_MAX_BYTES } from "./transform-cache-files.js";

/**
 * The runtime's side of the transform cache (assistance/transform-cache.ts): before a fast-path program starts, the
 * lowered ES modules its last run used are read from the workspace's storage and sent with the start; what the
 * process reports back is kept and written for the next run.
 *
 * Entries are scoped to the workspace and to the engine release and SDK version, so another project's or another
 * release's processes never receive them. A file holds what the program's latest run used, so modules a program no
 * longer loads drop out by themselves. A failure only means the next start lowers again.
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

/** How long a start waits for its entries before it starts without them. */
const READ_LIMIT_MS = 10_000;
/** New entries wait this long for more before the file is written. */
const WRITE_DELAY_MS = 2_000;
/** Bounded in-memory namespaces kept hot to avoid repeated storage-worker IPC on repeat spawns. */
const MAX_KEPT_NAMESPACES = 64;
const encoder = new TextEncoder(), decoder = new TextDecoder();

interface Kept { entries: Map<string, TransformCacheEntry>; used: Set<string>; loaded: boolean; timer: ReturnType<typeof setTimeout> | undefined; writing: Promise<void> }

export class TransformStore {
  readonly #kept = new Map<string, Kept>();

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
    return [...kept.entries.values()];
  }

  /** The entries the program's last run used; undefined when there are none or they could not be read in time. */
  async load(program: TransformProgram): Promise<TransformCacheEntry[] | undefined> {
    const namespace = this.namespace(program);
    const cached = this.#kept.get(namespace);
    if (cached !== undefined && cached.loaded) {
      this.#kept.delete(namespace);
      this.#kept.set(namespace, cached);
      return cached.entries.size === 0 ? undefined : [...cached.entries.values()];
    }
    let entries: TransformCacheEntry[] | undefined;
    let succeeded = false;
    try {
      const bytes = await this.files.readTransformCache(namespace, AbortSignal.timeout(READ_LIMIT_MS));
      entries = bytes === undefined ? undefined : decodeTransformCacheEntries(JSON.parse(decoder.decode(bytes)));
      succeeded = true;
    } catch (error: unknown) { this.warn(error); entries = undefined; }
    const kept = this.#state(namespace);
    for (const entry of entries ?? []) kept.entries.set(entry.key, entry);
    if (succeeded) kept.loaded = true;
    return entries;
  }

  /** A batch a process of the program reported; the file is written once the batches stop for a moment. */
  keep(program: TransformProgram, batch: TransformCacheBatch): void {
    const namespace = this.namespace(program), kept = this.#state(namespace);
    kept.loaded = true;
    for (const entry of batch.entries) kept.entries.set(entry.key, entry);
    kept.used = new Set(batch.used);
    if (kept.timer !== undefined) clearTimeout(kept.timer);
    kept.timer = setTimeout(() => {
      kept.timer = undefined;
      kept.writing = kept.writing.then(() => this.#write(namespace, kept)).catch((error: unknown) => { this.warn(error); });
    }, WRITE_DELAY_MS);
  }

  async #write(namespace: string, kept: Kept): Promise<void> {
    const entries = [...kept.used].flatMap(key => { const entry = kept.entries.get(key); return entry === undefined ? [] : [entry]; });
    // Only what the latest run used stays, in memory too: the rest is a program's past.
    kept.entries = new Map(entries.map(entry => [entry.key, entry]));
    const data = encoder.encode(JSON.stringify(entries));
    if (data.byteLength > TRANSFORM_CACHE_FILE_MAX_BYTES) return;
    await this.files.writeTransformCache(namespace, data);
  }

  #state(namespace: string): Kept {
    let kept = this.#kept.get(namespace);
    if (kept !== undefined) {
      this.#kept.delete(namespace);
      this.#kept.set(namespace, kept);
      return kept;
    }
    kept = { entries: new Map(), used: new Set(), loaded: false, timer: undefined, writing: Promise.resolve() };
    this.#kept.set(namespace, kept);
    if (this.#kept.size > MAX_KEPT_NAMESPACES) {
      for (const [oldestKey, oldest] of this.#kept) {
        if (oldestKey !== namespace && oldest.timer === undefined) {
          this.#kept.delete(oldestKey);
          break;
        }
      }
    }
    return kept;
  }
}
