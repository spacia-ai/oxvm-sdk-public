import { record as decodeRecord, string as decodeString } from "../decode.js";
import { VMError } from "../errors.js";
import { callUserspaceU32 as call, callUserspaceU64 as call64 } from "./userspace-exports.js";
import { readFileRecord } from "./userspace-files.js";
import type { UserspaceStorageClient } from "./userspace-storage-channel.js";
import {
  decodeVolumeBatchHeader,
  MAX_MODULE_VOLUMES,
  parseVolumeHostPath,
  volumeNameForMountPath,
} from "./volume-wire.js";

interface Runtime {
  readonly instance: WebAssembly.Instance;
  readonly memory: WebAssembly.Memory;
}

interface MountedVolume {
  readonly volumeId: number;
  readonly volumeName: string;
  readonly mountPath: string;
  flushing: Promise<void>;
}

const decoder = new TextDecoder("utf-8", { fatal: true });

function parseVolumeList(bytes: Uint8Array): readonly { readonly volumeName: string; readonly mountPath: string }[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(bytes));
  } catch {
    return [];
  }
  let root: Readonly<Record<string, unknown>>;
  try {
    root = decodeRecord(parsed, "volume list");
  } catch {
    return [];
  }
  const raw = root["volumes"];
  if (!Array.isArray(raw)) return [];
  const out: { readonly volumeName: string; readonly mountPath: string }[] = [];
  for (const item of raw) {
    try {
      const entry = decodeRecord(item, "volume list entry");
      out.push({
        volumeName: decodeString(entry["volumeName"], "volumeName"),
        mountPath: decodeString(entry["mountPath"], "mountPath"),
      });
    } catch {
      // ignore invalid item
    }
  }
  return out;
}

/**
 * Userspace-worker persistence bridge for decoupled per-module OPFS volumes (`SL-007`).
 *
 * Mounts persisted volumes on VM boot in O(1) metadata time, auto-mounts `state.durable` paths
 * declared by Wasm modules before launch, flushes O(dirty pages) `OXVB` v1 batches directly to
 * `storage.worker` on `fsync`/`fdatasync`, and serves lazy `/__oxvm_volume__/<id>/<rel>` reads.
 */
export class UserspaceVolumePersistence {
  readonly #runtime: Runtime;
  readonly #storage: UserspaceStorageClient;
  readonly #onMigratedFromWorkspace: () => void;
  readonly #byId = new Map<number, MountedVolume>();
  readonly #byMountPath = new Map<string, MountedVolume>();
  readonly #mounting = new Map<string, Promise<number>>();
  #nextId = 1;

  constructor(runtime: Runtime, storage: UserspaceStorageClient, onMigratedFromWorkspace: () => void) {
    this.#runtime = runtime;
    this.#storage = storage;
    this.#onMigratedFromWorkspace = onMigratedFromWorkspace;
  }

  /** Re-mounts every previously persisted module volume for this workspace before guest execution. */
  async mountExistingVolumes(signal?: AbortSignal): Promise<void> {
    const raw = await this.#storage.listVolumes(signal);
    const list = parseVolumeList(raw);
    for (const item of list) {
      await this.ensureMounted(item.mountPath, signal);
    }
  }

  /** Ensures every `state.durable` path declared by a module is bound to a decoupled OPFS volume. */
  async ensureDurablePathsMounted(paths: readonly string[], signal?: AbortSignal): Promise<void> {
    for (const mountPath of paths) {
      await this.ensureMounted(mountPath, signal);
    }
  }

