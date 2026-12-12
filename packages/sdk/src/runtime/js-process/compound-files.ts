import type { FileDescriptor, LinuxDirectoryEntry, LinuxPath } from "../../js-process-types.js";
import { integer } from "../decode.js";
import {
  descriptor,
  JS_COMPOUND_READ_DIR,
  JS_COMPOUND_READ_FILE,
  JS_COMPOUND_REMOVE_TREE,
  JS_COMPOUND_WRITE_FILE,
  type LinuxOperation,
  type LinuxResult,
  operation,
  protocol,
  Reader,
  viewBytes,
  Writer,
} from "./codec.js";
import { decodeDirents } from "./file-operations.js";

/** Maximum inline payload for compound read/write/readdir operations (1 MiB). */
export const MAX_COMPOUND_IO_BYTES = 1024 * 1024;
/** Maximum nodes removed in one compound remove-tree call before yielding a continuation. */
export const MAX_REMOVE_TREE_NODES = 4096;

const REPLY_COMPLETE = 0;
const REPLY_CONTINUATION = 1;
const REPLY_ERROR = 2;

const UTF8 = new TextDecoder();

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

/** Bounded compound VFS operations on OXJR 6 (ops 65560..=65563, Userspace API 162). */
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
          if (result.bytes.byteLength !== 1) protocol("Unexpected payload on compound remove continuation");
          return { kind: "more", removed: checkedCount(result.value, budget, "compound remove count") };
        }
        if (tag === REPLY_ERROR) return decodeRemoveError(result);
        return protocol("Unknown compound remove reply tag");
      },
    );
  },
};
