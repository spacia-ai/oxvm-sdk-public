import { describe, expect, it } from "vitest";
import { MemoryDirectory, MemoryFile } from "./opfs-double.test-support.js";
import { StorageVolumes } from "./storage-volumes.js";
import { decodeUserspaceStorageIncoming, UserspaceStorageClient, userspaceStorageFailure, userspaceStorageSuccess } from "./userspace-storage-channel.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

function buildBatch(
  volumeId: number,
  revision: bigint,
  ops: readonly (
    | { readonly kind: "create-file"; readonly path: string; readonly mode: number }
    | { readonly kind: "write"; readonly path: string; readonly offset: number; readonly bytes: Uint8Array }
  )[],
): Uint8Array<ArrayBuffer> {
  const chunks: Uint8Array[] = [];
  let bodyLen = 0;
  for (const op of ops) {
    const pathBytes = encoder.encode(op.path);
    if (op.kind === "create-file") {
      const buf = new Uint8Array(28 + pathBytes.byteLength);
      const view = new DataView(buf.buffer);
      buf[0] = 2;
      view.setUint32(4, op.mode, true);
      view.setUint32(8, 1000, true);
      view.setUint32(12, 1000, true);
      view.setBigInt64(16, 100n, true);
      view.setUint32(24, pathBytes.byteLength, true);
      buf.set(pathBytes, 28);
      chunks.push(buf);
      bodyLen += buf.byteLength;
    } else {
      const buf = new Uint8Array(20 + pathBytes.byteLength + op.bytes.byteLength);
      const view = new DataView(buf.buffer);
      buf[0] = 3;
      view.setBigUint64(4, BigInt(op.offset), true);
      view.setUint32(12, pathBytes.byteLength, true);
      view.setUint32(16, op.bytes.byteLength, true);
      buf.set(pathBytes, 20);
      buf.set(op.bytes, 20 + pathBytes.byteLength);
      chunks.push(buf);
      bodyLen += buf.byteLength;
    }
  }
  const out = new Uint8Array(new ArrayBuffer(32 + bodyLen));
  const view = new DataView(out.buffer);
  out.set(encoder.encode("OXVB"), 0);
  view.setUint32(4, 1, true);
  view.setUint32(8, volumeId, true);
  view.setUint32(12, 0, true);
  view.setUint32(16, ops.length, true);
  view.setUint32(20, 0, true);
  view.setBigUint64(24, revision, true);
  let cursor = 32;
  for (const chunk of chunks) {
    out.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  return out;
}

describe("StorageVolumes (SL-007)", () => {
  it("registers, commits OXVB v1 batches, reads ranged bytes, and lists volumes", async () => {
    const volumes = new StorageVolumes({ kind: "opfs", oxidevm: new MemoryDirectory(), workspaceId: "ws-1" });
    try {
      const initial: unknown = JSON.parse(decoder.decode(await volumes.listVolumesBytes()));
      expect(initial).toEqual({ formatVersion: 1, volumes: [] });

      const mountBytes = await volumes.openVolumeMountRecord(1, "vol-pgdata", "/workspace/pgdata");
      expect(decoder.decode(mountBytes.subarray(0, 4))).toBe("OXVM");

      const listed: unknown = JSON.parse(decoder.decode(await volumes.listVolumesBytes()));
      expect(listed).toEqual({
        formatVersion: 1,
        volumes: [{ volumeName: "vol-pgdata", mountPath: "/workspace/pgdata" }],
      });

      const batch = buildBatch(1, 7n, [
        { kind: "create-file", path: "PG_VERSION", mode: 0o600 },
        { kind: "write", path: "PG_VERSION", offset: 0, bytes: encoder.encode("18\n") },
        { kind: "create-file", path: "base/rel", mode: 0o600 },
        { kind: "write", path: "base/rel", offset: 8192, bytes: encoder.encode("page-two") },
      ]);
      const version = await volumes.commitBatchBytes("vol-pgdata", batch);
      expect(version).toBeGreaterThanOrEqual(1);

      expect(decoder.decode(await volumes.readRange("vol-pgdata", "PG_VERSION", 0, 3))).toBe("18\n");
      expect(decoder.decode(await volumes.readRange("vol-pgdata", "base/rel", 8192, 8))).toBe("page-two");

      // Re-opening returns the persisted entries in the OXVM mount record.
      const remount = await volumes.openVolumeMountRecord(1, "vol-pgdata", "/workspace/pgdata");
      const view = new DataView(remount.buffer);
      expect(view.getUint32(12, true)).toBe(2); // PG_VERSION + base/rel
    } finally {
      await volumes.closeAll();
    }
  });

  it("opens the same volume concurrently through one store", async () => {
    const volumes = new StorageVolumes({ kind: "opfs", oxidevm: new MemoryDirectory(), workspaceId: "ws-1" });
    try {
      const [first, second] = await Promise.all([
        volumes.openVolumeMountRecord(1, "vol-pgdata", "/workspace/pgdata"),
        volumes.openVolumeMountRecord(1, "vol-pgdata", "/workspace/pgdata"),
      ]);
      expect(first).toEqual(second);
      const listed: unknown = JSON.parse(decoder.decode(await volumes.listVolumesBytes()));
      expect(listed).toEqual({ formatVersion: 1, volumes: [{ volumeName: "vol-pgdata", mountPath: "/workspace/pgdata" }] });
    } finally {
      await volumes.closeAll();
    }
  });

  it("keeps the committed registry when a later registry write fails", async () => {
    const oxidevm = new MemoryDirectory();
    const volumes = new StorageVolumes({ kind: "opfs", oxidevm, workspaceId: "ws-1" });
    await volumes.openVolumeMountRecord(1, "vol-pgdata", "/workspace/pgdata");
    const workspace = oxidevm.find("volumes/ws-1");
    if (!(workspace instanceof MemoryDirectory)) throw new Error("workspace volume directory is missing");
    workspace.failWrites(new DOMException("disk went away", "InvalidStateError"));
    await expect(volumes.openVolumeMountRecord(2, "vol-redis", "/workspace/redis")).rejects.toMatchObject({ code: "STORAGE_ERROR" });
    workspace.failWrites(undefined);
    const listedAfterFailure: unknown = JSON.parse(decoder.decode(await volumes.listVolumesBytes()));
    expect(listedAfterFailure).toEqual({ formatVersion: 1, volumes: [{ volumeName: "vol-pgdata", mountPath: "/workspace/pgdata" }] });
    await volumes.closeAll();

    const reloaded = new StorageVolumes({ kind: "opfs", oxidevm, workspaceId: "ws-1" });
    const listed: unknown = JSON.parse(decoder.decode(await reloaded.listVolumesBytes()));
    expect(listed).toEqual({ formatVersion: 1, volumes: [{ volumeName: "vol-pgdata", mountPath: "/workspace/pgdata" }] });
    await reloaded.closeAll();
  });

  it("refuses a corrupt registry with a typed error instead of forgetting every volume", async () => {
    const oxidevm = new MemoryDirectory();
    const volumes = new StorageVolumes({ kind: "opfs", oxidevm, workspaceId: "ws-1" });
    await volumes.openVolumeMountRecord(1, "vol-pgdata", "/workspace/pgdata");
    await volumes.closeAll();
    const workspace = oxidevm.find("volumes/ws-1");
    if (!(workspace instanceof MemoryDirectory)) throw new Error("workspace volume directory is missing");
    for (const name of workspace.names()) {
      const entry = workspace.find(name);
      if (entry instanceof MemoryFile) entry.setBytes(encoder.encode("{not json"));
    }
    const reloaded = new StorageVolumes({ kind: "opfs", oxidevm, workspaceId: "ws-1" });
    await expect(reloaded.listVolumesBytes()).rejects.toMatchObject({ code: "STORAGE_ERROR" });
  });

  it("refuses a volume name that is not the identity of its mount path", async () => {
    const volumes = new StorageVolumes({ kind: "opfs", oxidevm: new MemoryDirectory(), workspaceId: "ws-1" });
    await expect(volumes.openVolumeMountRecord(1, "vol-pgdata", "/workspace/redis")).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await volumes.closeAll();
  });

  it("refuses durable mounts with FEATURE_NOT_AVAILABLE when only the IndexedDB fallback exists", async () => {
    const volumes = new StorageVolumes({ kind: "unavailable", reason: "indexeddb-fallback" });
    const channel = new MessageChannel();
    channel.port2.onmessage = (event: MessageEvent<unknown>) => {
      const request = decodeUserspaceStorageIncoming(event.data);
      if (request.type === "list-volumes") {
        void volumes.listVolumesBytes().then(bytes => { channel.port2.postMessage(userspaceStorageSuccess(request.id, bytes)); });
      } else if (request.type === "open-volume") {
        volumes.openVolumeMountRecord(request.volumeId, request.volumeName, request.mountPath).then(
          bytes => { channel.port2.postMessage(userspaceStorageSuccess(request.id, bytes)); },
          (error: unknown) => { channel.port2.postMessage(userspaceStorageFailure(request.id, error)); },
        );
      }
    };
    const client = new UserspaceStorageClient(channel.port1);
    try {
      const listed: unknown = JSON.parse(decoder.decode(await client.listVolumes()));
      expect(listed).toEqual({ formatVersion: 1, volumes: [] });
      await expect(client.openVolume(1, "vol-pgdata", "/workspace/pgdata")).rejects.toMatchObject({
        code: "FEATURE_NOT_AVAILABLE",
        detail: { reason: "durable-volume-storage-unavailable", storage: "indexeddb-fallback" },
      });
      await expect(volumes.commitBatchBytes("vol-pgdata", buildBatch(1, 1n, []))).rejects.toMatchObject({ code: "FEATURE_NOT_AVAILABLE" });
      await expect(volumes.readRange("vol-pgdata", "PG_VERSION", 0, 1)).rejects.toMatchObject({ code: "FEATURE_NOT_AVAILABLE" });
    } finally {
      client.close();
      channel.port2.close();
    }
  });
});
