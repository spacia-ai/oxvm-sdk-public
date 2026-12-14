import { describe, expect, it } from "vitest";
import type { LinuxFileBatchOp, LinuxFileBatchResult, LinuxFileBatchStepResult } from "../../../js-process-types.js";
import { WASI } from "./errno.js";
import { GuestMemory } from "./memory.js";
import { encodeLaunch, preview1, type Preopen, type WasiFileCacheOptions } from "./preview1.js";
import { RIGHT } from "./rights.js";
import { FakeFiles } from "./files.test-support.js";
import { descriptor, streams } from "./streams.test-support.js";

const ROOT = 3;
const PATHS = 1024;
const OUT = 2048;
const BUFFER = 4096;
const ALL = (1n << 29n) - 1n;

function setupExclusive(
  files: FakeFiles,
  options: { readonly preopens?: readonly Preopen[]; readonly fileCache?: WasiFileCacheOptions; readonly pages?: number } = {},
) {
  const memory = new GuestMemory(new WebAssembly.Memory({ initial: options.pages ?? 8 }));
  const fake = streams({ files });
  const batches: (readonly LinuxFileBatchOp[])[] = [];
  const host = {
    ...fake.host,
    fs: {
      ...fake.host.fs,
      batch(ops: readonly LinuxFileBatchOp[]): LinuxFileBatchResult {
        batches.push(ops);
        const results: LinuxFileBatchStepResult[] = [];
        for (const op of ops) {
          if (op.kind === "pwrite") {
            const written = files.at.pwrite(op.fd, op.bytes, op.offset);
            results.push({ kind: "pwrite", written });
          } else if (op.kind === "fdatasync") {
            files.at.fdatasync(op.fd);
            results.push({ kind: "fdatasync" });
          } else if (op.kind === "fsync") {
            fake.host.fs.fsync(op.fd);
            results.push({ kind: "fsync" });
          } else if (op.kind === "pread") {
            const bytes = files.at.pread(op.fd, op.count, op.offset);
            results.push({ kind: "pread", bytes });
          } else if (op.kind === "ftruncate") {
            files.truncate(op.fd, BigInt(op.length));
            results.push({ kind: "ftruncate" });
          }
        }
        return { results };
      },
    },
  };
  const run = preview1(
    host,
    () => memory,
    { stdin: descriptor(0), stdout: descriptor(1), stderr: descriptor(2) },
    encodeLaunch(["sqlite"], {}),
    { stdin: false, stdout: false, stderr: false },
    options.preopens,
    options.fileCache,
  );
  const call = (name: string, ...args: readonly (number | bigint)[]): number => {
    const fn = run.imports[name];
    if (fn === undefined) throw new Error(`no import ${name}`);
    const result: unknown = Reflect.apply(fn, undefined, args);
    if (typeof result !== "number") throw new Error(`${name} returned ${String(result)}`);
    return result;
  };
  const path = (text: string, at = PATHS): [number, number] => {
    const bytes = new TextEncoder().encode(text);
    memory.write(at, bytes);
    return [at, bytes.byteLength];
  };
  const open = (dir: number, text: string, oflags = 0, base = ALL, inheriting = ALL, fdflags = 0): number => {
    const errno = call("path_open", dir, 0, ...path(text), oflags, base, inheriting, fdflags, OUT);
    if (errno !== 0) throw new Error(`path_open ${text} failed with WASI errno ${String(errno)}`);
    return memory.u32(OUT);
  };
  return { memory, files, batches, call, open, run };
}

