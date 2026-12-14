import type { FileDescriptor, LinuxFileStat } from "../../../js-process-types.js";
import { LinuxError } from "../../../runtime/js-process/codec.js";
import { MAX_FILE_BATCH_DATA_BYTES } from "../../../runtime/js-process/file-batch.js";
import { hostIo, type HostIo, type SyncKind, type WriteChunk } from "../host-io.js";
import { FilePageCache, type DirtyExtent } from "../page-cache.js";
import type { WasiHost } from "./host.js";

const EIO = 5;
const WASI_CACHE_MAX_BYTES = 8 * 1024 * 1024;
const WASI_CACHE_PAGE_BYTES = 64 * 1024;
const MAX_SAFE_CACHE_OFFSET = BigInt(Number.MAX_SAFE_INTEGER - 4 * 1024 * 1024);

export type WasiFlushSync = "none" | "fdatasync" | "fsync";

export interface WasiFileCacheOptions {
  /** `"exclusive"` caches positional regular-file reads/writes and batches dirty flushes; `"write-through"` (default) keeps direct POSIX pass-through. */
  readonly mode?: "exclusive" | "write-through";
  readonly maxBytes?: number;
  readonly pageBytes?: number;
}

/** The cache key of a host file: its identity, so every descriptor of one inode (hard links included) shares one view. */
function identityOf(stat: LinuxFileStat): string {
  return `${String(stat.device)}:${String(stat.inode)}`;
}

function syncKind(sync: WasiFlushSync): SyncKind {
  return sync === "none" ? "none" : sync === "fsync" ? "metadata" : "data";
}

/** Write-back chunks of one file; an extent larger than one batch step takes (a configured huge page) is split. */
function writeChunks(key: string, fd: FileDescriptor, extents: readonly DirtyExtent[]): WriteChunk[] {
  const chunks: WriteChunk[] = [];
  for (const extent of extents) {
    for (let from = 0; from < extent.bytes.byteLength; from += MAX_FILE_BATCH_DATA_BYTES) {
      const bytes = extent.bytes.subarray(from, from + MAX_FILE_BATCH_DATA_BYTES);
      chunks.push({ key, fd, extent: { offset: extent.offset + from, bytes } });
    }
  }
  return chunks;
}

/**
 * Bounded per-run positional page cache and dirty-extent batch flusher for WASI Preview1 regular
 * files (`SL-15`). Reuses `FilePageCache` (64 KiB read-ahead + coalesced write-back) and flushes
 * dirty extents through `hostIo.writeBack` (`OXJR 65559` `host.fs.batch`) with an optional trailing
 * `fdatasync`/`fsync` that runs after every byte, retried short writes included, reached the host.
 *
 * Cached state is keyed by the host file identity (`device:inode`), never by descriptor: two descriptors of one file,
 * or of two hard links to it, read and write the same pages. In a run that may cache at all, every regular file the
 * run opens is tracked by identity, so an uncached access through any alias flushes or evicts the shared view first.
 */
export class WasiFileCache {
  readonly #host: WasiHost;
  readonly #cache: FilePageCache;
  readonly #io: HostIo | undefined;
  readonly #defaultExclusive: boolean;
  readonly #tracking: boolean;
  /** Host descriptor → identity of the file it names. */
  readonly #identities = new Map<FileDescriptor, string>();
  /** Identities the page cache may hold state for. */
  readonly #cached = new Set<string>();
  /** Identity → the descriptor whose cached write dirtied it last; dirty pages are written back through it. */
  readonly #writers = new Map<string, FileDescriptor>();

