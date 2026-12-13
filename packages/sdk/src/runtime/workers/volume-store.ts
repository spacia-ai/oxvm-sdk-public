import { VMError } from "../errors.js";
import type { VolumeBackend, VolumeIndexEntry, VolumeIndexManifest } from "./volume-backend.js";
import { applyBatch, normalizeRelative, type BatchContext } from "./volume-batch.js";

/**
 * High-level durable module volume lifecycle owner (`SL-007`).
 *
 * Manages O(1) metadata-only volume open, one-time starter seeding (e.g., copying starter
 * `/workspace/pgdata` files into an unseeded volume on first boot), incremental O(dirty pages)
 * mutation batch commits, orphan blob garbage collection after crashes, and full volume
 * snapshot export/import for ADR 0022 restore points.
 *
 * Commit order: data blobs are written and flushed, then the index is published crash-safely, and
 * only then are blobs the new index no longer references removed. Operations on one store run one
 * at a time; a failed operation restores the in-memory index to the last committed one.
 */

export interface VolumeSeedEntry {
  readonly path: string;
  readonly kind: "file" | "directory" | "symlink";
  readonly mode: number;
  readonly uid: number;
  readonly gid: number;
  readonly atimeNs: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly bytes?: Uint8Array;
  readonly target?: string;
}

export type VolumeMutationOp =
  | { readonly kind: "mkdir"; readonly path: string; readonly mode: number; readonly uid: number; readonly gid: number; readonly nowNs: bigint }
  | { readonly kind: "create-file"; readonly path: string; readonly mode: number; readonly uid: number; readonly gid: number; readonly nowNs: bigint }
  | { readonly kind: "write"; readonly path: string; readonly offset: number; readonly bytes: Uint8Array }
  | { readonly kind: "truncate"; readonly path: string; readonly length: number; readonly nowNs: bigint }
  | { readonly kind: "rename"; readonly from: string; readonly to: string; readonly nowNs: bigint }
  | { readonly kind: "unlink"; readonly path: string }
  | { readonly kind: "chmod"; readonly path: string; readonly mode: number; readonly nowNs: bigint }
  | { readonly kind: "utimes"; readonly path: string; readonly atimeNs: bigint; readonly mtimeNs: bigint; readonly ctimeNs: bigint }
  | { readonly kind: "symlink"; readonly path: string; readonly target: string; readonly mode: number; readonly uid: number; readonly gid: number; readonly nowNs: bigint }
  | { readonly kind: "seed-image-ref"; readonly path: string; readonly mode: number; readonly uid: number; readonly gid: number; readonly size: number; readonly atimeNs: bigint; readonly mtimeNs: bigint; readonly ctimeNs: bigint; readonly imagePath: string; readonly imageSha256: string };

export interface VolumeSnapshotFile {
  readonly entry: VolumeIndexEntry;
  readonly bytes?: Uint8Array<ArrayBuffer>;
}

export interface VolumeSnapshot {
  readonly formatVersion: 1;
  readonly volumeId: string;
  readonly generation: number;
  readonly files: readonly VolumeSnapshotFile[];
}

