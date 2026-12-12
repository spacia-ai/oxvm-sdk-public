import { describe, expect, it } from "vitest";
import { MemoryDirectory } from "./opfs-double.test-support.js";
import { decodeTransformCacheEntries, type TransformCacheEntry } from "./assistance/transform-cache.js";
import { readTransformCache, writeTransformCache } from "./transform-cache-files.js";

const encoder = new TextEncoder(), decoder = new TextDecoder();
const IMAGE_BASE_A = "a".repeat(64);
const IMAGE_BASE_B = "b".repeat(64);
const NAMESPACE = `${"e".repeat(64)}-0.1.0-alpha.408-${"f".repeat(64)}`;

function entry(key: string, label: string): TransformCacheEntry {
  return {
    key,
    module: {
      shape: { imports: [], exports: [], forwards: [], stars: [], dependencies: [], runtimeName: "r", factoryName: "f", topLevelAwait: false },
      registration: { code: `reg:${label}`, map: "{}" },
      implementation: { code: `impl:${label}`, map: "{}" },
    },
  };
}

function encode(entries: readonly TransformCacheEntry[]): Uint8Array<ArrayBuffer> {
  return new Uint8Array(encoder.encode(JSON.stringify(entries)));
}

describe("transform-cache-files shared content-addressed tier", () => {
  it("shares entries across workspaces within the same storage scope and image base, isolating other images and scopes", async () => {
    const scopeOne = new MemoryDirectory();
    const scopeTwo = new MemoryDirectory();
    const key1 = "1".repeat(64), key2 = "2".repeat(64);

    await writeTransformCache(scopeOne, "ws-1", NAMESPACE, encode([entry(key1, "ws1")]), IMAGE_BASE_A);

    // Brand-new workspace ws-2 in the same scope and image base hits shared cache immediately.
    const hitBytes = await readTransformCache(scopeOne, "ws-2", NAMESPACE, { sharedKey: IMAGE_BASE_A });
    expect(hitBytes).toBeDefined();
    expect(decodeTransformCacheEntries(JSON.parse(decoder.decode(hitBytes))).map(item => item.key)).toEqual([key1]);

    // Different image base or different embedder scope never sees ws-1's entries.
    expect(await readTransformCache(scopeOne, "ws-2", NAMESPACE, { sharedKey: IMAGE_BASE_B })).toBeUndefined();
    expect(await readTransformCache(scopeTwo, "ws-2", NAMESPACE, { sharedKey: IMAGE_BASE_A })).toBeUndefined();

    // ws-2 writes its own new entry; subsequent reads merge shared + workspace entries cleanly.
    await writeTransformCache(scopeOne, "ws-2", NAMESPACE, encode([entry(key2, "ws2")]), IMAGE_BASE_A);
    const mergedBytes = await readTransformCache(scopeOne, "ws-3", NAMESPACE, { sharedKey: IMAGE_BASE_A });
    expect(mergedBytes).toBeDefined();
    expect(decodeTransformCacheEntries(JSON.parse(decoder.decode(mergedBytes))).map(item => item.key).sort()).toEqual([key1, key2]);
  });

  it("degrades gracefully on corrupt shared cache and supports pre-seeded image transforms", async () => {
    const scope = new MemoryDirectory();
    const key1 = "3".repeat(64), keySeed = "4".repeat(64);

    // Pre-seeded image transform works when neither workspace nor shared tier exists.
    const seeded = await readTransformCache(scope, "ws-fresh", NAMESPACE, {
      sharedKey: IMAGE_BASE_A,
      readSeed: () => Promise.resolve(encode([entry(keySeed, "seed")])),
    });
    expect(seeded).toBeDefined();
    expect(decodeTransformCacheEntries(JSON.parse(decoder.decode(seeded))).map(item => item.key)).toEqual([keySeed]);

    // Corrupt shared file never blocks reading a healthy workspace-local file.
    const root = await (await scope.getDirectoryHandle("transform-cache", { create: true }))
      .getDirectoryHandle("_shared", { create: true })
      .then(dir => dir.getDirectoryHandle(IMAGE_BASE_A, { create: true }));
    const writable = await (await root.getFileHandle(`${NAMESPACE}.json`, { create: true })).createWritable();
    await writable.write(encoder.encode("{corrupt json"));
    await writable.close();

    await writeTransformCache(scope, "ws-healthy", NAMESPACE, encode([entry(key1, "healthy")]));
    const recovered = await readTransformCache(scope, "ws-healthy", NAMESPACE, { sharedKey: IMAGE_BASE_A });
    expect(recovered).toBeDefined();
    expect(decodeTransformCacheEntries(JSON.parse(decoder.decode(recovered))).map(item => item.key)).toEqual([key1]);
  });
});
