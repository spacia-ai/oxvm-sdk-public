import { Buffer } from "buffer";
import { BigIntStats, statsOf, type Stats } from "./node-stats.ts";
import { lateFailureError } from "../../js-process/late-failure.ts";
import { systemErrorMessage } from "./node-system-errors.ts";
import { VMError } from "../../errors.js";
import { ASSISTANCE_LIMITS, type AssistanceFileTime, type AssistanceOperation } from "../../protocol/assistance.js";
import type { AssistanceResult } from "../../protocol/assistance-reply.js";
import { fileURLToPath } from "./node-url.js";
import { invalidValue } from "./node-util-validators.ts";

/** Optional Userspace-only compound VFS step yielded when a caller supplies a `CompoundFilePort`.
 * System mode never supplies one and never receives these steps; `protocol/assistance.ts` stays unchanged. */
export type CompoundFileStep =
  | { readonly kind: "compound-read-file"; readonly path: string; readonly flags: number; readonly maxBytes: number }
  | { readonly kind: "compound-write-file"; readonly path: string; readonly flags: number; readonly mode: number; readonly flush: boolean; readonly bytes: Uint8Array }
  | { readonly kind: "compound-remove-tree"; readonly path: string; readonly recursive: boolean; readonly force: boolean; readonly maxNodes: number };

export type CompoundFileReply =
  | { readonly kind: "compound-read-complete"; readonly bytes: Uint8Array }
  | { readonly kind: "compound-read-fallback"; readonly fd: number }
  | { readonly kind: "compound-write-complete"; readonly written: number }
  | { readonly kind: "compound-remove-done"; readonly removed: number }
  | { readonly kind: "compound-remove-more"; readonly removed: number }
  | Extract<AssistanceResult, { kind: "error" }>;

export interface CompoundFilePort {
  callSync(step: CompoundFileStep): CompoundFileReply;
  call(step: CompoundFileStep): Promise<CompoundFileReply>;
}

export type FileStep = AssistanceOperation | CompoundFileStep;
export type FileStepReply = AssistanceResult | CompoundFileReply;

export function isCompoundFileStep(step: FileStep): step is CompoundFileStep {
  return step.kind === "compound-read-file" || step.kind === "compound-write-file" || step.kind === "compound-remove-tree";
}

const COMPOUND_MAX_IO_BYTES = 1024 * 1024;
const COMPOUND_MAX_REMOVE_NODES = 4096;

/** One Linux operation program is driven by either the synchronous mailbox or
 * asynchronous completion. Both forms retain identical validation and cleanup. */
export type FileOperation<Result> = Generator<FileStep, Result, FileStepReply>;
/** Linux x86-64 `open(2)` flag values, which are the ones Node's `fs.constants` holds in the guest. */
const O = Object.freeze({ O_RDONLY: 0, O_WRONLY: 1, O_RDWR: 2, O_CREAT: 0o100, O_EXCL: 0o200, O_NOCTTY: 0o400, O_TRUNC: 0o1000, O_APPEND: 0o2000, O_NONBLOCK: 0o4000,
  O_DSYNC: 0o10000, O_DIRECT: 0o40000, O_DIRECTORY: 0o200000, O_NOFOLLOW: 0o400000, O_NOATIME: 0o1000000, O_SYNC: 0o4010000 });
export const fileAccessConstants = Object.freeze({ F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1, COPYFILE_EXCL: 1, COPYFILE_FICLONE: 2, COPYFILE_FICLONE_FORCE: 4, ...O });
const flags = ["r", "r+", "w", "w+", "wx", "wx+", "a", "a+", "ax", "ax+"];
/** What each flag string asks of `open(2)`, in the order of `flags`: the file service opens exactly these ten. */
const flagBits = [O.O_RDONLY, O.O_RDWR, O.O_WRONLY | O.O_CREAT | O.O_TRUNC, O.O_RDWR | O.O_CREAT | O.O_TRUNC,
  O.O_WRONLY | O.O_CREAT | O.O_TRUNC | O.O_EXCL, O.O_RDWR | O.O_CREAT | O.O_TRUNC | O.O_EXCL, O.O_WRONLY | O.O_CREAT | O.O_APPEND, O.O_RDWR | O.O_CREAT | O.O_APPEND,
  O.O_WRONLY | O.O_CREAT | O.O_APPEND | O.O_EXCL, O.O_RDWR | O.O_CREAT | O.O_APPEND | O.O_EXCL];
/** Modes 0..9 are shared with the system broker. Only the in-worker Linux adapter
 * accepts the non-truncating copy destination (10) and atomic O_NOFOLLOW variants. */
export interface FileOpenModes { readonly copy: 10; readonly noFollow?: true }
export const nativeOpenFlags: readonly number[] = Object.freeze([
  ...flagBits, O.O_WRONLY | O.O_CREAT, ...flagBits.map(bits => bits | O.O_NOFOLLOW),
]);
/** Bits that change nothing here: no descriptor is inherited across exec, none becomes a controlling terminal, and offsets are 64-bit. */
const IGNORED_OPEN_BITS = 0o2000000 /* O_CLOEXEC */ | O.O_NOCTTY | 0o100000 /* O_LARGEFILE */;
const S_IFMT = 0o170000, S_IFDIR = 0o040000;

/** Numeric `open` flags as one of the ten operations, with whether the caller also required a directory. A combination no
 * flag string names is a limitation of the file service, so the program is remembered and next runs in Linux. */
function numericFlags(value: number, modes?: FileOpenModes): { readonly index: number; readonly directory: boolean } {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) throw Object.assign(new RangeError(`The value of "flags" is out of range. It must be an integer >= 0 && <= 4294967295. Received ${String(value)}`), { code: "ERR_OUT_OF_RANGE" });
  const meaningful = value & ~IGNORED_OPEN_BITS, directory = (meaningful & O.O_DIRECTORY) !== 0;
  // Opening a directory never blocks, so O_NONBLOCK asks nothing more once the target is known to be one.
  // Never replace O_NOFOLLOW with a separate path check. A stat would follow the last link.
  const table = modes?.noFollow === true && !directory && (meaningful & O.O_NOFOLLOW) !== 0 ? nativeOpenFlags : flagBits;
  const index = table.indexOf(meaningful & ~(directory ? O.O_DIRECTORY | O.O_NONBLOCK : 0));
  if (index === -1 || (directory && index !== 0)) throw lateFailureError("unavailable-builtin", `fs.open flags 0o${value.toString(8)} are not supported`, "node:fs open flags");
  return { index, directory };
}