describe("WASI exclusive positional page cache and OXJR 65559 batched flushes (SL-15)", () => {
  it("serves 16x 4 KiB sequential fd_pread calls from a single 64 KiB host pread", () => {
    const payload = new Uint8Array(64 * 1024);
    for (let i = 0; i < payload.byteLength; i += 1) payload[i] = (i * 31) & 0xff;
    const files = new FakeFiles({ "/data/db.sqlite": "" }, ["/data"]);
    const node = files.tree.get("/data/db.sqlite");
    if (node !== undefined) node.data = payload.slice();
    const { memory, call, open } = setupExclusive(files, { fileCache: { mode: "exclusive" } });

    const fd = open(ROOT, "data/db.sqlite", 0, RIGHT.fdRead | RIGHT.fdSeek, 0n);
    const beforePreads = files.calls.filter(c => c.op === "pread").length;

    for (let page = 0; page < 16; page += 1) {
      const offset = BigInt(page * 4096);
      memory.setU32(OUT, BUFFER);
      memory.setU32(OUT + 4, 4096);
      expect(call("fd_pread", fd, OUT, 1, offset, OUT + 64)).toBe(WASI.success);
      expect(memory.u32(OUT + 64)).toBe(4096);
      expect(memory.read(BUFFER, 4096)).toEqual(payload.subarray(page * 4096, (page + 1) * 4096));
    }

    const preads = files.calls.filter(c => c.op === "pread").length - beforePreads;
    expect(preads).toBe(1);
  });

  it("coalesces 16x 4 KiB fd_pwrite calls + fd_datasync into 1 OXJR 65559 batch call", () => {
    const files = new FakeFiles({}, ["/data"]);
    const { memory, batches, call, open, run } = setupExclusive(files, {
      fileCache: { mode: "exclusive" },
    });

    // O_CREAT | O_TRUNC (oflags = 1 | 8 = 9)
    const fd = open(ROOT, "data/wal.db", 9, RIGHT.fdRead | RIGHT.fdWrite | RIGHT.fdSeek | RIGHT.fdDatasync | RIGHT.fdFilestatGet, 0n);
    const expected = new Uint8Array(64 * 1024);
    for (let page = 0; page < 16; page += 1) {
      const chunk = new Uint8Array(4096).fill(page + 1);
      expected.set(chunk, page * 4096);
      memory.write(BUFFER, chunk);
      memory.setU32(OUT, BUFFER);
      memory.setU32(OUT + 4, 4096);
      expect(call("fd_pwrite", fd, OUT, 1, BigInt(page * 4096), OUT + 64)).toBe(WASI.success);
      expect(memory.u32(OUT + 64)).toBe(4096);
    }

    // Before fd_datasync, no batch flush has run yet, but fd_filestat_get already sees 64 KiB.
    expect(batches).toHaveLength(0);
    expect(call("fd_filestat_get", fd, OUT + 128)).toBe(WASI.success);
    expect(memory.u64(OUT + 128 + 32)).toBe(65536n);

    // fd_datasync flushes coalesced extent + fdatasync in ONE batch IPC call.
    expect(call("fd_datasync", fd)).toBe(WASI.success);
    expect(batches).toHaveLength(1);
    expect(batches[0]?.map(op => op.kind)).toEqual(["pwrite", "fdatasync"]);
    expect(run.context.fileCache.batchCalls).toBe(1);
    expect(run.context.fileCache.syncBarriers).toBe(1);
    expect(files.tree.get("/data/wal.db")?.data).toEqual(expected);
  });

  it("scopes exclusive caching per preopen while keeping other preopens write-through", () => {
    const files = new FakeFiles({ "/data/a.db": "", "/workspace/b.txt": "hello" }, ["/data", "/workspace"]);
    const dbNode = files.tree.get("/data/a.db");
    if (dbNode !== undefined) dbNode.data = new Uint8Array(8192).fill(7);
    const preopens: readonly Preopen[] = [
      { guest: "/data", host: "/data", readOnly: false, exclusive: true },
      { guest: "/workspace", host: "/workspace", readOnly: false },
    ];
    const { memory, batches, call, open } = setupExclusive(files, { preopens });

    // Preopen 3 = /data (exclusive), Preopen 4 = /workspace (write-through)
    const dbFd = open(3, "a.db", 0, RIGHT.fdRead | RIGHT.fdWrite | RIGHT.fdSeek | RIGHT.fdSync, 0n);
    const txtFd = open(4, "b.txt", 0, RIGHT.fdRead | RIGHT.fdWrite | RIGHT.fdSeek, 0n);

    memory.write(BUFFER, new Uint8Array([42, 43, 44, 45]));
    memory.setU32(OUT, BUFFER);
    memory.setU32(OUT + 4, 4);
    expect(call("fd_pwrite", dbFd, OUT, 1, 0n, OUT + 64)).toBe(WASI.success);
    expect(files.tree.get("/data/a.db")?.data[0]).toBe(7); // buffered until flush

    memory.write(BUFFER, new TextEncoder().encode("WORLD"));
    memory.setU32(OUT, BUFFER);
    memory.setU32(OUT + 4, 5);
    expect(call("fd_pwrite", txtFd, OUT, 1, 0n, OUT + 64)).toBe(WASI.success);
    expect(new TextDecoder().decode(files.tree.get("/workspace/b.txt")?.data)).toBe("WORLD"); // immediate write-through

    expect(call("fd_sync", dbFd)).toBe(WASI.success);
    expect(batches).toHaveLength(1);
    expect(batches[0]?.map(op => op.kind)).toEqual(["pwrite", "fsync"]);
    expect(files.tree.get("/data/a.db")?.data.subarray(0, 4)).toEqual(new Uint8Array([42, 43, 44, 45]));
  });

  it("flushes dirty extents on fd_close, fd_seek(END), and handles truncate and O_SYNC bypass cleanly", () => {
    const files = new FakeFiles({ "/data/existing.bin": "" }, ["/data"]);
    const existingNode = files.tree.get("/data/existing.bin");
    if (existingNode !== undefined) existingNode.data = new Uint8Array(8192).fill(9);
    const { memory, batches, call, open } = setupExclusive(files, {
      fileCache: { mode: "exclusive" },
    });

    // 1. O_SYNC (fdflags = 16) bypasses page cache completely.
    const syncFd = open(ROOT, "data/existing.bin", 0, RIGHT.fdRead | RIGHT.fdWrite | RIGHT.fdSeek, 0n, 16);
    memory.write(BUFFER, new Uint8Array([1, 2, 3]));
    memory.setU32(OUT, BUFFER);
    memory.setU32(OUT + 4, 3);
    expect(call("fd_pwrite", syncFd, OUT, 1, 0n, OUT + 64)).toBe(WASI.success);
    expect(files.tree.get("/data/existing.bin")?.data.subarray(0, 3)).toEqual(new Uint8Array([1, 2, 3]));
    expect(call("fd_close", syncFd)).toBe(WASI.success);

    // 2. Write-only without O_TRUNC falls back to host pwrite without attempting pread on partial page.
    const woFd = open(ROOT, "data/existing.bin", 0, RIGHT.fdWrite | RIGHT.fdSeek, 0n);
    const preadsBefore = files.calls.filter(c => c.op === "pread").length;
    memory.write(BUFFER, new Uint8Array([55, 66]));
    memory.setU32(OUT, BUFFER);
    memory.setU32(OUT + 4, 2);
    expect(call("fd_pwrite", woFd, OUT, 1, 10n, OUT + 64)).toBe(WASI.success);
    expect(files.calls.filter(c => c.op === "pread").length).toBe(preadsBefore);
    expect(files.tree.get("/data/existing.bin")?.data.subarray(10, 12)).toEqual(new Uint8Array([55, 66]));
    expect(call("fd_close", woFd)).toBe(WASI.success);

    // 3. Exclusive fd_pwrite flushed automatically by fd_seek(END), fd_filestat_set_size, and fd_close.
    const rwFd = open(ROOT, "data/trunc.db", 9, RIGHT.fdRead | RIGHT.fdWrite | RIGHT.fdSeek | RIGHT.fdFilestatSetSize, 0n);
    memory.write(BUFFER, new Uint8Array(100).fill(0xab));
    memory.setU32(OUT, BUFFER);
    memory.setU32(OUT + 4, 100);
    expect(call("fd_pwrite", rwFd, OUT, 1, 0n, OUT + 64)).toBe(WASI.success);
    expect(call("fd_seek", rwFd, 0n, 2, OUT + 72)).toBe(WASI.success); // SEEK_END flushes first
    expect(memory.u64(OUT + 72)).toBe(100n);
    expect(call("fd_filestat_set_size", rwFd, 32n)).toBe(WASI.success);
    expect(files.tree.get("/data/trunc.db")?.data.byteLength).toBe(32);

    // Another buffered write flushed automatically on fd_close.
    memory.write(BUFFER, new Uint8Array([0xcd, 0xef]));
    memory.setU32(OUT, BUFFER);
    memory.setU32(OUT + 4, 2);
    expect(call("fd_pwrite", rwFd, OUT, 1, 30n, OUT + 64)).toBe(WASI.success);
    const batchesBeforeClose = batches.length;
    expect(call("fd_close", rwFd)).toBe(WASI.success);
    expect(batches.length).toBe(batchesBeforeClose + 1);
    expect(files.tree.get("/data/trunc.db")?.data.subarray(30, 32)).toEqual(new Uint8Array([0xcd, 0xef]));
  });
});
