import { describe, expect, it } from "vitest";
import {
  decodeVolumeBatchHeader,
  decodeVolumeDirtyBatch,
  encodeVolumeMount,
  parseVolumeHostPath,
  volumeNameForMountPath,
} from "./volume-wire.js";

describe("module volume wire codec (SL-007)", () => {
  it("derives deterministic OPFS-safe volume names and parses host paths", () => {
    expect(volumeNameForMountPath("/workspace/pgdata")).toBe("vol-pgdata");
    expect(volumeNameForMountPath("/workspace/db/redis")).toBe("vol-db.redis");
    expect(() => volumeNameForMountPath("/etc/pgdata")).toThrow();
    expect(() => volumeNameForMountPath("/workspace/../escape")).toThrow();

    expect(parseVolumeHostPath("/__oxvm_volume__/1/base/16384")).toEqual({
      volumeId: 1,
      relPath: "base/16384",
    });
    expect(parseVolumeHostPath("/usr/bin/node")).toBeUndefined();
    expect(() => parseVolumeHostPath("/__oxvm_volume__/0/bad")).toThrow();
    expect(() => parseVolumeHostPath("/__oxvm_volume__/17/bad")).toThrow();
  });

  it("gives distinct mount paths distinct volume names", () => {
    const paths = [
      "/workspace/a/b", "/workspace/a__b", "/workspace/a.b", "/workspace/a_2e_b", "/workspace/a_2E_b",
      "/workspace/a b", "/workspace/a_20_b", "/workspace/a_b", "/workspace/a_5F_b", "/workspace/a-b",
      "/workspace/A/b", "/workspace/a/B", "/workspace/\u00e9", "/workspace/_C3__A9_", "/workspace/a/.b", "/workspace/a./b",
    ];
    const names = paths.map(volumeNameForMountPath);
    expect(new Set(names).size).toBe(paths.length);
    for (const name of names) expect(name).toMatch(/^[A-Za-z0-9._-]{1,128}$/u);
  });

  it("encodes OXVM v1 mount requests cleanly", () => {
    const encoded = encodeVolumeMount(1, "/workspace/pgdata", [
      {
        path: "PG_VERSION",
        kind: "file",
        mode: 0o600,
        uid: 1000,
        gid: 1000,
        size: 3,
        atimeNs: "100",
        mtimeNs: "200",
        ctimeNs: "300",
        blobKey: "00000001",
      },
      {
        path: "pg_wal",
        kind: "directory",
        mode: 0o700,
        uid: 1000,
        gid: 1000,
        size: 0,
        atimeNs: "100",
        mtimeNs: "200",
        ctimeNs: "300",
      },
    ]);
    const view = new DataView(encoded.buffer);
    expect(new TextDecoder().decode(encoded.subarray(0, 4))).toBe("OXVM");
    expect(view.getUint32(4, true)).toBe(1);
    expect(view.getUint32(8, true)).toBe(1);
    expect(view.getUint32(12, true)).toBe(2);
    expect(view.getUint32(16, true)).toBe("/workspace/pgdata".length);
  });

  it("decodes OXVB v1 dirty batches accurately", () => {
    const pathBytes = new TextEncoder().encode("pg_wal/0001");
    const dataBytes = new TextEncoder().encode("page-bytes");
    const total = 32 + 4 + 16 + pathBytes.byteLength + dataBytes.byteLength;
    const raw = new Uint8Array(total);
    const view = new DataView(raw.buffer);
    raw.set(new TextEncoder().encode("OXVB"), 0);
    view.setUint32(4, 1, true);
    view.setUint32(8, 2, true);
    view.setUint32(12, 1, true); // hasMore = true
    view.setUint32(16, 1, true); // opCount = 1
    view.setUint32(20, 0, true);
    view.setBigUint64(24, 42n, true);
    raw[32] = 3; // Write op
    view.setBigUint64(36, 8192n, true);
    view.setUint32(44, pathBytes.byteLength, true);
    view.setUint32(48, dataBytes.byteLength, true);
    raw.set(pathBytes, 52);
    raw.set(dataBytes, 52 + pathBytes.byteLength);

    expect(decodeVolumeBatchHeader(raw)).toEqual({
      volumeId: 2,
      revision: 42n,
      hasMore: true,
      opCount: 1,
    });
    const decoded = decodeVolumeDirtyBatch(raw);
    expect(decoded.volumeId).toBe(2);
    expect(decoded.revision).toBe(42n);
    expect(decoded.hasMore).toBe(true);
    expect(decoded.ops).toHaveLength(1);
    expect(decoded.ops[0]).toEqual({
      kind: "write",
      path: "pg_wal/0001",
      offset: 8192,
      bytes: dataBytes,
    });
  });

  it("encodes OXVM v1 image-ref entries and decodes OXVB v1 seed-image-ref ops", () => {
    const digest = "ab".repeat(32);
    const mount = encodeVolumeMount(1, "/workspace/pgdata", [
      {
        path: "PG_VERSION",
        kind: "image-ref",
        mode: 0o600,
        uid: 1000,
        gid: 1000,
        size: 3,
        atimeNs: "10",
        mtimeNs: "20",
        ctimeNs: "30",
        imagePath: "/workspace/pgdata/PG_VERSION",
        imageSha256: digest,
      },
    ]);
    const pathLen = "PG_VERSION".length;
    const imagePathLen = "/workspace/pgdata/PG_VERSION".length;
    expect(mount.byteLength).toBe(20 + "/workspace/pgdata".length + 56 + pathLen + imagePathLen + 32);
    expect(mount[20 + "/workspace/pgdata".length]).toBe(4);

    const enc = new TextEncoder();
    const rel = enc.encode("PG_VERSION");
    const img = enc.encode("/workspace/pgdata/PG_VERSION");
    const raw = new Uint8Array(32 + 88 + rel.byteLength + img.byteLength);
    const view = new DataView(raw.buffer);
    raw.set(enc.encode("OXVB"), 0);
    view.setUint32(4, 1, true);
    view.setUint32(8, 1, true);
    view.setUint32(12, 0, true);
    view.setUint32(16, 1, true);
    view.setBigUint64(24, 9n, true);
    raw[32] = 10;
    view.setUint32(36, 0o600, true);
    view.setUint32(40, 1000, true);
    view.setUint32(44, 1000, true);
    view.setBigUint64(48, 3n, true);
    view.setBigInt64(56, 10n, true);
    view.setBigInt64(64, 20n, true);
    view.setBigInt64(72, 30n, true);
    view.setUint32(80, rel.byteLength, true);
    view.setUint32(84, img.byteLength, true);
    raw.fill(0xab, 88, 120);
    raw.set(rel, 120);
    raw.set(img, 120 + rel.byteLength);

    const decoded = decodeVolumeDirtyBatch(raw);
    expect(decoded.ops).toEqual([
      {
        kind: "seed-image-ref",
        path: "PG_VERSION",
        mode: 0o600,
        uid: 1000,
        gid: 1000,
        size: 3,
        atimeNs: 10n,
        mtimeNs: 20n,
        ctimeNs: 30n,
        imagePath: "/workspace/pgdata/PG_VERSION",
        imageSha256: digest,
      },
    ]);
  });
});