  /** `exclusivePreopens`: some preopen of the run caches even when the run's default mode does not. */
  constructor(host: WasiHost, options?: WasiFileCacheOptions, exclusivePreopens = false) {
    this.#host = host;
    this.#defaultExclusive = options?.mode === "exclusive";
    this.#tracking = this.#defaultExclusive || exclusivePreopens;
    const at = host.at, batch = host.fs.batch;
    this.#io = at === undefined ? undefined : hostIo({
      seek: (fd, offset, origin) => host.fs.seek(fd, offset, origin),
      read: (fd, count) => host.fs.read(fd, count),
      write: (fd, bytes) => host.fs.write(fd, bytes),
      fsync: fd => { host.fs.fsync(fd); },
      pread: (fd, count, offset) => at.pread(fd, count, offset),
      pwrite: (fd, bytes, offset) => at.pwrite(fd, bytes, offset),
      fdatasync: fd => { at.fdatasync(fd); },
      ...(batch === undefined ? {} : { batch: (ops: Parameters<typeof batch>[0]) => batch(ops) }),
    }, (key, offset, length) => { this.#cache.markRangeClean(key, offset, length); });
    this.#cache = new FilePageCache({
      maxBytes: options?.maxBytes ?? WASI_CACHE_MAX_BYTES,
      pageBytes: options?.pageBytes ?? WASI_CACHE_PAGE_BYTES,
      // Eviction writes dirty pages back before dropping them; a failure propagates and leaves them dirty.
      onFlushDirty: (key, extents) => { this.#writeBack(key, extents, "none"); },
    });
  }

  get defaultExclusive(): boolean {
    return this.#defaultExclusive;
  }

  get batchCalls(): number {
    return this.#io?.counters().batchCalls ?? 0;
  }

  get syncBarriers(): number {
    return this.#io?.counters().syncBarriers ?? 0;
  }

  /**
   * Records the identity of a regular file the run opened (from `stat` when the caller already has it), so accesses
   * through it see state cached through other descriptors of the same file. A no-op in a run that never caches.
   */
  track(fd: FileDescriptor, stat?: LinuxFileStat): void {
    if (!this.#tracking) return;
    this.#identities.set(fd, identityOf(stat ?? this.#host.fs.fstat(fd)));
  }

  /** Whether the file `fd` names may have cached state, through this or any other descriptor. */
  hasFd(fd: FileDescriptor): boolean {
    const key = this.#identities.get(fd);
    return key !== undefined && this.#cached.has(key);
  }

  minSize(fd: FileDescriptor): bigint {
    const key = this.#identities.get(fd);
    return key === undefined ? 0n : BigInt(this.#cache.minSize(key));
  }

  setKnownSize(fd: FileDescriptor, size: number): void {
    const key = this.#keyOf(fd);
    this.#cached.add(key);
    this.#cache.setKnownSize(key, size);
  }

  pread(fd: FileDescriptor, length: number, offset: bigint): Uint8Array {
    const at = this.#host.at;
    if (at === undefined) throw new LinuxError(EIO);
    if (offset > MAX_SAFE_CACHE_OFFSET || length <= 0) {
      this.flush(fd, "none");
      return at.pread(fd, length, offset);
    }
    const key = this.#keyOf(fd);
    this.#cached.add(key);
    const target = new Uint8Array(length);
    const copied = this.#cache.readRange(
      key,
      Number(offset),
      length,
      target,
      0,
      (pageOffset, count) => at.pread(fd, count, BigInt(pageOffset)),
    );
    return copied === length ? target : target.subarray(0, copied);
  }

  pwrite(fd: FileDescriptor, bytes: Uint8Array, offset: bigint, canRead: boolean): number {
    const at = this.#host.at;
    if (at === undefined) throw new LinuxError(EIO);
    if (bytes.byteLength === 0) return 0;
    if (offset > MAX_SAFE_CACHE_OFFSET) {
      // The write grows the file past what the cache can describe: drop the view instead of keeping a stale size.
      this.flushAndEvict(fd);
      return at.pwrite(fd, bytes, offset);
    }
    const key = this.#keyOf(fd);
    this.#cached.add(key);
    const position = Number(offset);
    const cached = this.#cache.writeRange(
      key,
      position,
      bytes,
      0,
      bytes.byteLength,
      canRead ? (pageOffset, count) => at.pread(fd, count, BigInt(pageOffset)) : undefined,
    );
    if (cached > 0) this.#writers.set(key, fd);
    if (cached < bytes.byteLength) {
      const remaining = bytes.subarray(cached);
      const written = at.pwrite(fd, remaining, BigInt(position + cached));
      this.#cache.invalidateRange(key, position + cached, written);
      return cached + written;
    }
    return cached;
  }

  /**
   * Writes the dirty pages of the file `fd` names, whichever descriptor dirtied them, and unless `sync` is `"none"`
   * ends with one durability barrier on `fd` after every byte reached the host. Pages are marked clean only as the
   * host confirms them, so a failure leaves the rest dirty.
   */
  flush(fd: FileDescriptor, sync: WasiFlushSync = "none"): void {
    const key = this.#identities.get(fd);
    const extents = key === undefined ? [] : this.#cache.collectDirtyExtents(key);
    if (key !== undefined && extents.length > 0) {
      this.#writeBack(key, extents, sync, fd);
      return;
    }
    if (sync === "none") return;
    // Nothing dirty: the barrier alone (fd_datasync requires files.at, so only fd_sync reaches the fsync fallback).
    if (this.#io !== undefined) this.#io.writeBack([], syncKind(sync), fd);
    else this.#host.fs.fsync(fd);
  }

  truncate(fd: FileDescriptor, size: bigint): void {
    const key = this.#identities.get(fd);
    if (key === undefined || !this.#cached.has(key)) return;
    if (size > MAX_SAFE_CACHE_OFFSET) {
      this.#evict(key);
      return;
    }
    this.#cache.truncate(key, Number(size));
  }

  /** Flushes the file `fd` names, then drops its cached view; a failed flush keeps the view and its dirty pages. */
  flushAndEvict(fd: FileDescriptor): void {
    const key = this.#identities.get(fd);
    if (key === undefined || !this.#cached.has(key)) return;
    this.flush(fd, "none");
    this.#evict(key);
  }

  /**
   * `fd` is closing: its file's dirty pages are written back first. A failure is reported, but the view goes with the
   * descriptor that could have retried it, as close(2) reports a failed write-back with EIO.
   */
  release(fd: FileDescriptor): void {
    const key = this.#identities.get(fd);
    this.#identities.delete(fd);
    if (key === undefined || !this.#cached.has(key)) return;
    try {
      const extents = this.#cache.collectDirtyExtents(key);
      if (extents.length > 0) this.#writeBack(key, extents, "none");
    } finally {
      this.#evict(key);
    }
  }

  /** Writes every dirty page and empties the cache; a failure leaves the files not yet written cached and dirty. */
  flushAllAndInvalidate(): void {
    for (const key of [...this.#cached]) {
      const extents = this.#cache.collectDirtyExtents(key);
      if (extents.length > 0) this.#writeBack(key, extents, "none");
      this.#evict(key);
    }
  }

  #keyOf(fd: FileDescriptor): string {
    let key = this.#identities.get(fd);
    if (key === undefined) {
      key = identityOf(this.#host.fs.fstat(fd));
      this.#identities.set(fd, key);
    }
    return key;
  }

  #evict(key: string): void {
    this.#cache.remove(key);
    this.#cached.delete(key);
    this.#writers.delete(key);
  }

  #writeBack(key: string, extents: readonly DirtyExtent[], sync: WasiFlushSync, syncFd?: FileDescriptor): void {
    const writer = this.#writers.get(key);
    // Pages turn dirty only through a cached write, which records its descriptor; without one nothing can write them.
    if (this.#io === undefined || writer === undefined) throw new LinuxError(EIO);
    this.#io.writeBack(writeChunks(key, writer, extents), syncKind(sync), syncFd);
  }
}
