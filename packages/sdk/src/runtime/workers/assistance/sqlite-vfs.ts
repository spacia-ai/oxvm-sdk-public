import type { LinuxFileStat, LinuxSyncFiles } from "../../../js-process-types.js";
import type { BufferedPosixFs } from "../../../wasm/kit/buffered-fs.js";
import { descriptor, LinuxError } from "../../js-process/codec.js";
import { WASI, wasiErrno } from "../../../wasm/kit/wasi/errno.ts";

const INITIAL_MEMORY_PAGES = 128; // 8 MiB
const MAX_MEMORY_PAGES = 32_768; // 2 GiB
const MAX_HEAP_BYTES = 0x8000_0000;
const AT_FDCWD = -100;
const AT_SYMLINK_NOFOLLOW = 0x100;
const AT_REMOVEDIR = 0x200;
const AT_EMPTY_PATH = 0x1000;
const UTIME_NOW = 0x3fff_ffff;
const UTIME_OMIT = 0x3fff_fffen;

export interface SqliteStat {
  readonly dev: number;
  readonly ino: bigint;
  readonly mode: number;
  readonly nlink: number;
  readonly uid: number;
  readonly gid: number;
  readonly rdev: number;
  readonly size: bigint;
  readonly blocks: number;
  readonly atimeMs: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
}

/** Narrow synchronous POSIX filesystem port backing SQLite's compiled-in `unix` VFS. */
export interface SqliteFileHost {
  getcwd(): string;
  open(path: string, flags: number, mode: number): number;
  close(fd: number): void;
  pread(fd: number, count: number, offset: bigint): Uint8Array;
  pwrite(fd: number, bytes: Uint8Array, offset: bigint): number;
  ftruncate(fd: number, length: bigint): void;
  fsync(fd: number): void;
  stat(path: string): SqliteStat;
  lstat(path: string): SqliteStat;
  fstat(fd: number): SqliteStat;
  unlink(path: string): void;
  rmdir(path: string): void;
  mkdir(path: string, mode: number): void;
  chmod(path: string, mode: number): void;
  fchmod(fd: number, mode: number): void;
  readlink(path: string): string;
  utimes(path: string, atimeMs: number | "now" | "omit", mtimeMs: number | "now" | "omit", follow: boolean): void;
  nowMs?(): number;
}

function toSqliteStat(stat: LinuxFileStat): SqliteStat {
  return {
    dev: Number(stat.device & 0xffff_ffffn),
    ino: stat.inode,
    mode: stat.mode,
    nlink: Number(stat.links & 0xffff_ffffn),
    uid: stat.uid,
    gid: stat.gid,
    rdev: 0,
    size: stat.size,
    blocks: Number((stat.size + 511n) / 512n),
    atimeMs: Number(stat.accessedNs / 1_000_000n),
    mtimeMs: Number(stat.modifiedNs / 1_000_000n),
    ctimeMs: Number(stat.changedNs / 1_000_000n),
  };
}

/** Adapts the VM's Rust Linux VFS (`LinuxSyncFiles`) to `SqliteFileHost`. */
export function sqliteFileHostFromLinux(files: LinuxSyncFiles, cwd: () => string): SqliteFileHost {
  const toTimestamp = (value: number | "now" | "omit"): Date | "now" | "omit" =>
    typeof value === "number" ? new Date(value) : value;
  return {
    getcwd: cwd,
    open: (path, flags, mode) => files.open(path, flags, mode),
    close: fd => { files.close(descriptor(fd)); },
    pread: (fd, count, offset) => files.pread(descriptor(fd), count, offset),
    pwrite: (fd, bytes, offset) => files.pwrite(descriptor(fd), bytes, offset),
    ftruncate: (fd, length) => { files.ftruncate(descriptor(fd), length); },
    fsync: fd => { files.fsync(descriptor(fd)); },
    stat: path => toSqliteStat(files.stat(path)),
    lstat: path => toSqliteStat(files.lstat(path)),
    fstat: fd => toSqliteStat(files.fstat(descriptor(fd))),
    unlink: path => { files.unlink(path, false); },
    rmdir: path => { files.unlink(path, true); },
    mkdir: (path, mode) => { files.mkdir(path, mode); },
    chmod: (path, mode) => { files.chmod(path, mode); },
    fchmod: (fd, mode) => { files.fchmod(descriptor(fd), mode); },
    readlink: path => files.readlink(path),
    utimes: (path, atimeMs, mtimeMs, follow) => {
      files.utimes(path, toTimestamp(atimeMs), toTimestamp(mtimeMs), { followLinks: follow });
    },
  };
}

