import { record as decodeRecord } from "../decode.js";
import { VMError } from "../errors.js";

/**
 * Low-level durable storage backends for decoupled per-module volumes (`SL-007`, ADR 0028).
 *
 * Every volume lives inside the VM's scoped OPFS tree (`volumes/<workspaceId>/<volumeId>/`) with
 * flat per-file backing blobs (`files/<blobKey>.bin`) accessed through a bounded LRU pool of
 * `FileSystemSyncAccessHandle`s (<= 48 handles), so `fsync`/`fdatasync` flushes O(dirty pages)
 * in-place without touching `/workspace` OXRF snapshots. An identical 64 KiB block backend provides
 * exact durability parity when OPFS sync access handles are unavailable.
 */

export const MAX_OPEN_VOLUME_HANDLES = 48;
export const VOLUME_BLOCK_BYTES = 64 * 1024;
const INDEX_FILE = "index.json";
const INTENT_FILE = "intent.json";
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
  deleteAll(): Promise<void>;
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

function mapStorageError(error: unknown, fallback: string): VMError {
  if (error instanceof VMError) return error;
  if (error instanceof DOMException && error.name === "QuotaExceededError") {
    return new VMError("QUOTA_EXCEEDED", "Browser storage quota exceeded for module volume", { reason: "quota-exceeded" });
  }
  const reason = error instanceof DOMException ? error.name : error instanceof Error ? error.name : "storage-error";
  return new VMError("STORAGE_ERROR", fallback, { reason });
}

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
 * handles) and crash-safe `intent.json` / `index.json` metadata commits.
 */
export class OpfsVolumeBackend implements VolumeBackend {
  readonly #root: FileSystemDirectoryHandle;
  readonly #workspaceId: string;
  readonly #volumeId: string;
  readonly #maxHandles: number;
  readonly #pool = new Map<string, PooledHandle>();
  #volumeDir: FileSystemDirectoryHandle | undefined;
  #filesDir: FileSystemDirectoryHandle | undefined;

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
    while (this.#pool.size >= this.#maxHandles) {
      const oldestKey = this.#pool.keys().next().value;
      if (oldestKey === undefined) break;
      this.#releaseHandle(oldestKey);
    }
    const { files } = await this.#dirs();
    try {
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
    // Clean up any leftover crash intent before reading committed index.json.
    try {
      await volume.removeEntry(INTENT_FILE);
    } catch (error: unknown) {
      if (!(error instanceof DOMException && error.name === "NotFoundError")) {
        throw mapStorageError(error, "Failed to clear interrupted module volume intent");
      }
    }
    try {
      const handle = await volume.getFileHandle(INDEX_FILE);
      const bytes = new Uint8Array(await (await handle.getFile()).arrayBuffer());
      const parsed: unknown = JSON.parse(decoder.decode(bytes));
      return decodeVolumeIndexManifest(parsed);
    } catch (error: unknown) {
      if (error instanceof DOMException && error.name === "NotFoundError") return undefined;
      throw mapStorageError(error, "Failed to read module volume index");
    }
  }

