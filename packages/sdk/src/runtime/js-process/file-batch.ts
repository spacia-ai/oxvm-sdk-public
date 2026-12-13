import type { LinuxFileBatchOp, LinuxFileBatchResult, LinuxFileBatchStepResult } from "../../js-process-types.js";
import { VMError } from "../errors.js";
import { integer } from "../decode.js";
import { descriptor, JS_FILE_BATCH, type LinuxOperation, operation, protocol, Reader, Writer } from "./codec.js";
import { decodeStat } from "./file-operations.js";

export const MAX_FILE_BATCH_OPS = 64;
export const MAX_FILE_BATCH_DATA_BYTES = 16 * 1024 * 1024 - 16_384;
const I64_MAX = 0x7fff_ffff_ffff_ffffn;

function invalid(message: string): never {
  throw new VMError("INVALID_ARGUMENT", message);
}

function checkedOffset(offset: bigint): bigint {
  if (typeof offset !== "bigint" || offset < 0n || offset > I64_MAX) {
    invalid("A file offset must be a bigint from 0 to 2^63-1");
  }
  return offset;
}

function checkedLength(length: bigint | number): bigint {
  const exact = typeof length === "number" ? BigInt(integer(length, "Linux file length", 0)) : length;
  if (exact < 0n || exact > I64_MAX) invalid("A Linux file length must fit a signed 64-bit offset");
  return exact;
}

function checkedFd(fd: number): number {
  if (!Number.isSafeInteger(fd) || fd < 0 || fd > 0x7fff_ffff) {
    invalid("A Linux file descriptor must be an integer from 0 to 2147483647");
  }
  return fd;
}

/**
 * OXJR 5 op 65559 (Userspace API 158): 1 to 64 sequential non-blocking file operations with at most
 * one trailing durability barrier (`fdatasync` or `fsync`).
 */
export function fileBatchOperation(ops: readonly LinuxFileBatchOp[]): LinuxOperation<LinuxFileBatchResult> {
  if (ops.length === 0 || ops.length > MAX_FILE_BATCH_OPS) {
    invalid(`A file batch takes 1 to ${String(MAX_FILE_BATCH_OPS)} operations`);
  }
  const payload = new Writer().u32(ops.length);
  const kinds: LinuxFileBatchOp["kind"][] = [];
  const limits: number[] = [];
  let totalRead = 0, totalWrite = 0;

  for (let index = 0; index < ops.length; index++) {
    const op = ops[index];
    if (op === undefined) invalid("Missing batch operation");
    kinds.push(op.kind);
    switch (op.kind) {
      case "open":
        payload.u32(2).path(op.path).u64(integer(op.flags ?? 0, "open flags", 0)).u64(integer(op.mode ?? 0o666, "open mode", 0));
        limits.push(0);
        break;
      case "close":
        payload.u32(3).u64(checkedFd(op.fd));
        limits.push(0);
        break;
      case "fstat":
        payload.u32(5).u64(checkedFd(op.fd));
        limits.push(144);
        break;
      case "lstat":
        payload.u32(6).path(op.path);
        limits.push(144);
        break;
      case "pread": {
        const count = integer(op.count, "batch pread count", 0, MAX_FILE_BATCH_DATA_BYTES);
        totalRead += count;
        if (totalRead > MAX_FILE_BATCH_DATA_BYTES) invalid("Batch pread total exceeds its byte limit");
        payload.u32(17).u64(checkedFd(op.fd)).u64(count).u64(checkedOffset(op.offset));
        limits.push(count);
        break;
      }
      case "pwrite": {
        totalWrite += op.bytes.byteLength;
        if (totalWrite > MAX_FILE_BATCH_DATA_BYTES) invalid("Batch pwrite total exceeds its byte limit");
        payload.u32(18).u64(checkedFd(op.fd)).blob(op.bytes).u64(checkedOffset(op.offset));
        limits.push(op.bytes.byteLength);
        break;
      }
      case "ftruncate":
        payload.u32(77).u64(checkedFd(op.fd)).u64(checkedLength(op.length));
        limits.push(0);
        break;
      case "fdatasync":
      case "fsync":
        if (index + 1 !== ops.length) invalid(`${op.kind} is only allowed as the final operation of a file batch`);
        payload.u32(op.kind === "fdatasync" ? 75 : 74).u64(checkedFd(op.fd));
        limits.push(0);
        break;
      default: {
        const exhaustive: never = op;
        invalid(`Unknown file batch operation: ${String(exhaustive)}`);
      }
    }
  }

  return operation(JS_FILE_BATCH, payload, result => {
    const reader = new Reader(result.bytes);
    const completed = reader.u32();
    const hasError = reader.u8();
    if (completed > kinds.length || BigInt(completed) !== result.value || (hasError !== 0 && hasError !== 1)) {
      protocol("Invalid file batch reply header");
    }
    let error: { readonly index: number; readonly errno: number } | undefined;
    if (hasError === 1) {
      const errorIndex = reader.u32();
      const errno = reader.u32();
      if (errorIndex !== completed || errorIndex >= kinds.length || errno < 1 || errno > 4095) {
        protocol("Invalid file batch error record");
      }
      error = { index: errorIndex, errno };
    } else if (completed !== kinds.length) {
      protocol("Incomplete file batch reply without error");
    }
    const results: LinuxFileBatchStepResult[] = [];
    for (let index = 0; index < completed; index++) {
      const kind = kinds[index], limit = limits[index] ?? 0;
      if (kind === undefined) protocol("Unexpected batch step kind");
      const stepValue = reader.u64();
      const stepBytes = reader.blob(MAX_FILE_BATCH_DATA_BYTES);
      switch (kind) {
        case "open":
          if (stepBytes.byteLength !== 0 || stepValue > 0x7fff_ffffn) protocol("Invalid batch open result");
          results.push({ kind: "open", fd: descriptor(Number(stepValue)) });
          break;
        case "close":
        case "ftruncate":
        case "fdatasync":
        case "fsync":
          if (stepBytes.byteLength !== 0 || stepValue !== 0n) protocol(`Invalid batch ${kind} result`);
          results.push({ kind });
          break;
        case "fstat":
        case "lstat":
          results.push({ kind, stat: decodeStat({ value: stepValue, bytes: stepBytes }) });
          break;
        case "pread":
          if (stepValue !== BigInt(stepBytes.byteLength) || stepBytes.byteLength > limit) protocol("Invalid batch pread result");
          results.push({ kind: "pread", bytes: stepBytes.slice() });
          break;
        case "pwrite":
          if (stepBytes.byteLength !== 0 || stepValue > BigInt(limit)) protocol("Invalid batch pwrite result");
          results.push({ kind: "pwrite", written: Number(stepValue) });
          break;
      }
    }
    reader.end();
    return error === undefined ? { results } : { results, error };
  });
}