export function createFileOperations(cwd: () => string, asynchronous = false, openModes?: FileOpenModes, compound = false) {
  function* perform(operation: AssistanceOperation): FileOperation<AssistanceResult> {
    if (("path" in operation && operation.path === "") || ("destination" in operation && operation.destination === "")) {
      const syscall = (operation.kind === "readdir" || operation.kind === "readdir-entries") ? "scandir" : operation.kind === "truncate" ? "open" : operation.kind;
      throw Object.assign(new Error(`ENOENT: ${syscall}`), { errno: -2, code: "ENOENT", syscall,
        ...("path" in operation ? { path: operation.path } : {}),
        ...("destination" in operation ? { dest: operation.destination } : {}) });
    }
    const result = yield operation;
    if (result.kind === "compound-read-complete" || result.kind === "compound-read-fallback"
      || result.kind === "compound-write-complete" || result.kind === "compound-remove-done" || result.kind === "compound-remove-more") {
      throw mismatch();
    }
    return nodeResult(result.kind === "error" && (operation.kind === "readdir" || operation.kind === "readdir-entries") ? { ...result, syscall: "scandir" } : result);
  }
  function* performCompound(step: CompoundFileStep): FileOperation<CompoundFileReply> {
    if (step.path === "") {
      if (step.kind === "compound-remove-tree" && step.force) return { kind: "compound-remove-done", removed: 0 };
      const syscall = step.kind === "compound-remove-tree" ? "lstat" : "open";
      throw Object.assign(new Error(`ENOENT: ${syscall}`), { errno: -2, code: "ENOENT", syscall, path: "" });
    }
    const result = yield step;
    if (result.kind === "error" || result.kind === "compound-read-complete" || result.kind === "compound-read-fallback"
      || result.kind === "compound-write-complete" || result.kind === "compound-remove-done" || result.kind === "compound-remove-more") {
      return result;
    }
    throw mismatch();
  }
  function* unit(operation: AssistanceOperation): FileOperation<void> {
    if ((yield* perform(operation)).kind !== "unit") throw mismatch();
  }
  function path(value: unknown): string {
    const decoded = value instanceof URL ? fileURLToPath(value) : value;
    if (typeof decoded !== "string" || decoded.includes("\0")) throw new TypeError("Only UTF-8 string and file URL paths are supported");
    // The authenticated helper owns cwd resolution. Preserve caller spelling
    // here so Linux failures retain Node's path/destination fields.
    return decoded;
  }
  function* open(value: unknown, flag: unknown = "r", mode: unknown = 0o666): FileOperation<number> {
    const selected = typeof flag === "number" ? numericFlags(flag, openModes) : { index: typeof flag === "string" ? flags.indexOf(flag) : -1, directory: false };
    if (selected.index === -1) throw new TypeError("Unsupported open flags");
    const target = path(value);
    if (selected.directory) {
      // O_DIRECTORY: the service has no such flag, so the target is examined first and only a directory is opened. Nothing
      // else is ever opened this way, which also keeps a FIFO from blocking the open.
      // shortcut: the check and the open are two operations; a path replaced in between is opened as whatever it became.
      const status = yield { kind: "stat", path: target };
      if (status.kind === "error") nodeResult({ ...status, syscall: "open" });
      if (status.kind !== "stat") throw mismatch();
      if ((status.stat.mode & S_IFMT) !== S_IFDIR) nodeResult({ kind: "error", errno: 20, code: "ENOTDIR", syscall: "open", path: target, destination: null });
    }
    const result = yield* perform({ kind: "open", path: target, flags: selected.index, mode: permissions(mode ?? 0o666) });
    if (result.kind !== "opened") throw mismatch();
    return result.fd;
  }
  function* close(fd: unknown): FileOperation<void> { yield* unit({ kind: "close", fd: descriptor(fd) }); }
  function* read(fd: unknown, buffer: unknown, offset: unknown, length: unknown, position: unknown = null): FileOperation<number> {
    const target = binary(buffer);
    const begin = number(offset, target.length);
    const count = Math.min(number(length, target.length - begin), ASSISTANCE_LIMITS.chunk);
    const result = yield* perform({ kind: "read", fd: descriptor(fd), length: count, offset: positionValue(position) });
    if (result.kind !== "data" || result.bytes.length > count) throw mismatch();
    target.set(result.bytes, begin);
    return result.bytes.length;
  }
  function* write(fd: unknown, buffer: unknown, offset?: unknown, length?: unknown, position: unknown = null): FileOperation<number> {
    const text = typeof buffer === "string";
    const source = text ? Buffer.from(buffer, bufferEncoding(length, "utf8") ?? "utf8") : binary(buffer);
    const begin = text ? 0 : number(offset ?? 0, source.length);
    const count = text ? source.length : number(length ?? source.length - begin, source.length - begin);
    // For text the third argument is the position. Node takes anything that is not a number there to mean the
    // current position; fs.writeSync(fd, text, "utf8"), as sonic-boom calls it, is such a call.
    let cursor = positionValue(text ? (typeof offset === "number" || typeof offset === "bigint" ? offset : null) : position), written = 0;
    do {
      const slice = source.subarray(begin + written, begin + Math.min(count, written + ASSISTANCE_LIMITS.chunk));
      const bytes: Uint8Array<ArrayBuffer> = !asynchronous && slice.buffer instanceof ArrayBuffer
        ? new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength)
        : new Uint8Array(slice);
      const result = yield* perform({ kind: "write", fd: descriptor(fd), bytes, offset: cursor });
      if (result.kind !== "written" || result.count > bytes.length) throw mismatch();
      written += result.count; if (cursor !== null) cursor += BigInt(result.count);
      if (result.count < bytes.length) break;
    } while (written < count);
    return written;
  }
  function* withFile<Result>(value: unknown, flag: string, body: (fd: number) => FileOperation<Result>, mode = 0o666): FileOperation<Result> {
    // Whole-file APIs accepting a descriptor retain caller-owned offset/lifetime.
    const owned = typeof value !== "number";
    const fd = owned ? yield* open(value, flag, mode) : descriptor(value);
    return owned ? yield* closeAfter(fd, body) : yield* body(fd);
  }
  function* closeAfter<Result>(fd: number, body: (fd: number) => FileOperation<Result>): FileOperation<Result> {
    let result: Result;
    try { result = yield* body(fd); }
    catch (error) {
      try { yield* close(fd); } catch { /* Preserve the original operation failure. */ }
      throw error;
    }
    yield* close(fd);
    return result;
  }
  function* readFdStream(fd: number, stop: (() => void) | undefined): FileOperation<Buffer> {
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const chunk = new Uint8Array(ASSISTANCE_LIMITS.chunk);
      const count = yield* read(fd, chunk, 0, chunk.length);
      if (count === 0) break;
      stop?.();
      chunks.push(chunk.subarray(0, count));
      total += count;
    }
    return Buffer.concat(chunks, total);
  }
  /** `abortable` is false for the synchronous calls, where Node does not look at `signal`. */
  function* readFile(value: unknown, options: unknown, abortable: boolean): FileOperation<Buffer | string> {
    const selected = contentOptions(options, "r"), stop = abortable ? abortCheck(options) : undefined;
    stop?.();
    if (compound && typeof value !== "number") {
      const target = path(value), flagIndex = flags.indexOf(selected.flag);
      if (flagIndex === -1) throw new TypeError("Unsupported open flags");
      const reply = yield* performCompound({ kind: "compound-read-file", path: target, flags: flagIndex, maxBytes: COMPOUND_MAX_IO_BYTES });
      if (reply.kind === "error") nodeResult(reply);
      if (reply.kind === "compound-read-complete") {
        stop?.();
        const bytes = reply.bytes.buffer instanceof ArrayBuffer
          ? Buffer.from(reply.bytes.buffer, reply.bytes.byteOffset, reply.bytes.byteLength)
          : Buffer.from(reply.bytes);
        return selected.encoding === null ? bytes : bytes.toString(selected.encoding);
      }
      if (reply.kind === "compound-read-fallback") {
        const bytes = yield* closeAfter(reply.fd, fd => readFdStream(fd, stop));
        return selected.encoding === null ? bytes : bytes.toString(selected.encoding);
      }
      throw mismatch();
    }
    const bytes = yield* withFile(value, selected.flag, fd => readFdStream(fd, stop));
    return selected.encoding === null ? bytes : bytes.toString(selected.encoding);
  }
  function* writeFile(value: unknown, data: unknown, options: unknown, flag: "w" | "a", abortable: boolean): FileOperation<void> {
    const selected = contentOptions(options, flag), stop = abortable ? abortCheck(options) : undefined;
    stop?.();
    const bytes = typeof data === "string" ? Buffer.from(data, selected.encoding ?? "utf8") : binary(data);
    if (compound && typeof value !== "number" && bytes.length <= COMPOUND_MAX_IO_BYTES) {
      const target = path(value), flagIndex = flags.indexOf(selected.flag);
      if (flagIndex === -1) throw new TypeError("Unsupported open flags");
      const reply = yield* performCompound({ kind: "compound-write-file", path: target, flags: flagIndex, mode: selected.mode, flush: selected.flush, bytes });
      if (reply.kind === "error") nodeResult(reply);
      if (reply.kind !== "compound-write-complete") throw mismatch();
      if (reply.written !== bytes.length) throw Object.assign(new Error("EIO: write made no progress"), { errno: -5, code: "EIO", syscall: "write" });
      return;
    }
    yield* withFile(value, selected.flag, function* (fd): FileOperation<void> {
      let offset = 0;
      while (offset < bytes.length) {
        stop?.();
        const count = yield* write(fd, bytes, offset, bytes.length - offset);
        if (count === 0) throw Object.assign(new Error("EIO: write made no progress"), { errno: -5, code: "EIO", syscall: "write" });
        offset += count;
      }
      if (selected.flush) yield* unit({ kind: "fsync", fd });
    }, selected.mode);
  }
  function* pathResult(kind: "readlink" | "realpath", value: unknown, options?: unknown): FileOperation<string | Buffer> {
    const encoding = pathEncoding(options);
    const result = yield* perform({ kind, path: kind === "realpath" && value === "" ? cwd() : path(value) });
    if (result.kind !== "path") throw mismatch();
    return encoding === "utf8" ? result.path : encoding === null ? Buffer.from(result.path) : Buffer.from(result.path).toString(encoding);
  }
  function* stat(operation: AssistanceOperation, options?: unknown): FileOperation<FileStats | BigIntStats | undefined> {
    let throwIfNoEntry = true, big = false;
    if (options !== undefined) {
      if (typeof options !== "object" || options === null || Object.keys(options).some(key => !["bigint", "throwIfNoEntry"].includes(key))) throw new TypeError("Unsupported filesystem options");
      const bigint: unknown = Reflect.get(options, "bigint");
      if (bigint !== undefined && typeof bigint !== "boolean") throw Object.assign(new TypeError('The "options.bigint" property must be of type boolean.'), { code: "ERR_INVALID_ARG_TYPE" });
      big = bigint === true;
      const requested: unknown = Reflect.get(options, "throwIfNoEntry");
      if (requested !== undefined && typeof requested !== "boolean") throw new TypeError("Invalid throwIfNoEntry option");
      throwIfNoEntry = asynchronous || requested !== false;
    }
    let result: AssistanceResult;
    try { result = yield* perform(operation); }
    catch (error) {
      if (!throwIfNoEntry && typeof error === "object" && error !== null && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return undefined;
      throw error;
    }
    if (result.kind !== "stat") throw mismatch();
    return big ? bigintFileStats(result.stat) : fileStats(result.stat);
  }
  function* copyFile(source: unknown, destination: unknown, flags: unknown = 0): FileOperation<void> {
    // shortcut: system assistance needs a negotiated nontruncating write-create mode before enabling copyFile.
    if (openModes === undefined) throw new VMError("FEATURE_NOT_AVAILABLE", "copyFile is not qualified by this file service");
    const from = path(source), to = path(destination), selected = number(flags, 7);
    if ((selected & 4) !== 0) throw new VMError("FEATURE_NOT_AVAILABLE", "Forced copyFile reflinks are not qualified");
    try { yield* withFile(from, "r", function* (input): FileOperation<void> {
      const source = yield* perform({ kind: "fstat", fd: input });
      if (source.kind !== "stat") throw mismatch();
      if ((source.stat.mode & 0o170000) === 0o040000) throw Object.assign(new Error("EISDIR: copyfile"), { code: "EISDIR", errno: -21, syscall: "copyfile", path: from, dest: to });
      const opened = yield* perform({ kind: "open", path: to, flags: (selected & 1) !== 0 ? 4 : openModes.copy, mode: source.stat.mode & 0o777 });
      if (opened.kind !== "opened") throw mismatch();
      const destination = { mutated: false };
      try {
        yield* closeAfter(opened.fd, function* (output): FileOperation<void> {
          const target = yield* perform({ kind: "fstat", fd: output });
          if (target.kind !== "stat") throw mismatch();
          if (source.stat.dev === target.stat.dev && source.stat.ino === target.stat.ino) return;
          yield* unit({ kind: "ftruncate", fd: output, length: 0n }); destination.mutated = true;
          let remaining = source.stat.size;
          while (remaining > 0n) {
            const count = Number(remaining < BigInt(ASSISTANCE_LIMITS.chunk) ? remaining : BigInt(ASSISTANCE_LIMITS.chunk));
            const read = yield* perform({ kind: "read", fd: input, length: count, offset: null });
            if (read.kind !== "data" || read.bytes.length > count) throw mismatch();
            if (read.bytes.length === 0) break;
            for (let offset = 0; offset < read.bytes.length;) {
              const bytes = read.bytes.subarray(offset), written = yield* perform({ kind: "write", fd: output, bytes, offset: null });
              if (written.kind !== "written" || written.count > bytes.length) throw mismatch();
              if (written.count === 0) throw Object.assign(new Error("EIO: copyfile made no progress"), { code: "EIO", errno: -5, syscall: "copyfile", path: from, dest: to });
              offset += written.count;
            }
            remaining -= BigInt(read.bytes.length);
          }
          yield* unit({ kind: "fchmod", fd: output, mode: source.stat.mode & 0o777 });
        });
      } catch (error) {
        if (destination.mutated) { try { yield* unit({ kind: "unlink", path: to }); } catch { /* Preserve the copy failure. */ } }
        throw error;
      }
    }); } catch (error) {
      if (error instanceof Error && "errno" in error && typeof error.errno === "number" && "code" in error && typeof error.code === "string") {
        Object.assign(error, { message: `${error.code}: copyfile '${from}' -> '${to}'`, syscall: "copyfile", path: from, dest: to });
      }
      throw error;
    }
  }
  function* rm(value: unknown, options: unknown = {}): FileOperation<void> {
    const requested = path(value);
    if (typeof options !== "object" || options === null || Array.isArray(options) || Object.keys(options).some(key => !["recursive", "force", "maxRetries", "retryDelay"].includes(key))) throw new TypeError("Unsupported rm options");
    const option = (key: string, fallback: unknown): unknown => { const value: unknown = Reflect.get(options, key); return value === undefined ? fallback : value; };
    const recursive = option("recursive", false), force = option("force", false);
    if (typeof recursive !== "boolean" || typeof force !== "boolean") throw new TypeError("rm recursive and force must be booleans");
    const retries = number(option("maxRetries", 0), 0xffff_ffff);
    number(option("retryDelay", 100), 0xffff_ffff);
    // Node tries a recursive removal again when Linux reports one of these, at most maxRetries times. It waits
    // retryDelay between tries; this one does not wait: its operations already run one after another in Linux.
    for (let attempt = 0; ; attempt += 1) {
      try { yield* removeTree(requested, recursive, force); return; } catch (error) {
        const code: unknown = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
        if (!recursive || attempt >= retries || typeof code !== "string" || !RM_RETRIED.has(code)) throw error;
      }
    }
  }
  /** `follow`: sync and callback forms. `typed-promise`: with file types, a link to a directory is listed, not entered. */
  function* listDirectory(value: unknown, options: unknown, links: "follow" | "typed-promise"): FileOperation<string[] | Dirent[]> {
    const directory = path(value);
    const { typed, recursive } = directoryOptions(options);
    if (recursive) {
      // As Node's: a directory's own entries, then the entries of each directory in the order it was found.
      // A link to a directory is followed, as Node does, except by the promise form with file types.
      const names: string[] = [], entries: Dirent[] = [];
      const queue = [{ path: directory, relative: "" }];
      for (let index = 0; index < queue.length; index += 1) {
        const current = queue[index]; if (current === undefined) throw mismatch();
        const listed = yield* perform({ kind: "readdir-entries", path: current.path });
        if (listed.kind !== "entries") throw mismatch();
        for (const entry of [...listed.entries].sort((a, b) => compareNames(a.name, b.name))) {
          if (entry.name === "" || entry.name === "." || entry.name === ".." || entry.name.includes("/") || entry.name.includes("\0")) throw mismatch();
          const child = { path: `${current.path.replace(/\/$/u, "")}/${entry.name}`, relative: current.relative === "" ? entry.name : `${current.relative}/${entry.name}` };
          const type = entry.mode >>> 12;
          names.push(child.relative); entries.push(new Dirent(entry.name, type, current.path));
          let descend = type === 4;
          if (type === 10 && (links === "follow" || !typed)) {
            try { const target = yield* perform({ kind: "stat", path: child.path }); descend = target.kind === "stat" && (target.stat.mode & 0o170000) === 0o040000; } catch { descend = false; }
          }
          if (descend) queue.push(child);
        }
      }
      return typed ? entries : names;
    }
    const result = yield* perform({ kind: typed ? "readdir-entries" : "readdir", path: directory });
    if (typed) {
      if (result.kind !== "entries") throw mismatch();
      return [...result.entries].sort((a, b) => compareNames(a.name, b.name)).map(entry => new Dirent(entry.name, entry.mode >>> 12, directory));
    }
    if (result.kind !== "names") throw mismatch();
    return [...result.names].sort(compareNames);
  }
  function* removeTree(requested: string, recursive: boolean, force: boolean): FileOperation<void> {
    if (compound) {
      for (;;) {
        const reply = yield* performCompound({ kind: "compound-remove-tree", path: requested, recursive, force, maxNodes: COMPOUND_MAX_REMOVE_NODES });
        if (reply.kind === "compound-remove-done") return;
        if (reply.kind === "compound-remove-more") continue;
        if (reply.kind === "error") {
          if (!recursive && reply.syscall === "rm" && reply.errno === 21) {
            const failing = reply.path ?? requested;
            throw Object.assign(new Error(`Path is a directory: rm returned EISDIR (is a directory) ${failing}`), {
              name: "SystemError", code: "ERR_FS_EISDIR", errno: 21, syscall: "rm", path: failing,
              info: { code: "EISDIR", message: "is a directory", path: failing, syscall: "rm", errno: 21 },
            });
          }
          nodeResult(reply);
        }
        throw mismatch();
      }
    }
    const pending = [{ path: requested, directory: false }];
    while (pending.length !== 0) {
      const current = pending.pop(); if (current === undefined) throw mismatch();
      try {
        if (current.directory) { yield* unit({ kind: "rmdir", path: current.path }); continue; }
        const info = yield* perform({ kind: "lstat", path: current.path });
        if (info.kind !== "stat") throw mismatch();
        if ((info.stat.mode & 0o170000) !== 0o040000) { yield* unit({ kind: "unlink", path: current.path }); continue; }
        if (!recursive) throw Object.assign(new Error(`Path is a directory: rm returned EISDIR (is a directory) ${current.path}`), { name: "SystemError", code: "ERR_FS_EISDIR", errno: 21, syscall: "rm", path: current.path, info: { code: "EISDIR", message: "is a directory", path: current.path, syscall: "rm", errno: 21 } });
        const entries = yield* perform({ kind: "readdir", path: current.path });
        if (entries.kind !== "names") throw mismatch();
        pending.push({ ...current, directory: true });
        for (const name of entries.names) {
          if (name === "" || name === "." || name === ".." || name.includes("/") || name.includes("\0")) throw mismatch();
          pending.push({ path: `${current.path.replace(/\/$/u, "")}/${name}`, directory: false });
        }
      } catch (error) {
        if (!force || typeof error !== "object" || error === null || !("code" in error) || error.code !== "ENOENT") throw error;
      }
    }
  }
  function* mkdir(value: unknown, options?: unknown): FileOperation<{ recursive: boolean; path: string | undefined }> {
    const requested = path(value);
    const { recursive, mode } = mkdirOptions(options);
    if (!recursive || requested === "") {
      yield* unit({ kind: "mkdir", path: requested, mode });
      return { recursive, path: undefined };
    }
    const pending = [requested];
    let first: string | undefined;
    while (pending.length !== 0) {
      const current = pending.pop();
      if (current === undefined) throw mismatch();
      if (current === "") nodeResult({ kind: "error", code: "ENOENT", errno: 2, syscall: "mkdir", path: asynchronous ? current : requested, destination: null });
      const result = yield { kind: "mkdir", path: current, mode };
      if (result.kind === "unit") { first ??= current; continue; }
      if (result.kind !== "error") throw mismatch();
      if (result.code === "ENOENT") {
        // Keep the original spelling: resolving '..' would skip real mkdirs.
        const slash = current.lastIndexOf("/");
        if (slash !== -1) { pending.push(current, current.slice(0, slash)); continue; }
        if (pending.length !== 0) continue;
      } else if (["EACCES", "ENOSPC", "ENOTDIR", "EPERM"].includes(result.code)) {
        nodeResult({ ...result, syscall: "mkdir", path: asynchronous ? current : requested });
      }
      const info = yield { kind: "stat", path: current };
      if (info.kind !== "stat" && info.kind !== "error") throw mismatch();
      const directory = info.kind === "stat" && (info.stat.mode & 0o170000) === 0o040000;
      if (directory) continue;
      // Node's asynchronous parent check reports ENOTDIR even when stat fails;
      // its synchronous form retains that stat failure. Verified against Node 24.
      let failure: Extract<AssistanceResult, { kind: "error" }>;
      if (result.code === "EEXIST" && pending.length !== 0 && (asynchronous || info.kind === "stat")) {
        failure = { ...result, code: "ENOTDIR", errno: 20 };
      } else if (info.kind === "error") failure = info;
      else failure = { ...result, code: "EEXIST", errno: 17 };
      nodeResult({ ...failure, syscall: "mkdir", path: asynchronous ? current : requested });
    }
    return { recursive, path: first };
  }
  /** Node validates the path or descriptor, then each time; a time Linux cannot hold fails as it does there. */
  function* times(target: { readonly kind: "utime" | "lutime"; readonly path: string } | { readonly kind: "futime"; readonly fd: number }, atime: unknown, mtime: unknown): FileOperation<void> {
    const named = target.kind === "futime";
    const selected = { atime: fileTime(atime, named ? "atime" : "time"), mtime: fileTime(mtime, named ? "mtime" : "time") };
    if (selected.atime === "invalid" || selected.mtime === "invalid") nodeResult({ kind: "error", code: "EINVAL", errno: 22, syscall: target.kind, path: "path" in target ? target.path : null, destination: null });
    else yield* unit({ ...target, atime: selected.atime, mtime: selected.mtime });
  }
  return {
    access: checked((value: unknown, mode?: unknown) => unit({ kind: "access", path: path(value), mode: accessMode(mode) }), 1, 2),
    open: checked(open, 1, 3), close: checked(close, 1, 1),
    read: checked(read, 4, 5), write: checked(write, 2, 5),
    readFile: checked((value: unknown, options?: unknown) => readFile(value, options, true), 1, 2),
    writeFile: checked((value: unknown, data: unknown, encoding?: unknown) => writeFile(value, data, encoding, "w", true), 2, 3),
    appendFile: checked((value: unknown, data: unknown, encoding?: unknown) => writeFile(value, data, encoding, "a", true), 2, 3),
    /** The synchronous forms: the same operations, without the `signal` option's effect. */
    sync: {
      readFile: checked((value: unknown, options?: unknown) => readFile(value, options, false), 1, 2),
      writeFile: checked((value: unknown, data: unknown, encoding?: unknown) => writeFile(value, data, encoding, "w", false), 2, 3),
      appendFile: checked((value: unknown, data: unknown, encoding?: unknown) => writeFile(value, data, encoding, "a", false), 2, 3),
    },
    stat: checked((value: unknown, options?: unknown) => stat({ kind: "stat", path: path(value) }, options), 1, 2),
    lstat: checked((value: unknown, options?: unknown) => stat({ kind: "lstat", path: path(value) }, options), 1, 2),
    fstat: checked((fd: unknown, options?: unknown) => stat({ kind: "fstat", fd: descriptor(fd) }, options), 1, 2),
    fsync: checked((fd: unknown) => unit({ kind: "fsync", fd: descriptor(fd) }), 1, 1),
    fdatasync: checked((fd: unknown) => unit({ kind: "fdatasync", fd: descriptor(fd) }), 1, 1),
    unlink: checked((value: unknown) => unit({ kind: "unlink", path: path(value) }), 1, 1),
    copyFile: checked(copyFile, 2, 3),
    rm: checked(rm, 1, 2),
    rmdir: checked(function* (value: unknown, options?: unknown): FileOperation<void> { noOptions(options); yield* unit({ kind: "rmdir", path: path(value) }); }, 1, 2),
    mkdir: checked(mkdir, 1, 2),
    chmod: checked((value: unknown, mode: unknown) => unit({ kind: "chmod", path: path(value), mode: permissions(mode) }), 2, 2),
    fchmod: checked((fd: unknown, mode: unknown) => unit({ kind: "fchmod", fd: descriptor(fd), mode: permissions(mode) }), 2, 2),
    utimes: checked((value: unknown, atime: unknown, mtime: unknown) => times({ kind: "utime", path: path(value) }, atime, mtime), 0, 3),
    lutimes: checked((value: unknown, atime: unknown, mtime: unknown) => times({ kind: "lutime", path: path(value) }, atime, mtime), 0, 3),
    futimes: checked((fd: unknown, atime: unknown, mtime: unknown) => times({ kind: "futime", fd: descriptor(fd) }, atime, mtime), 0, 3),
    truncate: checked((value: unknown, length: unknown = 0) => unit({ kind: "truncate", path: path(value), length: BigInt(number(length)) }), 1, 2),
    ftruncate: checked((fd: unknown, length: unknown = 0) => unit({ kind: "ftruncate", fd: descriptor(fd), length: BigInt(number(length)) }), 1, 2),
    rename: checked((value: unknown, destination: unknown) => unit({ kind: "rename", path: path(value), destination: path(destination) }), 2, 2),
    link: checked((value: unknown, destination: unknown) => unit({ kind: "link", path: path(value), destination: path(destination) }), 2, 2),
    symlink: checked(function* (target: unknown, value: unknown, type?: unknown): FileOperation<void> {
      symlinkType(type);
      if (typeof target !== "string" || target.includes("\0")) throw new TypeError("Only UTF-8 string link targets are supported");
      const destination = path(value);
      if (target === "" || destination === "") throw Object.assign(new Error("ENOENT: symlink"), { errno: -2, code: "ENOENT", syscall: "symlink", path: target, dest: value });
      yield* unit({ kind: "symlink", path: destination, target });
    }, 2, 3),
    readlink: checked((value: unknown, options?: unknown) => pathResult("readlink", value, options), 1, 2),
    realpath: checked((value: unknown, options?: unknown) => pathResult("realpath", value, options), 1, 2),
    readdir: checked((value: unknown, options?: unknown) => listDirectory(value, options, "follow"), 1, 2),
    /** `fs.promises.readdir`: Node's promise form with file types does not descend into a link to a directory. */
    readdirPromise: checked((value: unknown, options?: unknown) => listDirectory(value, options, "typed-promise"), 1, 2),
  };
}

