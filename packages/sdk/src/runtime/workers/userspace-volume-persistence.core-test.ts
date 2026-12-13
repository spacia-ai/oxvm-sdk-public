import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  decodeUserspaceFileRecord,
  encodeUserspaceFileRequest,
  type UserspaceFileRequest,
} from "../userspace-files.js";
import { MemoryDirectory } from "./opfs-double.test-support.js";
import { StorageVolumes } from "./storage-volumes.js";
import { UserspaceVolumePersistence } from "./userspace-volume-persistence.js";
import { callUserspaceU32 as call, callUserspaceU64 as call64 } from "./userspace-exports.js";
import { executeNativeFiles, readFileRecord } from "./userspace-files.js";
import { instantiateRuntime } from "./userspace-runtime.js";
import { UserspaceStorageClient } from "./userspace-storage-channel.js";
import { serveUserspaceStorage } from "./userspace-storage-server.js";
import { engineModulePath } from "./engine-wasm.test-support.js";

const text = new TextEncoder();
const decodeText = new TextDecoder("utf-8", { fatal: true });
const binary = new Uint8Array(await readFile(engineModulePath("oxidevm_userspace.wasm")));
const module = await WebAssembly.compile(binary.buffer);

async function openInstance(volumes: StorageVolumes) {
  const channel = new MessageChannel();
  const server = serveUserspaceStorage(channel.port2, async request => {
    if (request.type === "list-volumes") return volumes.listVolumesBytes();
    if (request.type === "open-volume") return volumes.openVolumeMountRecord(request.volumeId, request.volumeName, request.mountPath);
    if (request.type === "read-volume-range") return volumes.readRange(request.volumeName, request.relPath, request.offset, request.length);
    if (request.type === "commit-volume-batch") return volumes.commitBatchBytes(request.volumeName, request.batch);
    throw new Error(`Unexpected storage request: ${request.type}`);
  });
  const client = new UserspaceStorageClient(channel.port1);
  const runtime = await instantiateRuntime(module, "userspace.wasm", { kind: "disabled" });
  const stage = (bytes: Uint8Array): void => {
    expect(call(runtime.instance, "oxidevm_userspace_staging_resize", bytes.length)).toBe(0);
    new Uint8Array(runtime.memory.buffer, call(runtime.instance, "oxidevm_userspace_staging_ptr"), bytes.length).set(bytes);
  };
  stage(new Uint8Array());
  expect(call(runtime.instance, "oxidevm_userspace_mount_rootfs", 0, 1, 64)).toBe(0);
  expect(call(runtime.instance, "oxidevm_userspace_configure_workspace_persistence")).toBe(0);
  const volumePersistence = new UserspaceVolumePersistence(runtime, client, () => {});
  const file = (request: UserspaceFileRequest) => {
    const bytes = encodeUserspaceFileRequest(request);
    stage(bytes);
    expect(call(runtime.instance, "oxidevm_userspace_files", bytes.length)).toBe(0);
    return decodeUserspaceFileRecord(readFileRecord(runtime), request);
  };
  return {
    runtime,
    volumePersistence,
    stage,
    file,
    close: async () => {
      client.close();
      await server.close();
      await runtime.jitRuntime.dispose();
    },
  };
}

describe("decoupled module OPFS volumes (SL-007 real Wasm API 159)", () => {
  it("adopts cold staging rename into volume 1, excludes it from workspace OXRF, and lazily reads it on warm remount", async () => {
    const volumes = new StorageVolumes({ kind: "opfs", oxidevm: new MemoryDirectory(), workspaceId: "ws-core-vol" });
    try {
      const cold = await openInstance(volumes);
      try {
        await cold.volumePersistence.ensureDurablePathsMounted(["/workspace/pgdata"]);
        expect(cold.file({ operation: "mkdir", path: "/_oxidevm" }).operation).toBe("mkdir");
        expect(cold.file({ operation: "mkdir", path: "/_oxidevm/staging" }).operation).toBe("mkdir");
        expect(cold.file({ operation: "write", path: "/_oxidevm/staging/PG_VERSION", data: text.encode("18\n") }).operation).toBe("write");
        expect(cold.file({ operation: "write", path: "/app.txt", data: text.encode("hello") }).operation).toBe("write");
        // Atomic rename publishes staging directory into the mounted durable volume.
        expect(cold.file({ operation: "rename", from: "/_oxidevm/staging", to: "/pgdata" }).operation).toBe("rename");

        expect(call64(cold.runtime.instance, "oxidevm_userspace_volume_revision", 1)).toBeGreaterThan(0n);
        await cold.volumePersistence.flushAll();
        expect(call64(cold.runtime.instance, "oxidevm_userspace_volume_published_revision", 1))
          .toBe(call64(cold.runtime.instance, "oxidevm_userspace_volume_revision", 1));

        // Workspace snapshot export must NOT include /workspace/pgdata bytes.
        expect(call(cold.runtime.instance, "oxidevm_userspace_workspace_snapshot")).toBe(0);
        const wsLen = call(cold.runtime.instance, "oxidevm_userspace_workspace_snapshot_len");
        const wsPtr = call(cold.runtime.instance, "oxidevm_userspace_workspace_snapshot_ptr");
        const wsSnapshot = new Uint8Array(cold.runtime.memory.buffer, wsPtr, wsLen).slice();
        const wsText = new TextDecoder("latin1").decode(wsSnapshot);
        expect(wsText).toContain("/workspace/app.txt");
        expect(wsText).not.toContain("PG_VERSION");
      } finally {
        await cold.close();
      }

      // Warm boot on a fresh Wasm runtime mounts the persisted volume lazily and serves ranged reads.
      const warm = await openInstance(volumes);
      try {
        await warm.volumePersistence.mountExistingVolumes();
        const stat = warm.file({ operation: "stat", path: "/pgdata/PG_VERSION" });
        expect(stat.operation).toBe("stat");
        if (stat.operation === "stat") {
          expect(stat.entry.size).toBe(3);
        }

        // Raw file request returns lazy `operation: "image"` with `/__oxvm_volume__/1/PG_VERSION`.
        const rawRead = warm.file({ operation: "read", path: "/pgdata/PG_VERSION", maxBytes: 16 });
        expect(rawRead.operation).toBe("image");
        if (rawRead.operation === "image") {
          expect(rawRead.path).toBe("/__oxvm_volume__/1/PG_VERSION");
          expect(rawRead.sha256).toBeNull();
        }

        // `executeNativeFiles` resolves lazy volume reads transparently through `readHostVolumeFile`.
        const readRequest: UserspaceFileRequest = { operation: "read", path: "/pgdata/PG_VERSION", maxBytes: 16 };
        const encoded = encodeUserspaceFileRequest(readRequest);
        const resolved = await executeNativeFiles(
          warm.runtime,
          encoded,
          async (path, _sha256, size) => {
            const bytes = await warm.volumePersistence.readHostVolumeFile(path, 0, size);
            if (bytes === undefined) throw new Error(`unexpected non-volume path ${path}`);
            return { bytes, sha256: null };
          },
          () => {},
        );
        const decoded = decodeUserspaceFileRecord(resolved, readRequest);
        expect(decoded.operation).toBe("read");
        if (decoded.operation === "read") {
          expect(decodeText.decode(decoded.data)).toBe("18\n");
        }
      } finally {
        await warm.close();
      }
    } finally {
      await volumes.closeAll();
    }
  });
});
