import { describe, expect, it } from "vitest";
import { MemoryDirectory } from "./opfs-double.test-support.js";
import { encodeUserspaceRootfsMetadata, type UserspaceRootfsManifest } from "../userspace-rootfs.js";
import {
  findOxrfFileIdentity,
  loadVerifiedPackIndex,
  readVerifiedOxrfCache,
  readVerifiedPackedBlob,
  writeVerifiedOxrfCache,
} from "./rootfs-oxrf-cache.js";
import type { Backend } from "./rootfs-store-backend.js";
import { sha256 } from "./rootfs-store-backend.js";

function sampleManifest(): UserspaceRootfsManifest {
  const blob = "a".repeat(64);
  const ev = (digit: string) => ({ url: new URL(`https://img.test/ev/${digit}`), bytes: 4, sha256: digit.repeat(64) });
  return {
    schemaVersion: 6,
    kind: "linux-user-rootfs",
    id: "test-img",
    version: "1.0.0",
    architecture: "x86_64",
    cpuProfile: "x86-64-v2",
    sourceDateEpoch: 1_786_060_800,
    rootTreeSha256: "1".repeat(64),
    workspaceBaseSha256: "2".repeat(64),
    fileCount: 3,
    totalBytes: 42,
    blobs: [{ sha256: blob, bytes: 42, url: new URL("https://img.test/blobs/aa") }],
    entries: [
      { type: "directory", path: "bin", mode: 0o755, ownership: { uid: 0, gid: 0 }, times: { accessNs: "0", modificationNs: "0" } },
      { type: "file", path: "bin/sh", mode: 0o755, blob, ownership: { uid: 0, gid: 0 }, times: { accessNs: "0", modificationNs: "0" } },
      { type: "hardlink", path: "bin/ash", mode: 0o755, target: "bin/sh", ownership: { uid: 0, gid: 0 }, times: { accessNs: "0", modificationNs: "0" } },
    ],
    runtimes: { supportingFiles: [] },
    provenance: {
      keyId: "author",
      signature: "A".repeat(86),
      sbom: ev("b"),
      notices: ev("c"),
      correspondingSources: ev("d"),
      reproducibility: ev("e"),
    },
  };
}

