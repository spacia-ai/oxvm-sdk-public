import { record as decodeRecord } from "../decode.js";
import { VMError } from "../errors.js";
import { readSlottedRecord, removeLegacyRecord, storageFailure, writeSlottedRecord } from "./volume-slots.js";

/**
 * Low-level durable storage backends for decoupled per-module volumes (`SL-007`, ADR 0028).
 *
 * Every volume lives inside the VM's scoped OPFS tree (`volumes/<workspaceId>/<volumeId>/`) with
 * flat per-file backing blobs (`files/<blobKey>.bin`) accessed through a bounded LRU pool of
 * `FileSystemSyncAccessHandle`s (<= 48 handles), so `fsync`/`fdatasync` flushes O(dirty pages)
 * in-place without touching `/workspace` OXRF snapshots. The index is replaced crash-safely through
 * two alternating copies (`volume-slots.ts`). Without OPFS there is no volume backend: durable
 * mounts are refused (`storage-volumes.ts`) rather than kept in memory.
 */

export const MAX_OPEN_VOLUME_HANDLES = 48;
const INDEX_RECORD = "index";
/** The single-file index of builds before the two-copy layout; read only when no copy exists. */
const LEGACY_INDEX_FILE = "index.json";
const FILES_DIR = "files";
const SAFE_SEGMENT = /^[A-Za-z0-9._-]{1,128}$/u;

export interface VolumeIndexEntry {
  readonly path: string;
  readonly kind: "file" | "directory" | "symlink" | "image-ref";
  readonly mode: number;
  readonly uid: number;
  readonly gid: number;
  readonly size: number;
  readonly atimeNs: string;
  readonly mtimeNs: string;
  readonly ctimeNs: string;
  readonly blobKey?: string;
  readonly target?: string;
  readonly imagePath?: string;
  readonly imageSha256?: string;
}

export interface VolumeIndexManifest {
  readonly formatVersion: 1;
  readonly volumeId: string;
  readonly generation: number;
  readonly seeded: boolean;
  readonly nextBlobId: number;
  readonly entries: readonly VolumeIndexEntry[];
}

export interface VolumeByteWrite {
  readonly offset: number;
  readonly bytes: Uint8Array;
}

