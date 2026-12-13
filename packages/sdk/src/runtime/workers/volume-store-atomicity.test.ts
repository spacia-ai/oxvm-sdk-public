import { describe, expect, it } from "vitest";
import { MemoryDirectory, MemoryFile, MemoryQuota } from "./opfs-double.test-support.js";
import { OpfsVolumeBackend } from "./volume-backend.js";
import { ModuleVolumeStore, type VolumeMutationOp } from "./volume-store.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function create(path: string): VolumeMutationOp {
  return { kind: "create-file", path, mode: 0o600, uid: 1000, gid: 1000, nowNs: 1n };
}

function write(path: string, text: string, offset = 0): VolumeMutationOp {
  return { kind: "write", path, offset, bytes: encoder.encode(text) };
}

async function openStore(root: MemoryDirectory, workspaceId = "ws-1"): Promise<ModuleVolumeStore> {
  const store = new ModuleVolumeStore("pgdata", new OpfsVolumeBackend(root, workspaceId, "pgdata"));
  await store.open();
  return store;
}

function volumeDirectory(root: MemoryDirectory, workspaceId = "ws-1"): MemoryDirectory {
  const found = root.find(`volumes/${workspaceId}/pgdata`);
  if (!(found instanceof MemoryDirectory)) throw new Error("volume directory is missing");
  return found;
}

async function readText(store: ModuleVolumeStore, path: string, length = 64): Promise<string> {
  return decoder.decode(await store.readRange(path, 0, length));
}

describe("ModuleVolumeStore crash and failure atomicity", () => {
  it("keeps the committed index readable when the next metadata commit fails mid-write", async () => {
    const root = new MemoryDirectory();
    const store = await openStore(root);
    await store.commitBatch([create("a"), write("a", "committed")]);

    volumeDirectory(root).failWrites(new DOMException("disk went away", "InvalidStateError"));
    await expect(store.commitBatch([create("b"), write("b", "lost")])).rejects.toMatchObject({ code: "STORAGE_ERROR" });
    volumeDirectory(root).failWrites(undefined);
    await store.close();

    const reopened = await openStore(root);
    expect(await readText(reopened, "a")).toBe("committed");
    await expect(reopened.readRange("b", 0, 4)).rejects.toMatchObject({ code: "STORAGE_NOT_FOUND" });
    await reopened.close();
  });

  it("rolls the in-memory index back when a commit fails, so a later commit cannot publish it", async () => {
    const root = new MemoryDirectory();
    const store = await openStore(root);
    await store.commitBatch([create("a"), write("a", "kept")]);

    volumeDirectory(root).failWrites(new DOMException("disk went away", "InvalidStateError"));
    await expect(store.commitBatch([{ kind: "unlink", path: "a" }])).rejects.toMatchObject({ code: "STORAGE_ERROR" });
    volumeDirectory(root).failWrites(undefined);

    expect(await readText(store, "a")).toBe("kept");
    await store.commitBatch([{ kind: "chmod", path: "a", mode: 0o644, nowNs: 2n }]);
    await store.close();

    const reopened = await openStore(root);
    expect(await readText(reopened, "a")).toBe("kept");
    await reopened.close();
  });

  it("does not keep stale bytes of a blob an interrupted seed left behind", async () => {
    const root = new MemoryDirectory();
    const files = root.directory("volumes", true).directory("ws-1", true).directory("pgdata", true).directory("files", true);
    files.file("b1.bin", true).setBytes(encoder.encode("stale-bytes-from-an-interrupted-seed"));

    const store = new ModuleVolumeStore("pgdata", new OpfsVolumeBackend(root, "ws-1", "pgdata"));
    const manifest = await store.open(() => Promise.resolve([
      { path: "PG_VERSION", kind: "file" as const, mode: 0o600, uid: 1000, gid: 1000, atimeNs: 1n, mtimeNs: 1n, ctimeNs: 1n, bytes: encoder.encode("18\n") },
    ]));
    expect(manifest.entries.find(entry => entry.path === "PG_VERSION")?.size).toBe(3);
    expect(await readText(store, "PG_VERSION")).toBe("18\n");
    await store.close();
  });

  it("restores the previous contents when a snapshot import fails", async () => {
    const quota = new MemoryQuota(64 * 1024);
    const root = new MemoryDirectory("", undefined, quota);
    const store = await openStore(root);
    await store.commitBatch([create("a"), write("a", "before-import")]);
    const big = new Uint8Array(128 * 1024).fill(7);
    const snapshot = {
      formatVersion: 1 as const,
      volumeId: "pgdata",
      generation: 9,
      files: [{
        entry: { path: "huge", kind: "file" as const, mode: 0o600, uid: 1000, gid: 1000, size: big.byteLength, atimeNs: "1", mtimeNs: "1", ctimeNs: "1" },
        bytes: big,
      }],
    };
    await expect(store.importSnapshot(snapshot)).rejects.toMatchObject({ code: "QUOTA_EXCEEDED" });
    await store.close();

    const reopened = await openStore(root);
    expect(await readText(reopened, "a")).toBe("before-import");
    await reopened.close();
  });

  it("serializes concurrent batches on one volume", async () => {
    const root = new MemoryDirectory();
    const store = await openStore(root);
    const first = store.commitBatch([create("a"), write("a", "hello")]);
    const second = store.commitBatch([{ kind: "rename", from: "a", to: "b", nowNs: 2n }]);
    await expect(Promise.all([first, second])).resolves.toHaveLength(2);
    expect(await readText(store, "b")).toBe("hello");
    await store.close();
  });
});

