import type { FileDescriptor, LinuxFileBatchOp, LinuxFileBatchStepResult, LinuxFileStat, LinuxSyncFiles } from "../../js-process-types.js";
import { LinuxError } from "../../runtime/js-process/codec.js";
import { MAX_FILE_BATCH_DATA_BYTES, MAX_FILE_BATCH_OPS } from "../../runtime/js-process/file-batch.js";
import { FilePageCache, type DirtyExtent, type PageCacheStats } from "./page-cache.js";

/** Minimum host sync-file surface; positional and batch methods are used whenever present. */
export type BufferedFsHost = Pick<
  LinuxSyncFiles,
  "open" | "close" | "seek" | "read" | "write" | "fsync" | "lstat" | "fstat" | "mkdir" | "rename" | "unlink" | "readdir" | "chmod" | "truncate" | "utimes"
> & Partial<Pick<LinuxSyncFiles, "pread" | "pwrite" | "fdatasync" | "batch">>;

export type BufferedFsMode = "exclusive" | "write-through";

export interface BufferedFsOptions {
  /** Root directory confining all relative paths. */
  readonly root: string;
  /** `"exclusive"` enables read-ahead/write-back page caching and metadata caching; `"write-through"` keeps writes immediately visible. */
  readonly mode?: BufferedFsMode;
  readonly maxCacheBytes?: number;
  readonly pageBytes?: number;
  readonly maxStatEntries?: number;
}

export interface BufferedFsDiagnostics {
  readonly mode: BufferedFsMode;
  readonly pageCache: PageCacheStats;
  readonly statHits: number;
  readonly statMisses: number;
  readonly batchCalls: number;
  readonly syncBarriers: number;
}

export interface BufferedPosixFs {
  readonly root: string;
  open(path: string, flags: number, permissions?: number): FileDescriptor;
  close(fd: FileDescriptor): void;
  read(fd: FileDescriptor, buffer: Uint8Array, offset: number, length: number, position: number): number;
  write(fd: FileDescriptor, buffer: Uint8Array | ArrayBuffer, offset: number, length: number, position: number): number;
  lstat(path: string): LinuxFileStat;
  fstat(fd: FileDescriptor): LinuxFileStat;
  mkdir(path: string, options?: { readonly recursive?: boolean; readonly mode?: number }): void;
  readdir(path: string): string[];
  rename(oldPath: string, newPath: string): void;
  unlink(path: string): void;
  rmdir(path: string): void;
  chmod(path: string, mode: number): void;
  utimes(path: string, accessed: Date, modified: Date): void;
  truncate(path: string, length: number): void;
  writeFile(path: string, data: Uint8Array, flags?: number, mode?: number): void;
  flushSync(): void;
  closeAll(): void;
  diagnostics(): BufferedFsDiagnostics;
}

const O_ACCMODE = 0o3, O_RDONLY = 0, O_WRONLY = 0o1, O_RDWR = 0o2, O_CREAT = 0o100, O_TRUNC = 0o1000, O_APPEND = 0o2000;
const PERMISSION_BITS = 0o7777;
const MAX_IO_BYTES = 16 * 1024 * 1024;
const EIO = 5, EBADF = 9, EEXIST = 17;
const DEFAULT_MAX_STAT_ENTRIES = 2048;
/** Suffix of the descriptor-grouping key of a rename-replaced file; `targetPath` rejects NUL, so no path collides. */
const REPLACED_KEY_SUFFIX = "\0replaced";

interface OpenHandle {
  readonly fd: FileDescriptor;
  path: string;
  readonly flags: number;
  /**
   * The descriptor's file was replaced by a rename and has no path; its I/O and fstat bypass the path-keyed
   * page and stat caches, and `path` is a key no real path can take, so it never groups with the new file.
   */
  detached: boolean;
}

interface PendingWriteChunk {
  readonly path: string;
  readonly fd: FileDescriptor;
  readonly extent: DirtyExtent;
}

/** Bytes a batched `pwrite` step reports, bounded to the extent it was given. */
function batchWritten(result: LinuxFileBatchStepResult | undefined, requested: number): number {
  if (result?.kind !== "pwrite") return 0;
  return Math.max(0, Math.min(requested, result.written));
}