/**
 * Adapts a confined `BufferedPosixFs` (`mode: "exclusive" | "write-through"`) to `SqliteFileHost`
 * for explicit Wasm SQLite modules backed by a decoupled OPFS dirty-page module volume (OBL-28).
 */
export function sqliteFileHostFromBufferedFs(buffered: BufferedPosixFs, cwd: () => string): SqliteFileHost {
  const rootPrefix = buffered.root === "/" ? "" : buffered.root.replace(/\/+$/u, "");
  const relativePath = (path: string): string => {
    if (rootPrefix.length === 0) return path;
    if (path === rootPrefix) return "/";
    if (path.startsWith(`${rootPrefix}/`)) return path.slice(rootPrefix.length);
    return path;
  };
  return {
    getcwd: cwd,
    open: (path, flags, mode) => buffered.open(relativePath(path), flags, mode),
    close: fd => { buffered.close(descriptor(fd)); },
    pread: (fd, count, offset) => {
      const out = new Uint8Array(count);
      const read = buffered.read(descriptor(fd), out, 0, count, Number(offset));
      return read === count ? out : out.subarray(0, read);
    },
    pwrite: (fd, bytes, offset) => buffered.write(descriptor(fd), bytes, 0, bytes.byteLength, Number(offset)),
    ftruncate: (fd, length) => { buffered.ftruncate(descriptor(fd), Number(length)); },
    fsync: fd => { buffered.fsync(descriptor(fd)); },
    stat: path => toSqliteStat(buffered.stat(relativePath(path))),
    lstat: path => toSqliteStat(buffered.lstat(relativePath(path))),
    fstat: fd => toSqliteStat(buffered.fstat(descriptor(fd))),
    unlink: path => { buffered.unlink(relativePath(path)); },
    rmdir: path => { buffered.rmdir(relativePath(path)); },
    mkdir: (path, mode) => { buffered.mkdir(relativePath(path), { mode }); },
    chmod: (path, mode) => { buffered.chmod(relativePath(path), mode); },
    fchmod: (fd, mode) => { buffered.fchmod(descriptor(fd), mode); },
    readlink: path => buffered.readlink(relativePath(path)),
    utimes: (path, atimeMs, mtimeMs) => {
      const now = Date.now();
      const accessed = new Date(typeof atimeMs === "number" ? atimeMs : now);
      const modified = new Date(typeof mtimeMs === "number" ? mtimeMs : now);
      buffered.utimes(relativePath(path), accessed, modified);
    },
  };
}

interface OpenStream {
  readonly hostFd: number;
  readonly path: string;
  flags: number;
  position: bigint;
}

function errorToWasiErrno(error: unknown): number {
  if (error instanceof LinuxError) return wasiErrno(error.errno);
  if (typeof error === "object" && error !== null) {
    const rawErrno: unknown = Reflect.get(error, "errno");
    if (typeof rawErrno === "number" && Number.isInteger(rawErrno) && rawErrno > 0) {
      return wasiErrno(rawErrno);
    }
    const code: unknown = Reflect.get(error, "code");
    if (typeof code === "string") {
      switch (code) {
        case "ENOENT": return WASI.noent;
        case "EACCES": return WASI.acces;
        case "EPERM": return WASI.perm;
        case "EEXIST": return WASI.exist;
        case "EISDIR": return WASI.isdir;
        case "ENOTDIR": return WASI.notdir;
        case "EBADF": return WASI.badf;
        case "EINVAL": return WASI.inval;
        case "ENOSPC": return WASI.nospc;
        case "EROFS": return WASI.rofs;
        case "ENOTEMPTY": return WASI.notempty;
        case "ELOOP": return WASI.loop;
        case "ENAMETOOLONG": return WASI.nametoolong;
        default: break;
      }
    }
  }
  return WASI.io;
}

