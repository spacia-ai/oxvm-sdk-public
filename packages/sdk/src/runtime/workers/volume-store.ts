import { VMError } from "../errors.js";
import type { VolumeBackend, VolumeByteWrite, VolumeIndexEntry, VolumeIndexManifest } from "./volume-backend.js";

/**
 * High-level durable module volume lifecycle owner (`SL-007`).
 *
 * Manages O(1) metadata-only volume open, one-time starter seeding (e.g., copying starter
 * `/workspace/pgdata` files into an unseeded volume on first boot), incremental O(dirty pages)
 * mutation batch commits, orphan blob garbage collection after crashes, and full volume
 * snapshot export/import for ADR 0022 restore points.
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

function normalizeRelative(path: string): string {
  const parts = path.split("/").filter(part => part !== "");
  if (parts.some(part => part === "." || part === ".." || part.includes("\0"))) {
    throw new VMError("INVALID_ARGUMENT", `Invalid relative volume path: ${path}`);
  }
  return parts.join("/");
}

export class ModuleVolumeStore {
  readonly #volumeId: string;
  readonly #backend: VolumeBackend;
  #entries = new Map<string, VolumeIndexEntry>();
  #generation = 0;
  #nextBlobId = 1;
  #seeded = false;
  #opened = false;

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
  async open(seed?: () => Promise<readonly VolumeSeedEntry[]>): Promise<VolumeIndexManifest> {
    if (this.#opened) return this.#manifest();
    const existing = await this.#backend.loadIndex();
    if (existing !== undefined) {
      this.#entries = new Map(existing.entries.map(entry => [entry.path, entry]));
      this.#generation = existing.generation;
      this.#nextBlobId = existing.nextBlobId;
      this.#seeded = existing.seeded;
      await this.#pruneOrphanBlobs();
      this.#opened = true;
      return existing;
    }

    // Fresh volume: run optional one-time seeding (e.g. starter /workspace/pgdata).
    this.#entries.clear();
    this.#generation = 0;
    this.#nextBlobId = 1;
    if (seed !== undefined) {
      const items = await seed();
      for (const item of items) {
        const rel = normalizeRelative(item.path);
        if (rel === "") continue;
        if (item.kind === "file") {
          const blobKey = this.#allocateBlobKey();
          const bytes = item.bytes ?? new Uint8Array(0);
          const size = bytes.byteLength > 0
            ? await this.#backend.writeRanges(blobKey, [{ offset: 0, bytes }])
            : 0;
          if (bytes.byteLength === 0) await this.#backend.truncateBlob(blobKey, 0);
          this.#entries.set(rel, {
            path: rel,
            kind: "file",
            mode: item.mode,
            uid: item.uid,
            gid: item.gid,
            size,
            atimeNs: item.atimeNs.toString(),
            mtimeNs: item.mtimeNs.toString(),
            ctimeNs: item.ctimeNs.toString(),
            blobKey,
          });
        } else if (item.kind === "directory") {
          this.#entries.set(rel, {
            path: rel,
            kind: "directory",
            mode: item.mode,
            uid: item.uid,
            gid: item.gid,
            size: 0,
            atimeNs: item.atimeNs.toString(),
            mtimeNs: item.mtimeNs.toString(),
            ctimeNs: item.ctimeNs.toString(),
          });
        } else {
          this.#entries.set(rel, {
            path: rel,
            kind: "symlink",
            mode: item.mode,
            uid: item.uid,
            gid: item.gid,
            size: (item.target ?? "").length,
            atimeNs: item.atimeNs.toString(),
            mtimeNs: item.mtimeNs.toString(),
            ctimeNs: item.ctimeNs.toString(),
            target: item.target ?? "",
          });
        }
      }
      await this.#backend.flushDirty();
    }
    this.#seeded = true;
    this.#generation = 1;
    const manifest = this.#manifest();
    await this.#backend.saveIndex(manifest);
    this.#opened = true;
    return manifest;
  }

  async readRange(path: string, offset: number, length: number): Promise<Uint8Array<ArrayBuffer>> {
    this.#requireOpen();
    const rel = normalizeRelative(path);
    const entry = this.#entries.get(rel);
    if (entry === undefined || entry.kind !== "file" || entry.blobKey === undefined) {
      throw new VMError("STORAGE_NOT_FOUND", `Volume file not found: ${rel}`);
    }
    return this.#backend.readRange(entry.blobKey, offset, length);
  }

  /**
   * Applies a batch of dirty byte ranges and metadata mutations, flushes only touched handles
   * (`O(dirty pages)`), and updates `index.json` only when metadata changed.
   */
  async commitBatch(ops: readonly VolumeMutationOp[]): Promise<number> {
    this.#requireOpen();
    if (ops.length === 0) return this.#generation;

    let metadataDirty = false;
    const pendingWrites = new Map<string, VolumeByteWrite[]>();
    const removedBlobs: string[] = [];

    const flushQueuedWritesFor = async (path: string): Promise<void> => {
      const queued = pendingWrites.get(path);
      if (queued === undefined || queued.length === 0) return;
      pendingWrites.delete(path);
      const entry = this.#entries.get(path);
      if (entry === undefined || entry.kind !== "file" || entry.blobKey === undefined) return;
      const newSize = await this.#backend.writeRanges(entry.blobKey, queued);
      if (newSize !== entry.size) {
        this.#entries.set(path, { ...entry, size: newSize });
        metadataDirty = true;
      }
    };

    for (const op of ops) {
      switch (op.kind) {
        case "mkdir": {
          const rel = normalizeRelative(op.path);
          this.#entries.set(rel, {
            path: rel,
            kind: "directory",
            mode: op.mode,
            uid: op.uid,
            gid: op.gid,
            size: 0,
            atimeNs: op.nowNs.toString(),
            mtimeNs: op.nowNs.toString(),
            ctimeNs: op.nowNs.toString(),
          });
          metadataDirty = true;
          break;
        }
        case "create-file": {
          const rel = normalizeRelative(op.path);
          const previous = this.#entries.get(rel);
          if (previous?.blobKey !== undefined) removedBlobs.push(previous.blobKey);
          const blobKey = this.#allocateBlobKey();
          await this.#backend.truncateBlob(blobKey, 0);
          this.#entries.set(rel, {
            path: rel,
            kind: "file",
            mode: op.mode,
            uid: op.uid,
            gid: op.gid,
            size: 0,
            atimeNs: op.nowNs.toString(),
            mtimeNs: op.nowNs.toString(),
            ctimeNs: op.nowNs.toString(),
            blobKey,
          });
          metadataDirty = true;
          break;
        }
        case "write": {
          const rel = normalizeRelative(op.path);
          const list = pendingWrites.get(rel) ?? [];
          list.push({ offset: op.offset, bytes: op.bytes });
          pendingWrites.set(rel, list);
          break;
        }
        case "truncate": {
          const rel = normalizeRelative(op.path);
          await flushQueuedWritesFor(rel);
          const entry = this.#entries.get(rel);
          if (entry === undefined || entry.kind !== "file" || entry.blobKey === undefined) {
            throw new VMError("STORAGE_NOT_FOUND", `Cannot truncate missing volume file: ${rel}`);
          }
          await this.#backend.truncateBlob(entry.blobKey, op.length);
          this.#entries.set(rel, { ...entry, size: op.length, mtimeNs: op.nowNs.toString(), ctimeNs: op.nowNs.toString() });
          metadataDirty = true;
          break;
        }
        case "rename": {
          const from = normalizeRelative(op.from), to = normalizeRelative(op.to);
          await flushQueuedWritesFor(from);
          await flushQueuedWritesFor(to);
          const source = this.#entries.get(from);
          if (source === undefined) throw new VMError("STORAGE_NOT_FOUND", `Cannot rename missing path: ${from}`);
          const replaced = this.#entries.get(to);
          if (replaced?.blobKey !== undefined) removedBlobs.push(replaced.blobKey);
          this.#entries.delete(from);
          this.#entries.set(to, { ...source, path: to, ctimeNs: op.nowNs.toString() });
          if (source.kind === "directory") {
            const prefix = `${from}/`;
            for (const childPath of Array.from(this.#entries.keys())) {
              if (childPath.startsWith(prefix)) {
                await flushQueuedWritesFor(childPath);
                // The flush replaces the child's entry with its written size, so the entry is read after it.
                const child = this.#entries.get(childPath);
                if (child === undefined) continue;
                const movedPath = `${to}/${childPath.slice(prefix.length)}`;
                this.#entries.delete(childPath);
                this.#entries.set(movedPath, { ...child, path: movedPath });
              }
            }
          }
          metadataDirty = true;
          break;
        }
        case "unlink": {
          const rel = normalizeRelative(op.path);
          pendingWrites.delete(rel);
          const entry = this.#entries.get(rel);
          if (entry !== undefined) {
            if (entry.blobKey !== undefined) removedBlobs.push(entry.blobKey);
            this.#entries.delete(rel);
            metadataDirty = true;
          }
          break;
        }
        case "chmod": {
          const rel = normalizeRelative(op.path);
          const entry = this.#entries.get(rel);
          if (entry !== undefined) {
            this.#entries.set(rel, { ...entry, mode: op.mode, ctimeNs: op.nowNs.toString() });
            metadataDirty = true;
          }
          break;
        }
        case "utimes": {
          const rel = normalizeRelative(op.path);
          const entry = this.#entries.get(rel);
          if (entry !== undefined) {
            this.#entries.set(rel, {
              ...entry,
              atimeNs: op.atimeNs.toString(),
              mtimeNs: op.mtimeNs.toString(),
              ctimeNs: op.ctimeNs.toString(),
            });
            metadataDirty = true;
          }
          break;
        }
        case "symlink": {
          const rel = normalizeRelative(op.path);
          this.#entries.set(rel, {
            path: rel,
            kind: "symlink",
            mode: op.mode,
            uid: op.uid,
            gid: op.gid,
            size: op.target.length,
            atimeNs: op.nowNs.toString(),
            mtimeNs: op.nowNs.toString(),
            ctimeNs: op.nowNs.toString(),
            target: op.target,
          });
          metadataDirty = true;
          break;
        }
        case "seed-image-ref": {
          const rel = normalizeRelative(op.path);
          const previous = this.#entries.get(rel);
          if (previous?.blobKey !== undefined) removedBlobs.push(previous.blobKey);
          this.#entries.set(rel, {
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
          metadataDirty = true;
          break;
        }
      }
    }

    for (const path of Array.from(pendingWrites.keys())) {
      await flushQueuedWritesFor(path);
    }

    await this.#backend.flushDirty();
    this.#generation += 1;
    if (metadataDirty) {
      await this.#backend.saveIndex(this.#manifest());
    }
    for (const blobKey of removedBlobs) {
      await this.#backend.removeBlob(blobKey).catch(() => undefined);
    }
    return this.#generation;
  }

  async exportSnapshot(): Promise<VolumeSnapshot> {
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
  }

  async importSnapshot(snapshot: VolumeSnapshot): Promise<VolumeIndexManifest> {
    await this.#backend.deleteAll();
    this.#entries.clear();
    this.#nextBlobId = 1;
    for (const item of snapshot.files) {
      const rel = normalizeRelative(item.entry.path);
      if (item.entry.kind === "file") {
        const blobKey = this.#allocateBlobKey();
        const bytes = item.bytes ?? new Uint8Array(0);
        if (bytes.byteLength > 0) await this.#backend.writeRanges(blobKey, [{ offset: 0, bytes }]);
        else await this.#backend.truncateBlob(blobKey, 0);
        this.#entries.set(rel, { ...item.entry, path: rel, size: bytes.byteLength, blobKey });
      } else {
        this.#entries.set(rel, { ...item.entry, path: rel });
      }
    }
    await this.#backend.flushDirty();
    this.#seeded = true;
    this.#generation = Math.max(1, snapshot.generation);
    const manifest = this.#manifest();
    await this.#backend.saveIndex(manifest);
    this.#opened = true;
    return manifest;
  }

  async close(): Promise<void> {
    this.#opened = false;
    await this.#backend.close();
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
    for (const blobKey of await this.#backend.listBlobKeys()) {
      if (!referenced.has(blobKey)) {
        await this.#backend.removeBlob(blobKey).catch(() => undefined);
      }
    }
  }
}
