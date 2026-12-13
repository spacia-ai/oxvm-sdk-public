import type { FileDescriptor, LinuxFileBatchOp, LinuxFileBatchResult, LinuxFileBatchStepResult, LinuxSyncFiles } from "../../js-process-types.js";
import { LinuxError } from "../../runtime/js-process/codec.js";
import { MAX_FILE_BATCH_DATA_BYTES, MAX_FILE_BATCH_OPS } from "../../runtime/js-process/file-batch.js";
import type { DirtyExtent } from "./page-cache.js";

const MAX_IO_BYTES = 16 * 1024 * 1024;
const EIO = 5;

/** Host calls `bufferedFs` positional I/O and write-back use; positional and batch methods are used whenever present. */
export type HostIoFiles = Pick<LinuxSyncFiles, "seek" | "read" | "write" | "fsync">
  & Partial<Pick<LinuxSyncFiles, "pread" | "pwrite" | "fdatasync" | "batch">>;

/** One dirty extent of the cached file `key`, written through descriptor `fd`. */
export interface WriteChunk {
  readonly key: string;
  readonly fd: FileDescriptor;
  readonly extent: DirtyExtent;
}

/** A batched extent the host wrote only `written` bytes of. */
export interface ShortWrite {
  readonly chunk: WriteChunk;
  readonly written: number;
}

export type SyncKind = "none" | "data" | "metadata";

export interface HostIo {
  pread(fd: FileDescriptor, count: number, position: number): Uint8Array;
  pwrite(fd: FileDescriptor, bytes: Uint8Array, position: number): number;
  /** Writes `bytes[from..]` at `position + from`, retrying short writes; a zero-byte write fails with EIO. */
  pwriteFully(fd: FileDescriptor, bytes: Uint8Array, position: number, from: number): void;
  /** The host's batch call, counted; undefined when the host has none. */
  readonly batch: ((ops: readonly LinuxFileBatchOp[]) => LinuxFileBatchResult) | undefined;
  /**
   * Marks the written prefix of each batched extent clean and returns the extents the host wrote only
   * partly, so their unwritten suffix stays dirty until it is retried.
   */
  settleBatchedWrites(chunks: readonly WriteChunk[], results: readonly LinuxFileBatchStepResult[]): ShortWrite[];
  /** Writes the chunks (batched when possible), marks them clean, and ends with one durability barrier on `syncFd` unless `sync` is `"none"`. */
  writeBack(chunks: readonly WriteChunk[], sync: SyncKind, syncFd?: FileDescriptor): void;
  counters(): { readonly batchCalls: number; readonly syncBarriers: number };
}

/** Bytes a batched `pwrite` step reports, bounded to the extent it was given. */
function batchWritten(result: LinuxFileBatchStepResult | undefined, requested: number): number {
  if (result?.kind !== "pwrite") return 0;
  return Math.max(0, Math.min(requested, result.written));
}

/** Positional I/O and batched write-back over the host file bridge; `markClean` records extents that reached the host. */
export function hostIo(files: HostIoFiles, markClean: (key: string, offset: number, length: number) => void): HostIo {
  let batchCalls = 0;
  let syncBarriers = 0;
  const hostBatch = files.batch;

  const pread = (fd: FileDescriptor, count: number, position: number): Uint8Array => {
    const bounded = Math.min(count, MAX_IO_BYTES);
    if (files.pread !== undefined) return files.pread(fd, bounded, BigInt(position));
    files.seek(fd, BigInt(position), "start");
    return files.read(fd, bounded);
  };

  const pwrite = (fd: FileDescriptor, bytes: Uint8Array, position: number): number => {
    if (files.pwrite !== undefined) return files.pwrite(fd, bytes, BigInt(position));
    files.seek(fd, BigInt(position), "start");
    return files.write(fd, bytes);
  };

  const pwriteFully = (fd: FileDescriptor, bytes: Uint8Array, position: number, from: number): void => {
    let offset = from;
    while (offset < bytes.byteLength) {
      const wrote = pwrite(fd, bytes.subarray(offset), position + offset);
      if (wrote <= 0) throw new LinuxError(EIO);
      offset += wrote;
    }
  };

  const syncHost = (syncMode: "data" | "metadata", fd: FileDescriptor): void => {
    syncBarriers++;
    if (syncMode === "data" && files.fdatasync !== undefined) files.fdatasync(fd);
    else files.fsync(fd);
  };

  const batch = hostBatch === undefined ? undefined : (ops: readonly LinuxFileBatchOp[]): LinuxFileBatchResult => {
    batchCalls++;
    return hostBatch(ops);
  };

  const settleBatchedWrites = (chunks: readonly WriteChunk[], results: readonly LinuxFileBatchStepResult[]): ShortWrite[] => {
    const short: ShortWrite[] = [];
    const completed = Math.min(results.length, chunks.length);
    for (let index = 0; index < completed; index++) {
      const chunk = chunks[index];
      if (chunk === undefined) continue;
      const requested = chunk.extent.bytes.byteLength;
      const written = batchWritten(results[index], requested);
      markClean(chunk.key, chunk.extent.offset, written);
      if (written < requested) short.push({ chunk, written });
    }
    return short;
  };

  const writeBack = (chunks: readonly WriteChunk[], syncMode: SyncKind, syncFd?: FileDescriptor): void => {
    if (batch !== undefined) {
      let cursor = 0;
      while (cursor < chunks.length || (cursor === chunks.length && syncMode !== "none" && syncFd !== undefined)) {
        const ops: LinuxFileBatchOp[] = [];
        const batchChunks: WriteChunk[] = [];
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
        const reply = batch(ops);
        const short = settleBatchedWrites(batchChunks, reply.results);
        if (reply.error !== undefined) {
          throw new LinuxError(reply.error.errno);
        }
        for (const { chunk, written } of short) {
          pwriteFully(chunk.fd, chunk.extent.bytes, chunk.extent.offset, written);
          markClean(chunk.key, chunk.extent.offset, chunk.extent.bytes.byteLength);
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
      markClean(item.key, item.extent.offset, item.extent.bytes.byteLength);
    }
    if (syncMode !== "none" && syncFd !== undefined) syncHost(syncMode, syncFd);
  };

  return {
    pread,
    pwrite,
    pwriteFully,
    batch,
    settleBatchedWrites,
    writeBack,
    counters: () => ({ batchCalls, syncBarriers }),
  };
}
