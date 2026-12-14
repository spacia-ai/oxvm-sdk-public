import type { FileDescriptor, LinuxDirectoryEntry, LinuxFileStat, LinuxPath } from "../../js-process-types.js";
import { integer } from "../decode.js";
import {
  descriptor,
  JS_COMPOUND_READ_DIR,
  JS_COMPOUND_READ_DIR_STAT,
  JS_COMPOUND_READ_FILE,
  JS_COMPOUND_REMOVE_TREE,
  JS_COMPOUND_RESOLVE_MODULE,
  JS_COMPOUND_WRITE_FILE,
  type LinuxOperation,
  type LinuxResult,
  operation,
  protocol,
  Reader,
  viewBytes,
  Writer,
} from "./codec.js";
import { decodeDirents, decodeStat } from "./file-operations.js";

/** Maximum inline payload for compound read/write/readdir operations (1 MiB). */
export const MAX_COMPOUND_IO_BYTES = 1024 * 1024;
/** Maximum nodes removed in one compound remove-tree call before yielding a continuation. */
export const MAX_REMOVE_TREE_NODES = 4096;
/** Maximum candidate paths evaluated in one batched module resolution call (OXJR 7, op 65564). */
export const MAX_MODULE_CANDIDATES = 64;
/** Maximum cumulative UTF-8 path bytes across one batched module resolution request (64 KiB). */
export const MAX_MODULE_CANDIDATES_TOTAL_BYTES = 64 * 1024;
/** Maximum inline file byte read returned inside a module resolution hit (256 KiB). */
export const MAX_MODULE_INLINE_FILE_BYTES = 256 * 1024;

const MODULE_RESOLVE_FLAG_STOP_AT_FIRST = 1 << 0;
const MODULE_RESOLVE_FLAG_INCLUDE_BYTES = 1 << 1;

const STATUS_MISSING = 0;
const STATUS_FILE = 1;
const STATUS_DIR = 2;
const STATUS_FILE_WITH_BYTES = 3;
const STATUS_FILE_UNCHANGED = 4;
const STATUS_ERROR = 5;

const REPLY_COMPLETE = 0;
const REPLY_CONTINUATION = 1;
const REPLY_ERROR = 2;

const UTF8 = new TextDecoder();
const UTF8_ENCODE = new TextEncoder();

const READ_STAGES = ["open", "fstat", "read"] as const;
const WRITE_STAGES = ["open", "write", "fsync", "close"] as const;
const READDIR_STAGES = ["open", "scandir"] as const;
const REMOVE_STAGES = ["lstat", "unlink", "rmdir", "scandir", "rm"] as const;

export type CompoundReadStage = (typeof READ_STAGES)[number];
export type CompoundWriteStage = (typeof WRITE_STAGES)[number];
export type CompoundReadDirStage = (typeof READDIR_STAGES)[number];
export type CompoundRemoveStage = (typeof REMOVE_STAGES)[number];

export type CompoundReadFileResult =
  | { readonly kind: "complete"; readonly bytes: Uint8Array }
  | { readonly kind: "fallback"; readonly fd: FileDescriptor }
  | { readonly kind: "error"; readonly stage: CompoundReadStage; readonly errno: number };

export type CompoundWriteFileResult =
  | { readonly kind: "complete"; readonly written: number }
  | { readonly kind: "error"; readonly stage: CompoundWriteStage; readonly errno: number };

export type CompoundReadDirResult =
  | { readonly kind: "complete"; readonly entries: readonly LinuxDirectoryEntry[] }
  | { readonly kind: "partial"; readonly fd: FileDescriptor; readonly entries: readonly LinuxDirectoryEntry[] }
  | { readonly kind: "error"; readonly stage: CompoundReadDirStage; readonly errno: number };