describe("ModuleVolumeStore batch semantics", () => {
  it("drops writes queued for a file that a later create-file in the same batch replaces", async () => {
    const root = new MemoryDirectory();
    const store = await openStore(root);
    await store.commitBatch([create("f")]);
    await store.commitBatch([write("f", "old-and-longer"), create("f"), write("f", "new")]);
    expect(await readText(store, "f")).toBe("new");
    await store.close();
  });

  it("fails a write to a path that is not a stored file instead of dropping it", async () => {
    const root = new MemoryDirectory();
    const store = await openStore(root);
    await expect(store.commitBatch([write("missing", "data")])).rejects.toMatchObject({ code: "STORAGE_NOT_FOUND" });
    await store.close();
  });

  it("keeps a file renamed onto itself", async () => {
    const root = new MemoryDirectory();
    const store = await openStore(root);
    await store.commitBatch([create("a"), write("a", "same")]);
    await store.commitBatch([{ kind: "rename", from: "a", to: "a", nowNs: 2n }]);
    expect(await readText(store, "a")).toBe("same");
    await store.close();
    const reopened = await openStore(root);
    expect(await readText(reopened, "a")).toBe("same");
    await reopened.close();
  });

  it("releases the blob of a file that a symlink replaces", async () => {
    const root = new MemoryDirectory();
    const store = await openStore(root);
    await store.commitBatch([create("a"), write("a", "gone")]);
    await store.commitBatch([{ kind: "symlink", path: "a", target: "b", mode: 0o777, uid: 1000, gid: 1000, nowNs: 2n }]);
    const files = root.find("volumes/ws-1/pgdata/files");
    expect(files instanceof MemoryDirectory ? files.names() : ["missing"]).toEqual([]);
    await store.close();
  });
});

describe("OpfsVolumeBackend index files", () => {
  it("refuses a volume whose every index copy is corrupt with a typed error", async () => {
    const root = new MemoryDirectory();
    const store = await openStore(root);
    await store.commitBatch([create("a")]);
    await store.close();
    for (const name of volumeDirectory(root).names()) {
      const entry = volumeDirectory(root).find(name);
      if (entry instanceof MemoryFile) entry.setBytes(encoder.encode("{not json"));
    }
    const reopened = new ModuleVolumeStore("pgdata", new OpfsVolumeBackend(root, "ws-1", "pgdata"));
    await expect(reopened.open()).rejects.toMatchObject({ code: "STORAGE_ERROR" });
  });
});