export class Dirent {
  readonly #type: number;
  constructor(readonly name: string, type: number, readonly parentPath: string) { this.#type = type; }
  isFile(): boolean { return this.#type === 8; }
  isDirectory(): boolean { return this.#type === 4; }
  isSymbolicLink(): boolean { return this.#type === 10; }
  isBlockDevice(): boolean { return this.#type === 6; }
  isCharacterDevice(): boolean { return this.#type === 2; }
  isFIFO(): boolean { return this.#type === 1; }
  isSocket(): boolean { return this.#type === 12; }
}

/** The failures after which Node tries a recursive removal again (lib/internal/fs/rimraf.js). */
const RM_RETRIED: ReadonlySet<string> = new Set(["EBUSY", "EMFILE", "ENFILE", "ENOTEMPTY", "EPERM"]);

function directoryOptions(options: unknown): { readonly typed: boolean; readonly recursive: boolean } {
  let encoding: unknown;
  let typed = false, deep = false;
  if (typeof options === "string") encoding = options;
  else if (options !== undefined && options !== null) {
    if (typeof options !== "object") throw Object.assign(new TypeError("Invalid readdir options"), { code: "ERR_INVALID_ARG_TYPE" });
    const recursive = "recursive" in options ? options.recursive : undefined;
    if (recursive !== undefined && typeof recursive !== "boolean") throw Object.assign(new TypeError("recursive must be a boolean"), { code: "ERR_INVALID_ARG_TYPE" });
    deep = recursive === true;
    encoding = "encoding" in options ? options.encoding : undefined;
    typed = "withFileTypes" in options && Boolean(options.withFileTypes);
  }
  checkEncoding(encoding);
  return { typed, recursive: deep };
}
function compareNames(left: string, right: string): number {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const a = left.charCodeAt(index), b = right.charCodeAt(index);
    if (a !== b) {
      if (a >= 0xd800 || b >= 0xd800) return Buffer.compare(Buffer.from(left), Buffer.from(right));
      return a < b ? -1 : 1;
    }
  }
  return left.length === right.length ? 0 : left.length < right.length ? -1 : 1;
}

function checked<Args extends unknown[], Result>(operation: (...args: Args) => FileOperation<Result>, minimum: number, maximum: number) {
  return (...args: Args): FileOperation<Result> => {
    if (args.length < minimum || args.length > maximum) throw new TypeError("Unsupported filesystem argument count");
    return operation(...args);
  };
}

type FileStats = Stats;
function fileStats(value: Extract<AssistanceResult, { kind: "stat" }>["stat"]): Stats {
  return statsOf({
    dev: Number(value.dev), mode: value.mode, nlink: Number(value.nlink), uid: value.uid, gid: value.gid,
    rdev: value.details === null ? undefined : Number(value.details.rdev), blksize: value.blksize, ino: Number(value.ino),
    size: Number(value.size), blocks: Number(value.blocks),
    atimeMs: milliseconds(value.atimeNs), mtimeMs: milliseconds(value.mtimeNs), ctimeMs: milliseconds(value.ctimeNs),
    birthtimeMs: value.details === null ? undefined : milliseconds(value.details.birthtimeNs ?? 0n),
  });
}

function bigintFileStats(value: Extract<AssistanceResult, { kind: "stat" }>["stat"]): BigIntStats {
  return new BigIntStats(value.dev, BigInt(value.mode), value.nlink, BigInt(value.uid), BigInt(value.gid), value.details?.rdev ?? 0n, BigInt(value.blksize), value.ino,
    value.size, value.blocks, value.atimeNs, value.mtimeNs, value.ctimeNs, value.details?.birthtimeNs ?? 0n);
}

function milliseconds(nanoseconds: bigint): number {
  let seconds = nanoseconds / 1_000_000_000n;
  let fraction = nanoseconds % 1_000_000_000n;
  if (fraction < 0n) { seconds -= 1n; fraction += 1_000_000_000n; }
  return Number(seconds) * 1000 + Number(fraction) / 1e6;
}

function mkdirOptions(options: unknown): { recursive: boolean; mode: number } {
  let mode: unknown = 0o777;
  let recursive: unknown = false;
  if (typeof options === "number" || typeof options === "string") mode = options;
  else if (typeof options === "object" && options !== null) {
    const selectedMode = "mode" in options ? options.mode : undefined;
    const selectedRecursive = "recursive" in options ? options.recursive : undefined;
    if (selectedMode !== undefined) mode = selectedMode;
    if (selectedRecursive !== undefined) recursive = selectedRecursive;
  }
  if (typeof recursive !== "boolean") throw Object.assign(new TypeError("recursive must be a boolean"), { code: "ERR_INVALID_ARG_TYPE" });
  if (typeof mode === "string") {
    if (!/^[0-7]+$/.test(mode)) throw Object.assign(new TypeError("mode must be an octal string"), { code: "ERR_INVALID_ARG_VALUE" });
    mode = Number.parseInt(mode, 8);
  }
  if (typeof mode !== "number") throw Object.assign(new TypeError("mode must be a number or octal string"), { code: "ERR_INVALID_ARG_TYPE" });
  if (!Number.isInteger(mode) || mode < 0 || mode > 0xffff_ffff) throw Object.assign(new RangeError("mode must be an unsigned 32-bit integer"), { code: "ERR_OUT_OF_RANGE" });
  return { recursive, mode: mode & 0o7777 };
}

function accessMode(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (typeof value !== "number") throw Object.assign(new TypeError("Access mode must be a number"), { code: "ERR_INVALID_ARG_TYPE" });
  const mode = Math.trunc(value);
  if (!Number.isFinite(mode) || mode < 0 || mode > 7) throw Object.assign(new RangeError("Access mode must be between 0 and 7"), { code: "ERR_OUT_OF_RANGE" });
  return mode;
}

/** The intrinsic itself: it answers for a Date of any realm and throws for every other value, as Node's `isDate` tells them apart. */
const dateTime: unknown = Object.getOwnPropertyDescriptor(Date.prototype, "getTime")?.value;
/** Node's `toUnixTimestamp`, then libuv's conversion of those seconds (`uv__fs_to_timespec`): a numeric string is its
 * number, a negative number means now, and a date is its milliseconds over 1000. Of the seconds, an infinite value is
 * UTIME_NOW, NaN (an invalid date) UTIME_OMIT, and any other is truncated to whole seconds and nanoseconds. Seconds
 * outside a signed 64-bit word are "invalid": Linux answers Node with EINVAL for them. */
function fileTime(value: unknown, name: string): AssistanceFileTime | "invalid" {
  let seconds: number;
  if (typeof value === "string" && !Number.isNaN(Number(value))) seconds = Number(value);
  else if (typeof value === "number" && Number.isFinite(value)) { if (value < 0) return "now"; seconds = value; }
  else {
    let milliseconds: unknown;
    try { if (typeof dateTime === "function") milliseconds = Reflect.apply(dateTime, value, []); } catch { /* Not a Date: refused below. */ }
    if (typeof milliseconds !== "number") throw Object.assign(new TypeError(`The "${name}" argument must be an instance of Date or an Time in seconds.`), { code: "ERR_INVALID_ARG_TYPE" });
    seconds = milliseconds / 1000;
  }
  if (Number.isNaN(seconds)) return "omit";
  if (!Number.isFinite(seconds)) return "now";
  if (seconds >= 2 ** 63 || seconds < -(2 ** 63)) return "invalid";
  const whole = Math.trunc(seconds), nanoseconds = Math.trunc((seconds - whole) * 1e9);
  return BigInt(whole) * 1_000_000_000n + BigInt(nanoseconds);
}

function number(value: unknown, maximum = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > maximum) throw new RangeError("Invalid filesystem integer");
  return value;
}
/** Linux keeps the permission bits of a mode and drops the file-type bits `stat` reports with them. */
function permissions(value: unknown): number { return number(value, 0xffff_ffff) & 0o7777; }
function descriptor(value: unknown): number {
  const result = number(value, 0xffff_ffff);
  if (result === 0) throw new RangeError("Invalid filesystem descriptor");
  return result;
}
function positionValue(value: unknown): bigint | null { return value === null ? null : BigInt(number(value)); }
function binary(value: unknown): Uint8Array {
  if (!(value instanceof Uint8Array)) throw new TypeError("Only Uint8Array and Buffer contents are supported");
  return value;
}
function checkEncoding(value: unknown): void {
  if (value !== undefined && value !== null && value !== "utf8" && value !== "utf-8") throw new TypeError("Only UTF-8 encoding is supported");
}
type BufferEncodingName = NonNullable<Parameters<Buffer["toString"]>[0]>;
function validBufferEncoding(value: unknown): value is BufferEncodingName { return typeof value === "string" && Buffer.isEncoding(value); }
function bufferEncoding(value: unknown, fallback: BufferEncodingName | null): BufferEncodingName | null {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "string") throw Object.assign(new TypeError("Encoding must be a string"), { code: "ERR_INVALID_ARG_TYPE" });
  const normalized = value.toLowerCase();
  if (!validBufferEncoding(normalized)) throw Object.assign(new TypeError(`Unknown encoding: ${value}`), { code: "ERR_UNKNOWN_ENCODING" });
  return normalized;
}
function contentOptions(value: unknown, defaultFlag: string) {
  const object = typeof value === "object" && value !== null ? value : null;
  if (object !== null && Object.keys(object).some(key => !["encoding", "flag", "mode", "flush", "signal"].includes(key))) throw new TypeError("Unsupported filesystem options");
  const at = (key: string): unknown => object === null ? undefined : Reflect.get(object, key);
  const encoding = bufferEncoding(object === null ? value : at("encoding"), null), flag = at("flag") ?? defaultFlag;
  const flush = at("flush") ?? false, mode = mkdirOptions({ mode: at("mode") ?? 0o666 }).mode;
  if (typeof flag !== "string" || !flags.includes(flag) || typeof flush !== "boolean") throw new TypeError("Invalid filesystem options");
  return { encoding, flag, mode, flush };
}
/**
 * Node's `signal` option of the asynchronous `readFile`, `writeFile` and `appendFile`: the returned check throws
 * Node's AbortError once the signal has aborted. It runs before the file is opened and between its reads or writes.
 */
function abortCheck(options: unknown): (() => void) | undefined {
  const signal: unknown = typeof options === "object" && options !== null ? Reflect.get(options, "signal") : undefined;
  if (signal === undefined) return undefined;
  if (typeof signal !== "object" || signal === null || !("aborted" in signal)) {
    throw Object.assign(new TypeError(`The "options.signal" property must be an instance of AbortSignal. Received ${signal === null ? "null" : `type ${typeof signal}`}`), { code: "ERR_INVALID_ARG_TYPE" });
  }
  return () => {
    if (signal.aborted !== true) return;
    throw Object.assign(new Error("The operation was aborted", { cause: Reflect.get(signal, "reason") }), { name: "AbortError", code: "ABORT_ERR" });
  };
}
/** Node's `encoding` option of `realpath` and `readlink`, as a string or in an options object; null is `"buffer"`, which asks for bytes. */
function pathEncoding(value: unknown): BufferEncodingName | null {
  let selected: unknown = value;
  if (typeof value === "object" && value !== null) {
    if (Object.keys(value).some(key => key !== "encoding")) throw new TypeError("Unsupported filesystem options");
    selected = Reflect.get(value, "encoding");
  } else if (value !== undefined && typeof value !== "string") throw new TypeError("Unsupported filesystem options");
  if (selected === "buffer") return null;
  const encoding = bufferEncoding(selected, "utf8") ?? "utf8";
  return encoding === "utf-8" ? "utf8" : encoding;
}
/** Node validates `fs.symlink`'s Windows-only `type` and ignores it on Linux (bin-links passes "file"). */
function symlinkType(value: unknown): void {
  if (value !== undefined && value !== null && value !== "dir" && value !== "file" && value !== "junction") {
    throw invalidValue("type", value, "must be one of: 'dir', 'file', 'junction', null, undefined");
  }
}
function noOptions(value: unknown): void {
  if (value !== undefined) throw new TypeError("Unsupported filesystem options");
}
function mismatch(): VMError { return new VMError("PROTOCOL_ERROR", "Filesystem reply does not match operation"); }

export function nodeResult(result: Extract<AssistanceResult, { kind: "error" }>): never;
export function nodeResult(result: AssistanceResult): Exclude<AssistanceResult, { kind: "error" }>;
export function nodeResult(result: AssistanceResult): Exclude<AssistanceResult, { kind: "error" }> {
  if (result.kind === "error") throw Object.assign(new Error(systemErrorMessage(result.code, result.syscall, result.path, result.destination)), {
    errno: -result.errno, code: result.code, syscall: result.syscall,
    ...(result.path === null ? {} : { path: result.path }),
    ...(result.destination === null ? {} : { dest: result.destination }),
  });
  return result;
}
