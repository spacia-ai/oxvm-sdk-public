import type { LinuxFileStat } from "../../../js-process-types.js";
import { VMError } from "../../errors.js";
import { descriptor, LinuxError, type LinuxOperation, type LinuxResult, noValue, operation, protocol, value, Writer } from "../../js-process/codec.js";
import { files as operations } from "../../js-process/file-operations.js";
import { compoundFileOperations } from "../../js-process/compound-files.js";
import { atFileOperations, CWD } from "../../js-process/at-operations.js";
import { decodeAddress, encodeAddress } from "../../js-process/sockets.js";
import type { LinuxClient } from "../../js-process/transport.js";
import type { AssistanceOperation, AssistanceSocketAddress } from "../../protocol/assistance.js";
import type { AssistanceResult, AssistanceStat } from "../../protocol/assistance-reply.js";
import { NativeFileWatches } from "./watches.js";
import { nativeOpenFlags, nodeResult, type CompoundFilePort, type CompoundFileReply, type CompoundFileStep } from "../assistance/node-file-operations.js";
import type { ModuleCandidatesPort, ModulePathInfo } from "../assistance/module-files.js";
import { linuxErrnoCode } from "../../linux-errno.js";

const AT_SYMLINK_NOFOLLOW = 0x100, AT_EMPTY_PATH = 0x1000;
const utf8Decoder = new TextDecoder();
const UNIT_RESULT: AssistanceResult = { kind: "unit" };
type Request = Generator<LinuxOperation<LinuxResult>, AssistanceResult, LinuxResult>;

export function nativeModulePathInfo(client: Pick<LinuxClient, "sync">, path: string): ModulePathInfo {
  try { const info = client.sync(operations.pathInfo(path), "owned"); return { path: info.path, mode: info.stat.mode }; }
  catch (error) { return nodeResult(nodeError(error, { kind: "stat", path })); }
}

export function nativeModuleCandidates(client: Pick<LinuxClient, "sync">): ModuleCandidatesPort {
  return {
    resolve(candidates, options) {
      return client.sync(compoundFileOperations.resolveModuleCandidates(candidates, options), "owned");
    },
  };
}

/** Both call styles execute the same bounded operation sequence. Rust owns Linux semantics. */
export function createNativeFileService(client: Pick<LinuxClient, "call" | "sync">) {
  const watches = new NativeFileWatches(client);
  function driveSync<Result>(request: Generator<LinuxOperation<LinuxResult>, Result, LinuxResult>): Result {
    let step = request.next();
    while (step.done !== true) {
      let result: LinuxResult;
      try { result = client.sync(step.value, "owned"); } catch (error) { step = request.throw(error); continue; }
      step = request.next(result);
    }
    return step.value;
  }
  async function driveAsync<Result>(request: Generator<LinuxOperation<LinuxResult>, Result, LinuxResult>, signal?: AbortSignal): Promise<Result> {
    let step = request.next();
    while (step.done !== true) {
      let result: LinuxResult;
      // Descriptor cleanup must finish even after the operation was cancelled.
      try { result = await client.call(step.value, step.value.number === 3 ? undefined : signal); } catch (error) { step = request.throw(error); continue; }
      step = request.next(result);
    }
    return step.value;
  }
  const compound: CompoundFilePort = {
    callSync(input: CompoundFileStep): CompoundFileReply {
      try { return client.sync(compoundOperation(input), "owned"); }
      catch (error) { return compoundError(error, input); }
    },
    async call(input: CompoundFileStep): Promise<CompoundFileReply> {
      try { return await client.call(compoundOperation(input)); }
      catch (error) { return compoundError(error, input); }
    },
  };
  return {
    compound,
    callSync(input: AssistanceOperation): AssistanceResult {
      const direct = singleStepOperation(input);
      if (direct !== undefined) {
        try { return client.sync(direct, "owned"); }
        catch (error) { return nodeError(error, input); }
      }
      return driveSync(fileRequest(input, watches));
    },
    async call(input: AssistanceOperation, signal?: AbortSignal): Promise<AssistanceResult> {
      const direct = singleStepOperation(input);
      if (direct !== undefined) {
        try {
          return await client.call(direct, input.kind === "close" || input.kind === "socket-close" ? undefined : signal);
        } catch (error) {
          return nodeError(error, input);
        }
      }
      return await driveAsync(fileRequest(input, watches), signal);
    },
  };
}


