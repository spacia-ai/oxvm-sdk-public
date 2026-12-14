import type { FileDescriptor, LinuxFileBatchOp, LinuxFileStat, LinuxSyncFiles } from "../../js-process-types.js";
import { LinuxError } from "../../runtime/js-process/codec.js";
import { MAX_FILE_BATCH_DATA_BYTES, MAX_FILE_BATCH_OPS } from "../../runtime/js-process/file-batch.js";
import { FilePageCache, type DirtyExtent, type PageCacheStats } from "./page-cache.js";
import { hostIo, type ShortWrite, type WriteChunk } from "./host-io.js";
import { cacheableIdentity, fileIdentity, isDirectory, parentPath, PathStatCache } from "./stat-cache.js";

/** Minimum host sync-file surface; positional, stat, ftruncate, and batch methods are used whenever present. */
export type BufferedFsHost = Pick<
  LinuxSyncFiles,
  "open" | "close" | "seek" | "read" | "write" | "fsync" | "lstat" | "fstat" | "mkdir" | "rename" | "unlink" | "readdir" | "chmod" | "truncate" | "utimes"
> & Partial<Pick<LinuxSyncFiles, "pread" | "pwrite" | "fdatasync" | "batch" | "stat" | "ftruncate" | "fchmod" | "readlink">>;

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
  stat(path: string): LinuxFileStat;
  lstat(path: string): LinuxFileStat;
  fstat(fd: FileDescriptor): LinuxFileStat;
  mkdir(path: string, options?: { readonly recursive?: boolean; readonly mode?: number }): void;
  readdir(path: string): string[];
  rename(oldPath: string, newPath: string): void;
  unlink(path: string): void;
  rmdir(path: string): void;
  chmod(path: string, mode: number): void;
  fchmod(fd: FileDescriptor, mode: number): void;
  readlink(path: string): string;
  utimes(path: string, accessed: Date, modified: Date): void;
  truncate(path: string, length: number): void;
  ftruncate(fd: FileDescriptor, length: number): void;
  fsync(fd: FileDescriptor): void;
  writeFile(path: string, data: Uint8Array, flags?: number, mode?: number): void;
  flushSync(): void;
  closeAll(): void;
  diagnostics(): BufferedFsDiagnostics;
}

const O_ACCMODE = 0o3, O_RDONLY = 0, O_WRONLY = 0o1, O_RDWR = 0o2, O_CREAT = 0o100, O_TRUNC = 0o1000, O_APPEND = 0o2000;
const PERMISSION_BITS = 0o7777;
const MAX_IO_BYTES = 16 * 1024 * 1024;
const ENOENT = 2, EIO = 5, EBADF = 9, EEXIST = 17;
const DEFAULT_MAX_STAT_ENTRIES = 2048;

/**
 * How a descriptor's I/O reaches the host: not yet known (exclusive mode identifies the file on first use),
 * straight through (write-through mode, non-regular files), or through the page cache of its file identity.
 */
type HandleRoute = { readonly kind: "unresolved" } | { readonly kind: "direct" } | { readonly kind: "cached"; readonly key: string };

interface OpenHandle {
  readonly fd: FileDescriptor;
  readonly flags: number;
  /** Last known name of the descriptor's file, followed across renames; undefined once that name was unlinked or replaced. */
  path: string | undefined;
  route: HandleRoute;
}

/**
 * Descriptors open on one host file (`device:inode`). They share its cached pages and `fstat` result whatever
 * name, hard link or symlink opened them, and keep them across renames and unlinks of those names.
 */
interface FileGroup {
  readonly key: string;
  readonly fds: Set<FileDescriptor>;
  fstat: LinuxFileStat | undefined;
  /** Size or contents changed through this adapter, so cached `lstat` results of the file's names go stale when the group closes. */
  modified: boolean;
}

/** What a name reached before a namespace change: nothing, one file (by identity), or something whose aliases are unknowable. */
type NameState = { readonly kind: "absent" } | { readonly kind: "file"; readonly identity: string } | { readonly kind: "other" };