function normalizePosixPath(base: string, raw: string): string {
  const joined = raw.startsWith("/") ? raw : `${base.endsWith("/") ? base.slice(0, -1) : base}/${raw}`;
  const parts: string[] = [];
  for (const segment of joined.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") parts.pop();
    else parts.push(segment);
  }
  return `/${parts.join("/")}`;
}

function daysSinceYearStart(date: Date): number {
  const start = new Date(date.getFullYear(), 0, 1);
  return Math.floor((date.getTime() - start.getTime()) / 86_400_000);
}

/** Builds the 37 Emscripten/WASI imports required by `@sqlite.org/sqlite-wasm`'s `sqlite3.wasm`. */
export function createSqliteImports(host: SqliteFileHost): {
  readonly memory: WebAssembly.Memory;
  readonly imports: WebAssembly.Imports;
  closeAll(): void;
} {
  const memory = new WebAssembly.Memory({ initial: INITIAL_MEMORY_PAGES, maximum: MAX_MEMORY_PAGES });
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const streams = new Map<number, OpenStream>();
  let nextFd = 3;

  const u8 = (): Uint8Array => new Uint8Array(memory.buffer);
  const view = (): DataView => new DataView(memory.buffer);

  const readCString = (ptr: number): string => {
    const bytes = u8();
    let end = ptr;
    while (end < bytes.length && bytes[end] !== 0) end++;
    return decoder.decode(bytes.subarray(ptr, end));
  };

  const writeCString = (str: string, outPtr: number, maxBytes: number): number => {
    if (maxBytes <= 0) return 0;
    const encoded = encoder.encode(str);
    const written = Math.min(encoded.length, maxBytes - 1);
    const bytes = u8();
    bytes.set(encoded.subarray(0, written), outPtr);
    bytes[outPtr + written] = 0;
    return written;
  };

  const resolveAt = (dirfd: number, rawPath: string, allowEmpty = false): string => {
    if (rawPath === "" && !allowEmpty) throw new LinuxError(2);
    if (rawPath.startsWith("/")) return normalizePosixPath("/", rawPath);
    if (dirfd === AT_FDCWD) return normalizePosixPath(host.getcwd(), rawPath);
    const dir = streams.get(dirfd);
    if (dir === undefined) throw new LinuxError(9);
    if (rawPath === "") return dir.path;
    return normalizePosixPath(dir.path, rawPath);
  };

  const writeStat = (buf: number, stat: SqliteStat): number => {
    const dv = view();
    dv.setUint32(buf + 0, stat.dev >>> 0, true);
    dv.setUint32(buf + 4, stat.mode >>> 0, true);
    dv.setUint32(buf + 8, stat.nlink >>> 0, true);
    dv.setUint32(buf + 12, stat.uid >>> 0, true);
    dv.setUint32(buf + 16, stat.gid >>> 0, true);
    dv.setUint32(buf + 20, stat.rdev >>> 0, true);
    dv.setBigInt64(buf + 24, stat.size, true);
    dv.setInt32(buf + 32, 4096, true);
    dv.setInt32(buf + 36, stat.blocks | 0, true);
    const setTime = (secOffset: number, nsOffset: number, ms: number): void => {
      const sec = Math.floor(ms / 1000);
      const ns = Math.floor((ms - sec * 1000) * 1_000_000);
      dv.setBigInt64(buf + secOffset, BigInt(sec), true);
      dv.setUint32(buf + nsOffset, ns >>> 0, true);
    };
    setTime(40, 48, stat.atimeMs);
    setTime(56, 64, stat.mtimeMs);
    setTime(72, 80, stat.ctimeMs);
    dv.setBigInt64(buf + 88, stat.ino, true);
    return 0;
  };

  const allocFd = (stream: OpenStream, minFd = 3): number => {
    let fd = Math.max(minFd, nextFd);
    if (minFd < nextFd) fd = minFd;
    while (streams.has(fd)) fd++;
    if (fd >= nextFd) nextFd = fd + 1;
    streams.set(fd, stream);
    return fd;
  };

  const env: WebAssembly.ModuleImports = {
    memory,
    emscripten_date_now: (): number => host.nowMs?.() ?? Date.now(),
    emscripten_get_now: (): number => performance.now(),
    emscripten_get_heap_max: (): number => MAX_HEAP_BYTES,
    emscripten_resize_heap: (requestedSize: number): number => {
      const requested = requestedSize >>> 0;
      if (requested > MAX_HEAP_BYTES) return 0;
      const current = memory.buffer.byteLength;
      if (requested <= current) return 1;
      const target = Math.min(MAX_HEAP_BYTES, Math.ceil(Math.max(requested, current * 1.25) / 65_536) * 65_536);
      const deltaPages = Math.ceil((target - current) / 65_536);
      try {
        memory.grow(deltaPages);
        return 1;
      } catch {
        const minPages = Math.ceil((requested - current) / 65_536);
        try { memory.grow(minPages); return 1; } catch { return 0; }
      }
    },
    _tzset_js: (timezonePtr: number, daylightPtr: number, stdNamePtr: number, dstNamePtr: number): void => {
      const year = new Date().getFullYear();
      const winter = new Date(year, 0, 1).getTimezoneOffset();
      const summer = new Date(year, 6, 1).getTimezoneOffset();
      const stdOffset = Math.max(winter, summer);
      const dv = view();
      dv.setInt32(timezonePtr, stdOffset * 60, true);
      dv.setInt32(daylightPtr, winter !== summer ? 1 : 0, true);
      writeCString("UTC", stdNamePtr, 17);
      writeCString("UTC", dstNamePtr, 17);
    },
    _localtime_js: (time: bigint, tmPtr: number): number => {
      const date = new Date(Number(time) * 1000);
      if (Number.isNaN(date.getTime())) return 1;
      const dv = view();
      dv.setInt32(tmPtr + 0, date.getSeconds(), true);
      dv.setInt32(tmPtr + 4, date.getMinutes(), true);
      dv.setInt32(tmPtr + 8, date.getHours(), true);
      dv.setInt32(tmPtr + 12, date.getDate(), true);
      dv.setInt32(tmPtr + 16, date.getMonth(), true);
      dv.setInt32(tmPtr + 20, date.getFullYear() - 1900, true);
      dv.setInt32(tmPtr + 24, date.getDay(), true);
      dv.setInt32(tmPtr + 28, daysSinceYearStart(date), true);
      dv.setInt32(tmPtr + 32, 0, true);
      dv.setInt32(tmPtr + 36, -(date.getTimezoneOffset() * 60), true);
      return 0;
    },
    _mmap_js: (): number => -WASI.nosys,
    _munmap_js: (): number => 0,
    __syscall_geteuid32: (): number => 1000,
    __syscall_fchown32: (): number => 0,
    __syscall_ioctl: (): number => -WASI.notty,
    __syscall_getcwd: (buf: number, size: number): number => {
      if (size <= 0) return -WASI.inval;
      try {
        const cwd = host.getcwd();
        const needed = encoder.encode(cwd).length + 1;
        if (size < needed) return -WASI.range;
        writeCString(cwd, buf, size);
        return needed;
      } catch (error) {
        return -errorToWasiErrno(error);
      }
    },
    __syscall_openat: (dirfd: number, pathPtr: number, flags: number, varargs: number): number => {
      try {
        const path = resolveAt(dirfd, readCString(pathPtr));
        const mode = varargs !== 0 ? (view().getUint32(varargs, true) & 0o7777) : 0o666;
        const hostFd = host.open(path, flags, mode);
        const position = (flags & 0o2000) !== 0 ? host.fstat(hostFd).size : 0n;
        return allocFd({ hostFd, path, flags, position });
      } catch (error) {
        return -errorToWasiErrno(error);
      }
    },
    __syscall_fcntl64: (fd: number, cmd: number, varargs: number): number => {
      const stream = streams.get(fd);
      if (stream === undefined) return -WASI.badf;
      switch (cmd) {
        case 1: case 2: return 0; // F_GETFD / F_SETFD
        case 3: return stream.flags; // F_GETFL
        case 4: { // F_SETFL
          const arg = varargs !== 0 ? view().getInt32(varargs, true) : 0;
          const mask = 0o4000 | 0o2000;
          stream.flags = (stream.flags & ~mask) | (arg & mask);
          return 0;
        }
        case 12: { // F_GETLK -> unlocked (F_UNLCK = 2)
          if (varargs !== 0) {
            const flockPtr = view().getUint32(varargs, true);
            view().setInt16(flockPtr, 2, true);
          }
          return 0;
        }
        case 13: case 14: return 0; // F_SETLK / F_SETLKW
        default: return -WASI.inval;
      }
    },
    __syscall_stat64: (pathPtr: number, buf: number): number => {
      try { return writeStat(buf, host.stat(resolveAt(AT_FDCWD, readCString(pathPtr)))); }
      catch (error) { return -errorToWasiErrno(error); }
    },
    __syscall_lstat64: (pathPtr: number, buf: number): number => {
      try { return writeStat(buf, host.lstat(resolveAt(AT_FDCWD, readCString(pathPtr)))); }
      catch (error) { return -errorToWasiErrno(error); }
    },
    __syscall_fstat64: (fd: number, buf: number): number => {
      const stream = streams.get(fd);
      if (stream === undefined) return -WASI.badf;
      try { return writeStat(buf, host.fstat(stream.hostFd)); }
      catch (error) { return -errorToWasiErrno(error); }
    },
    __syscall_newfstatat: (dirfd: number, pathPtr: number, buf: number, flags: number): number => {
      try {
        const nofollow = (flags & AT_SYMLINK_NOFOLLOW) !== 0;
        const allowEmpty = (flags & AT_EMPTY_PATH) !== 0;
        const rawPath = readCString(pathPtr);
        if (allowEmpty && rawPath === "" && dirfd !== AT_FDCWD) {
          const stream = streams.get(dirfd);
          if (stream === undefined) return -WASI.badf;
          return writeStat(buf, host.fstat(stream.hostFd));
        }
        const path = resolveAt(dirfd, rawPath, allowEmpty);
        return writeStat(buf, nofollow ? host.lstat(path) : host.stat(path));
      } catch (error) {
        return -errorToWasiErrno(error);
      }
    },
    __syscall_faccessat: (dirfd: number, pathPtr: number, amode: number): number => {
      if ((amode & ~7) !== 0) return -WASI.inval;
      try {
        const path = resolveAt(dirfd, readCString(pathPtr));
        const st = host.stat(path);
        if (amode === 0) return 0;
        // Check owner permission bits (matching single-user guest uid 1000 / root).
        if ((amode & 4) !== 0 && (st.mode & 0o444) === 0) return -WASI.acces;
        if ((amode & 2) !== 0 && (st.mode & 0o222) === 0) return -WASI.acces;
        if ((amode & 1) !== 0 && (st.mode & 0o111) === 0) return -WASI.acces;
        return 0;
      } catch (error) {
        return -errorToWasiErrno(error);
      }
    },
    __syscall_readlinkat: (dirfd: number, pathPtr: number, buf: number, bufsize: number): number => {
      if (bufsize <= 0) return -WASI.inval;
      try {
        const target = host.readlink(resolveAt(dirfd, readCString(pathPtr)));
        const encoded = encoder.encode(target);
        const len = Math.min(bufsize, encoded.length);
        u8().set(encoded.subarray(0, len), buf);
        return len;
      } catch (error) {
        return -errorToWasiErrno(error);
      }
    },
    __syscall_unlinkat: (dirfd: number, pathPtr: number, flags: number): number => {
      try {
        const path = resolveAt(dirfd, readCString(pathPtr));
        if (flags === 0) host.unlink(path);
        else if (flags === AT_REMOVEDIR) host.rmdir(path);
        else return -WASI.inval;
        return 0;
      } catch (error) {
        return -errorToWasiErrno(error);
      }
    },
    __syscall_rmdir: (pathPtr: number): number => {
      try { host.rmdir(resolveAt(AT_FDCWD, readCString(pathPtr))); return 0; }
      catch (error) { return -errorToWasiErrno(error); }
    },
    __syscall_mkdirat: (dirfd: number, pathPtr: number, mode: number): number => {
      try { host.mkdir(resolveAt(dirfd, readCString(pathPtr)), mode & 0o7777); return 0; }
      catch (error) { return -errorToWasiErrno(error); }
    },
    __syscall_chmod: (pathPtr: number, mode: number): number => {
      try { host.chmod(resolveAt(AT_FDCWD, readCString(pathPtr)), mode & 0o7777); return 0; }
      catch (error) { return -errorToWasiErrno(error); }
    },
    __syscall_fchmod: (fd: number, mode: number): number => {
      const stream = streams.get(fd);
      if (stream === undefined) return -WASI.badf;
      try { host.fchmod(stream.hostFd, mode & 0o7777); return 0; }
      catch (error) { return -errorToWasiErrno(error); }
    },
    __syscall_ftruncate64: (fd: number, length: bigint): number => {
      const stream = streams.get(fd);
      if (stream === undefined) return -WASI.badf;
      if (length < 0n) return -WASI.inval;
      try { host.ftruncate(stream.hostFd, length); return 0; }
      catch (error) { return -errorToWasiErrno(error); }
    },
    __syscall_utimensat: (dirfd: number, pathPtr: number, timesPtr: number, flags: number): number => {
      try {
        const path = resolveAt(dirfd, readCString(pathPtr), true);
        const follow = (flags & AT_SYMLINK_NOFOLLOW) === 0;
        if (timesPtr === 0) {
          host.utimes(path, "now", "now", follow);
          return 0;
        }
        const dv = view();
        const readTime = (offset: number): number | "now" | "omit" => {
          const nsec = dv.getUint32(timesPtr + offset + 8, true);
          if (nsec === UTIME_NOW) return "now";
          if (BigInt(nsec) === UTIME_OMIT) return "omit";
          const sec = Number(dv.getBigInt64(timesPtr + offset, true));
          return sec * 1000 + Math.floor(nsec / 1_000_000);
        };
        host.utimes(path, readTime(0), readTime(16), follow);
        return 0;
      } catch (error) {
        return -errorToWasiErrno(error);
      }
    },
  };

  const wasi: WebAssembly.ModuleImports = {
    fd_close: (fd: number): number => {
      const stream = streams.get(fd);
      if (stream === undefined) return WASI.badf;
      streams.delete(fd);
      try { host.close(stream.hostFd); return 0; }
      catch (error) { return errorToWasiErrno(error); }
    },
    fd_sync: (fd: number): number => {
      const stream = streams.get(fd);
      if (stream === undefined) return WASI.badf;
      try { host.fsync(stream.hostFd); return 0; }
      catch (error) { return errorToWasiErrno(error); }
    },
    fd_fdstat_get: (fd: number, pbuf: number): number => {
      const stream = streams.get(fd);
      if (stream === undefined) return WASI.badf;
      try {
        const st = host.fstat(stream.hostFd);
        const typeBits = st.mode & 0o170000;
        const filetype = typeBits === 0o040000 ? 3 : typeBits === 0o120000 ? 7 : 4;
        const dv = view();
        dv.setUint8(pbuf, filetype);
        dv.setUint16(pbuf + 2, 0, true);
        dv.setBigUint64(pbuf + 8, 0n, true);
        dv.setBigUint64(pbuf + 16, 0n, true);
        return 0;
      } catch (error) {
        return errorToWasiErrno(error);
      }
    },
    fd_seek: (fd: number, offset: bigint, whence: number, newOffsetPtr: number): number => {
      const stream = streams.get(fd);
      if (stream === undefined) return WASI.badf;
      try {
        let base: bigint;
        if (whence === 0) base = 0n;
        else if (whence === 1) base = stream.position;
        else if (whence === 2) base = host.fstat(stream.hostFd).size;
        else return WASI.inval;
        const next = base + offset;
        if (next < 0n) return WASI.inval;
        stream.position = next;
        view().setBigInt64(newOffsetPtr, next, true);
        return 0;
      } catch (error) {
        return errorToWasiErrno(error);
      }
    },
    fd_read: (fd: number, iov: number, iovcnt: number, pnum: number): number => {
      const stream = streams.get(fd);
      if (stream === undefined) return WASI.badf;
      try {
        const dv = view();
        const bytes = u8();
        let total = 0;
        for (let i = 0; i < iovcnt; i++) {
          const ptr = dv.getUint32(iov + i * 8, true);
          const len = dv.getUint32(iov + i * 8 + 4, true);
          if (len === 0) continue;
          const chunk = host.pread(stream.hostFd, len, stream.position);
          if (chunk.byteLength !== 0) {
            bytes.set(chunk, ptr);
            stream.position += BigInt(chunk.byteLength);
            total += chunk.byteLength;
          }
          if (chunk.byteLength < len) break;
        }
        dv.setUint32(pnum, total >>> 0, true);
        return 0;
      } catch (error) {
        return errorToWasiErrno(error);
      }
    },
    fd_write: (fd: number, iov: number, iovcnt: number, pnum: number): number => {
      if (fd === 1 || fd === 2) {
        const dv = view();
        let total = 0;
        for (let i = 0; i < iovcnt; i++) total += dv.getUint32(iov + i * 8 + 4, true);
        dv.setUint32(pnum, total >>> 0, true);
        return 0;
      }
      const stream = streams.get(fd);
      if (stream === undefined) return WASI.badf;
      try {
        const dv = view();
        const bytes = u8();
        let total = 0;
        for (let i = 0; i < iovcnt; i++) {
          const ptr = dv.getUint32(iov + i * 8, true);
          const len = dv.getUint32(iov + i * 8 + 4, true);
          if (len === 0) continue;
          const slice = bytes.slice(ptr, ptr + len);
          const written = host.pwrite(stream.hostFd, slice, stream.position);
          stream.position += BigInt(written);
          total += written;
          if (written < len) break;
        }
        dv.setUint32(pnum, total >>> 0, true);
        return 0;
      } catch (error) {
        return errorToWasiErrno(error);
      }
    },
    environ_sizes_get: (countPtr: number, bufSizePtr: number): number => {
      const dv = view();
      dv.setUint32(countPtr, 0, true);
      dv.setUint32(bufSizePtr, 0, true);
      return 0;
    },
    environ_get: (): number => 0,
    clock_time_get: (clkId: number, _precision: bigint, ptime: number): number => {
      if (clkId !== 0 && clkId !== 1 && clkId !== 2 && clkId !== 3) return WASI.inval;
      const ms = clkId === 0 ? (host.nowMs?.() ?? Date.now()) : performance.now();
      view().setBigUint64(ptime, BigInt(Math.max(0, Math.round(ms * 1_000_000))), true);
      return 0;
    },
  };

  return {
    memory,
    imports: { env, wasi_snapshot_preview1: wasi },
    closeAll() {
      for (const stream of streams.values()) {
        try { host.close(stream.hostFd); } catch { /* Best-effort teardown. */ }
      }
      streams.clear();
    },
  };
}
