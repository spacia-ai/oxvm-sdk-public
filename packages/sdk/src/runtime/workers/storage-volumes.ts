import { record as decodeRecord, string as decodeString } from "../decode.js";
import { VMError } from "../errors.js";
import { OpfsVolumeBackend } from "./volume-backend.js";
import { readSlottedRecord, removeLegacyRecord, storageFailure, writeSlottedRecord } from "./volume-slots.js";
import { ModuleVolumeStore, type VolumeSnapshot } from "./volume-store.js";
import { decodeVolumeDirtyBatch, encodeVolumeMount, volumeNameForMountPath } from "./volume-wire.js";

/**
 * Storage-worker owner for decoupled per-module OPFS volumes (`SL-007`).
 *
 * Persists a tiny registry per workspace under `volumes/<workspaceId>/` listing every durable
 * volume's `{ volumeName, mountPath }`, so warm reloads re-mount volumes in O(1) metadata time
 * before any guest or module runs. The registry is replaced crash-safely (`volume-slots.ts`).
 * Exclusively owns `FileSystemSyncAccessHandle` pools inside `storage.worker` (ADR 0028:
 * `module-frame` never touches OPFS or IndexedDB).
 *
 * Without OPFS (the IndexedDB fallback) there is no durable volume backend: the registry is empty
 * and every durable mount is refused with `FEATURE_NOT_AVAILABLE`, never kept only in memory.
 */

export interface PersistedVolumeRecord {
  readonly volumeName: string;
  readonly mountPath: string;
}

export type StorageVolumeRoot =
  | { readonly kind: "opfs"; readonly oxidevm: FileSystemDirectoryHandle; readonly workspaceId: string }
  | { readonly kind: "unavailable"; readonly reason: "indexeddb-fallback" };

type OpfsVolumeRoot = Extract<StorageVolumeRoot, { readonly kind: "opfs" }>;

const REGISTRY_RECORD = "registry";
/** The single-file registry of builds before the two-copy layout; read only when no copy exists. */
const LEGACY_REGISTRY_FILE = "registry.json";
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

function corruptRegistry(): VMError {
  return new VMError("STORAGE_ERROR", "Corrupt module volume registry", { reason: "corrupt-volume-registry" });
}

/** Decodes the registry; the volume name is always re-derived from the mount path. */
function decodeRegistry(bytes: Uint8Array): readonly PersistedVolumeRecord[] {
  let root: Readonly<Record<string, unknown>>;
  try {
    root = decodeRecord(JSON.parse(decoder.decode(bytes)), "volume registry");
  } catch {
    throw corruptRegistry();
  }
  const rawList = root["volumes"];
  if (root["formatVersion"] !== 1 || !Array.isArray(rawList)) throw corruptRegistry();
  const out: PersistedVolumeRecord[] = [];
  for (const item of rawList as readonly unknown[]) {
    let mountPath: string;
    let volumeName: string;
    try {
      mountPath = decodeString(decodeRecord(item, "volume registry entry")["mountPath"], "mountPath");
      volumeName = volumeNameForMountPath(mountPath);
    } catch {
      throw corruptRegistry();
    }
    out.push({ volumeName, mountPath });
  }
  return out;
}

function encodeRegistry(registry: ReadonlyMap<string, string>): Uint8Array<ArrayBuffer> {
  const volumes: PersistedVolumeRecord[] = [...registry.entries()].map(([volumeName, mountPath]) => ({ volumeName, mountPath }));
  return encoder.encode(JSON.stringify({ formatVersion: 1, volumes }));
}

function unavailable(): VMError {
  return new VMError(
    "FEATURE_NOT_AVAILABLE",
    "Durable module volumes need the Origin Private File System; this browser only offers the IndexedDB fallback",
    { reason: "durable-volume-storage-unavailable", storage: "indexeddb-fallback" },
  );
}

export class StorageVolumes {
  readonly #root: StorageVolumeRoot;
  readonly #stores = new Map<string, Promise<ModuleVolumeStore>>();
  #registry = new Map<string, string>(); // volumeName -> mountPath
  #registrySequence = 0;
  #registryLoad: Promise<void> | undefined;
  #registryWrites: Promise<unknown> = Promise.resolve();

  constructor(root: StorageVolumeRoot) {
    this.#root = root;
  }