export type CompoundRemoveTreeResult =
  | { readonly kind: "complete"; readonly removed: number }
  | { readonly kind: "more"; readonly removed: number }
  | { readonly kind: "error"; readonly stage: CompoundRemoveStage; readonly errno: number; readonly path: string };

export interface ResolveModuleCandidatesOptions {
  readonly stopAtFirst?: boolean;
  readonly includeBytes?: boolean;
  readonly maxFileBytes?: number;
  readonly ifGeneration?: bigint;
}

export type ModuleCandidateEntry =
  | { readonly kind: "missing" }
  | { readonly kind: "file"; readonly mode: number; readonly canonical: string }
  | { readonly kind: "dir"; readonly mode: number; readonly canonical: string }
  | { readonly kind: "file-bytes"; readonly mode: number; readonly canonical: string; readonly bytes: Uint8Array }
  | { readonly kind: "file-unchanged"; readonly mode: number; readonly canonical: string }
  | { readonly kind: "error"; readonly errno: number };

export interface ResolveModuleCandidatesResult {
  readonly generation: bigint;
  readonly entries: readonly ModuleCandidateEntry[];
}

function decodeCanonicalCandidatePath(reader: Reader): string {
  const bytes = reader.blob(4095);
  if (bytes.byteLength === 0 || bytes[0] !== 0x2f || bytes.includes(0)) {
    protocol("Invalid canonical module candidate path");
  }
  return UTF8.decode(bytes);
}

function decodeStageError<Stage extends string>(
  result: LinuxResult,
  stages: readonly Stage[],
): { readonly kind: "error"; readonly stage: Stage; readonly errno: number } {
  if (result.value !== 0n || result.bytes.byteLength !== 6) protocol("Invalid compound file error reply");
  const reader = new Reader(result.bytes);
  if (reader.u8() !== REPLY_ERROR) protocol("Invalid compound file error tag");
  const stage = stages[reader.u8()];
  const errno = reader.u32();
  reader.end();
  if (stage === undefined || errno < 1 || errno > 4095) protocol("Invalid compound file error stage or errno");
  return { kind: "error", stage, errno };
}

function decodeRemoveError(
  result: LinuxResult,
): { readonly kind: "error"; readonly stage: CompoundRemoveStage; readonly errno: number; readonly path: string } {
  if (result.value !== 0n || result.bytes.byteLength < 10) protocol("Invalid compound remove error reply");
  const reader = new Reader(result.bytes);
  if (reader.u8() !== REPLY_ERROR) protocol("Invalid compound remove error tag");
  const stage = REMOVE_STAGES[reader.u8()];
  const errno = reader.u32();
  const pathBytes = reader.blob(4095);
  reader.end();
  if (stage === undefined || errno < 1 || errno > 4095) protocol("Invalid compound remove error stage or errno");
  return { kind: "error", stage, errno, path: UTF8.decode(pathBytes) };
}

function decodeDirentSlice(raw: Uint8Array, maxBytes: number): readonly LinuxDirectoryEntry[] {
  return decodeDirents({ value: BigInt(raw.byteLength), bytes: raw }, maxBytes).map(record => ({
    nameBytes: record.nameBytes,
    name: UTF8.decode(record.nameBytes),
    type: record.type,
  }));
}

function checkedDescriptor(value: bigint): FileDescriptor {
  if (value > 0x7fff_ffffn) protocol("Invalid compound fallback descriptor");
  return descriptor(Number(value));
}

function checkedCount(value: bigint, maximum: number, label: string): number {
  if (value > BigInt(maximum)) protocol(`Invalid ${label}`);
  return Number(value);
}