const canRead = (flags: number): boolean => (flags & O_ACCMODE) === O_RDONLY || (flags & O_ACCMODE) === O_RDWR;
const canWrite = (flags: number): boolean => (flags & O_ACCMODE) === O_WRONLY || (flags & O_ACCMODE) === O_RDWR;
/** Whether a descriptor can write cached pages back: Linux `pwrite` on an `O_APPEND` descriptor appends whatever the offset. */
const canWriteBack = (flags: number): boolean => canWrite(flags) && (flags & O_APPEND) === 0;

/**
 * Reusable buffered POSIX filesystem adapter over OxideVM's synchronous Linux file bridge (`host.fs`).
 *
 * Uses positional `pread`/`pwrite` (halving round-trips vs `seek`+`read`/`write`), 64 KiB read-ahead +
 * bounded LRU write-back caching in `"exclusive"` mode, and `OXJR 65559` `batch` to flush coalesced
 * dirty extents with a single trailing `fdatasync`/`fsync` durability barrier per `flushSync()`.
 * Exclusive mode caches pages by host file identity, so hard links, symlinks, renames and unlinks of
 * open files behave as on Linux; dirty pages live only while a writable descriptor of their file is open.
 */
export function bufferedFs(files: BufferedFsHost, options: BufferedFsOptions): BufferedPosixFs {
  const root = options.root;
  const mode: BufferedFsMode = options.mode ?? "write-through";
  const exclusive = mode === "exclusive";
  const stats = new PathStatCache(Math.max(64, options.maxStatEntries ?? DEFAULT_MAX_STAT_ENTRIES));

  const descriptors = new Map<FileDescriptor, OpenHandle>();
  const groups = new Map<string, FileGroup>();
  let needsDataSync = false;
  let needsMetadataSync = false;
  let statHits = 0;
  let statMisses = 0;

  /** A descriptor of file `key` that can write its dirty pages back at their offsets (writable, not `O_APPEND`). */
  const writableFdFor = (key: string, except?: FileDescriptor): FileDescriptor | undefined => {
    const group = groups.get(key);
    if (group === undefined) return undefined;
    for (const fd of group.fds) {
      const item = descriptors.get(fd);
      if (fd !== except && item !== undefined && canWriteBack(item.flags)) return fd;
    }
    return undefined;
  };

  /**
   * Dirty pages exist only while a non-append writable descriptor of their file is open: only such a descriptor
   * buffers writes (an append drops the file's pages), and the last one flushes them as it closes.
   */
  const requireWritableFd = (key: string): FileDescriptor => {
    const fd = writableFdFor(key);
    if (fd === undefined) throw new LinuxError(EIO);
    return fd;
  };

  const flushExtents = (key: string, extents: readonly DirtyExtent[], fd: FileDescriptor): void => {
    if (extents.length === 0) return;
    io.writeBack(extents.map(extent => ({ key, fd, extent })), "none");
  };

  const flushDirty = (key: string): void => {
    if (!cache.hasDirty(key)) return;
    flushExtents(key, cache.collectDirtyExtents(key), requireWritableFd(key));
  };

  const io = hostIo(files, (key, offset, length) => {
    cache.markRangeClean(key, offset, length);
  });
  const cache = new FilePageCache({
    ...(options.maxCacheBytes === undefined ? {} : { maxBytes: options.maxCacheBytes }),
    ...(options.pageBytes === undefined ? {} : { pageBytes: options.pageBytes }),
    onFlushDirty: (key, extents) => {
      flushExtents(key, extents, requireWritableFd(key));
    },
  });

  const rootPrefix = root === "/" ? "" : root.replace(/\/+$/u, "");
  const targetPath = (path: string): string => {
    const parts = path.split("/").filter(part => part !== "");
    if (parts.some(part => part === "." || part === ".." || part.includes("\0"))) {
      throw new Error("Invalid filesystem path");
    }
    return parts.length === 0 ? (rootPrefix.length === 0 ? "/" : rootPrefix) : `${rootPrefix}/${parts.join("/")}`;
  };

  const handleOf = (fd: FileDescriptor): OpenHandle => {
    const item = descriptors.get(fd);
    if (item === undefined) throw new LinuxError(EBADF);
    return item;
  };

  /** Size a stat of the cached file `key` reports: the buffered size while its descriptors hold pages. */
  const withBufferedSize = (key: string, stat: LinuxFileStat): LinuxFileStat => {
    const size = cache.knownSize(key) ?? Math.max(Number(stat.size), cache.minSize(key));
    return BigInt(size) === stat.size ? stat : { ...stat, size: BigInt(size) };
  };

  /** Forgets the cached stats of every name of file `key`, after a change to its size, times, mode or link count. */
  const invalidateIdentity = (key: string): void => {
    stats.forgetIdentity(key);
    const group = groups.get(key);
    if (group !== undefined) group.fstat = undefined;
  };

  /** Forgets every cached stat, for a change whose reach the caches cannot tell. */
  const invalidateAllStats = (): void => {
    stats.clear();
    for (const group of groups.values()) group.fstat = undefined;
  };

  /**
   * The file a name reaches (`lstat` semantics) before a rename, unlink or rmdir changes it. A name missing from
   * the stat cache is looked up, since other names (hard links, paths through symlinked directories) may hold
   * cached stats of its file; a directory is `"other"` because names below it can have such aliases too.
   */
  const nameState = (path: string): NameState => {
    if (!exclusive || (stats.size === 0 && groups.size === 0)) return { kind: "absent" };
    let stat = stats.get(path);
    if (stat === undefined) {
      try {
        stat = files.lstat(path);
      } catch (error: unknown) {
        if (error instanceof LinuxError && error.errno === ENOENT) return { kind: "absent" };
        if (error instanceof LinuxError) return { kind: "other" };
        throw error;
      }
    }
    return isDirectory(stat) ? { kind: "other" } : { kind: "file", identity: fileIdentity(stat) };
  };

  /** After a rename, unlink or rmdir: forgets the names, their parents and the files they reached (link counts, ctime). */
  const namesChanged = (changes: ReadonlyArray<{ readonly path: string; readonly before: NameState }>): void => {
    if (!exclusive) return;
    for (const { path } of changes) stats.forgetName(path);
    for (const { before } of changes) {
      if (before.kind === "file") invalidateIdentity(before.identity);
      else if (before.kind === "other") invalidateAllStats();
    }
  };

  const joinGroup = (fd: FileDescriptor, key: string, stat: LinuxFileStat): FileGroup => {
    let group = groups.get(key);
    if (group === undefined) {
      // No descriptor held this file, so it has no cached pages and the host's size is current.
      group = { key, fds: new Set(), fstat: stat, modified: false };
      groups.set(key, group);
      cache.setKnownSize(key, Number(stat.size));
    }
    group.fds.add(fd);
    return group;
  };

  /** The file group of a cached descriptor, identifying an unresolved descriptor's file with one `fstat`. */
  const resolve = (item: OpenHandle): FileGroup | undefined => {
    switch (item.route.kind) {
      case "direct":
        return undefined;
      case "cached": {
        const group = groups.get(item.route.key);
        if (group === undefined) item.route = { kind: "direct" };
        return group;
      }
      case "unresolved": {
        const stat = files.fstat(item.fd);
        const key = cacheableIdentity(stat);
        if (key === undefined) {
          item.route = { kind: "direct" };
          return undefined;
        }
        item.route = { kind: "cached", key };
        return joinGroup(item.fd, key, stat);
      }
    }
  };

  /** Unregisters a closed descriptor; the last one of a file drops its pages, so a reused inode never sees them. */
  const release = (item: OpenHandle): void => {
    descriptors.delete(item.fd);
    if (item.route.kind !== "cached") return;
    const group = groups.get(item.route.key);
    if (group === undefined) return;
    group.fds.delete(item.fd);
    if (group.fds.size > 0) return;
    groups.delete(group.key);
    cache.remove(group.key);
    if (group.modified) stats.forgetIdentity(group.key);
  };

  const open = (path: string, flags: number, permissions = 0o600): FileDescriptor => {
    const target = targetPath(path);
    // A cached regular-file `lstat` names the file a non-creating open reaches, which saves its `fstat`.
    const known = exclusive && (flags & O_CREAT) === 0 ? stats.regularFile(target) : undefined;
    const fd = files.open(target, flags, permissions & PERMISSION_BITS);
    const item: OpenHandle = { fd, flags, path: target, route: exclusive ? { kind: "unresolved" } : { kind: "direct" } };
    descriptors.set(fd, item);
    if (known !== undefined) {
      item.route = { kind: "cached", key: known.key };
      joinGroup(fd, known.key, known.stat);
    }
    if ((flags & (O_CREAT | O_TRUNC)) === 0) return fd;
    needsMetadataSync = true;
    if (!exclusive) return fd;
    stats.forgetName(target);
    if ((flags & O_TRUNC) === 0) return fd;
    try {
      // Only a successful truncating open discards buffered contents; a failed one (EEXIST, EACCES) keeps them.
      const group = resolve(item);
      if (group !== undefined) {
        cache.truncate(group.key, 0);
        cache.setKnownSize(group.key, 0);
        invalidateIdentity(group.key);
        group.modified = true;
      }
    } catch (error: unknown) {
      files.close(fd);
      release(item);
      throw error;
    }
    return fd;
  };

  /** Rewrites the unwritten suffixes of a batched close through a fresh descriptor on the file's name. */
  const rewriteThroughName = (item: OpenHandle, key: string, short: readonly ShortWrite[]): void => {
    if (item.path === undefined) throw new LinuxError(EIO);
    const fd = files.open(item.path, O_WRONLY, 0);
    try {
      // The name may meanwhile reach another file, which must not receive this one's data.
      if (cacheableIdentity(files.fstat(fd)) !== key) throw new LinuxError(EIO);
      for (const { chunk, written } of short) {
        io.pwriteFully(fd, chunk.extent.bytes, chunk.extent.offset, written);
        cache.markRangeClean(key, chunk.extent.offset, chunk.extent.bytes.byteLength);
      }
    } finally {
      files.close(fd);
    }
  };

  /** Closes the last writable descriptor of a file with dirty pages, writing them through it first (in one batch when possible). */
  const closeFlushing = (item: OpenHandle, key: string): void => {
    const extents = cache.collectDirtyExtents(key);
    let totalBytes = 0;
    for (const extent of extents) totalBytes += extent.bytes.byteLength;
    const batch = io.batch;
    if (batch === undefined || extents.length >= MAX_FILE_BATCH_OPS || totalBytes > MAX_FILE_BATCH_DATA_BYTES) {
      flushExtents(key, extents, item.fd);
      files.close(item.fd);
      release(item);
      return;
    }
    const chunks = extents.map(extent => ({ key, fd: item.fd, extent }));
    const ops: LinuxFileBatchOp[] = chunks.map(chunk => ({
      kind: "pwrite" as const,
      fd: item.fd,
      bytes: chunk.extent.bytes,
      offset: BigInt(chunk.extent.offset),
    }));
    ops.push({ kind: "close", fd: item.fd });
    const reply = batch(ops);
    const short = io.settleBatchedWrites(chunks, reply.results);
    if (reply.error !== undefined) {
      // A failed write stops the batch before its close, so the descriptor stays open; a failed close does not.
      if (reply.error.index >= extents.length) release(item);
      throw new LinuxError(reply.error.errno);
    }
    try {
      // The batch closed the descriptor after a short write; the still-dirty suffixes go through a fresh one.
      if (short.length > 0) rewriteThroughName(item, key, short);
    } catch (error: unknown) {
      // No writable descriptor is left to write them, so other descriptors read the host's contents again.
      cache.remove(key);
      throw error;
    } finally {
      release(item);
    }
  };

  const close = (fd: FileDescriptor): void => {
    const item = handleOf(fd);
    const key = item.route.kind === "cached" ? item.route.key : undefined;
    if (key !== undefined && canWriteBack(item.flags) && cache.hasDirty(key) && writableFdFor(key, fd) === undefined) {
      closeFlushing(item, key);
      return;
    }
    files.close(item.fd);
    release(item);
  };

  const read = (fd: FileDescriptor, buffer: Uint8Array, offset: number, length: number, position: number): number => {
    const item = handleOf(fd);
    if (!canRead(item.flags)) throw new LinuxError(EBADF);
    if (length <= 0) return 0;
    const group = resolve(item);
    if (group === undefined) {
      const data = io.pread(item.fd, length, position);
      buffer.set(data, offset);
      return data.byteLength;
    }
    return cache.readRange(group.key, position, length, buffer, offset, (pageOffset, count) =>
      io.pread(item.fd, count, pageOffset));
  };

  /**
   * Hands a file back to the host before a descriptor writes it directly: flushes its dirty pages (through a
   * descriptor that writes at their offsets, never an `O_APPEND` one) and drops its cached pages and stats.
   */
  const uncacheForHostWrite = (group: FileGroup): void => {
    flushDirty(group.key);
    cache.remove(group.key);
    invalidateIdentity(group.key);
    group.modified = true;
  };

  const write = (fd: FileDescriptor, buffer: Uint8Array | ArrayBuffer, offset: number, length: number, position: number): number => {
    const item = handleOf(fd);
    if (!canWrite(item.flags)) throw new LinuxError(EBADF);
    const source = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    if (length <= 0) return 0;
    const boundedLen = Math.min(length, MAX_IO_BYTES);
    needsDataSync = true;
    const group = resolve(item);

    if ((item.flags & O_APPEND) !== 0) {
      if (group !== undefined) uncacheForHostWrite(group);
      return files.write(item.fd, source.subarray(offset, offset + boundedLen));
    }
    if (group === undefined) {
      return io.pwrite(item.fd, source.subarray(offset, offset + boundedLen), position);
    }

    group.modified = true;
    const cached = cache.writeRange(
      group.key,
      position,
      source,
      offset,
      boundedLen,
      canRead(item.flags) ? (pageOffset, count) => io.pread(item.fd, count, pageOffset) : undefined,
    );
    if (cached < boundedLen) {
      // A write-only descriptor cannot load the existing bytes of a partly written page, so the rest
      // of the write goes straight to the host after the file's dirty pages, whose cache is dropped.
      uncacheForHostWrite(group);
      io.pwriteFully(item.fd, source.subarray(offset, offset + boundedLen), position, cached);
      return boundedLen;
    }
    return cached;
  };

  /** A name's `lstat`, with the buffered size when it names a file open here. */
  const withBufferedSizeOfName = (stat: LinuxFileStat): LinuxFileStat => {
    const key = cacheableIdentity(stat);
    return key !== undefined && groups.has(key) ? withBufferedSize(key, stat) : stat;
  };

  const stat = (path: string): LinuxFileStat => {
    const target = targetPath(path);
    if (!exclusive) return files.stat !== undefined ? files.stat(target) : files.lstat(target);
    const cached = stats.get(target);
    if (cached !== undefined && stats.followedIdentity(target) !== undefined) {
      statHits++;
      return withBufferedSizeOfName(cached);
    }
    statMisses++;
    const result = files.stat !== undefined ? files.stat(target) : files.lstat(target);
    if (files.stat === undefined) stats.put(target, result);
    return withBufferedSizeOfName(result);
  };

  const lstat = (path: string): LinuxFileStat => {
    const target = targetPath(path);
    if (!exclusive) return files.lstat(target);
    const cached = stats.get(target);
    if (cached !== undefined) {
      statHits++;
      return withBufferedSizeOfName(cached);
    }
    statMisses++;
    const stat = files.lstat(target);
    stats.put(target, stat);
    return withBufferedSizeOfName(stat);
  };

  const fstat = (fd: FileDescriptor): LinuxFileStat => {
    const item = handleOf(fd);
    const group = resolve(item);
    if (group === undefined) return files.fstat(item.fd);
    if (group.fstat !== undefined) {
      statHits++;
      return withBufferedSize(group.key, group.fstat);
    }
    statMisses++;
    const stat = files.fstat(item.fd);
    group.fstat = stat;
    if (cache.knownSize(group.key) === undefined) cache.setKnownSize(group.key, Number(stat.size));
    return withBufferedSize(group.key, stat);
  };

  const mkdir = (path: string, mkdirOptions?: { readonly recursive?: boolean; readonly mode?: number }): void => {
    const target = targetPath(path);
    const dirMode = (mkdirOptions?.mode ?? 0o700) & PERMISSION_BITS;
    if (mkdirOptions?.recursive !== true) {
      files.mkdir(target, dirMode);
      stats.forgetName(target);
      needsMetadataSync = true;
      return;
    }
    let current = "";
    for (const part of target.split("/").filter(name => name !== "")) {
      current += `/${part}`;
      try {
        files.mkdir(current, dirMode);
        stats.forgetName(current);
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
    const changes = [{ path: from, before: nameState(from) }, { path: to, before: nameState(to) }];
    files.rename(from, to);
    if (from !== to) {
      // Descriptors keep their file (cached by identity); only the names used to reopen one follow the rename.
      const fromPrefix = `${from}/`;
      for (const item of descriptors.values()) {
        if (item.path === to) item.path = undefined;
        else if (item.path === from) item.path = to;
        else if (item.path?.startsWith(fromPrefix) === true) item.path = `${to}/${item.path.slice(fromPrefix.length)}`;
      }
    }
    namesChanged(changes);
    needsMetadataSync = true;
  };

  /** Whether unlinking uncached `target` could affect any open group's cached `fstat` or any cached name. */
  const unlinkCouldAlias = (target: string): boolean => {
    if (stats.couldAliasUnlink(target)) return true;
    const parent = parentPath(target);
    for (const group of groups.values()) {
      if (group.fstat === undefined) continue;
      if (group.fstat.links > 1n) return true;
      for (const fd of group.fds) {
        const item = descriptors.get(fd);
        if (item?.path === undefined || item.path === target || parentPath(item.path) !== parent) {
          return true;
        }
      }
    }
    return false;
  };

  const unlink = (path: string): void => {
    const target = targetPath(path);
    const before = !exclusive || (stats.get(target) === undefined && !unlinkCouldAlias(target))
      ? ({ kind: "absent" } as const)
      : nameState(target);
    files.unlink(target);
    for (const item of descriptors.values()) {
      if (item.path === target) item.path = undefined;
    }
    namesChanged([{ path: target, before }]);
    needsMetadataSync = true;
  };

  const rmdir = (path: string): void => {
    const target = targetPath(path);
    const before = nameState(target);
    files.unlink(target, true);
    namesChanged([{ path: target, before }]);
    needsMetadataSync = true;
  };

  /** After chmod or utimes, which follow symlinks: forgets the changed file's stats, or all of them when its identity is unknown. */
  const metadataChanged = (target: string): void => {
    if (!exclusive) return;
    const identity = stats.followedIdentity(target);
    if (identity === undefined) invalidateAllStats();
    else invalidateIdentity(identity);
  };

  const chmod = (path: string, fileMode: number): void => {
    const target = targetPath(path);
    files.chmod(target, fileMode & PERMISSION_BITS);
    metadataChanged(target);
    needsMetadataSync = true;
  };

  const fchmod = (fd: FileDescriptor, fileMode: number): void => {
    const item = handleOf(fd);
    if (files.fchmod !== undefined) files.fchmod(item.fd, fileMode & PERMISSION_BITS);
    else if (item.path !== undefined) files.chmod(item.path, fileMode & PERMISSION_BITS);
    else throw new LinuxError(EIO);
    if (exclusive) {
      if (item.route.kind === "cached") invalidateIdentity(item.route.key);
      else if (item.path !== undefined) metadataChanged(item.path);
      else invalidateAllStats();
    }
    needsMetadataSync = true;
  };

  const readlink = (path: string): string => {
    const target = targetPath(path);
    if (files.readlink === undefined) throw new LinuxError(22);
    return files.readlink(target);
  };

  const utimes = (path: string, accessed: Date, modified: Date): void => {
    const target = targetPath(path);
    files.utimes(target, accessed, modified, { followLinks: true });
    metadataChanged(target);
    needsMetadataSync = true;
  };

  /** Identity of the regular file a path-based truncate reaches, or undefined when a symlink or failure hides it. */
  const truncatedIdentity = (target: string): string | undefined => {
    const cached = stats.get(target);
    if (cached !== undefined) return cacheableIdentity(cached);
    try {
      const stat = files.lstat(target);
      stats.put(target, stat);
      return cacheableIdentity(stat);
    } catch (error: unknown) {
      if (error instanceof LinuxError) return undefined;
      throw error;
    }
  };

  const truncate = (path: string, length: number): void => {
    const target = targetPath(path);
    needsDataSync = true;
    if (!exclusive) {
      files.truncate(target, length);
      return;
    }
    const key = truncatedIdentity(target);
    if (key === undefined) {
      // The name may reach any cached file (through a symlink), so every file's pages go back to the host first.
      for (const dirtyKey of cache.dirtyPaths()) flushDirty(dirtyKey);
      cache.clear();
      files.truncate(target, length);
      invalidateAllStats();
      for (const group of groups.values()) group.modified = true;
      return;
    }
    if (groups.has(key)) flushDirty(key);
    files.truncate(target, length);
    cache.truncate(key, length);
    invalidateIdentity(key);
    const group = groups.get(key);
    if (group !== undefined) group.modified = true;
  };

  const ftruncate = (fd: FileDescriptor, length: number): void => {
    const item = handleOf(fd);
    needsDataSync = true;
    const group = exclusive ? resolve(item) : undefined;
    if (group !== undefined && length > 0) flushDirty(group.key);
    if (files.ftruncate !== undefined) files.ftruncate(item.fd, BigInt(length));
    else if (item.path !== undefined) files.truncate(item.path, length);
    else throw new LinuxError(EIO);
    if (group !== undefined) {
      cache.truncate(group.key, length);
      invalidateIdentity(group.key);
      group.modified = true;
    }
  };

  const fsync = (fd: FileDescriptor): void => {
    const item = handleOf(fd);
    const syncKind: "data" | "metadata" = needsMetadataSync ? "metadata" : "data";
    if (!exclusive) {
      io.writeBack([], syncKind, item.fd);
      needsDataSync = false;
      needsMetadataSync = false;
      return;
    }
    const group = resolve(item);
    const chunks: WriteChunk[] = [];
    if (group !== undefined && cache.hasDirty(group.key)) {
      const writeFd = requireWritableFd(group.key);
      for (const extent of cache.collectDirtyExtents(group.key)) {
        chunks.push({ key: group.key, fd: writeFd, extent });
      }
    }
    io.writeBack(chunks, syncKind, item.fd);
    if (cache.dirtyPaths().length === 0) {
      needsDataSync = false;
      needsMetadataSync = false;
    }
  };

  const writeFile = (path: string, data: Uint8Array, flags = O_WRONLY | O_CREAT | O_TRUNC, fileMode = 0o600): void => {
    const fd = open(path, flags, fileMode);
    try {
      let offset = 0;
      while (offset < data.byteLength) {
        const count = write(fd, data, offset, data.byteLength - offset, offset);
        if (count === 0) throw new LinuxError(EIO);
        offset += count;
      }
    } finally {
      close(fd);
    }
  };

  const flushSync = (): void => {
    const chunks: WriteChunk[] = [];
    const tempFds: FileDescriptor[] = [];

    try {
      for (const key of exclusive ? cache.dirtyPaths() : []) {
        const extents = cache.collectDirtyExtents(key);
        if (extents.length === 0) continue;
        const fd = requireWritableFd(key);
        for (const extent of extents) {
          chunks.push({ key, fd, extent });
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

      io.writeBack(chunks, syncKind, syncFd);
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
    stats.clear();
    groups.clear();
  };

  return {
    root,
    open,
    close,
    read,
    write,
    stat,
    lstat,
    fstat,
    mkdir,
    readdir,
    rename,
    unlink,
    rmdir,
    chmod,
    fchmod,
    readlink,
    utimes,
    truncate,
    ftruncate,
    fsync,
    writeFile,
    flushSync,
    closeAll,
    diagnostics: () => ({
      mode,
      pageCache: cache.stats(),
      statHits,
      statMisses,
      ...io.counters(),
    }),
  };
}
