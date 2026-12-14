import { describe, expect, it } from "vitest";
import type { LinuxFileBatchOp, LinuxFileBatchResult, LinuxFileBatchStepResult } from "../../../js-process-types.js";
import { WASI } from "./errno.js";
import { GuestMemory } from "./memory.js";
import { encodeLaunch, preview1, type Preopen, type WasiFileCacheOptions } from "./preview1.js";
import { RIGHT } from "./rights.js";
import { settleFileCache } from "./run.js";
import { bridgeCommand } from "./bridge/command.js";
import { Handles } from "./bridge/handles.js";
import type { NativeRunResult } from "./host.js";
import { FakeFiles } from "./files.test-support.js";
import { descriptor, streams, TEST_IDENTITY } from "./streams.test-support.js";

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
  /** `fail`: the next batches the host refuses with EIO before running any step; `short`: next batched pwrites that write half. */
  const faults = { fail: 0, short: 0 };
  const host = {
    ...fake.host,
    fs: {
      ...fake.host.fs,
      batch(ops: readonly LinuxFileBatchOp[]): LinuxFileBatchResult {
        batches.push(ops);
        if (faults.fail > 0) { faults.fail -= 1; return { results: [], error: { index: 0, errno: 5 } }; }
        const results: LinuxFileBatchStepResult[] = [];
        for (const op of ops) {
          if (op.kind === "pwrite") {
            const short = faults.short > 0 && op.bytes.byteLength > 1;
            if (short) faults.short -= 1;
            const written = files.at.pwrite(op.fd, short ? op.bytes.subarray(0, op.bytes.byteLength >> 1) : op.bytes, op.offset);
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
  const pwrite = (fd: number, offset: bigint, bytes: Uint8Array): number => {
    memory.write(BUFFER, bytes); memory.setU32(OUT, BUFFER); memory.setU32(OUT + 4, bytes.byteLength);
    return call("fd_pwrite", fd, OUT, 1, offset, OUT + 64);
  };
  const pread = (fd: number, offset: bigint, length: number): Uint8Array => {
    memory.setU32(OUT, BUFFER); memory.setU32(OUT + 4, length);
    const errno = call("fd_pread", fd, OUT, 1, offset, OUT + 64);
    if (errno !== 0) throw new Error(`fd_pread failed with WASI errno ${String(errno)}`);
    return memory.read(BUFFER, memory.u32(OUT + 64));
  };
  return { memory, files, batches, faults, call, path, open, pwrite, pread, run };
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

const RW = RIGHT.fdRead | RIGHT.fdWrite | RIGHT.fdSeek | RIGHT.fdSync | RIGHT.fdDatasync | RIGHT.fdFdstatSetFlags;
const bytesOf = (value: string): Uint8Array => new TextEncoder().encode(value);
const contentOf = (files: FakeFiles, path: string): string => new TextDecoder().decode(files.tree.get(path)?.data);

describe("WASI exclusive file cache: aliases, flush ordering, failures and durability", () => {
  it("shares cached pages between two descriptors of the same file", () => {
    const { files, call, open, pwrite, pread } = setupExclusive(new FakeFiles({ "/data/db": "old!" }, ["/data"]), { fileCache: { mode: "exclusive" } });
    const a = open(ROOT, "data/db", 0, RW, 0n), b = open(ROOT, "data/db", 0, RW, 0n);
    expect(pread(b, 0n, 4)).toEqual(bytesOf("old!"));
    expect(pwrite(a, 0n, bytesOf("new!"))).toBe(WASI.success);
    expect(pread(b, 0n, 4)).toEqual(bytesOf("new!"));
    expect(call("fd_sync", a)).toBe(WASI.success);
    expect(contentOf(files, "/data/db")).toBe("new!");
    expect(pread(b, 0n, 4)).toEqual(bytesOf("new!"));
  });

  it("shares cached pages between descriptors of two hard links to one file", () => {
    const { files, call, path, open, pwrite, pread } = setupExclusive(new FakeFiles({ "/data/db": "old!" }, ["/data"]), { fileCache: { mode: "exclusive" } });
    expect(call("path_link", ROOT, 0, ...path("data/db"), ROOT, ...path("data/link", PATHS + 64))).toBe(WASI.success);
    const a = open(ROOT, "data/db", 0, RW, 0n), b = open(ROOT, "data/link", 0, RW, 0n);
    expect(pread(b, 0n, 4)).toEqual(bytesOf("old!"));
    expect(pwrite(a, 0n, bytesOf("new!"))).toBe(WASI.success);
    expect(pread(b, 0n, 4)).toEqual(bytesOf("new!"));
    expect(call("fd_close", a)).toBe(WASI.success);
    expect(contentOf(files, "/data/link")).toBe("new!");
  });

  it("flushes and evicts the cached view before uncached positional I/O through another descriptor", () => {
    const { open, pwrite, pread } = setupExclusive(new FakeFiles({ "/data/db": "0123456789" }, ["/data"]), { fileCache: { mode: "exclusive" } });
    const cached = open(ROOT, "data/db", 0, RW, 0n);
    const uncached = open(ROOT, "data/db", 0, RW, 0n, 4); // O_NONBLOCK keeps this descriptor out of the cache
    expect(pwrite(cached, 0n, bytesOf("AB"))).toBe(WASI.success);
    expect(pread(uncached, 0n, 2)).toEqual(bytesOf("AB"));
    expect(pwrite(uncached, 4n, bytesOf("XY"))).toBe(WASI.success);
    expect(pread(cached, 0n, 10)).toEqual(bytesOf("AB23XY6789"));
  });

  it("issues another durability barrier after retrying a short batched write", () => {
    const { files, faults, call, open, pwrite, run } = setupExclusive(new FakeFiles({}, ["/data"]), { fileCache: { mode: "exclusive" } });
    const fd = open(ROOT, "data/wal", 9, RW, 0n);
    const data = new Uint8Array(4096).fill(7);
    expect(pwrite(fd, 0n, data)).toBe(WASI.success);
    faults.short = 1;
    const before = files.calls.length;
    expect(call("fd_datasync", fd)).toBe(WASI.success);
    expect(files.calls.slice(before).map(entry => entry.op)).toEqual(["pwrite", "fdatasync", "pwrite", "fdatasync"]);
    expect(files.tree.get("/data/wal")?.data).toEqual(data);
    expect(run.context.fileCache.syncBarriers).toBe(2);
  });

  it("writes cached overwrites in place before fd_fdstat_set_flags turns on O_APPEND", () => {
    const { files, call, open, pwrite } = setupExclusive(new FakeFiles({ "/data/log": "0123456789" }, ["/data"]), { fileCache: { mode: "exclusive" } });
    const fd = open(ROOT, "data/log", 0, RW, 0n);
    expect(pwrite(fd, 0n, bytesOf("AB"))).toBe(WASI.success);
    expect(call("fd_fdstat_set_flags", fd, 1)).toBe(WASI.success);
    expect(contentOf(files, "/data/log")).toBe("AB23456789");
    // Now O_APPEND, the descriptor writes through: Linux pwrite appends.
    expect(pwrite(fd, 0n, bytesOf("Z"))).toBe(WASI.success);
    expect(contentOf(files, "/data/log")).toBe("AB23456789Z");
  });

  it("keeps dirty pages when the flush before an uncached write fails", () => {
    const { files, faults, memory, call, open, pwrite } = setupExclusive(new FakeFiles({ "/data/db": "0123456789" }, ["/data"]), { fileCache: { mode: "exclusive" } });
    const fd = open(ROOT, "data/db", 0, RW, 0n);
    expect(pwrite(fd, 0n, bytesOf("AB"))).toBe(WASI.success);
    faults.fail = 1;
    memory.write(BUFFER, bytesOf("Q")); memory.setU32(OUT, BUFFER); memory.setU32(OUT + 4, 1);
    expect(call("fd_write", fd, OUT, 1, OUT + 64)).toBe(WASI.io);
    expect(contentOf(files, "/data/db")).toBe("0123456789");
    expect(call("fd_sync", fd)).toBe(WASI.success);
    expect(contentOf(files, "/data/db")).toBe("AB23456789");
  });

  it("reports cached data the end of a run could not write instead of exiting 0", () => {
    const { files, faults, open, pwrite, run } = setupExclusive(new FakeFiles({ "/data/db": "0123456789" }, ["/data"]), { fileCache: { mode: "exclusive" } });
    const fd = open(ROOT, "data/db", 0, RW, 0n);
    expect(pwrite(fd, 0n, bytesOf("AB"))).toBe(WASI.success);
    const failures: string[] = [];
    const host = { fail: (status: number, message: string) => { failures.push(message); return status; } };
    faults.fail = 1;
    expect(settleFileCache(host, run.context.fileCache, "sqlite", 0)).toBe(1);
    expect(failures).toEqual(["sqlite: cached file data could not be written (Linux errno 5)"]);
    expect(settleFileCache(host, run.context.fileCache, "sqlite", 0)).toBe(0);
    expect(contentOf(files, "/data/db")).toBe("AB23456789");
  });

  it("writes cached data back before a native child runs and drops the view the child may change", () => {
    const { files, memory, open, pwrite, pread, run } = setupExclusive(new FakeFiles({ "/data/db": "0123456789" }, ["/data"]), { fileCache: { mode: "exclusive" } });
    const fd = open(ROOT, "data/db", 0, RW, 0n);
    expect(pwrite(fd, 0n, bytesOf("AB"))).toBe(WASI.success);
    const seen: string[] = [];
    const process = {
      runSync: (): NativeRunResult => {
        seen.push(contentOf(files, "/data/db"));
        const node = files.tree.get("/data/db");
        if (node !== undefined) node.data = bytesOf("child-made");
        return { pid: TEST_IDENTITY.pid, exit: { kind: "exited", code: 0 }, stdout: new Uint8Array(), stderr: new Uint8Array() };
      },
    };
    const command = bridgeCommand(run.context, process, () => memory, new Handles<NativeRunResult>(run.table, () => 0));
    const request = [...u32(7), ...bytesOf("/bin/sh"), ...u32(0), 0, 0, ...u32(0), ...u32(1000), ...u32(10), ...u32(10)];
    memory.write(PATHS, Uint8Array.from(request));
    expect(Reflect.apply(command.command_run, undefined, [PATHS, request.length, OUT, OUT + 8])).toBe(WASI.success);
    expect(seen).toEqual(["AB23456789"]);
    expect(pread(fd, 0n, 10)).toEqual(bytesOf("child-made"));
  });
});

function u32(value: number): number[] {
  return [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, value >>> 24];
}