describe("rootfs-oxrf-cache", () => {
  const url = new URL("https://img.test/manifest.json");
  const digest = "f".repeat(64);
  const trusted = { keyId: "author", publicKey: new Uint8Array(32).fill(7) };

  it("round_trips_verified_oxrf_cache_bound_to_manifest_url_digest_and_key", async () => {
    const root = new MemoryDirectory();
    const backend: Backend = { kind: "opfs", root };
    const manifest = sampleManifest();
    const oxrf = encodeUserspaceRootfsMetadata(manifest);
    await writeVerifiedOxrfCache(backend, {
      manifestUrl: url,
      manifestSHA256: digest,
      manifestBytes: 1234,
      trusted,
      manifest,
      metadata: oxrf,
    });

    const hit = await readVerifiedOxrfCache(backend, url, digest, trusted);
    expect(hit).toBeDefined();
    expect(hit?.receipt.id).toBe("test-img");
    expect(hit?.receipt.manifestBytes).toBe(1234);
    expect(hit?.metadata).toEqual(oxrf);
    expect(hit?.receipt.oxrfSha256).toBe(await sha256(oxrf));
  });

  it("rejects_oxrf_cache_on_tampered_binary_or_mismatched_key_or_url", async () => {
    const root = new MemoryDirectory();
    const backend: Backend = { kind: "opfs", root };
    const manifest = sampleManifest();
    const oxrf = encodeUserspaceRootfsMetadata(manifest);
    await writeVerifiedOxrfCache(backend, {
      manifestUrl: url,
      manifestSHA256: digest,
      manifestBytes: 1234,
      trusted,
      manifest,
      metadata: oxrf,
    });

    expect(await readVerifiedOxrfCache(backend, new URL("https://other.test/manifest.json"), digest, trusted)).toBeUndefined();
    expect(await readVerifiedOxrfCache(backend, url, digest, { ...trusted, keyId: "other" })).toBeUndefined();
    expect(await readVerifiedOxrfCache(backend, url, digest, { ...trusted, publicKey: new Uint8Array(32).fill(9) })).toBeUndefined();

    // Flip 1 byte in stored OXRF binary: SHA-256 verification must reject it.
    const cacheDir = root.directory("userspace-rootfs", false).directory("oxrf-cache-v1", false);
    const binFile = cacheDir.file(`${digest}.oxrf`, false);
    const tampered = binFile.bytes.slice();
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 1;
    binFile.setBytes(tampered);
    expect(await readVerifiedOxrfCache(backend, url, digest, trusted)).toBeUndefined();
  });

  it("finds_file_identity_from_oxrf_binary_without_parsing_manifest_json", () => {
    const oxrf = encodeUserspaceRootfsMetadata(sampleManifest());
    expect(findOxrfFileIdentity(oxrf, "/bin/sh")).toEqual({ sha256: "a".repeat(64), bytes: 42 });
    expect(findOxrfFileIdentity(oxrf, "/bin/ash")).toEqual({ sha256: "a".repeat(64), bytes: 42 });
    expect(findOxrfFileIdentity(oxrf, "/bin/missing")).toBeUndefined();
  });

  it("reads_verified_single_extent_blobs_from_cached_pack_index_without_manifest_parse", async () => {
    const root = new MemoryDirectory();
    const backend: Backend = { kind: "opfs", root };
    const body = new TextEncoder().encode("#!/bin/sh\necho ok\n");
    const blobSha = await sha256(body);
    const chunkBytes = new Uint8Array(64);
    chunkBytes.set(body, 10);
    const chunkSha = await sha256(chunkBytes);
    const base = sampleManifest();
    const binDir = base.entries[0];
    if (binDir === undefined) throw new Error("missing dir");
    const manifest: UserspaceRootfsManifest = {
      ...base,
      schemaVersion: 9,
      blobs: [{ sha256: blobSha, bytes: body.byteLength, url: new URL("https://img.test/blobs/sh") }],
      entries: [
        binDir,
        { type: "file", path: "bin/sh", mode: 0o755, blob: blobSha, ownership: { uid: 0, gid: 0 }, times: { accessNs: "0", modificationNs: "0" } },
      ],
      packs: {
        artifacts: [{
          sha256: chunkSha,
          encoding: "gzip",
          url: new URL("https://img.test/packs/c0"),
          encodedBytes: chunkBytes.byteLength,
          encodedSha256: chunkSha,
        }],
        index: {
          version: 1,
          chunks: [{ sha256: chunkSha, bytes: chunkBytes.byteLength }],
          blobs: [{ sha256: blobSha, extents: [{ chunk: chunkSha, offset: 10, bytes: body.byteLength, fileOffset: 0 }] }],
        },
      },
    };
    const oxrf = encodeUserspaceRootfsMetadata(manifest);
    await writeVerifiedOxrfCache(backend, { manifestUrl: url, manifestSHA256: digest, manifestBytes: 999, trusted, manifest, metadata: oxrf });
    const packsDir = root.directory("userspace-rootfs", true).directory("packs", true);
    packsDir.file(chunkSha, true).setBytes(chunkBytes);

    const hit = await readVerifiedOxrfCache(backend, url, digest, trusted);
    if (hit === undefined) throw new Error("expected cache hit");
    expect(hit.receipt.packsSha256).toBeDefined();
    const packIdx = await loadVerifiedPackIndex(backend, hit.receipt);
    if (packIdx === undefined) throw new Error("expected pack index");
    expect(await readVerifiedPackedBlob(backend, packIdx, blobSha, body.byteLength)).toEqual(body);

    // Tampering the pack chunk must fail SHA-256 verification cleanly.
    const broken = chunkBytes.slice();
    broken[10] = (broken[10] ?? 0) ^ 1;
    packsDir.file(chunkSha, false).setBytes(broken);
    expect(await readVerifiedPackedBlob(backend, packIdx, blobSha, body.byteLength)).toBeUndefined();
  });
});