export interface VolumeBackend {
  loadIndex(): Promise<VolumeIndexManifest | undefined>;
  saveIndex(manifest: VolumeIndexManifest): Promise<void>;
  readRange(blobKey: string, offset: number, length: number): Promise<Uint8Array<ArrayBuffer>>;
  writeRanges(blobKey: string, writes: readonly VolumeByteWrite[]): Promise<number>;
  truncateBlob(blobKey: string, length: number): Promise<void>;
  removeBlob(blobKey: string): Promise<void>;
  flushDirty(): Promise<void>;
  listBlobKeys(): Promise<readonly string[]>;
  close(): Promise<void>;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function safeSegment(value: string, label: string): string {
  if (!SAFE_SEGMENT.test(value) || value === "." || value === "..") {
    throw new VMError("INVALID_ARGUMENT", `Invalid ${label}`);
  }
  return value;
}

const mapStorageError = storageFailure;

export function decodeVolumeIndexManifest(input: unknown): VolumeIndexManifest {
  let manifestRecord: Readonly<Record<string, unknown>>;
  try {
    manifestRecord = decodeRecord(input, "module volume index");
  } catch {
    throw new VMError("STORAGE_ERROR", "Corrupt module volume index", { reason: "corrupt-volume-index" });
  }
  const formatVersion = manifestRecord["formatVersion"];
  const volumeId = manifestRecord["volumeId"];
  const generation = manifestRecord["generation"];
  const seeded = manifestRecord["seeded"];
  const nextBlobId = manifestRecord["nextBlobId"];
  const rawEntries = manifestRecord["entries"];
  if (
    formatVersion !== 1
    || typeof volumeId !== "string" || volumeId.length === 0
    || typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0
    || typeof seeded !== "boolean"
    || typeof nextBlobId !== "number" || !Number.isSafeInteger(nextBlobId) || nextBlobId < 1
    || !Array.isArray(rawEntries)
  ) {
    throw new VMError("STORAGE_ERROR", "Invalid module volume index header", { reason: "corrupt-volume-index" });
  }
  const entries: VolumeIndexEntry[] = [];
  for (const item of rawEntries as readonly unknown[]) {
    let row: Readonly<Record<string, unknown>>;
    try {
      row = decodeRecord(item, "module volume entry");
    } catch {
      throw new VMError("STORAGE_ERROR", "Invalid module volume entry", { reason: "corrupt-volume-index" });
    }
    const path = row["path"], kind = row["kind"], mode = row["mode"], uid = row["uid"], gid = row["gid"], size = row["size"];
    const atimeNs = row["atimeNs"], mtimeNs = row["mtimeNs"], ctimeNs = row["ctimeNs"];
    const blobKey = row["blobKey"], target = row["target"];
    const imagePath = row["imagePath"], imageSha256 = row["imageSha256"];
    if (
      typeof path !== "string"
      || (kind !== "file" && kind !== "directory" && kind !== "symlink" && kind !== "image-ref")
      || typeof mode !== "number" || !Number.isSafeInteger(mode)
      || typeof uid !== "number" || !Number.isSafeInteger(uid)
      || typeof gid !== "number" || !Number.isSafeInteger(gid)
      || typeof size !== "number" || !Number.isSafeInteger(size) || size < 0
      || typeof atimeNs !== "string" || typeof mtimeNs !== "string" || typeof ctimeNs !== "string"
      || (blobKey !== undefined && typeof blobKey !== "string")
      || (target !== undefined && typeof target !== "string")
      || (imagePath !== undefined && typeof imagePath !== "string")
      || (imageSha256 !== undefined && (typeof imageSha256 !== "string" || !/^[0-9a-f]{64}$/u.test(imageSha256)))
      || (kind === "image-ref" && (typeof imagePath !== "string" || !imagePath.startsWith("/") || typeof imageSha256 !== "string"))
    ) {
      throw new VMError("STORAGE_ERROR", "Malformed module volume entry", { reason: "corrupt-volume-index" });
    }
    entries.push({
      path,
      kind,
      mode,
      uid,
      gid,
      size,
      atimeNs,
      mtimeNs,
      ctimeNs,
      ...(blobKey === undefined ? {} : { blobKey }),
      ...(target === undefined ? {} : { target }),
      ...(imagePath === undefined ? {} : { imagePath }),
      ...(imageSha256 === undefined ? {} : { imageSha256 }),
    });
  }
  return { formatVersion: 1, volumeId, generation, seeded, nextBlobId, entries };
}

interface PooledHandle {
  readonly handle: FileSystemSyncAccessHandle;
  dirty: boolean;
}

/**
 * OPFS-backed durable volume with bounded `FileSystemSyncAccessHandle` LRU pooling (`<= 48` open
 * handles). `saveIndex` publishes a new index copy only after it is complete and flushed, and never
 * overwrites the newest committed copy, so a failed or interrupted commit leaves the previous
 * committed index (and every blob it references) readable.
 */
export class OpfsVolumeBackend implements VolumeBackend {
  readonly #root: FileSystemDirectoryHandle;
  readonly #workspaceId: string;
  readonly #volumeId: string;
  readonly #maxHandles: number;
  readonly #pool = new Map<string, PooledHandle>();
  #volumeDir: FileSystemDirectoryHandle | undefined;
  #filesDir: FileSystemDirectoryHandle | undefined;
  /** Sequence of the newest committed index copy; undefined until read. */
  #indexSequence: number | undefined;

  constructor(
    root: FileSystemDirectoryHandle,
    workspaceId: string,
    volumeId: string,
    maxHandles = MAX_OPEN_VOLUME_HANDLES,
  ) {
    this.#root = root;
    this.#workspaceId = safeSegment(workspaceId, "workspace id");
    this.#volumeId = safeSegment(volumeId, "volume id");
    this.#maxHandles = Math.max(2, Math.min(maxHandles, MAX_OPEN_VOLUME_HANDLES));
  }

  get openHandleCount(): number {
    return this.#pool.size;
  }

  async #dirs(): Promise<{ readonly volume: FileSystemDirectoryHandle; readonly files: FileSystemDirectoryHandle }> {
    if (this.#volumeDir !== undefined && this.#filesDir !== undefined) {
      return { volume: this.#volumeDir, files: this.#filesDir };
    }
    try {
      const volumes = await this.#root.getDirectoryHandle("volumes", { create: true });
      const workspace = await volumes.getDirectoryHandle(this.#workspaceId, { create: true });
      const volume = await workspace.getDirectoryHandle(this.#volumeId, { create: true });
      const files = await volume.getDirectoryHandle(FILES_DIR, { create: true });
      this.#volumeDir = volume;
      this.#filesDir = files;
      return { volume, files };
    } catch (error: unknown) {
      throw mapStorageError(error, "Failed to open module volume OPFS directory");
    }
  }

  async #acquireHandle(blobKey: string, create: boolean): Promise<PooledHandle> {
    const key = safeSegment(blobKey, "volume blob key");
    const existing = this.#pool.get(key);
    if (existing !== undefined) {
      this.#pool.delete(key);
      this.#pool.set(key, existing);
      return existing;
    }
    const { files } = await this.#dirs();
    try {
      while (this.#pool.size >= this.#maxHandles) {
        const oldestKey = this.#pool.keys().next().value;
        if (oldestKey === undefined) break;
        this.#releaseHandle(oldestKey);
      }
      const fileHandle = await files.getFileHandle(`${key}.bin`, { create });
      const syncHandle = await fileHandle.createSyncAccessHandle();
      const entry: PooledHandle = { handle: syncHandle, dirty: false };
      this.#pool.set(key, entry);
      return entry;
    } catch (error: unknown) {
      throw mapStorageError(error, `Failed to acquire sync access handle for ${key}`);
    }
  }

  #releaseHandle(key: string): void {
    const entry = this.#pool.get(key);
    if (entry === undefined) return;
    this.#pool.delete(key);
    try {
      if (entry.dirty) entry.handle.flush();
    } finally {
      entry.handle.close();
    }
  }

