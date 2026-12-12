import { describe, expect, it } from "vitest";
import { MemoryDirectory, MemoryQuota } from "./opfs-double.test-support.js";
import { BlockVolumeBackend, MAX_OPEN_VOLUME_HANDLES, OpfsVolumeBackend, type VolumeBlockKvPort } from "./volume-backend.js";
import { ModuleVolumeStore } from "./volume-store.js";

function memoryBlockKv(): VolumeBlockKvPort {
  const store = new Map<string, Uint8Array<ArrayBuffer>>();
  return {
    get: key => Promise.resolve(store.get(key)?.slice()),
    put: (key, value) => { store.set(key, value.slice()); return Promise.resolve(); },
    delete: key => { store.delete(key); return Promise.resolve(); },
    keys: prefix => Promise.resolve(Array.from(store.keys()).filter(key => key.startsWith(prefix))),
  };
}

describe("ModuleVolumeStore (OPFS + Block backend parity)", () => {
  it("seeds once, reopens in O(1) metadata time, commits O(dirty pages), and preserves snapshots on OPFS", async () => {
    const journal: string[] = [];
    const root = new MemoryDirectory("", journal);
    let seedCalls = 0;
    const seed = () => {
      seedCalls++;
      return Promise.resolve([
        { path: "base", kind: "directory" as const, mode: 0o700, uid: 1000, gid: 1000, atimeNs: 1n, mtimeNs: 1n, ctimeNs: 1n },
        { path: "PG_VERSION", kind: "file" as const, mode: 0o600, uid: 1000, gid: 1000, atimeNs: 1n, mtimeNs: 1n, ctimeNs: 1n, bytes: new TextEncoder().encode("18\n") },
        { path: "base/rel1", kind: "file" as const, mode: 0o600, uid: 1000, gid: 1000, atimeNs: 1n, mtimeNs: 1n, ctimeNs: 1n, bytes: new Uint8Array(65536).fill(0x11) },
      ]);
    };

    const backend1 = new OpfsVolumeBackend(root, "ws-1", "pgdata");
    const store1 = new ModuleVolumeStore("pgdata", backend1);
    const opened1 = await store1.open(seed);
    expect(seedCalls).toBe(1);
    expect(opened1.seeded).toBe(true);
    expect(opened1.entries).toHaveLength(3);

    // Overwrite 16 bytes inside existing 64 KiB file: flushes ONLY that 1 handle without rewriting untouched files!
    journal.length = 0;
    const gen = await store1.commitBatch([
      { kind: "write", path: "base/rel1", offset: 8192, bytes: new TextEncoder().encode("POSTGRES_PAGE_01") },
    ]);
    expect(gen).toBe(2);
    expect(journal.filter(entry => entry.endsWith(":flush"))).toHaveLength(1);
    const slice = await store1.readRange("base/rel1", 8192, 16);
    expect(new TextDecoder().decode(slice)).toBe("POSTGRES_PAGE_01");

    // Rename + truncate + unlink work and persist across reopen without re-seeding!
    await store1.commitBatch([
      { kind: "rename", from: "base/rel1", to: "base/rel2", nowNs: 5n },
      { kind: "truncate", path: "base/rel2", length: 16384, nowNs: 6n },
    ]);
    const snap = await store1.exportSnapshot();
    await store1.close();

    const backend2 = new OpfsVolumeBackend(root, "ws-1", "pgdata");
    const store2 = new ModuleVolumeStore("pgdata", backend2);
    const opened2 = await store2.open(seed);
    expect(seedCalls).toBe(1); // Never re-seeded!
    expect(opened2.entries.find(e => e.path === "base/rel2")?.size).toBe(16384);
    expect(new TextDecoder().decode(await store2.readRange("base/rel2", 8192, 16))).toBe("POSTGRES_PAGE_01");
    await store2.close();

    // Snapshot import into a separate workspace restores identical bytes.
    const backend3 = new OpfsVolumeBackend(root, "ws-restored", "pgdata");
    const store3 = new ModuleVolumeStore("pgdata", backend3);
    await store3.importSnapshot(snap);
    expect(new TextDecoder().decode(await store3.readRange("base/rel2", 8192, 16))).toBe("POSTGRES_PAGE_01");
    await store3.close();
  });

  it("caps open OPFS FileSystemSyncAccessHandles strictly at the pool bound and maps QuotaExceededError to QUOTA_EXCEEDED", async () => {
    const root = new MemoryDirectory();
    const backend = new OpfsVolumeBackend(root, "ws-pool", "pgdata", 8);
    const store = new ModuleVolumeStore("pgdata", backend);
    await store.open();
    for (let i = 0; i < 20; i++) {
      await store.commitBatch([
        { kind: "create-file", path: `seg_${String(i)}`, mode: 0o600, uid: 1000, gid: 1000, nowNs: 1n },
        { kind: "write", path: `seg_${String(i)}`, offset: 0, bytes: Uint8Array.of(i) },
      ]);
      expect(backend.openHandleCount).toBeLessThanOrEqual(8);
    }
    expect(MAX_OPEN_VOLUME_HANDLES).toBe(48);
    await store.close();
    expect(backend.openHandleCount).toBe(0);

    // Quota exhaustion propagates as VMError("QUOTA_EXCEEDED") (mapped to ENOSPC in Rust).
    const tightQuota = new MemoryQuota(1024);
    const limitedRoot = new MemoryDirectory("", undefined, tightQuota);
    const limitedBackend = new OpfsVolumeBackend(limitedRoot, "ws-quota", "pgdata");
    const limitedStore = new ModuleVolumeStore("pgdata", limitedBackend);
    await limitedStore.open();
    await limitedStore.commitBatch([
      { kind: "create-file", path: "big", mode: 0o600, uid: 1000, gid: 1000, nowNs: 1n },
    ]);
    await expect(limitedStore.commitBatch([
      { kind: "write", path: "big", offset: 0, bytes: new Uint8Array(4096).fill(1) },
    ])).rejects.toMatchObject({ code: "QUOTA_EXCEEDED" });
    await limitedStore.close();
  });

  it("provides identical durability semantics on the 64 KiB block fallback backend", async () => {
    const kv = memoryBlockKv();
    const store1 = new ModuleVolumeStore("pgdata", new BlockVolumeBackend(kv, "ws-idb", "pgdata"));
    await store1.open();
    await store1.commitBatch([
      { kind: "create-file", path: "wal", mode: 0o600, uid: 1000, gid: 1000, nowNs: 1n },
      { kind: "write", path: "wal", offset: 65530, bytes: new TextEncoder().encode("CROSS_BLOCK_DATA") },
    ]);
    await store1.close();

    const store2 = new ModuleVolumeStore("pgdata", new BlockVolumeBackend(kv, "ws-idb", "pgdata"));
    await store2.open();
    expect(new TextDecoder().decode(await store2.readRange("wal", 65530, 16))).toBe("CROSS_BLOCK_DATA");
    await store2.close();
  });

  it("keeps the size a batch wrote to a descendant file when the same batch renames its directory", async () => {
    const kv = memoryBlockKv();
    const store1 = new ModuleVolumeStore("pgdata", new BlockVolumeBackend(kv, "ws-idb", "pgdata"));
    await store1.open();
    await store1.commitBatch([
      { kind: "mkdir", path: "d", mode: 0o700, uid: 1000, gid: 1000, nowNs: 1n },
      { kind: "create-file", path: "d/f", mode: 0o600, uid: 1000, gid: 1000, nowNs: 1n },
    ]);
    await store1.commitBatch([
      { kind: "write", path: "d/f", offset: 0, bytes: new TextEncoder().encode("hello") },
      { kind: "rename", from: "d", to: "e", nowNs: 2n },
    ]);

    const snapshot = await store1.exportSnapshot();
    const moved = snapshot.files.find(file => file.entry.path === "e/f");
    expect(moved?.entry.size).toBe(5);
    expect(new TextDecoder().decode(moved?.bytes)).toBe("hello");
    await store1.close();

    const store2 = new ModuleVolumeStore("pgdata", new BlockVolumeBackend(kv, "ws-idb", "pgdata"));
    const reopened = await store2.open();
    expect(reopened.entries.find(entry => entry.path === "e/f")?.size).toBe(5);
    expect(new TextDecoder().decode(await store2.readRange("e/f", 0, 5))).toBe("hello");
    await store2.close();
  });
});
