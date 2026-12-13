import { VMError } from "../errors.js";
import type { VolumeBackend, VolumeByteWrite, VolumeIndexEntry } from "./volume-backend.js";
import type { VolumeMutationOp } from "./volume-store.js";

/**
 * Applies one `OXVB` dirty batch to a module volume's in-memory index and its blobs (`SL-007`).
 *
 * Byte writes are queued per path and written before any operation that changes which blob the
 * path names; an operation that replaces or removes a file drops the writes queued for it, and its
 * blob is returned in `removedBlobs` for the caller to delete only after the new index is durable.
 * The caller (`ModuleVolumeStore`) owns rollback: this module mutates `entries` in place.
 */

export interface BatchContext {
  readonly entries: Map<string, VolumeIndexEntry>;
  readonly backend: VolumeBackend;
  readonly allocateBlobKey: () => string;
}

export interface BatchResult {
  readonly metadataDirty: boolean;
  readonly removedBlobs: readonly string[];
}

export function normalizeRelative(path: string): string {
  const parts = path.split("/").filter(part => part !== "");
  if (parts.some(part => part === "." || part === ".." || part.includes("\0"))) {
    throw new VMError("INVALID_ARGUMENT", `Invalid relative volume path: ${path}`);
  }
  return parts.join("/");
}

class BatchApplier {
  readonly #context: BatchContext;
  readonly #pendingWrites = new Map<string, VolumeByteWrite[]>();
  readonly #removedBlobs: string[] = [];
  #metadataDirty = false;

  constructor(context: BatchContext) {
    this.#context = context;
  }

