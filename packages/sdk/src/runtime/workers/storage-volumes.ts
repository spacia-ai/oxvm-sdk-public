import { record as decodeRecord, string as decodeString } from "../decode.js";
import { VMError } from "../errors.js";
import { BlockVolumeBackend, OpfsVolumeBackend, type VolumeBackend } from "./volume-backend.js";
import { ModuleVolumeStore, type VolumeSnapshot } from "./volume-store.js";
import { decodeVolumeDirtyBatch, encodeVolumeMount } from "./volume-wire.js";

/**
 * Storage-worker owner for decoupled per-module OPFS volumes (`SL-007`).
 *
 * Persists a tiny `registry.json` per workspace under `volumes/<workspaceId>/` listing every
 * durable volume's `{ volumeName, mountPath }`, so warm reloads re-mount volumes in O(1) metadata
 * time before any guest or module runs. Exclusively owns `FileSystemSyncAccessHandle` pools inside
 * `storage.worker` (ADR 0028: `module-frame` never touches OPFS or IndexedDB).
 */

export interface PersistedVolumeRecord {
  readonly volumeName: string;
  readonly mountPath: string;
}

export type StorageVolumeRoot =
  | { readonly kind: "opfs"; readonly oxidevm: FileSystemDirectoryHandle; readonly workspaceId: string }
  | { readonly kind: "memory"; readonly workspaceId: string };

const REGISTRY_FILE = "registry.json";
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

class InMemoryBlockKv {
  readonly #values = new Map<string, Uint8Array<ArrayBuffer>>();

  get(key: string): Promise<Uint8Array<ArrayBuffer> | undefined> {
    const existing = this.#values.get(key);
    return Promise.resolve(existing === undefined ? undefined : new Uint8Array(existing));
  }

  put(key: string, value: Uint8Array<ArrayBuffer>): Promise<void> {
    this.#values.set(key, new Uint8Array(value));
    return Promise.resolve();
  }

  delete(key: string): Promise<void> {
    this.#values.delete(key);
    return Promise.resolve();
  }

  keys(prefix: string): Promise<readonly string[]> {
    return Promise.resolve([...this.#values.keys()].filter(key => key.startsWith(prefix)));
  }
}

function decodeRegistry(bytes: Uint8Array): readonly PersistedVolumeRecord[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(bytes));
  } catch {
    return [];
  }
  let root: Readonly<Record<string, unknown>>;
  try {
    root = decodeRecord(parsed, "volume registry");
  } catch {
    return [];
  }
  const rawList = root["volumes"];
  if (root["formatVersion"] !== 1 || !Array.isArray(rawList)) return [];
  const out: PersistedVolumeRecord[] = [];
  for (const item of rawList) {
    try {
      const entry = decodeRecord(item, "volume registry entry");
      const volumeName = decodeString(entry["volumeName"], "volumeName");
      const mountPath = decodeString(entry["mountPath"], "mountPath");
      if (volumeName.length > 0 && mountPath.startsWith("/workspace/")) {
        out.push({ volumeName, mountPath });
      }
    } catch {
      // Skip malformed entry defensively.
    }
  }
  return out;
}

export class StorageVolumes {
  readonly #root: StorageVolumeRoot;
  readonly #stores = new Map<string, ModuleVolumeStore>();
  readonly #memoryKv = new InMemoryBlockKv();
  #registry = new Map<string, string>(); // volumeName -> mountPath
  #registryLoaded = false;

  constructor(root: StorageVolumeRoot) {
    this.#root = root;
  }