export class ModuleVolumeStore {
  readonly #volumeId: string;
  readonly #backend: VolumeBackend;
  #entries = new Map<string, VolumeIndexEntry>();
  #generation = 0;
  #nextBlobId = 1;
  #seeded = false;
  #opened = false;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(volumeId: string, backend: VolumeBackend) {
    this.#volumeId = volumeId;
    this.#backend = backend;
  }

  get generation(): number {
    return this.#generation;
  }

  /**
   * Opens the volume in O(1) metadata time. When unseeded and `seed` is provided, populates the
   * volume once from the seed source and marks `seeded: true` so subsequent reloads skip seeding.
   */
  open(seed?: () => Promise<readonly VolumeSeedEntry[]>): Promise<VolumeIndexManifest> {
    return this.#exclusive(() => this.#open(seed));
  }

  readRange(path: string, offset: number, length: number): Promise<Uint8Array<ArrayBuffer>> {
    return this.#exclusive(() => {
      this.#requireOpen();
      const rel = normalizeRelative(path);
      const entry = this.#entries.get(rel);
      if (entry === undefined || entry.kind !== "file" || entry.blobKey === undefined) {
        throw new VMError("STORAGE_NOT_FOUND", `Volume file not found: ${rel}`);
      }
      return this.#backend.readRange(entry.blobKey, offset, length);
    });
  }

  /**
   * Applies a batch of dirty byte ranges and metadata mutations, flushes only touched handles
   * (`O(dirty pages)`), and updates the index only when metadata changed. A batch that fails leaves
   * the last committed index in force, on disk and in memory.
   */
  commitBatch(ops: readonly VolumeMutationOp[]): Promise<number> {
    return this.#exclusive(async () => {
      this.#requireOpen();
      if (ops.length === 0) return this.#generation;
      const committedEntries = new Map(this.#entries);
      const committedGeneration = this.#generation;
      try {
        const { metadataDirty, removedBlobs } = await applyBatch(this.#batchContext(), ops);
        await this.#backend.flushDirty();
        this.#generation += 1;
        if (metadataDirty) await this.#backend.saveIndex(this.#manifest());
        await this.#removeBlobs(removedBlobs);
        return this.#generation;
      } catch (error: unknown) {
        this.#entries = committedEntries;
        this.#generation = committedGeneration;
        throw error;
      }
    });
  }

  exportSnapshot(): Promise<VolumeSnapshot> {
    return this.#exclusive(async () => {
      this.#requireOpen();
      await this.#backend.flushDirty();
      const files: VolumeSnapshotFile[] = [];
      for (const entry of this.#entries.values()) {
        if (entry.kind === "file" && entry.blobKey !== undefined) {
          const bytes = entry.size === 0
            ? new Uint8Array(0)
            : await this.#backend.readRange(entry.blobKey, 0, entry.size);
          files.push({ entry, bytes });
        } else {
          files.push({ entry });
        }
      }
      return { formatVersion: 1, volumeId: this.#volumeId, generation: this.#generation, files };
    });
  }

  /**
   * Replaces the volume's contents with `snapshot`. New blobs are written under fresh keys and the
   * index is switched only once they are durable; the previous contents stay committed until then.
   */
  importSnapshot(snapshot: VolumeSnapshot): Promise<VolumeIndexManifest> {
    return this.#exclusive(async () => {
      if (!this.#opened) await this.#loadCommitted();
      const previous = { entries: this.#entries, generation: this.#generation, seeded: this.#seeded, opened: this.#opened };
      const written: string[] = [];
      const entries = new Map<string, VolumeIndexEntry>();
      try {
        for (const item of snapshot.files) {
          const rel = normalizeRelative(item.entry.path);
          if (item.entry.kind === "file") {
            const blobKey = this.#allocateBlobKey();
            written.push(blobKey);
            const bytes = item.bytes ?? new Uint8Array(0);
            await this.#writeWholeBlob(blobKey, bytes);
            entries.set(rel, { ...item.entry, path: rel, size: bytes.byteLength, blobKey });
          } else {
            entries.set(rel, { ...item.entry, path: rel });
          }
        }
        await this.#backend.flushDirty();
        this.#entries = entries;
        this.#seeded = true;
        this.#generation = Math.max(1, snapshot.generation, previous.generation + 1);
        const manifest = this.#manifest();
        await this.#backend.saveIndex(manifest);
        this.#opened = true;
        await this.#pruneOrphanBlobs();
        return manifest;
      } catch (error: unknown) {
        this.#entries = previous.entries;
        this.#generation = previous.generation;
        this.#seeded = previous.seeded;
        this.#opened = previous.opened;
        await this.#removeBlobs(written);
        throw error;
      }
    });
  }

  close(): Promise<void> {
    return this.#exclusive(async () => {
      this.#opened = false;
      await this.#backend.close();
    });
  }

  #exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(operation);
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async #open(seed?: () => Promise<readonly VolumeSeedEntry[]>): Promise<VolumeIndexManifest> {
    if (this.#opened) return this.#manifest();
    if (await this.#loadCommitted()) {
      await this.#pruneOrphanBlobs();
      this.#opened = true;
      return this.#manifest();
    }

    // Fresh volume: run optional one-time seeding (e.g. starter /workspace/pgdata).
    const entries = new Map<string, VolumeIndexEntry>();
    if (seed !== undefined) {
      for (const item of await seed()) {
        const rel = normalizeRelative(item.path);
        if (rel === "") continue;
        const common = {
          path: rel,
          mode: item.mode,
          uid: item.uid,
          gid: item.gid,
          atimeNs: item.atimeNs.toString(),
          mtimeNs: item.mtimeNs.toString(),
          ctimeNs: item.ctimeNs.toString(),
        };
        if (item.kind === "file") {
          const blobKey = this.#allocateBlobKey();
          const bytes = item.bytes ?? new Uint8Array(0);
          await this.#writeWholeBlob(blobKey, bytes);
          entries.set(rel, { ...common, kind: "file", size: bytes.byteLength, blobKey });
        } else if (item.kind === "directory") {
          entries.set(rel, { ...common, kind: "directory", size: 0 });
        } else {
          const target = item.target ?? "";
          entries.set(rel, { ...common, kind: "symlink", size: target.length, target });
        }
      }
      await this.#backend.flushDirty();
    }
    this.#entries = entries;
    this.#seeded = true;
    this.#generation = 1;
    const manifest = this.#manifest();
    try {
      await this.#backend.saveIndex(manifest);
    } catch (error: unknown) {
      this.#entries = new Map();
      this.#seeded = false;
      this.#generation = 0;
      throw error;
    }
    // Blobs an interrupted earlier seed left behind are not referenced by the new index.
    await this.#pruneOrphanBlobs();
    this.#opened = true;
    return manifest;
  }

  /** Loads the committed index into memory; false when the volume has none yet. */
  async #loadCommitted(): Promise<boolean> {
    const existing = await this.#backend.loadIndex();
    if (existing === undefined) {
      this.#entries = new Map();
      this.#generation = 0;
      this.#nextBlobId = 1;
      this.#seeded = false;
      return false;
    }
    this.#entries = new Map(existing.entries.map(entry => [entry.path, entry]));
    this.#generation = existing.generation;
    this.#nextBlobId = existing.nextBlobId;
    this.#seeded = existing.seeded;
    return true;
  }

  async #writeWholeBlob(blobKey: string, bytes: Uint8Array): Promise<void> {
    await this.#backend.truncateBlob(blobKey, 0);
    if (bytes.byteLength > 0) await this.#backend.writeRanges(blobKey, [{ offset: 0, bytes }]);
  }

  async #removeBlobs(blobKeys: readonly string[]): Promise<void> {
    // Best effort: a blob left behind is unreferenced and pruned the next time the volume opens.
    for (const blobKey of blobKeys) await this.#backend.removeBlob(blobKey).catch(() => undefined);
  }

  #batchContext(): BatchContext {
    return {
      entries: this.#entries,
      backend: this.#backend,
      allocateBlobKey: () => this.#allocateBlobKey(),
    };
  }

  #requireOpen(): void {
    if (!this.#opened) throw new VMError("STORAGE_ERROR", `Module volume ${this.#volumeId} is not open`);
  }

  #allocateBlobKey(): string {
    const id = this.#nextBlobId++;
    return `b${id.toString(16)}`;
  }

  #manifest(): VolumeIndexManifest {
    return {
      formatVersion: 1,
      volumeId: this.#volumeId,
      generation: this.#generation,
      seeded: this.#seeded,
      nextBlobId: this.#nextBlobId,
      entries: Array.from(this.#entries.values()).sort((a, b) => a.path.localeCompare(b.path)),
    };
  }

  async #pruneOrphanBlobs(): Promise<void> {
    const referenced = new Set<string>();
    for (const entry of this.#entries.values()) {
      if (entry.blobKey !== undefined) referenced.add(entry.blobKey);
    }
    await this.#removeBlobs((await this.#backend.listBlobKeys()).filter(blobKey => !referenced.has(blobKey)));
  }
}
