import type { FileDescriptor, LinuxFileStat } from "../../js-process-types.js";
import type { BufferedPosixFs } from "./buffered-fs.js";
import { emscriptenErrno, linuxErrno } from "./errno.js";

/** Emscripten `FS` stat record (`@electric-sql/pglite/basefs` `FsStats` compatible). */
export interface EmscriptenFsStats {
  readonly dev: number;
  readonly ino: number;
  readonly mode: number;
  readonly nlink: number;
  readonly uid: number;
  readonly gid: number;
  readonly rdev: number;
  readonly size: number;
  readonly blksize: number;
  readonly blocks: number;
  readonly atime: number;
  readonly mtime: number;
  readonly ctime: number;
}

export interface EmscriptenFsErrnoAdapter {
  readonly of: (error: unknown) => number | undefined;
  readonly toEmscripten: (errno: number) => number;
}

export interface EmscriptenFsOptions {
  readonly errno?: EmscriptenFsErrnoAdapter;
}

/** Reusable Emscripten `BaseFilesystem`-compatible adapter backed by `BufferedPosixFs`. */
export interface EmscriptenPosixAdapter {
  readonly buffered: BufferedPosixFs;
  chmod(path: string, mode: number): void;
  utimes(path: string, atime: number, mtime: number): void;
  truncate(path: string, length: number): void;
  open(path: string, mode?: string, permissions?: number): number;
  close(fd: number): void;
  lstat(path: string): EmscriptenFsStats;
  fstat(fd: number): EmscriptenFsStats;
  mkdir(path: string, options?: { readonly recursive?: boolean; readonly mode?: number }): void;
  readdir(path: string): string[];
  rename(oldPath: string, newPath: string): void;
  unlink(path: string): void;
  rmdir(path: string): void;
  read(fd: number, buffer: Uint8Array, offset: number, length: number, position: number): number;
  write(fd: number, buffer: Uint8Array | ArrayBuffer, offset: number, length: number, position: number): number;
  writeFile(path: string, data: string | Uint8Array, options?: { readonly encoding?: string; readonly mode?: number; readonly flag?: string }): void;
  flushSync(): void;
  closeAll(): void;
}

const O_WRONLY = 0o1, O_RDWR = 0o2, O_CREAT = 0o100, O_EXCL = 0o200, O_TRUNC = 0o1000, O_APPEND = 0o2000;
const EBADF = 9;

const OPEN_FLAGS: ReadonlyMap<string, number> = new Map([
  ["r", 0],
  ["r+", O_RDWR],
  ["w", O_WRONLY | O_CREAT | O_TRUNC],
  ["w+", O_RDWR | O_CREAT | O_TRUNC],
  ["wx", O_WRONLY | O_CREAT | O_TRUNC | O_EXCL],
  ["wx+", O_RDWR | O_CREAT | O_TRUNC | O_EXCL],
  ["a", O_WRONLY | O_CREAT | O_APPEND],
  ["a+", O_RDWR | O_CREAT | O_APPEND],
  ["ax", O_WRONLY | O_CREAT | O_APPEND | O_EXCL],
  ["ax+", O_RDWR | O_CREAT | O_APPEND | O_EXCL],
]);

export function toEmscriptenStats(value: LinuxFileStat): EmscriptenFsStats {
  const size = Number(value.size);
  return {
    dev: Number(value.device),
    ino: Number(value.inode),
    mode: value.mode,
    nlink: Number(value.links),
    uid: value.uid,
    gid: value.gid,
    rdev: 0,
    size,
    blksize: 4096,
    blocks: Math.ceil(size / 512),
    atime: Number(value.accessedNs / 1_000_000n),
    mtime: Number(value.modifiedNs / 1_000_000n),
    ctime: Number(value.changedNs / 1_000_000n),
  };
}

/**
 * Adapts a `BufferedPosixFs` to Emscripten's synchronous filesystem interface: translates Node-style
 * open flag strings, converts `LinuxFileStat` to millisecond `EmscriptenFsStats`, and maps Linux
 * `errno` failures to `{ code: emscriptenErrno }` errors.
 */
export function emscriptenFs(buffered: BufferedPosixFs, options: EmscriptenFsOptions = {}): EmscriptenPosixAdapter {
  const errnoAdapter: EmscriptenFsErrnoAdapter = options.errno ?? { of: linuxErrno, toEmscripten: emscriptenErrno };
  const openFds = new Map<number, FileDescriptor>();
  const encoder = new TextEncoder();

  const failure = (message: string, code: number): Error =>
    Object.assign(new Error(message), { code: errnoAdapter.toEmscripten(code) });

  const call = <T>(operation: () => T): T => {
    try {
      return operation();
    } catch (error: unknown) {
      const code = errnoAdapter.of(error);
      if (code === undefined) throw error;
      throw failure(error instanceof Error ? error.message : "Linux filesystem failure", code);
    }
  };

  const resolveFd = (fd: number): FileDescriptor => {
    const known = openFds.get(fd);
    if (known === undefined) throw failure("Bad file descriptor", EBADF);
    return known;
  };

  return {
    buffered,
    chmod: (path, mode) => { call(() => { buffered.chmod(path, mode); }); },
    utimes: (path, atime, mtime) => {
      call(() => {
        const accessed = new Date(atime), modified = new Date(mtime);
        if (Number.isNaN(accessed.getTime()) || Number.isNaN(modified.getTime())) {
          throw new Error("Invalid file timestamp");
        }
        buffered.utimes(path, accessed, modified);
      });
    },
    truncate: (path, length) => {
      call(() => {
        if (!Number.isSafeInteger(length) || length < 0) throw new Error("Invalid file length");
        buffered.truncate(path, length);
      });
    },
    open: (path, mode = "r+", permissions = 0o600) => call(() => {
      const flags = OPEN_FLAGS.get(mode);
      if (flags === undefined) throw new Error(`Unsupported file flags: ${mode}`);
      const fd = buffered.open(path, flags, permissions);
      openFds.set(fd, fd);
      return fd;
    }),
    close: fd => {
      call(() => {
        const known = resolveFd(fd);
        buffered.close(known);
        openFds.delete(fd);
      });
    },
    lstat: path => call(() => toEmscriptenStats(buffered.lstat(path))),
    fstat: fd => call(() => toEmscriptenStats(buffered.fstat(resolveFd(fd)))),
    mkdir: (path, mkdirOptions) => { call(() => { buffered.mkdir(path, mkdirOptions); }); },
    readdir: path => call(() => buffered.readdir(path)),
    rename: (oldPath, newPath) => { call(() => { buffered.rename(oldPath, newPath); }); },
    unlink: path => { call(() => { buffered.unlink(path); }); },
    rmdir: path => { call(() => { buffered.rmdir(path); }); },
    read: (fd, buffer, offset, length, position) => call(() => buffered.read(resolveFd(fd), buffer, offset, length, position)),
    write: (fd, buffer, offset, length, position) => call(() => buffered.write(resolveFd(fd), buffer, offset, length, position)),
    writeFile: (path, data, writeOptions) => {
      call(() => {
        const flags = OPEN_FLAGS.get(writeOptions?.flag ?? "w");
        if (flags === undefined) throw new Error(`Unsupported file flags: ${String(writeOptions?.flag)}`);
        const bytes = typeof data === "string" ? encoder.encode(data) : data;
        buffered.writeFile(path, bytes, flags, writeOptions?.mode ?? 0o600);
      });
    },
    flushSync: () => { call(() => { buffered.flushSync(); }); },
    closeAll: () => {
      call(() => {
        buffered.closeAll();
        openFds.clear();
      });
    },
  };
}