  async listVolumesBytes(): Promise<Uint8Array<ArrayBuffer>> {
    await this.#ensureRegistry();
    const volumes: PersistedVolumeRecord[] = [...this.#registry.entries()].map(([volumeName, mountPath]) => ({
      volumeName,
      mountPath,
    }));
    const bytes = encoder.encode(JSON.stringify({ formatVersion: 1, volumes }));
    const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
    copy.set(bytes);
    return copy;
  }

  async openVolumeMountRecord(
    volumeId: number,
    volumeName: string,
    mountPath: string,
  ): Promise<Uint8Array<ArrayBuffer>> {
    await this.#ensureRegistry();
    const store = await this.#store(volumeName);
    const manifest = await store.open();
    if (this.#registry.get(volumeName) !== mountPath) {
      this.#registry.set(volumeName, mountPath);
      await this.#saveRegistry();
    }
    return encodeVolumeMount(volumeId, mountPath, manifest.entries);
  }

  async readRange(
    volumeName: string,
    relPath: string,
    offset: number,
    length: number,
  ): Promise<Uint8Array<ArrayBuffer>> {
    const store = await this.#store(volumeName);
    return store.readRange(relPath, offset, length);
  }

  async commitBatchBytes(volumeName: string, batchBytes: Uint8Array): Promise<number> {
    const decoded = decodeVolumeDirtyBatch(batchBytes);
    const store = await this.#store(volumeName);
    return store.commitBatch(decoded.ops);
  }

  async exportAllSnapshots(): Promise<readonly { readonly mountPath: string; readonly snapshot: VolumeSnapshot }[]> {
    await this.#ensureRegistry();
    const results: { readonly mountPath: string; readonly snapshot: VolumeSnapshot }[] = [];
    for (const [volumeName, mountPath] of this.#registry) {
      const store = await this.#store(volumeName);
      await store.open();
      results.push({ mountPath, snapshot: await store.exportSnapshot() });
    }
    return results;
  }

  async closeAll(): Promise<void> {
    const stores = [...this.#stores.values()];
    this.#stores.clear();
    await Promise.allSettled(stores.map(store => store.close()));
  }

  async #store(volumeName: string): Promise<ModuleVolumeStore> {
    const existing = this.#stores.get(volumeName);
    if (existing !== undefined) return existing;
    const backend: VolumeBackend = this.#root.kind === "opfs"
      ? new OpfsVolumeBackend(this.#root.oxidevm, this.#root.workspaceId, volumeName)
      : new BlockVolumeBackend(this.#memoryKv, this.#root.workspaceId, volumeName);
    const store = new ModuleVolumeStore(volumeName, backend);
    this.#stores.set(volumeName, store);
    await store.open();
    return store;
  }

  async #ensureRegistry(): Promise<void> {
    if (this.#registryLoaded) return;
    this.#registryLoaded = true;
    const bytes = await this.#readRegistryBytes();
    if (bytes === undefined) return;
    for (const item of decodeRegistry(bytes)) {
      this.#registry.set(item.volumeName, item.mountPath);
    }
  }

  async #readRegistryBytes(): Promise<Uint8Array | undefined> {
    if (this.#root.kind === "memory") {
      return this.#memoryKv.get(`registry:${this.#root.workspaceId}`);
    }
    try {
      const volumes = await this.#root.oxidevm.getDirectoryHandle("volumes");
      const wsDir = await volumes.getDirectoryHandle(this.#root.workspaceId);
      const handle = await wsDir.getFileHandle(REGISTRY_FILE);
      return new Uint8Array(await (await handle.getFile()).arrayBuffer());
    } catch (error) {
      if (error instanceof DOMException && error.name === "NotFoundError") return undefined;
      throw new VMError("STORAGE_ERROR", "Failed to read module volume registry");
    }
  }

  async #saveRegistry(): Promise<void> {
    const volumes: PersistedVolumeRecord[] = [...this.#registry.entries()].map(([volumeName, mountPath]) => ({
      volumeName,
      mountPath,
    }));
    const bytes = encoder.encode(JSON.stringify({ formatVersion: 1, volumes }));
    const owned = new Uint8Array(new ArrayBuffer(bytes.byteLength));
    owned.set(bytes);
    if (this.#root.kind === "memory") {
      await this.#memoryKv.put(`registry:${this.#root.workspaceId}`, owned);
      return;
    }
    const volumesDir = await this.#root.oxidevm.getDirectoryHandle("volumes", { create: true });
    const wsDir = await volumesDir.getDirectoryHandle(this.#root.workspaceId, { create: true });
    const handle = await wsDir.getFileHandle(REGISTRY_FILE, { create: true });
    const syncHandle = await handle.createSyncAccessHandle();
    try {
      syncHandle.truncate(0);
      syncHandle.write(owned, { at: 0 });
      syncHandle.flush();
    } finally {
      syncHandle.close();
    }
  }
}