  async listVolumesBytes(): Promise<Uint8Array<ArrayBuffer>> {
    if (this.#root.kind === "opfs") await this.#ensureRegistry(this.#root);
    return encodeRegistry(this.#registry);
  }

  async openVolumeMountRecord(
    volumeId: number,
    volumeName: string,
    mountPath: string,
  ): Promise<Uint8Array<ArrayBuffer>> {
    const root = this.#opfs();
    if (volumeNameForMountPath(mountPath) !== volumeName) {
      throw new VMError("INVALID_ARGUMENT", `Module volume name ${volumeName} does not identify ${mountPath}`);
    }
    await this.#ensureRegistry(root);
    const store = await this.#store(root, volumeName);
    const manifest = await store.open();
    await this.#register(root, volumeName, mountPath);
    return encodeVolumeMount(volumeId, mountPath, manifest.entries);
  }

  async readRange(
    volumeName: string,
    relPath: string,
    offset: number,
    length: number,
  ): Promise<Uint8Array<ArrayBuffer>> {
    const store = await this.#store(this.#opfs(), volumeName);
    return store.readRange(relPath, offset, length);
  }

  async commitBatchBytes(volumeName: string, batchBytes: Uint8Array): Promise<number> {
    const root = this.#opfs();
    const decoded = decodeVolumeDirtyBatch(batchBytes);
    const store = await this.#store(root, volumeName);
    return store.commitBatch(decoded.ops);
  }

  async exportAllSnapshots(): Promise<readonly { readonly mountPath: string; readonly snapshot: VolumeSnapshot }[]> {
    const root = this.#opfs();
    await this.#ensureRegistry(root);
    const results: { readonly mountPath: string; readonly snapshot: VolumeSnapshot }[] = [];
    for (const [volumeName, mountPath] of this.#registry) {
      const store = await this.#store(root, volumeName);
      results.push({ mountPath, snapshot: await store.exportSnapshot() });
    }
    return results;
  }

  async closeAll(): Promise<void> {
    const stores = [...this.#stores.values()];
    this.#stores.clear();
    await Promise.allSettled(stores.map(async store => { await (await store).close(); }));
  }

  #opfs(): OpfsVolumeRoot {
    if (this.#root.kind !== "opfs") throw unavailable();
    return this.#root;
  }

  /** One store per volume, shared by concurrent requests; a store that fails to open is retried later. */
  #store(root: OpfsVolumeRoot, volumeName: string): Promise<ModuleVolumeStore> {
    const existing = this.#stores.get(volumeName);
    if (existing !== undefined) return existing;
    const store = new ModuleVolumeStore(volumeName, new OpfsVolumeBackend(root.oxidevm, root.workspaceId, volumeName));
    const opened = store.open().then(() => store);
    this.#stores.set(volumeName, opened);
    opened.catch(() => {
      if (this.#stores.get(volumeName) === opened) this.#stores.delete(volumeName);
      void store.close().catch(() => undefined);
    });
    return opened;
  }

  #ensureRegistry(root: OpfsVolumeRoot): Promise<void> {
    this.#registryLoad ??= this.#loadRegistry(root).catch((error: unknown) => {
      this.#registryLoad = undefined;
      throw error;
    });
    return this.#registryLoad;
  }

  async #loadRegistry(root: OpfsVolumeRoot): Promise<void> {
    const directory = await this.#workspaceDirectory(root, false);
    const record = directory === undefined ? undefined : await readSlottedRecord(directory, REGISTRY_RECORD, LEGACY_REGISTRY_FILE);
    const registry = new Map<string, string>();
    for (const item of record === undefined ? [] : decodeRegistry(record.payload)) registry.set(item.volumeName, item.mountPath);
    this.#registry = registry;
    this.#registrySequence = record?.sequence ?? 0;
  }

  /** Durably records `volumeName -> mountPath`; the in-memory registry changes only once it is committed. */
  #register(root: OpfsVolumeRoot, volumeName: string, mountPath: string): Promise<void> {
    const write = this.#registryWrites.then(async () => {
      if (this.#registry.get(volumeName) === mountPath) return;
      const next = new Map(this.#registry);
      next.set(volumeName, mountPath);
      const directory = await this.#workspaceDirectory(root, true);
      if (directory === undefined) throw new VMError("STORAGE_ERROR", "Module volume registry directory is missing");
      const committed = this.#registrySequence;
      this.#registrySequence = await writeSlottedRecord(directory, REGISTRY_RECORD, committed, encodeRegistry(next));
      this.#registry = next;
      if (committed === 0) await removeLegacyRecord(directory, LEGACY_REGISTRY_FILE);
    });
    this.#registryWrites = write.catch(() => undefined);
    return write;
  }

  async #workspaceDirectory(root: OpfsVolumeRoot, create: boolean): Promise<FileSystemDirectoryHandle | undefined> {
    try {
      const volumes = await root.oxidevm.getDirectoryHandle("volumes", { create });
      return await volumes.getDirectoryHandle(root.workspaceId, { create });
    } catch (error: unknown) {
      if (!create && error instanceof DOMException && error.name === "NotFoundError") return undefined;
      throw storageFailure(error, "Failed to open the module volume registry directory");
    }
  }
}
