import { describe, expect, it, vi } from "vitest";
import { MemoryDirectory } from "../opfs-double.test-support.js";
import {
  decodeTransformCachePayload,
  encodeTransformCacheEnvelope,
  TRANSFORM_CACHE_FORMAT,
  type TransformCacheEntry,
} from "./transform-cache.js";
import {
  readTransformCache,
  TRANSFORM_CACHE_SHARED_MAX_BYTES,
  TRANSFORM_CACHE_WORKSPACE_MAX_BYTES,
  writeTransformCache,
} from "../transform-cache-files.js";
import { seedPathsForNamespace, TransformStore, type TransformFiles, type TransformProgram } from "../transform-store.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const RELEASE_A = `${"a".repeat(64)}-0.1.0-alpha.408`;
const RELEASE_B = `${"b".repeat(64)}-0.1.0-alpha.409`;
const IMAGE_BASE = "c".repeat(64);

function makeEntry(key: string, payloadBytes = 32): TransformCacheEntry {
  const pad = "x".repeat(payloadBytes);
  return {
    key,
    module: {
      shape: {
        imports: [],
        exports: [],
        forwards: [],
        stars: [],
        dependencies: [],
        runtimeName: "r",
        factoryName: "f",
        topLevelAwait: false,
      },
      registration: { code: `reg:${pad}`, map: "{}" },
      implementation: { code: `impl:${pad}`, map: "{}" },
    },
  };
}