function* perform<T>(request: LinuxOperation<T>): Generator<LinuxOperation<LinuxResult>, T, LinuxResult> {
  const result = yield { ...request, decode: value => value };
  return request.decode(result);
}
function* closeDirectory(fd: number, complete: boolean): Generator<LinuxOperation<LinuxResult>, void, LinuxResult> {
  // Preserve a failed read or cancellation. A transport violation must still surface.
  try { yield* perform(operations.close(fd)); }
  catch (error) { if (complete || !(error instanceof LinuxError)) throw error; }
}

function stat(value: LinuxFileStat & { readonly rdev: bigint; readonly blockSize: bigint; readonly blocks: bigint }): AssistanceStat {
  return { details: { rdev: value.rdev, birthtimeNs: null }, dev: value.device, ino: value.inode, nlink: value.links, mode: value.mode, uid: value.uid, gid: value.gid, size: value.size, blocks: value.blocks, blksize: Number(value.blockSize), atimeNs: value.accessedNs, mtimeNs: value.modifiedNs, ctimeNs: value.changedNs };
}
function mapResult<T>(request: LinuxOperation<T>, map: (decoded: T) => AssistanceResult): LinuxOperation<AssistanceResult> {
  return { number: request.number, payload: request.payload, decode: result => map(request.decode(result)) };
}
function mapUnit(request: LinuxOperation<unknown>): LinuxOperation<AssistanceResult> {
  return { number: request.number, payload: request.payload, decode: result => { request.decode(result); return UNIT_RESULT; } };
}
function singleStepOperation(input: AssistanceOperation): LinuxOperation<AssistanceResult> | undefined {
  switch (input.kind) {
    case "open": {
      const flags = nativeOpenFlags[input.flags];
      if (flags === undefined) protocol("Invalid Node open flags");
      return mapResult(operations.open(input.path, flags, input.mode), fd => ({ kind: "opened", fd }));
    }
    case "close": case "socket-close": return mapUnit(operations.close(input.fd));
    case "read": case "socket-read": {
      const offset = input.kind === "read" ? input.offset : null;
      if (offset === null) {
        return mapResult(operations.read(input.fd, input.length), raw => {
          const bytes = raw.buffer instanceof ArrayBuffer ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength) : raw.slice();
          return { kind: "data", bytes };
        });
      }
      return operation(17, new Writer().u64(input.fd).u64(input.length).u64(offset), result => ({ kind: "data", bytes: decodeReadBytes(result, input.length) }));
    }
    case "write": case "socket-write": {
      const offset = input.kind === "write" ? input.offset : null;
      if (offset === null) {
        return mapResult(operations.write(input.fd, input.bytes), count => ({ kind: "written", count }));
      }
      return operation(18, new Writer().u64(input.fd).blob(input.bytes).u64(offset), result => ({ kind: "written", count: decodeWrittenCount(result, input.bytes.byteLength) }));
    }
    case "stat": case "lstat": return mapResult(operations.stat(input.path, input.kind === "stat"), value => ({ kind: "stat", stat: stat(value) }));
    case "fstat": return mapResult(operations.fstat(input.fd), value => ({ kind: "stat", stat: stat(value) }));
    case "realpath": return mapResult(operations.realpath(input.path), path => ({ kind: "path", path }));
    case "mkdir": return mapUnit(operations.mkdir(input.path, input.mode));
    case "rename": return mapUnit(operations.rename(input.path, input.destination));
    case "unlink": case "rmdir": return mapUnit(operations.unlink(input.path, input.kind === "rmdir"));
    case "fsync": case "fdatasync": return mapUnit(operation(input.kind === "fsync" ? 74 : 75, new Writer().u64(input.fd), noValue));
    case "getcwd": return operation(79, new Writer(), result => {
      if (result.bytes.at(-1) !== 0) protocol("Invalid Linux cwd");
      return { kind: "path", path: utf8Decoder.decode(result.bytes.subarray(0, -1)) };
    });
    case "chdir": return mapUnit(operation(80, new Writer().path(input.path), noValue));
    case "access": return mapUnit(operation(21, new Writer().path(input.path).u64(input.mode), noValue));
    case "readlink": return operation(89, new Writer().path(input.path), result => ({ kind: "path", path: utf8Decoder.decode(result.bytes) }));
    case "chmod": return mapUnit(operation(90, new Writer().path(input.path).u64(input.mode), noValue));
    case "fchmod": return mapUnit(operation(91, new Writer().u64(input.fd).u64(input.mode), noValue));
    // utimensat_at carries nanoseconds, as Node's times do; the path form of `operations.utimes` stops at milliseconds.
    case "utime": case "lutime": return mapUnit(atFileOperations.utimensAt(CWD, input.path, input.atime, input.mtime, input.kind === "utime" ? 0 : AT_SYMLINK_NOFOLLOW));
    case "futime": return mapUnit(atFileOperations.utimensAt(input.fd, "", input.atime, input.mtime, AT_EMPTY_PATH));
    case "truncate": return mapUnit(operation(76, new Writer().path(input.path).u64(input.length), noValue));
    case "ftruncate": return mapUnit(operation(77, new Writer().u64(input.fd).u64(input.length), noValue));
    case "link": return mapUnit(operation(86, new Writer().path(input.path).path(input.destination), noValue));
    case "symlink": return mapUnit(operation(88, new Writer().path(input.target).path(input.path), noValue));
    case "socket-shutdown": return mapUnit(operation(48, new Writer().u64(input.fd).u8(input.direction === "read" ? 0 : input.direction === "write" ? 1 : 2), noValue));
    case "socket-nodelay": return mapUnit(operation(54, new Writer().u64(input.fd).u32(6).u32(1).u32(Number(input.enabled)), noValue));
    case "watch-add": case "watch-remove": case "watch-read": case "readdir": case "readdir-entries":
    case "socket-listen": case "socket-connect-local": case "socket-accept": case "socket-address": case "socket-keepalive":
    case "fork": case "start": case "stop": case "check-dependencies": case "terminal-ack": case "spawn": case "stdin": case "close-stdin": case "signal": case "ack":
      return undefined;
  }
}
function* fileRequest(input: AssistanceOperation, watches: NativeFileWatches): Request {
  try {
    switch (input.kind) {
      case "watch-add": return watches.add(input.path);
      case "watch-remove": return watches.remove(input.watch);
      case "watch-read": return yield* perform(watches.read());
      case "readdir": case "readdir-entries": {
        const listed = yield* perform(compoundFileOperations.readDir(input.path));
        if (listed.kind === "error") {
          return { kind: "error", errno: listed.errno, code: linuxErrnoCode(listed.errno), syscall: "scandir", path: input.path, destination: null };
        }
        const entries = listed.entries.filter(entry => entry.name !== "." && entry.name !== "..");
        if (listed.kind === "partial") {
          let complete = false;
          try {
            for (;;) {
              const next = yield* perform(operations.getdents(listed.fd));
              if (next.length === 0) break;
              for (const entry of next) if (entry.name !== "." && entry.name !== "..") entries.push(entry);
            }
            complete = true;
          } finally {
            yield* closeDirectory(listed.fd, complete);
          }
        }
        return input.kind === "readdir"
          ? { kind: "names", names: entries.map(entry => entry.name) }
          : { kind: "entries", entries: entries.map(entry => ({ name: entry.name, mode: entry.type << 12 })) };
      }
      case "socket-listen": case "socket-connect-local": {
        const address = { family: input.address.address.includes(":") ? "ipv6" as const : "ipv4" as const, ...input.address };
        const fd = yield* perform(operation(41, new Writer().u32(address.family === "ipv4" ? 2 : 10), result => descriptor(value(result))));
        try {
          yield* perform(operation(input.kind === "socket-listen" ? 49 : 42, new Writer().u64(fd).blob(encodeAddress(address)), noValue));
          if (input.kind === "socket-listen") yield* perform(operation(50, new Writer().u64(fd).u32(input.backlog), noValue));
          return yield* socketResult(fd, input.kind !== "socket-listen");
        } catch (error) { yield* perform(operations.close(fd)); throw error; }
      }
      case "socket-accept": { const fd = yield* perform(operation(43, new Writer().u64(input.fd), result => descriptor(value(result)))); return yield* socketResult(fd, true); }
      case "socket-address": return yield* socketResult(input.fd, "optional");
      case "socket-keepalive":
        yield* perform(operation(54, new Writer().u64(input.fd).u32(1).u32(9).u32(Number(input.enabled)), noValue));
        if (input.enabled && input.delaySeconds !== 0) yield* perform(operation(54, new Writer().u64(input.fd).u32(6).u32(4).u32(input.delaySeconds), noValue));
        break;
      case "fork": case "start": case "stop": case "check-dependencies": case "terminal-ack": case "spawn": case "stdin": case "close-stdin": case "signal": case "ack":
        throw new VMError("FEATURE_NOT_AVAILABLE", `Node operation is not qualified: ${input.kind}`);
      case "open": case "close": case "socket-close": case "read": case "socket-read":
      case "write": case "socket-write": case "stat": case "lstat": case "fstat":
      case "realpath": case "mkdir": case "rename": case "unlink": case "rmdir":
      case "fsync": case "fdatasync": case "getcwd": case "chdir": case "access":
      case "readlink": case "chmod": case "fchmod": case "utime": case "lutime":
      case "futime": case "truncate": case "ftruncate": case "link": case "symlink":
      case "socket-shutdown": case "socket-nodelay":
        throw new VMError("PROTOCOL_ERROR", `Single-step operation reached generator: ${input.kind}`);
    }
    return UNIT_RESULT;
  } catch (error) { return nodeError(error, input); }
}
function* socketResult(fd: number, peer: boolean | "optional"): Request {
  const address = (peer: boolean) => operation(peer ? 52 : 51, new Writer().u64(fd), result => {
    if (result.bytes.byteLength !== 132) protocol("Invalid Linux socket address record");
    const length = new DataView(result.bytes.buffer, result.bytes.byteOffset).getUint32(128, true);
    if (length > 128) protocol("Oversized Linux socket address");
    const address = decodeAddress(result.bytes.subarray(0, length));
    if (address.family === "unix") protocol("TCP builtin returned a Unix address");
    return { address: address.address, port: address.port } satisfies AssistanceSocketAddress;
  });
  const local = yield* perform(address(false));
  let remote: AssistanceSocketAddress | null = null;
  if (peer !== false) {
    try { remote = yield* perform(address(true)); }
    catch (error) { if (peer !== "optional" || !(error instanceof LinuxError) || error.errno !== 107) throw error; }
  }
  return { kind: "socket", fd, local, peer: remote };
}
function compoundOperation(step: CompoundFileStep): LinuxOperation<CompoundFileReply> {
  switch (step.kind) {
    case "compound-read-file": {
      const flags = nativeOpenFlags[step.flags];
      if (flags === undefined) protocol("Invalid Node open flags");
      const req = compoundFileOperations.readFile(step.path, flags, step.maxBytes);
      return {
        number: req.number,
        payload: req.payload,
        decode(raw) {
          const result = req.decode(raw);
          if (result.kind === "complete") return { kind: "compound-read-complete", bytes: result.bytes };
          if (result.kind === "fallback") return { kind: "compound-read-fallback", fd: result.fd };
          return { kind: "error", errno: result.errno, code: linuxErrnoCode(result.errno), syscall: result.stage, path: step.path, destination: null };
        },
      };
    }
    case "compound-write-file": {
      const flags = nativeOpenFlags[step.flags];
      if (flags === undefined) protocol("Invalid Node open flags");
      const req = compoundFileOperations.writeFile(step.path, flags, step.mode, step.flush, step.bytes);
      return {
        number: req.number,
        payload: req.payload,
        decode(raw) {
          const result = req.decode(raw);
          if (result.kind === "complete") return { kind: "compound-write-complete", written: result.written };
          return { kind: "error", errno: result.errno, code: linuxErrnoCode(result.errno), syscall: result.stage, path: step.path, destination: null };
        },
      };
    }
    case "compound-remove-tree": {
      const req = compoundFileOperations.removeTree(step.path, step.recursive, step.force, step.maxNodes);
      return {
        number: req.number,
        payload: req.payload,
        decode(raw) {
          const result = req.decode(raw);
          if (result.kind === "complete") return { kind: "compound-remove-done", removed: result.removed };
          if (result.kind === "more") return { kind: "compound-remove-more", removed: result.removed };
          return { kind: "error", errno: result.errno, code: linuxErrnoCode(result.errno), syscall: result.stage, path: result.path, destination: null };
        },
      };
    }
  }
}
function compoundError(error: unknown, step: CompoundFileStep): CompoundFileReply {
  if (!(error instanceof LinuxError)) throw error;
  const syscall = step.kind === "compound-remove-tree" ? "rm" : "open";
  return { kind: "error", errno: error.errno, code: linuxErrnoCode(error.errno), syscall, path: step.path, destination: null };
}

export function nodeError(error: unknown, input: AssistanceOperation): Extract<AssistanceResult, { kind: "error" }> {
  if (!(error instanceof LinuxError)) throw error;
  const code = linuxErrnoCode(error.errno);
  return { kind: "error", errno: error.errno, code, syscall: input.kind, path: "path" in input ? input.path : null, destination: "destination" in input ? input.destination : null };
}

function decodeReadBytes(result: LinuxResult, requested: number): Uint8Array<ArrayBuffer> {
  if (result.value !== BigInt(result.bytes.byteLength) || result.bytes.byteLength > requested) protocol("Invalid Linux pread result");
  const bytes = result.bytes;
  if (bytes.buffer instanceof ArrayBuffer) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return bytes.slice();
}

function decodeWrittenCount(result: LinuxResult, requested: number): number {
  const count = value(result);
  if (count > requested) protocol("Invalid Linux pwrite result");
  return count;
}