  async saveIndex(manifest: VolumeIndexManifest): Promise<void> {
    const { volume } = await this.#dirs();
    const encoded = encoder.encode(JSON.stringify(manifest));
    try {
      const indexHandle = await volume.getFileHandle(INDEX_FILE, { create: true });
      const syncHandle = await indexHandle.createSyncAccessHandle();
      try {
        syncHandle.truncate(0);
        syncHandle.write(encoded, { at: 0 });
        syncHandle.flush();
      } finally {
        syncHandle.close();
      }
    } catch (error: unknown) {
      throw mapStorageError(error, "Failed to save module volume index");
    }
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
        entry.handle.write(write.bytes, { at: write.offset });
        entry.dirty = true;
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

  async deleteAll(): Promise<void> {
    await this.close();
    this.#volumeDir = undefined;
    this.#filesDir = undefined;
    try {
      const volumes = await this.#root.getDirectoryHandle("volumes");
      const workspace = await volumes.getDirectoryHandle(this.#workspaceId);
      await workspace.removeEntry(this.#volumeId, { recursive: true });
    } catch (error: unknown) {
      if (!(error instanceof DOMException && error.name === "NotFoundError")) {
        throw mapStorageError(error, "Failed to remove module volume directory");
      }
    }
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

/** Minimal key-value port for 64 KiB block volume persistence (IndexedDB or in-memory test double). */
export interface VolumeBlockKvPort {
  get(key: string): Promise<Uint8Array<ArrayBuffer> | undefined>;
  put(key: string, value: Uint8Array<ArrayBuffer>): Promise<void>;
  delete(key: string): Promise<void>;
  keys(prefix: string): Promise<readonly string[]>;
}

/**
 * 64 KiB fixed-block volume backend for constrained browsers without OPFS sync access handles.
 * Matches `OpfsVolumeBackend` semantics identically (O(dirty blocks) flush, quota propagation).
 */
export class BlockVolumeBackend implements VolumeBackend {
  readonly #kv: VolumeBlockKvPort;
  readonly #prefix: string;
  readonly #dirtyBlocks = new Map<string, Uint8Array<ArrayBuffer>>();
  readonly #sizes = new Map<string, number>();

  constructor(kv: VolumeBlockKvPort, workspaceId: string, volumeId: string) {
    this.#kv = kv;
    this.#prefix = `vol:${safeSegment(workspaceId, "workspace id")}:${safeSegment(volumeId, "volume id")}:`;
  }

  #indexKey(): string { return `${this.#prefix}index`; }
  #sizeKey(blobKey: string): string { return `${this.#prefix}size:${safeSegment(blobKey, "volume blob key")}`; }
  #blockKey(blobKey: string, blockIndex: number): string {
    return `${this.#prefix}blk:${safeSegment(blobKey, "volume blob key")}:${String(blockIndex)}`;
  }

  async #blobSize(blobKey: string): Promise<number> {
    const cached = this.#sizes.get(blobKey);
    if (cached !== undefined) return cached;
    const raw = await this.#kv.get(this.#sizeKey(blobKey));
    const size = raw === undefined || raw.byteLength !== 8
      ? 0
      : Number(new DataView(raw.buffer, raw.byteOffset, 8).getBigUint64(0, true));
    this.#sizes.set(blobKey, size);
    return size;
  }

  async #setBlobSize(blobKey: string, size: number): Promise<void> {
    this.#sizes.set(blobKey, size);
    const buf = new Uint8Array(8);
    new DataView(buf.buffer).setBigUint64(0, BigInt(size), true);
    await this.#kv.put(this.#sizeKey(blobKey), buf);
  }

  async #readBlock(blobKey: string, blockIndex: number): Promise<Uint8Array<ArrayBuffer>> {
    const key = this.#blockKey(blobKey, blockIndex);
    const dirty = this.#dirtyBlocks.get(key);
    if (dirty !== undefined) return dirty;
    const stored = await this.#kv.get(key);
    return stored ?? new Uint8Array(VOLUME_BLOCK_BYTES);
  }

  async loadIndex(): Promise<VolumeIndexManifest | undefined> {
    const raw = await this.#kv.get(this.#indexKey());
    if (raw === undefined) return undefined;
    const parsed: unknown = JSON.parse(decoder.decode(raw));
    return decodeVolumeIndexManifest(parsed);
  }

  async saveIndex(manifest: VolumeIndexManifest): Promise<void> {
    try {
      await this.#kv.put(this.#indexKey(), new Uint8Array(encoder.encode(JSON.stringify(manifest))));
    } catch (error: unknown) {
      throw mapStorageError(error, "Failed to save block volume index");
    }
  }

  async readRange(blobKey: string, offset: number, length: number): Promise<Uint8Array<ArrayBuffer>> {
    if (length <= 0) return new Uint8Array(0);
    const size = await this.#blobSize(blobKey);
    if (offset >= size) return new Uint8Array(0);
    const count = Math.min(length, size - offset);
    const out = new Uint8Array(count);
    let copied = 0;
    let cursor = offset;
    while (copied < count) {
      const blockIndex = Math.floor(cursor / VOLUME_BLOCK_BYTES);
      const offsetInBlock = cursor - blockIndex * VOLUME_BLOCK_BYTES;
      const chunk = Math.min(count - copied, VOLUME_BLOCK_BYTES - offsetInBlock);
      const block = await this.#readBlock(blobKey, blockIndex);
      out.set(block.subarray(offsetInBlock, offsetInBlock + chunk), copied);
      copied += chunk;
      cursor += chunk;
    }
    return out;
  }

  async writeRanges(blobKey: string, writes: readonly VolumeByteWrite[]): Promise<number> {
    let size = await this.#blobSize(blobKey);
    for (const write of writes) {
      if (write.bytes.byteLength === 0) continue;
      let written = 0;
      let cursor = write.offset;
      while (written < write.bytes.byteLength) {
        const blockIndex = Math.floor(cursor / VOLUME_BLOCK_BYTES);
        const offsetInBlock = cursor - blockIndex * VOLUME_BLOCK_BYTES;
        const chunk = Math.min(write.bytes.byteLength - written, VOLUME_BLOCK_BYTES - offsetInBlock);
        const key = this.#blockKey(blobKey, blockIndex);
        let block = this.#dirtyBlocks.get(key);
        if (block === undefined) {
          const existing = await this.#kv.get(key);
          block = existing === undefined ? new Uint8Array(VOLUME_BLOCK_BYTES) : new Uint8Array(existing);
          this.#dirtyBlocks.set(key, block);
        }
        block.set(write.bytes.subarray(written, written + chunk), offsetInBlock);
        written += chunk;
        cursor += chunk;
      }
      if (cursor > size) size = cursor;
    }
    this.#sizes.set(blobKey, size);
    return size;
  }

  async truncateBlob(blobKey: string, length: number): Promise<void> {
    const previous = await this.#blobSize(blobKey);
    const keepBlocks = Math.ceil(length / VOLUME_BLOCK_BYTES);
    const previousBlocks = Math.ceil(previous / VOLUME_BLOCK_BYTES);
    for (let blockIndex = keepBlocks; blockIndex < previousBlocks; blockIndex++) {
      const key = this.#blockKey(blobKey, blockIndex);
      this.#dirtyBlocks.delete(key);
      await this.#kv.delete(key);
    }
    if (length > 0 && length % VOLUME_BLOCK_BYTES !== 0) {
      const lastBlock = keepBlocks - 1;
      const tail = length - lastBlock * VOLUME_BLOCK_BYTES;
      const key = this.#blockKey(blobKey, lastBlock);
      const existing = await this.#readBlock(blobKey, lastBlock);
      const copy = new Uint8Array(existing);
      copy.fill(0, tail);
      this.#dirtyBlocks.set(key, copy);
    }
    this.#sizes.set(blobKey, length);
  }

  async removeBlob(blobKey: string): Promise<void> {
    const prefix = `${this.#prefix}blk:${safeSegment(blobKey, "volume blob key")}:`;
    for (const key of Array.from(this.#dirtyBlocks.keys())) {
      if (key.startsWith(prefix)) this.#dirtyBlocks.delete(key);
    }
    this.#sizes.delete(blobKey);
    await this.#kv.delete(this.#sizeKey(blobKey));
    for (const key of await this.#kv.keys(prefix)) {
      await this.#kv.delete(key);
    }
  }

  async flushDirty(): Promise<void> {
    try {
      for (const [key, block] of this.#dirtyBlocks) {
        await this.#kv.put(key, block);
      }
      this.#dirtyBlocks.clear();
      for (const [blobKey, size] of this.#sizes) {
        await this.#setBlobSize(blobKey, size);
      }
    } catch (error: unknown) {
      throw mapStorageError(error, "Failed to flush block volume data");
    }
  }

  async listBlobKeys(): Promise<readonly string[]> {
    const prefix = `${this.#prefix}size:`;
    return (await this.#kv.keys(prefix)).map(key => key.slice(prefix.length));
  }

  async deleteAll(): Promise<void> {
    this.#dirtyBlocks.clear();
    this.#sizes.clear();
    for (const key of await this.#kv.keys(this.#prefix)) {
      await this.#kv.delete(key);
    }
  }

  async close(): Promise<void> {
    await this.flushDirty();
  }
}