  get #entries(): Map<string, VolumeIndexEntry> {
    return this.#context.entries;
  }

  async run(ops: readonly VolumeMutationOp[]): Promise<BatchResult> {
    for (const op of ops) await this.#apply(op);
    for (const path of Array.from(this.#pendingWrites.keys())) await this.#flushQueuedWrites(path);
    return { metadataDirty: this.#metadataDirty, removedBlobs: this.#removedBlobs };
  }

  async #apply(op: VolumeMutationOp): Promise<void> {
    switch (op.kind) {
      case "mkdir": {
        const rel = this.#replace(op.path);
        const now = op.nowNs.toString();
        this.#set({ path: rel, kind: "directory", mode: op.mode, uid: op.uid, gid: op.gid, size: 0, atimeNs: now, mtimeNs: now, ctimeNs: now });
        return;
      }
      case "create-file": {
        const rel = this.#replace(op.path);
        const blobKey = this.#context.allocateBlobKey();
        await this.#context.backend.truncateBlob(blobKey, 0);
        const now = op.nowNs.toString();
        this.#set({ path: rel, kind: "file", mode: op.mode, uid: op.uid, gid: op.gid, size: 0, atimeNs: now, mtimeNs: now, ctimeNs: now, blobKey });
        return;
      }
      case "write": {
        const rel = normalizeRelative(op.path);
        const list = this.#pendingWrites.get(rel) ?? [];
        list.push({ offset: op.offset, bytes: op.bytes });
        this.#pendingWrites.set(rel, list);
        return;
      }
      case "truncate": {
        const rel = normalizeRelative(op.path);
        await this.#flushQueuedWrites(rel);
        const entry = this.#file(rel, "truncate");
        await this.#context.backend.truncateBlob(entry.blobKey, op.length);
        this.#set({ ...entry, size: op.length, mtimeNs: op.nowNs.toString(), ctimeNs: op.nowNs.toString() });
        return;
      }
      case "rename":
        await this.#rename(normalizeRelative(op.from), normalizeRelative(op.to), op.nowNs);
        return;
      case "unlink": {
        const rel = normalizeRelative(op.path);
        if (this.#entries.has(rel)) {
          this.#replace(rel);
          this.#entries.delete(rel);
          this.#metadataDirty = true;
        } else {
          this.#pendingWrites.delete(rel);
        }
        return;
      }
      case "chmod": {
        const entry = this.#entries.get(normalizeRelative(op.path));
        if (entry !== undefined) this.#set({ ...entry, mode: op.mode, ctimeNs: op.nowNs.toString() });
        return;
      }
      case "utimes": {
        const entry = this.#entries.get(normalizeRelative(op.path));
        if (entry !== undefined) {
          this.#set({ ...entry, atimeNs: op.atimeNs.toString(), mtimeNs: op.mtimeNs.toString(), ctimeNs: op.ctimeNs.toString() });
        }
        return;
      }
      case "symlink": {
        const rel = this.#replace(op.path);
        const now = op.nowNs.toString();
        this.#set({ path: rel, kind: "symlink", mode: op.mode, uid: op.uid, gid: op.gid, size: op.target.length, atimeNs: now, mtimeNs: now, ctimeNs: now, target: op.target });
        return;
      }
      case "seed-image-ref": {
        const rel = this.#replace(op.path);
        this.#set({
          path: rel,
          kind: "image-ref",
          mode: op.mode,
          uid: op.uid,
          gid: op.gid,
          size: op.size,
          atimeNs: op.atimeNs.toString(),
          mtimeNs: op.mtimeNs.toString(),
          ctimeNs: op.ctimeNs.toString(),
          imagePath: op.imagePath,
          imageSha256: op.imageSha256,
        });
        return;
      }
    }
  }

  async #rename(from: string, to: string, nowNs: bigint): Promise<void> {
    await this.#flushQueuedWrites(from);
    const source = this.#entries.get(from);
    if (source === undefined) throw new VMError("STORAGE_NOT_FOUND", `Cannot rename missing path: ${from}`);
    // rename(2) of a path onto itself changes nothing.
    if (from === to) return;
    this.#replace(to);
    this.#entries.delete(from);
    this.#set({ ...source, path: to, ctimeNs: nowNs.toString() });
    if (source.kind !== "directory") return;
    const prefix = `${from}/`;
    for (const childPath of Array.from(this.#entries.keys())) {
      if (!childPath.startsWith(prefix)) continue;
      await this.#flushQueuedWrites(childPath);
      // The flush replaces the child's entry with its written size, so the entry is read after it.
      const child = this.#entries.get(childPath);
      if (child === undefined) continue;
      const movedPath = `${to}/${childPath.slice(prefix.length)}`;
      this.#entries.delete(childPath);
      this.#entries.set(movedPath, { ...child, path: movedPath });
    }
  }

  /**
   * Prepares `path` to be replaced or removed: writes queued for the old file are dropped and its
   * blob is released once the batch commits.
   */
  #replace(path: string): string {
    const rel = normalizeRelative(path);
    this.#pendingWrites.delete(rel);
    const previous = this.#entries.get(rel);
    if (previous?.blobKey !== undefined) this.#removedBlobs.push(previous.blobKey);
    return rel;
  }

  #set(entry: VolumeIndexEntry): void {
    this.#entries.set(entry.path, entry);
    this.#metadataDirty = true;
  }

  #file(rel: string, operation: string): VolumeIndexEntry & { readonly blobKey: string } {
    const entry = this.#entries.get(rel);
    if (entry === undefined || entry.kind !== "file" || entry.blobKey === undefined) {
      throw new VMError("STORAGE_NOT_FOUND", `Cannot ${operation} missing volume file: ${rel}`);
    }
    return { ...entry, blobKey: entry.blobKey };
  }

  async #flushQueuedWrites(path: string): Promise<void> {
    const queued = this.#pendingWrites.get(path);
    if (queued === undefined || queued.length === 0) return;
    this.#pendingWrites.delete(path);
    // A write the index cannot place would be acknowledged but lost: refuse the batch instead.
    const entry = this.#file(path, "write");
    const newSize = await this.#context.backend.writeRanges(entry.blobKey, queued);
    if (newSize !== entry.size) this.#set({ ...entry, size: newSize });
  }
}

export function applyBatch(context: BatchContext, ops: readonly VolumeMutationOp[]): Promise<BatchResult> {
  return new BatchApplier(context).run(ops);
}
