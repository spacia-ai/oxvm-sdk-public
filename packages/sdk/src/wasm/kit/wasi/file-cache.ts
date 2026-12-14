import type { FileDescriptor, LinuxFileBatchOp } from "../../../js-process-types.js";
import { LinuxError } from "../../../runtime/js-process/codec.js";
import { MAX_FILE_BATCH_DATA_BYTES, MAX_FILE_BATCH_OPS } from "../../../runtime/js-process/file-batch.js";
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

/**
 * Bounded per-run positional page cache and dirty-extent batch flusher for WASI Preview1 regular
 * files (`SL-15`). Reuses `FilePageCache` (64 KiB read-ahead + coalesced write-back) and flushes
 * dirty extents via `OXJR 65559` `host.fs.batch` with optional trailing `fdatasync`/`fsync`.
 */
export class WasiFileCache {
  readonly #host: WasiHost;
  readonly #cache: FilePageCache;
  readonly #fds = new Map<string, FileDescriptor>();
  readonly #defaultExclusive: boolean;
  #batchCalls = 0;
  #syncBarriers = 0;

  constructor(host: WasiHost, options?: WasiFileCacheOptions) {
    this.#host = host;
    this.#defaultExclusive = options?.mode === "exclusive";
    this.#cache = new FilePageCache({
      maxBytes: options?.maxBytes ?? WASI_CACHE_MAX_BYTES,
      pageBytes: options?.pageBytes ?? WASI_CACHE_PAGE_BYTES,
      onFlushDirty: (key, extents) => {
        const fd = this.#fds.get(key);
        if (fd !== undefined) this.#writeExtents(fd, extents, "none");
      },
    });
  }

  get defaultExclusive(): boolean {
    return this.#defaultExclusive;
  }

  get batchCalls(): number {
    return this.#batchCalls;
  }

  get syncBarriers(): number {
    return this.#syncBarriers;
  }

  hasFd(fd: FileDescriptor): boolean {
    return this.#fds.has(String(fd));
  }

  minSize(fd: FileDescriptor): bigint {
    return BigInt(this.#cache.minSize(String(fd)));
  }

  setKnownSize(fd: FileDescriptor, size: number): void {
    const key = String(fd);
    this.#fds.set(key, fd);
    this.#cache.setKnownSize(key, size);
  }

  pread(fd: FileDescriptor, length: number, offset: bigint): Uint8Array {
    const at = this.#host.at;
    if (at === undefined) throw new LinuxError(EIO);
    if (offset > MAX_SAFE_CACHE_OFFSET || length <= 0) {
      this.flush(fd, "none");
      return at.pread(fd, length, offset);
    }
    const key = String(fd);
    this.#fds.set(key, fd);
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
      this.flush(fd, "none");
      return at.pwrite(fd, bytes, offset);
    }
    const key = String(fd);
    this.#fds.set(key, fd);
    const position = Number(offset);
    const cached = this.#cache.writeRange(
      key,
      position,
      bytes,
      0,
      bytes.byteLength,
      canRead ? (pageOffset, count) => at.pread(fd, count, BigInt(pageOffset)) : undefined,
    );
    if (cached < bytes.byteLength) {
      const remaining = bytes.subarray(cached);
      const written = at.pwrite(fd, remaining, BigInt(position + cached));
      this.#cache.invalidateRange(key, position + cached, written);
      return cached + written;
    }
    return cached;
  }

  flush(fd: FileDescriptor, sync: WasiFlushSync = "none"): void {
    const key = String(fd);
    const extents = this.#fds.has(key) ? this.#cache.collectDirtyExtents(key) : [];
    if (extents.length > 0) {
      this.#writeExtents(fd, extents, sync);
      this.#cache.markClean(key);
      return;
    }
    if (sync === "fsync") {
      this.#host.fs.fsync(fd);
      this.#syncBarriers += 1;
    } else if (sync === "fdatasync") {
      if (this.#host.at !== undefined) this.#host.at.fdatasync(fd);
      else this.#host.fs.fsync(fd);
      this.#syncBarriers += 1;
    }
  }

  truncate(fd: FileDescriptor, size: bigint): void {
    const key = String(fd);
    if (!this.#fds.has(key)) return;
    if (size > MAX_SAFE_CACHE_OFFSET) {
      this.#cache.remove(key);
      this.#fds.delete(key);
      return;
    }
    this.#cache.truncate(key, Number(size));
  }

  invalidate(fd: FileDescriptor): void {
    const key = String(fd);
    if (!this.#fds.has(key)) return;
    this.#cache.remove(key);
    this.#fds.delete(key);
  }

  flushAndEvict(fd: FileDescriptor): void {
    const key = String(fd);
    if (!this.#fds.has(key)) return;
    try {
      this.flush(fd, "none");
    } finally {
      this.#cache.remove(key);
      this.#fds.delete(key);
    }
  }

  flushAllAndInvalidate(): void {
    if (this.#fds.size === 0) return;
    for (const [key, fd] of this.#fds) {
      const extents = this.#cache.collectDirtyExtents(key);
      if (extents.length > 0) {
        this.#writeExtents(fd, extents, "none");
        this.#cache.markClean(key);
      }
    }
    this.#cache.clear();
    this.#fds.clear();
  }

  #writeExtents(fd: FileDescriptor, extents: readonly DirtyExtent[], sync: WasiFlushSync): void {
    const batch = this.#host.fs.batch;
    const at = this.#host.at;
    if (batch !== undefined) {
      let index = 0;
      while (index < extents.length) {
        const ops: LinuxFileBatchOp[] = [];
        const chunkExtents: DirtyExtent[] = [];
        let dataBytes = 0;
        const reserveForSync = sync === "none" ? 0 : 1;
        while (index < extents.length && ops.length < MAX_FILE_BATCH_OPS - reserveForSync) {
          const extent = extents[index];
          if (extent === undefined) break;
          if (ops.length > 0 && dataBytes + extent.bytes.byteLength > MAX_FILE_BATCH_DATA_BYTES) break;
          if (extent.bytes.byteLength > MAX_FILE_BATCH_DATA_BYTES) {
            if (ops.length > 0) break;
            this.#pwriteFully(fd, extent.bytes, extent.offset);
            index += 1;
            continue;
          }
          ops.push({ kind: "pwrite", fd, offset: BigInt(extent.offset), bytes: extent.bytes });
          chunkExtents.push(extent);
          dataBytes += extent.bytes.byteLength;
          index += 1;
        }
        const isLast = index >= extents.length;
        if (isLast && sync === "fsync") ops.push({ kind: "fsync", fd });
        else if (isLast && sync === "fdatasync") ops.push({ kind: "fdatasync", fd });
        if (ops.length === 0) continue;
        const response = batch(ops);
        this.#batchCalls += 1;
        if (response.error !== undefined) throw new LinuxError(response.error.errno);
        if (isLast && sync !== "none") this.#syncBarriers += 1;
        for (let step = 0; step < chunkExtents.length; step += 1) {
          const extent = chunkExtents[step];
          const res = response.results[step];
          const wrote = res?.kind === "pwrite" ? Math.max(0, Math.min(extent?.bytes.byteLength ?? 0, res.written)) : 0;
          if (extent !== undefined && wrote < extent.bytes.byteLength) {
            this.#pwriteFully(fd, extent.bytes.subarray(wrote), extent.offset + wrote);
          }
        }
      }
      return;
    }
    if (at === undefined) throw new LinuxError(EIO);
    for (const extent of extents) this.#pwriteFully(fd, extent.bytes, extent.offset);
    if (sync === "fsync") {
      this.#host.fs.fsync(fd);
      this.#syncBarriers += 1;
    } else if (sync === "fdatasync") {
      at.fdatasync(fd);
      this.#syncBarriers += 1;
    }
  }

  #pwriteFully(fd: FileDescriptor, bytes: Uint8Array, offset: number): void {
    const at = this.#host.at;
    if (at === undefined) throw new LinuxError(EIO);
    let done = 0;
    while (done < bytes.byteLength) {
      const wrote = at.pwrite(fd, bytes.subarray(done), BigInt(offset + done));
      if (wrote <= 0) throw new LinuxError(EIO);
      done += wrote;
    }
  }
}