  async loadIndex(): Promise<VolumeIndexManifest | undefined> {
    const { volume } = await this.#dirs();
    const record = await readSlottedRecord(volume, INDEX_RECORD, LEGACY_INDEX_FILE);
    this.#indexSequence = record?.sequence ?? 0;
    if (record === undefined) return undefined;
    let parsed: unknown;
    try {
      parsed = JSON.parse(decoder.decode(record.payload));
    } catch {
      throw new VMError("STORAGE_ERROR", "Corrupt module volume index", { reason: "corrupt-volume-index" });
    }
    return decodeVolumeIndexManifest(parsed);
  }

  async saveIndex(manifest: VolumeIndexManifest): Promise<void> {
    const { volume } = await this.#dirs();
    const committed = this.#indexSequence ?? (await readSlottedRecord(volume, INDEX_RECORD, LEGACY_INDEX_FILE))?.sequence ?? 0;
    this.#indexSequence = await writeSlottedRecord(volume, INDEX_RECORD, committed, encoder.encode(JSON.stringify(manifest)));
    if (committed === 0) await removeLegacyRecord(volume, LEGACY_INDEX_FILE);
  }

  async readRange(blobKey: string, offset: number, length: number): Promise<Uint8Array<ArrayBuffer>> {
    if (length <= 0) return new Uint8Array(0);
    const entry = await this.#acquireHandle(blobKey, false);
    try {
      const size = entry.handle.getSize();
      if (offset >= size) return new Uint8Array(0);
      const count = Math.min(length, size - offset);
      const out = new Uint8Array(count);
      const read = entry.handle.read(out, { at: offset });
      return read === count ? out : out.slice(0, read);
    } catch (error: unknown) {
      throw mapStorageError(error, "Failed to read module volume blob range");
    }
  }

  async writeRanges(blobKey: string, writes: readonly VolumeByteWrite[]): Promise<number> {
    const entry = await this.#acquireHandle(blobKey, true);
    try {
      for (const write of writes) {
        if (write.bytes.byteLength === 0) continue;
        entry.dirty = true;
        if (entry.handle.write(write.bytes, { at: write.offset }) !== write.bytes.byteLength) {
          throw new VMError("STORAGE_ERROR", "Short write to module volume blob", { reason: "short-write" });
        }
      }
      return entry.handle.getSize();
    } catch (error: unknown) {
      throw mapStorageError(error, "Failed to write module volume blob range");
    }
  }

  async truncateBlob(blobKey: string, length: number): Promise<void> {
    const entry = await this.#acquireHandle(blobKey, true);
    try {
      entry.handle.truncate(length);
      entry.dirty = true;
    } catch (error: unknown) {
      throw mapStorageError(error, "Failed to truncate module volume blob");
    }
  }

  async removeBlob(blobKey: string): Promise<void> {
    const key = safeSegment(blobKey, "volume blob key");
    this.#releaseHandle(key);
    const { files } = await this.#dirs();
    try {
      await files.removeEntry(`${key}.bin`);
    } catch (error: unknown) {
      if (!(error instanceof DOMException && error.name === "NotFoundError")) {
        throw mapStorageError(error, "Failed to remove module volume blob");
      }
    }
  }

  flushDirty(): Promise<void> {
    try {
      for (const entry of this.#pool.values()) {
        if (entry.dirty) {
          entry.handle.flush();
          entry.dirty = false;
        }
      }
      return Promise.resolve();
    } catch (error: unknown) {
      return Promise.reject(mapStorageError(error, "Failed to flush dirty module volume handles"));
    }
  }

  async listBlobKeys(): Promise<readonly string[]> {
    const { files } = await this.#dirs();
    const keys: string[] = [];
    for await (const [name, handle] of files.entries()) {
      if (handle.kind === "file" && name.endsWith(".bin")) {
        keys.push(name.slice(0, -4));
      }
    }
    return keys;
  }

  close(): Promise<void> {
    const keys = Array.from(this.#pool.keys());
    let firstError: unknown;
    for (const key of keys) {
      try {
        this.#releaseHandle(key);
      } catch (error: unknown) {
        firstError ??= error;
      }
    }
    if (firstError !== undefined) return Promise.reject(mapStorageError(firstError, "Failed to close module volume handles"));
    return Promise.resolve();
  }
}