describe("SL-03 content-addressed cross-workspace & image-preseeded transform cache", () => {
  it("encodes and decodes versioned envelopes while rejecting wrong formats and extra keys", () => {
    const e1 = makeEntry("1".repeat(64));
    const encoded = encodeTransformCacheEnvelope([e1]);
    expect(decodeTransformCachePayload(JSON.parse(decoder.decode(encoded))).map(item => item.key)).toEqual([e1.key]);
    // Backwards-compatible decoding of legacy bare entry arrays.
    expect(decodeTransformCachePayload([e1]).map(item => item.key)).toEqual([e1.key]);
    // Wrong format version or extra keys must reject cleanly.
    expect(() => decodeTransformCachePayload({ version: TRANSFORM_CACHE_FORMAT + 1, entries: [e1] })).toThrow();
    expect(() => decodeTransformCachePayload({ version: TRANSFORM_CACHE_FORMAT, entries: [e1], extra: true })).toThrow();
  });

  it("derives engine-release-independent format-scoped seed paths", () => {
    const prog: TransformProgram = {
      entry: "/workspace/site/node_modules/@react-router/dev/bin.cjs",
      profile: { identity: "node24", runtimeSHA256: "d".repeat(64) },
    };
    const storeA = new TransformStore({ readTransformCache: () => Promise.resolve(undefined), writeTransformCache: () => Promise.resolve() }, RELEASE_A, () => undefined);
    const storeB = new TransformStore({ readTransformCache: () => Promise.resolve(undefined), writeTransformCache: () => Promise.resolve() }, RELEASE_B, () => undefined);
    const nsA = storeA.namespace(prog);
    const nsB = storeB.namespace(prog);
    expect(nsA).not.toBe(nsB);
    // Same program digest across engine rebuilds produces identical seed paths.
    const pathsA = seedPathsForNamespace(nsA);
    const pathsB = seedPathsForNamespace(nsB);
    expect(pathsA).toBeDefined();
    expect(pathsA).toEqual(pathsB);
    if (pathsA !== undefined) {
      expect(pathsA[0]).toMatch(new RegExp(`^/\\.oxvm-transform-seed/v${TRANSFORM_CACHE_FORMAT}/[0-9a-f]{64}\\.json$`));
      expect(pathsA[1]).toBe(`/.oxvm-transform-seed/v${TRANSFORM_CACHE_FORMAT}/shared.json`);
    }
  });

  it("retains entries non-destructively across restart wrappers and shares in-memory pool across entrypoints", async () => {
    const saved = new Map<string, Uint8Array<ArrayBuffer>>();
    const files: TransformFiles = {
      readTransformCache: ns => Promise.resolve(saved.get(ns)),
      writeTransformCache: (ns, data) => { saved.set(ns, data); return Promise.resolve(); },
    };
    const devProg: TransformProgram = { entry: "/workspace/site/node_modules/.bin/react-router", profile: { identity: "node24", runtimeSHA256: "d".repeat(64) } };
    const buildProg: TransformProgram = { entry: "/workspace/site/node_modules/vite/bin/vite.js", profile: { identity: "node24", runtimeSHA256: "d".repeat(64) } };
    const store = new TransformStore(files, RELEASE_A, () => undefined);
    const k1 = "1".repeat(64), k2 = "2".repeat(64), k3 = "3".repeat(64);

    // Full server run populates k1, k2, k3.
    store.keep(devProg, { entries: [makeEntry(k1), makeEntry(k2), makeEntry(k3)], used: [k1, k2, k3] });
    await store.flush();

    // Restart wrapper exits with only k1 used: must NOT wipe k2, k3.
    store.keep(devProg, { entries: [], used: [k1] });
    await store.flush();
    const reloaded = new TransformStore(files, RELEASE_A, () => undefined);
    expect((await reloaded.load(devProg))?.map(item => item.key).sort()).toEqual([k1, k2, k3]);

    // A second entrypoint in the same VM session sees the in-memory session pool.
    const buildLoaded = await store.load(buildProg);
    expect(buildLoaded?.map(item => item.key).sort()).toEqual([k1, k2, k3]);
  });

  it("enforces deterministic OPFS byte-cap LRU eviction and quarantines corrupt files", async () => {
    expect(TRANSFORM_CACHE_WORKSPACE_MAX_BYTES).toBe(128 * 1024 * 1024);
    expect(TRANSFORM_CACHE_SHARED_MAX_BYTES).toBe(192 * 1024 * 1024);

    const scope = new MemoryDirectory();
    const ns1 = `${"e".repeat(64)}-0.1.0-alpha.408-${"1".repeat(64)}`;
    const ns2 = `${"e".repeat(64)}-0.1.0-alpha.408-${"2".repeat(64)}`;
    const ns3 = `${"e".repeat(64)}-0.1.0-alpha.408-${"3".repeat(64)}`;
    const big1 = encodeTransformCacheEnvelope([makeEntry("1".repeat(64), 2048)]);
    const big2 = encodeTransformCacheEnvelope([makeEntry("2".repeat(64), 2048)]);
    const big3 = encodeTransformCacheEnvelope([makeEntry("3".repeat(64), 2048)]);

    // Tight byte cap holds at most ~2 files (~9 KB limit for 3x ~4.4 KB files).
    const maxBytes = big1.byteLength * 2 + 256;
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-13T10:00:00.000Z"));
      await writeTransformCache(scope, "ws-lru", ns1, big1, { sharedKey: IMAGE_BASE, workspaceMaxBytes: maxBytes, sharedMaxBytes: maxBytes });
      vi.advanceTimersByTime(100);
      await writeTransformCache(scope, "ws-lru", ns2, big2, { sharedKey: IMAGE_BASE, workspaceMaxBytes: maxBytes, sharedMaxBytes: maxBytes });
      vi.advanceTimersByTime(100);
      await writeTransformCache(scope, "ws-lru", ns3, big3, { sharedKey: IMAGE_BASE, workspaceMaxBytes: maxBytes, sharedMaxBytes: maxBytes });
    } finally {
      vi.useRealTimers();
    }

    // Oldest file (ns1) evicted by byte cap; newer files retained.
    expect(await readTransformCache(scope, "ws-lru", ns1)).toBeUndefined();
    expect(await readTransformCache(scope, "ws-lru", ns3)).toBeDefined();

    // Corrupt local file is deleted on read and falls back cleanly to seed without throwing.
    const wsDir = await (await scope.getDirectoryHandle("transform-cache", { create: true }))
      .getDirectoryHandle("ws-corrupt", { create: true });
    const writable = await (await wsDir.getFileHandle(`${ns1}.json`, { create: true })).createWritable();
    await writable.write(encoder.encode("{\"version\":999,\"entries\":[]}"));
    await writable.close();

    const seedBytes = encodeTransformCacheEnvelope([makeEntry("9".repeat(64))]);
    const recovered = await readTransformCache(scope, "ws-corrupt", ns1, {
      readSeed: () => Promise.resolve(seedBytes),
    });
    expect(recovered).toBeDefined();
    expect(decodeTransformCachePayload(JSON.parse(decoder.decode(recovered))).map(item => item.key)).toEqual(["9".repeat(64)]);
    // Corrupt file should have been quarantined/removed.
    await expect(wsDir.getFileHandle(`${ns1}.json`)).rejects.toThrow();
  });

  it("supports readOnlySeedOnly mode for ephemeral workspaces without reading or writing OPFS tiers", async () => {
    const scope = new MemoryDirectory();
    const ns = `${"e".repeat(64)}-0.1.0-alpha.408-${"5".repeat(64)}`;
    await writeTransformCache(scope, "ws-durable", ns, encodeTransformCacheEnvelope([makeEntry("5".repeat(64))]), IMAGE_BASE);

    const seedBytes = encodeTransformCacheEnvelope([makeEntry("6".repeat(64))]);
    // Ephemeral workspace must NOT see durable user workspace or _shared OPFS entries, only immutable image seeds.
    const ephemeralHit = await readTransformCache(scope, "ws-ephemeral", ns, {
      sharedKey: IMAGE_BASE,
      seedOnly: true,
      readSeed: () => Promise.resolve(seedBytes),
    });
    expect(ephemeralHit).toBeDefined();
    expect(decodeTransformCachePayload(JSON.parse(decoder.decode(ephemeralHit))).map(item => item.key)).toEqual(["6".repeat(64)]);

    const ephemeralMiss = await readTransformCache(scope, "ws-ephemeral", ns, {
      sharedKey: IMAGE_BASE,
      seedOnly: true,
    });
    expect(ephemeralMiss).toBeUndefined();
  });
});