  async ensureMounted(mountPath: string, signal?: AbortSignal): Promise<number> {
    const existing = this.#byMountPath.get(mountPath);
    if (existing !== undefined) return existing.volumeId;
    const inflight = this.#mounting.get(mountPath);
    if (inflight !== undefined) return inflight;
    const promise = this.#mountPath(mountPath, signal).finally(() => {
      if (this.#mounting.get(mountPath) === promise) this.#mounting.delete(mountPath);
    });
    this.#mounting.set(mountPath, promise);
    return promise;
  }

  async #mountPath(mountPath: string, signal?: AbortSignal): Promise<number> {
    if (this.#nextId > MAX_MODULE_VOLUMES) {
      throw new VMError("QUOTA_EXCEEDED", "Maximum number of decoupled module volumes reached");
    }
    const volumeId = this.#nextId++;
    const volumeName = volumeNameForMountPath(mountPath);
    const record = await this.#storage.openVolume(volumeId, volumeName, mountPath, signal);
    this.#stage(record);
    const status = call(this.#runtime.instance, "oxidevm_userspace_volume_mount", record.byteLength);
    if (status !== 0) {
      throw new VMError(status === 3 ? "QUOTA_EXCEEDED" : "STORAGE_ERROR", `Failed to mount module volume ${mountPath} (${String(status)})`);
    }
    const reply = readFileRecord(this.#runtime);
    const seededFromWorkspace = reply.byteLength === 1 && reply[0] === 1;
    const mounted: MountedVolume = { volumeId, volumeName, mountPath, flushing: Promise.resolve() };
    this.#byId.set(volumeId, mounted);
    this.#byMountPath.set(mountPath, mounted);
    if (seededFromWorkspace) {
      await this.flushVolume(volumeId, signal);
      this.#onMigratedFromWorkspace();
    }
    return volumeId;
  }

  /** Flushes all dirty ops of `volumeId` to OPFS (`O(dirty pages)`), serialized per volume. */
  flushVolume(volumeId: number, signal?: AbortSignal): Promise<void> {
    const mounted = this.#byId.get(volumeId);
    if (mounted === undefined) {
      return Promise.reject(new VMError("STORAGE_ERROR", `Module volume ${String(volumeId)} is not mounted`));
    }
    const next = mounted.flushing.then(() => this.#flushVolumeSerialized(mounted, signal));
    mounted.flushing = next.catch(() => undefined);
    return next;
  }

  /** Flushes every mounted volume that has uncommitted mutations (for idle commit & checkpoints). */
  async flushAll(signal?: AbortSignal): Promise<void> {
    const pending: Promise<void>[] = [];
    for (const mounted of this.#byId.values()) {
      const rev = call64(this.#runtime.instance, "oxidevm_userspace_volume_revision", mounted.volumeId);
      const published = call64(this.#runtime.instance, "oxidevm_userspace_volume_published_revision", mounted.volumeId);
      if (rev !== 0xffff_ffff_ffff_ffffn && published !== 0xffff_ffff_ffff_ffffn && rev > published) {
        pending.push(this.flushVolume(mounted.volumeId, signal));
      }
    }
    if (pending.length > 0) await Promise.all(pending);
  }

  /** Serves lazy `FileData::Host` reads whose path starts with `/__oxvm_volume__/`. */
  async readHostVolumeFile(
    hostPath: string,
    offset: number,
    length: number,
    signal?: AbortSignal,
  ): Promise<Uint8Array<ArrayBuffer> | undefined> {
    const parsed = parseVolumeHostPath(hostPath);
    if (parsed === undefined) return undefined;
    const mounted = this.#byId.get(parsed.volumeId);
    if (mounted === undefined) {
      throw new VMError("STORAGE_ERROR", `Volume ${String(parsed.volumeId)} is not mounted for lazy read`);
    }
    // Wait for any in-flight flush on this volume so OPFS reflects committed renames/writes.
    await mounted.flushing;
    return this.#storage.readVolumeRange(mounted.volumeName, parsed.relPath, offset, length, signal);
  }

  async #flushVolumeSerialized(mounted: MountedVolume, signal?: AbortSignal): Promise<void> {
    for (;;) {
      if (signal?.aborted === true) throw new VMError("ABORTED", "Module volume flush cancelled");
      const rev = call64(this.#runtime.instance, "oxidevm_userspace_volume_revision", mounted.volumeId);
      const published = call64(this.#runtime.instance, "oxidevm_userspace_volume_published_revision", mounted.volumeId);
      if (rev === 0xffff_ffff_ffff_ffffn || published === 0xffff_ffff_ffff_ffffn) {
        throw new VMError("STORAGE_ERROR", "Module volume revision is unavailable");
      }
      if (rev === published) return;
      const exportStatus = call(this.#runtime.instance, "oxidevm_userspace_volume_export_dirty", mounted.volumeId);
      if (exportStatus !== 0) {
        throw new VMError(exportStatus === 3 ? "QUOTA_EXCEEDED" : "STORAGE_ERROR", `Volume dirty export failed (${String(exportStatus)})`);
      }
      const batch = readFileRecord(this.#runtime);
      const header = decodeVolumeBatchHeader(batch);
      try {
        if (header.opCount > 0) {
          await this.#storage.commitVolumeBatch(mounted.volumeName, batch, signal);
        }
        const completeStatus = call(
          this.#runtime.instance,
          "oxidevm_userspace_volume_publication_complete",
          mounted.volumeId,
          header.revision,
          1,
        );
        if (completeStatus !== 0) {
          throw new VMError("STORAGE_ERROR", `Volume publication completion failed (${String(completeStatus)})`);
        }
        if (!header.hasMore) return;
      } catch (error) {
        call(this.#runtime.instance, "oxidevm_userspace_volume_publication_complete", mounted.volumeId, header.revision, 0);
        throw error;
      }
    }
  }

  #stage(bytes: Uint8Array): void {
    const resize = call(this.#runtime.instance, "oxidevm_userspace_staging_resize", bytes.byteLength);
    if (resize !== 0) {
      throw new VMError(resize === 3 ? "QUOTA_EXCEEDED" : "STORAGE_ERROR", `Volume staging resize failed (${String(resize)})`);
    }
    const pointer = call(this.#runtime.instance, "oxidevm_userspace_staging_ptr");
    if (pointer + bytes.byteLength > this.#runtime.memory.buffer.byteLength) {
      throw new VMError("PROTOCOL_ERROR", "Volume staging lies outside Wasm memory");
    }
    new Uint8Array(this.#runtime.memory.buffer, pointer, bytes.byteLength).set(bytes);
  }
}