/**
 * Reusable buffered POSIX filesystem adapter over OxideVM's synchronous Linux file bridge (`host.fs`).
 *
 * Uses positional `pread`/`pwrite` (halving round-trips vs `seek`+`read`/`write`), 64 KiB read-ahead +
 * bounded LRU write-back caching in `"exclusive"` mode, and `OXJR 65559` `batch` to flush coalesced
 * dirty extents with a single trailing `fdatasync`/`fsync` durability barrier per `flushSync()`.
 */
export function bufferedFs(files: BufferedFsHost, options: BufferedFsOptions): BufferedPosixFs {
  const root = options.root;
  const mode: BufferedFsMode = options.mode ?? "write-through";
  const exclusive = mode === "exclusive";
  const maxStatEntries = Math.max(64, options.maxStatEntries ?? DEFAULT_MAX_STAT_ENTRIES);

  const descriptors = new Map<FileDescriptor, OpenHandle>();
  const fdsByPath = new Map<string, Set<FileDescriptor>>();
  const statCache = new Map<string, LinuxFileStat>();
  let needsDataSync = false;
  let needsMetadataSync = false;
  let statHits = 0;
  let statMisses = 0;
  let batchCalls = 0;
  let syncBarriers = 0;

  const preadHost = (fd: FileDescriptor, count: number, position: number): Uint8Array => {
    const bounded = Math.min(count, MAX_IO_BYTES);
    if (files.pread !== undefined) return files.pread(fd, bounded, BigInt(position));
    files.seek(fd, BigInt(position), "start");
    return files.read(fd, bounded);
  };

  const pwriteHost = (fd: FileDescriptor, bytes: Uint8Array, position: number): number => {
    if (files.pwrite !== undefined) return files.pwrite(fd, bytes, BigInt(position));
    files.seek(fd, BigInt(position), "start");
    return files.write(fd, bytes);
  };

  /** Writes `bytes[from..]` at `position + from`, retrying short writes; a zero-byte write fails with EIO. */
  const pwriteFully = (fd: FileDescriptor, bytes: Uint8Array, position: number, from: number): void => {
    let offset = from;
    while (offset < bytes.byteLength) {
      const wrote = pwriteHost(fd, bytes.subarray(offset), position + offset);
      if (wrote <= 0) throw new LinuxError(EIO);
      offset += wrote;
    }
  };

  const syncHost = (syncMode: "data" | "metadata", fd: FileDescriptor): void => {
    syncBarriers++;
    if (syncMode === "data" && files.fdatasync !== undefined) files.fdatasync(fd);
    else files.fsync(fd);
  };

  /**
   * Marks the written prefix of each batched extent clean and returns the extents the host wrote only
   * partly, so their unwritten suffix stays dirty until it is retried.
   */
  const settleBatchedWrites = (
    chunks: readonly PendingWriteChunk[],
    results: readonly LinuxFileBatchStepResult[],
  ): Array<{ readonly chunk: PendingWriteChunk; readonly written: number }> => {
    const short: Array<{ readonly chunk: PendingWriteChunk; readonly written: number }> = [];
    const completed = Math.min(results.length, chunks.length);
    for (let index = 0; index < completed; index++) {
      const chunk = chunks[index];
      if (chunk === undefined) continue;
      const requested = chunk.extent.bytes.byteLength;
      const written = batchWritten(results[index], requested);
      cache.markRangeClean(chunk.path, chunk.extent.offset, written);
      if (written < requested) short.push({ chunk, written });
    }
    return short;
  };

  const writableFdFor = (path: string): FileDescriptor | undefined => {
    const set = fdsByPath.get(path);
    if (set === undefined) return undefined;
    for (const fd of set) {
      const item = descriptors.get(fd);
      if (item !== undefined && (item.flags & O_ACCMODE) !== O_RDONLY) return fd;
    }
    return undefined;
  };

  const flushExtentsForPath = (path: string, extents: readonly DirtyExtent[], explicitFd?: FileDescriptor): void => {
    if (extents.length === 0) return;
    let fd = explicitFd ?? writableFdFor(path);
    let openedTemp = false;
    if (fd === undefined) {
      fd = files.open(path, O_RDWR, 0o600);
      openedTemp = true;
    }
    try {
      const chunks: PendingWriteChunk[] = extents.map(extent => ({ path, fd, extent }));
      dispatchWriteBatches(chunks, false);
    } finally {
      if (openedTemp) files.close(fd);
    }
  };

  const dispatchWriteBatches = (chunks: readonly PendingWriteChunk[], trailingSync: "none" | "data" | "metadata" | false, syncFd?: FileDescriptor): void => {
    const syncMode = trailingSync === false ? "none" : trailingSync;
    if (files.batch !== undefined) {
      let cursor = 0;
      while (cursor < chunks.length || (cursor === chunks.length && syncMode !== "none" && syncFd !== undefined)) {
        const ops: LinuxFileBatchOp[] = [];
        const batchChunks: PendingWriteChunk[] = [];
        let batchBytes = 0;
        const maxSteps = syncMode !== "none" && syncFd !== undefined ? MAX_FILE_BATCH_OPS - 1 : MAX_FILE_BATCH_OPS;
        while (cursor < chunks.length && ops.length < maxSteps) {
          const item = chunks[cursor];
          if (item === undefined) break;
          if (batchBytes > 0 && batchBytes + item.extent.bytes.byteLength > MAX_FILE_BATCH_DATA_BYTES) break;
          ops.push({ kind: "pwrite", fd: item.fd, bytes: item.extent.bytes, offset: BigInt(item.extent.offset) });
          batchChunks.push(item);
          batchBytes += item.extent.bytes.byteLength;
          cursor++;
        }
        const attachSync = cursor === chunks.length && syncMode !== "none" && syncFd !== undefined;
        if (attachSync) {
          ops.push({ kind: syncMode === "metadata" ? "fsync" : "fdatasync", fd: syncFd });
          syncBarriers++;
        }
        if (ops.length === 0) break;
        batchCalls++;
        const reply = files.batch(ops);
        const short = settleBatchedWrites(batchChunks, reply.results);
        if (reply.error !== undefined) {
          throw new LinuxError(reply.error.errno);
        }
        for (const { chunk, written } of short) {
          pwriteFully(chunk.fd, chunk.extent.bytes, chunk.extent.offset, written);
          cache.markRangeClean(chunk.path, chunk.extent.offset, chunk.extent.bytes.byteLength);
        }
        if (attachSync) {
          // The batch's barrier ran before the retried suffixes reached the host.
          if (short.length > 0) syncHost(syncMode, syncFd);
          break;
        }
      }
      return;
    }

    for (const item of chunks) {
      pwriteFully(item.fd, item.extent.bytes, item.extent.offset, 0);
      cache.markRangeClean(item.path, item.extent.offset, item.extent.bytes.byteLength);
    }
    if (syncMode !== "none" && syncFd !== undefined) syncHost(syncMode, syncFd);
  };

  const cache = new FilePageCache({
    ...(options.maxCacheBytes === undefined ? {} : { maxBytes: options.maxCacheBytes }),
    ...(options.pageBytes === undefined ? {} : { pageBytes: options.pageBytes }),
    onFlushDirty: (path, extents) => {
      flushExtentsForPath(path, extents);
    },
  });

  const targetPath = (path: string): string => {
    const parts = path.split("/").filter(part => part !== "");
    if (parts.some(part => part === "." || part === ".." || part.includes("\0"))) {
      throw new Error("Invalid filesystem path");
    }
    return parts.length === 0 ? root : `${root}/${parts.join("/")}`;
  };

  const handleOf = (fd: FileDescriptor): OpenHandle => {
    const item = descriptors.get(fd);
    if (item === undefined) throw new LinuxError(EBADF);
    return item;
  };

  const putStat = (path: string, stat: LinuxFileStat): void => {
    if (!exclusive) return;
    statCache.delete(path);
    statCache.set(path, stat);
    while (statCache.size > maxStatEntries) {
      const oldest = statCache.keys().next().value;
      if (oldest === undefined) break;
      statCache.delete(oldest);
    }
  };

  const patchStatSize = (path: string, size: number): void => {
    if (!exclusive) return;
    const existing = statCache.get(path);
    if (existing !== undefined && BigInt(size) !== existing.size) {
      statCache.set(path, { ...existing, size: BigInt(size) });
    }
  };

  const invalidateStat = (path: string): void => {
    statCache.delete(path);
  };

  const registerFd = (handle: OpenHandle): void => {
    descriptors.set(handle.fd, handle);
    let set = fdsByPath.get(handle.path);
    if (set === undefined) {
      set = new Set();
      fdsByPath.set(handle.path, set);
    }
    set.add(handle.fd);
  };

  const unregisterFd = (handle: OpenHandle): void => {
    descriptors.delete(handle.fd);
    const set = fdsByPath.get(handle.path);
    if (set !== undefined) {
      set.delete(handle.fd);
      if (set.size === 0) fdsByPath.delete(handle.path);
    }
  };

  const flushPathIfDirty = (path: string, explicitFd?: FileDescriptor): void => {
    if (!exclusive || !cache.hasDirty(path)) return;
    const extents = cache.collectDirtyExtents(path);
    flushExtentsForPath(path, extents, explicitFd);
  };

  const open = (path: string, flags: number, permissions = 0o600): FileDescriptor => {
    const target = targetPath(path);
    const createsOrTruncates = (flags & (O_CREAT | O_TRUNC)) !== 0;
    const fd = files.open(target, flags, permissions & PERMISSION_BITS);
    registerFd({ fd, path: target, flags, detached: false });
    if (createsOrTruncates) {
      invalidateStat(target);
      needsMetadataSync = true;
      // Only a successful truncating open discards buffered contents; a failed one (EEXIST, EACCES) keeps them.
      if ((flags & O_TRUNC) !== 0 && exclusive) {
        cache.truncate(target, 0);
        cache.setKnownSize(target, 0);
      }
    }
    return fd;
  };

  const close = (fd: FileDescriptor): void => {
    const item = handleOf(fd);
    const remainingForPath = (fdsByPath.get(item.path)?.size ?? 1) - 1;
    // Flush dirty pages of a closing path before releasing its last writable FD so Rust VFS
    // stays up to date and flushSync never has to reopen already-closed files.
    if (exclusive && remainingForPath === 0 && cache.hasDirty(item.path)) {
      const extents = cache.collectDirtyExtents(item.path);
      if (files.batch !== undefined && (item.flags & O_ACCMODE) !== O_RDONLY && extents.length > 0 && extents.length < MAX_FILE_BATCH_OPS) {
        let totalBytes = 0;
        for (const extent of extents) totalBytes += extent.bytes.byteLength;
        if (totalBytes <= MAX_FILE_BATCH_DATA_BYTES) {
          const ops: LinuxFileBatchOp[] = extents.map(extent => ({
            kind: "pwrite" as const,
            fd: item.fd,
            bytes: extent.bytes,
            offset: BigInt(extent.offset),
          }));
          ops.push({ kind: "close", fd: item.fd });
          batchCalls++;
          const reply = files.batch(ops);
          const short = settleBatchedWrites(extents.map(extent => ({ path: item.path, fd: item.fd, extent })), reply.results);
          if (reply.error !== undefined) {
            if (reply.error.index < extents.length) {
              // Close still needs to happen or surface the write error cleanly.
              throw new LinuxError(reply.error.errno);
            }
            unregisterFd(item);
            throw new LinuxError(reply.error.errno);
          }
          unregisterFd(item);
          // The batch closed the descriptor after a short write; the still-dirty suffixes go through a fresh one.
          if (short.length > 0) flushPathIfDirty(item.path);
          return;
        }
      }
      flushExtentsForPath(item.path, extents, (item.flags & O_ACCMODE) !== O_RDONLY ? item.fd : undefined);
    }
    files.close(item.fd);
    unregisterFd(item);
  };

  const read = (fd: FileDescriptor, buffer: Uint8Array, offset: number, length: number, position: number): number => {
    const item = handleOf(fd);
    if (length <= 0) return 0;
    if (!exclusive || item.detached) {
      const data = preadHost(item.fd, length, position);
      buffer.set(data, offset);
      return data.byteLength;
    }
    return cache.readRange(item.path, position, length, buffer, offset, (pageOffset, count) =>
      preadHost(item.fd, count, pageOffset));
  };

  const write = (fd: FileDescriptor, buffer: Uint8Array | ArrayBuffer, offset: number, length: number, position: number): number => {
    const item = handleOf(fd);
    const source = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    if (length <= 0) return 0;
    const boundedLen = Math.min(length, MAX_IO_BYTES);
    needsDataSync = true;

    if ((item.flags & O_APPEND) !== 0) {
      if (exclusive) {
        flushPathIfDirty(item.path, item.fd);
        cache.remove(item.path);
        invalidateStat(item.path);
      }
      return files.write(item.fd, source.subarray(offset, offset + boundedLen));
    }

    if (!exclusive || item.detached) {
      return pwriteHost(item.fd, source.subarray(offset, offset + boundedLen), position);
    }

    const readable = (item.flags & O_ACCMODE) !== O_WRONLY;
    const cached = cache.writeRange(
      item.path,
      position,
      source,
      offset,
      boundedLen,
      readable ? (pageOffset, count) => preadHost(item.fd, count, pageOffset) : undefined,
    );
    if (cached < boundedLen) {
      // A write-only descriptor cannot load the existing bytes of a partly written page, so the rest
      // of the write goes straight to the host after the path's dirty pages, whose cache is dropped.
      flushPathIfDirty(item.path, item.fd);
      cache.remove(item.path);
      invalidateStat(item.path);
      pwriteFully(item.fd, source.subarray(offset, offset + boundedLen), position, cached);
      return boundedLen;
    }
    const known = cache.knownSize(item.path);
    if (known !== undefined) patchStatSize(item.path, known);
    return cached;
  };

  const lstat = (path: string): LinuxFileStat => {
    const target = targetPath(path);
    if (exclusive) {
      const cached = statCache.get(target);
      if (cached !== undefined) {
        statHits++;
        statCache.delete(target);
        statCache.set(target, cached);
        const size = cache.knownSize(target);
        return size !== undefined && BigInt(size) !== cached.size ? { ...cached, size: BigInt(size) } : cached;
      }
      statMisses++;
    }
    const stat = files.lstat(target);
    const minBytes = exclusive ? cache.minSize(target) : 0;
    const adjusted = BigInt(minBytes) > stat.size ? { ...stat, size: BigInt(minBytes) } : stat;
    if (exclusive) {
      putStat(target, adjusted);
      cache.setKnownSize(target, Number(adjusted.size));
    }
    return adjusted;
  };

  const fstat = (fd: FileDescriptor): LinuxFileStat => {
    const item = handleOf(fd);
    if (item.detached) return files.fstat(item.fd);
    if (exclusive) {
      const cached = statCache.get(item.path);
      if (cached !== undefined) {
        statHits++;
        const size = cache.knownSize(item.path);
        return size !== undefined && BigInt(size) !== cached.size ? { ...cached, size: BigInt(size) } : cached;
      }
      statMisses++;
    }
    const stat = files.fstat(item.fd);
    const minBytes = exclusive ? cache.minSize(item.path) : 0;
    const adjusted = BigInt(minBytes) > stat.size ? { ...stat, size: BigInt(minBytes) } : stat;
    if (exclusive) {
      putStat(item.path, adjusted);
      cache.setKnownSize(item.path, Number(adjusted.size));
    }
    return adjusted;
  };

  const mkdir = (path: string, mkdirOptions?: { readonly recursive?: boolean; readonly mode?: number }): void => {
    const target = targetPath(path);
    const dirMode = (mkdirOptions?.mode ?? 0o700) & PERMISSION_BITS;
    if (mkdirOptions?.recursive !== true) {
      files.mkdir(target, dirMode);
      invalidateStat(target);
      needsMetadataSync = true;
      return;
    }
    let current = "";
    for (const part of target.split("/").filter(name => name !== "")) {
      current += `/${part}`;
      try {
        files.mkdir(current, dirMode);
        invalidateStat(current);
        needsMetadataSync = true;
      } catch (error: unknown) {
        if (!(error instanceof LinuxError && error.errno === EEXIST)) throw error;
      }
    }
  };

  const readdir = (path: string): string[] =>
    files.readdir(targetPath(path)).map(entry => entry.name).filter(name => name !== "." && name !== "..");

  const rename = (oldPath: string, newPath: string): void => {
    const from = targetPath(oldPath), to = targetPath(newPath);
    flushPathIfDirty(from);
    if (from !== to) flushPathIfDirty(to);
    files.rename(from, to);
    const replacedFds = from === to ? undefined : fdsByPath.get(to);
    if (replacedFds !== undefined) {
      // Descriptors of the replaced destination keep its old inode, so they leave the path's group and cache.
      fdsByPath.delete(to);
      const replacedKey = `${to}${REPLACED_KEY_SUFFIX}`;
      const replacedSet = fdsByPath.get(replacedKey) ?? new Set<FileDescriptor>();
      for (const fd of replacedFds) {
        const handle = descriptors.get(fd);
        if (handle !== undefined) {
          handle.path = replacedKey;
          handle.detached = true;
        }
        replacedSet.add(fd);
      }
      fdsByPath.set(replacedKey, replacedSet);
    }
    const movedFds = fdsByPath.get(from);
    if (movedFds !== undefined) {
      fdsByPath.delete(from);
      const targetSet = fdsByPath.get(to) ?? new Set<FileDescriptor>();
      for (const fd of movedFds) {
        const handle = descriptors.get(fd);
        if (handle !== undefined) handle.path = to;
        targetSet.add(fd);
      }
      fdsByPath.set(to, targetSet);
    }
    if (exclusive) {
      cache.rename(from, to);
      const oldStat = statCache.get(from);
      statCache.delete(from);
      if (oldStat !== undefined) putStat(to, oldStat);
      else statCache.delete(to);
    }
    needsMetadataSync = true;
  };

  const unlink = (path: string): void => {
    const target = targetPath(path);
    files.unlink(target);
    if (exclusive) {
      cache.remove(target);
      invalidateStat(target);
    }
    needsMetadataSync = true;
  };

  const rmdir = (path: string): void => {
    const target = targetPath(path);
    files.unlink(target, true);
    invalidateStat(target);
    needsMetadataSync = true;
  };

  const chmod = (path: string, fileMode: number): void => {
    const target = targetPath(path);
    files.chmod(target, fileMode & PERMISSION_BITS);
    invalidateStat(target);
    needsMetadataSync = true;
  };

  const utimes = (path: string, accessed: Date, modified: Date): void => {
    const target = targetPath(path);
    files.utimes(target, accessed, modified, { followLinks: true });
    invalidateStat(target);
    needsMetadataSync = true;
  };

  const truncate = (path: string, length: number): void => {
    const target = targetPath(path);
    flushPathIfDirty(target);
    files.truncate(target, length);
    if (exclusive) {
      cache.truncate(target, length);
      patchStatSize(target, length);
    }
    needsDataSync = true;
  };

  const writeFile = (path: string, data: Uint8Array, flags = O_WRONLY | O_CREAT | O_TRUNC, fileMode = 0o600): void => {
    const fd = open(path, flags, fileMode);
    try {
      let offset = 0;
      while (offset < data.byteLength) {
        const count = write(fd, data, offset, data.byteLength - offset, offset);
        if (count === 0) throw new LinuxError(5);
        offset += count;
      }
    } finally {
      close(fd);
    }
  };

  const flushSync = (): void => {
    const dirtyList = exclusive ? cache.dirtyPaths() : [];
    const chunks: PendingWriteChunk[] = [];
    const tempFds: FileDescriptor[] = [];

    try {
      for (const path of dirtyList) {
        const extents = cache.collectDirtyExtents(path);
        if (extents.length === 0) continue;
        let fd = writableFdFor(path);
        if (fd === undefined) {
          fd = files.open(path, O_RDWR, 0o600);
          tempFds.push(fd);
        }
        for (const extent of extents) {
          chunks.push({ path, fd, extent });
        }
      }

      if (chunks.length === 0 && !needsDataSync && !needsMetadataSync) return;

      const syncKind: "data" | "metadata" = needsMetadataSync ? "metadata" : "data";
      let syncFd: FileDescriptor | undefined = chunks[chunks.length - 1]?.fd;
      if (syncFd === undefined) {
        const anyOpen = descriptors.keys().next().value;
        if (anyOpen !== undefined) {
          syncFd = anyOpen;
        } else {
          syncFd = files.open(root, O_RDONLY, 0);
          tempFds.push(syncFd);
        }
      }

      dispatchWriteBatches(chunks, syncKind, syncFd);
      needsDataSync = false;
      needsMetadataSync = false;
    } finally {
      for (const fd of tempFds) {
        try {
          files.close(fd);
        } catch {
          // Best-effort cleanup of temporary sync descriptors.
        }
      }
    }
  };

  const closeAll = (): void => {
    flushSync();
    for (const fd of Array.from(descriptors.keys())) {
      close(fd);
    }
    cache.clear();
    statCache.clear();
  };

  return {
    root,
    open,
    close,
    read,
    write,
    lstat,
    fstat,
    mkdir,
    readdir,
    rename,
    unlink,
    rmdir,
    chmod,
    utimes,
    truncate,
    writeFile,
    flushSync,
    closeAll,
    diagnostics: () => ({
      mode,
      pageCache: cache.stats(),
      statHits,
      statMisses,
      batchCalls,
      syncBarriers,
    }),
  };
}