/** Bounded compound VFS operations on OXJR 7 (ops 65560..=65564, Userspace API 164). */
export const compoundFileOperations = {
  readFile(path: LinuxPath, flags: number, maxBytes = MAX_COMPOUND_IO_BYTES): LinuxOperation<CompoundReadFileResult> {
    const limit = integer(maxBytes, "compound read limit", 1, MAX_COMPOUND_IO_BYTES);
    const openFlags = integer(flags, "compound open flags", 0, 0xffff_ffff);
    return operation(JS_COMPOUND_READ_FILE, new Writer().path(path).u64(openFlags).u32(limit), result => {
      if (result.bytes.byteLength === 0) protocol("Empty compound read reply");
      const tag = result.bytes[0];
      if (tag === REPLY_COMPLETE) {
        const bytes = viewBytes(result.bytes, 1);
        if (result.value !== BigInt(bytes.byteLength) || bytes.byteLength > limit) protocol("Invalid compound read size");
        return { kind: "complete", bytes };
      }
      if (tag === REPLY_CONTINUATION) {
        if (result.bytes.byteLength !== 1) protocol("Unexpected payload on compound read fallback");
        return { kind: "fallback", fd: checkedDescriptor(result.value) };
      }
      if (tag === REPLY_ERROR) return decodeStageError(result, READ_STAGES);
      return protocol("Unknown compound read reply tag");
    });
  },

  writeFile(
    path: LinuxPath,
    flags: number,
    mode: number,
    flush: boolean,
    bytes: Uint8Array,
  ): LinuxOperation<CompoundWriteFileResult> {
    const openFlags = integer(flags, "compound write flags", 0, 0xffff_ffff);
    const fileMode = integer(mode, "compound write mode", 0, 0o177777);
    if (bytes.byteLength > MAX_COMPOUND_IO_BYTES) protocol("Compound write payload exceeds 1 MiB limit");
    return operation(
      JS_COMPOUND_WRITE_FILE,
      new Writer().path(path).u64(openFlags).u64(fileMode).u8(flush ? 1 : 0).blob(bytes),
      result => {
        if (result.bytes.byteLength === 0) protocol("Empty compound write reply");
        const tag = result.bytes[0];
        if (tag === REPLY_COMPLETE) {
          if (result.bytes.byteLength !== 1) protocol("Unexpected payload on compound write completion");
          return { kind: "complete", written: checkedCount(result.value, bytes.byteLength, "compound write count") };
        }
        if (tag === REPLY_ERROR) return decodeStageError(result, WRITE_STAGES);
        return protocol("Unknown compound write reply tag");
      },
    );
  },

  readDir(path: LinuxPath, maxBytes = MAX_COMPOUND_IO_BYTES): LinuxOperation<CompoundReadDirResult> {
    const limit = integer(maxBytes, "compound readdir limit", 1, MAX_COMPOUND_IO_BYTES);
    return operation(JS_COMPOUND_READ_DIR, new Writer().path(path).u32(limit), result => {
      if (result.bytes.byteLength === 0) protocol("Empty compound readdir reply");
      const tag = result.bytes[0];
      if (tag === REPLY_COMPLETE) {
        if (result.value !== 0n) protocol("Invalid compound readdir value");
        return { kind: "complete", entries: decodeDirentSlice(viewBytes(result.bytes, 1), limit) };
      }
      if (tag === REPLY_CONTINUATION) {
        return { kind: "partial", fd: checkedDescriptor(result.value), entries: decodeDirentSlice(viewBytes(result.bytes, 1), limit) };
      }
      if (tag === REPLY_ERROR) return decodeStageError(result, READDIR_STAGES);
      return protocol("Unknown compound readdir reply tag");
    });
  },

  removeTree(
    path: LinuxPath,
    recursive: boolean,
    force: boolean,
    maxNodes = MAX_REMOVE_TREE_NODES,
  ): LinuxOperation<CompoundRemoveTreeResult> {
    const budget = integer(maxNodes, "compound remove budget", 1, MAX_REMOVE_TREE_NODES);
    return operation(
      JS_COMPOUND_REMOVE_TREE,
      new Writer().path(path).u8(recursive ? 1 : 0).u8(force ? 1 : 0).u32(budget),
      result => {
        if (result.bytes.byteLength === 0) protocol("Empty compound remove reply");
        const tag = result.bytes[0];
        if (tag === REPLY_COMPLETE) {
          if (result.bytes.byteLength !== 1) protocol("Unexpected payload on compound remove completion");
          return { kind: "complete", removed: checkedCount(result.value, budget, "compound remove count") };
        }
        if (tag === REPLY_CONTINUATION) {
          if (result.bytes.byteLength !== 1 || result.value === 0n) protocol("Invalid compound remove continuation");
          return { kind: "more", removed: checkedCount(result.value, budget, "compound remove count") };
        }
        if (tag === REPLY_ERROR) return decodeRemoveError(result);
        return protocol("Unknown compound remove reply tag");
      },
    );
  },

  resolveModuleCandidates(
    candidates: readonly LinuxPath[],
    options: ResolveModuleCandidatesOptions = {},
  ): LinuxOperation<ResolveModuleCandidatesResult> {
    const count = integer(candidates.length, "module candidate count", 1, MAX_MODULE_CANDIDATES);
    const stopAtFirst = options.stopAtFirst ?? true;
    const includeBytes = options.includeBytes ?? false;
    const maxFileBytes = includeBytes
      ? integer(options.maxFileBytes ?? MAX_MODULE_INLINE_FILE_BYTES, "module inline byte limit", 1, MAX_MODULE_INLINE_FILE_BYTES)
      : integer(options.maxFileBytes ?? 0, "module inline byte limit", 0, 0);
    const ifGeneration = options.ifGeneration ?? 0n;
    if (ifGeneration < 0n || ifGeneration > 0xffff_ffff_ffff_ffffn) {
      protocol("Invalid module candidate generation bound");
    }
    const flags =
      (stopAtFirst ? MODULE_RESOLVE_FLAG_STOP_AT_FIRST : 0) |
      (includeBytes ? MODULE_RESOLVE_FLAG_INCLUDE_BYTES : 0);
    const writer = new Writer().u8(flags).u32(maxFileBytes).u64(ifGeneration).u32(count);
    let totalBytes = 0;
    for (const candidate of candidates) {
      const encoded = typeof candidate === "string" ? UTF8_ENCODE.encode(candidate) : candidate;
      if (encoded.byteLength === 0 || encoded.byteLength > 4095 || encoded.includes(0)) {
        protocol("Invalid module candidate path");
      }
      totalBytes += encoded.byteLength;
      if (totalBytes > MAX_MODULE_CANDIDATES_TOTAL_BYTES) {
        protocol("Module candidate batch exceeds 64 KiB path limit");
      }
      writer.blob(encoded);
    }
    return operation(JS_COMPOUND_RESOLVE_MODULE, writer, result => {
      if (result.value === 0n) protocol("Invalid VFS mutation generation");
      if (result.bytes.byteLength < 5) protocol("Truncated module candidate reply");
      const reader = new Reader(result.bytes);
      if (reader.u8() !== REPLY_COMPLETE) protocol("Unknown module candidate reply tag");
      const entryCount = reader.u32();
      if (entryCount < 1 || entryCount > count) protocol("Invalid module candidate entry count");
      const entries: ModuleCandidateEntry[] = [];
      for (let index = 0; index < entryCount; index += 1) {
        const status = reader.u8();
        switch (status) {
          case STATUS_MISSING:
            entries.push({ kind: "missing" });
            break;
          case STATUS_FILE: {
            const mode = reader.u32();
            entries.push({ kind: "file", mode, canonical: decodeCanonicalCandidatePath(reader) });
            break;
          }
          case STATUS_DIR: {
            const mode = reader.u32();
            entries.push({ kind: "dir", mode, canonical: decodeCanonicalCandidatePath(reader) });
            break;
          }
          case STATUS_FILE_WITH_BYTES: {
            if (!includeBytes) protocol("Unexpected inline bytes in module candidate reply");
            const mode = reader.u32();
            const canonical = decodeCanonicalCandidatePath(reader);
            const bytes = reader.blob(maxFileBytes);
            entries.push({ kind: "file-bytes", mode, canonical, bytes });
            break;
          }
          case STATUS_FILE_UNCHANGED: {
            if (!includeBytes || ifGeneration === 0n) protocol("Unexpected unchanged status in module candidate reply");
            const mode = reader.u32();
            entries.push({ kind: "file-unchanged", mode, canonical: decodeCanonicalCandidatePath(reader) });
            break;
          }
          case STATUS_ERROR: {
            const errno = reader.u32();
            if (errno < 1 || errno > 4095 || index !== entryCount - 1) {
              protocol("Invalid error status in module candidate reply");
            }
            entries.push({ kind: "error", errno });
            break;
          }
          default:
            protocol("Unknown module candidate entry status");
        }
      }
      reader.end();
      return { generation: result.value, entries };
    });
  },

  readDirStat(path: LinuxPath, maxBytes = MAX_COMPOUND_IO_BYTES): LinuxOperation<CompoundReadDirStatResult> {
    const limit = integer(maxBytes, "compound readdir-stat limit", 1, MAX_COMPOUND_IO_BYTES);
    return operation(JS_COMPOUND_READ_DIR_STAT, new Writer().path(path).u32(limit), result => {
      if (result.bytes.byteLength === 0) protocol("Empty compound readdir-stat reply");
      const tag = result.bytes[0];
      if (tag === REPLY_ERROR) return decodeStageError(result, READDIR_STAGES);
      if (tag !== REPLY_COMPLETE && tag !== REPLY_CONTINUATION) {
        protocol("Unknown compound readdir-stat reply tag");
      }
      if (result.bytes.byteLength < 5) protocol("Truncated compound readdir-stat reply");
      const reader = new Reader(result.bytes);
      reader.u8();
      const count = reader.u32();
      const entries: CompoundReadDirStatEntry[] = [];
      for (let index = 0; index < count; index += 1) {
        const nameLen = reader.u16();
        const name = UTF8.decode(reader.raw(nameLen));
        const kindCode = reader.u8();
        const hasStat = reader.u8();
        if (hasStat !== 0 && hasStat !== 1) protocol("Invalid compound readdir-stat flag");
        const stat = hasStat === 1 ? decodeStat({ value: 0n, bytes: reader.raw(144) }) : null;
        entries.push({ name, kind: direntKind(kindCode), stat });
      }
      reader.end();
      const total = integer(Number(result.value), "compound readdir-stat total", count);
      return tag === REPLY_COMPLETE
        ? { kind: "complete", total, entries }
        : { kind: "partial", total, entries };
    });
  },
};

export type CompoundReadDirEntryKind = "fifo" | "character" | "directory" | "block" | "file" | "symlink" | "socket" | "unknown";

export interface CompoundReadDirStatEntry {
  readonly name: string;
  readonly kind: CompoundReadDirEntryKind;
  readonly stat: (LinuxFileStat & { readonly rdev: bigint; readonly blockSize: bigint; readonly blocks: bigint }) | null;
}

export type CompoundReadDirStatResult =
  | { readonly kind: "complete"; readonly total: number; readonly entries: readonly CompoundReadDirStatEntry[] }
  | { readonly kind: "partial"; readonly total: number; readonly entries: readonly CompoundReadDirStatEntry[] }
  | { readonly kind: "error"; readonly stage: CompoundReadDirStage; readonly errno: number };

function direntKind(code: number): CompoundReadDirEntryKind {
  switch (code) {
    case 1: return "fifo";
    case 2: return "character";
    case 4: return "directory";
    case 6: return "block";
    case 8: return "file";
    case 10: return "symlink";
    case 12: return "socket";
    default: return "unknown";
  }
}
