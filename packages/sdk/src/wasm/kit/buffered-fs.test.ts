import { describe, expect, it, vi } from "vitest";
import type { FileDescriptor, LinuxFileBatchOp, LinuxFileBatchResult, LinuxFileStat } from "../../js-process-types.js";
import { descriptor, LinuxError } from "../../runtime/js-process/codec.js";
import { bufferedFs, type BufferedFsHost } from "./buffered-fs.js";
import { emscriptenFs } from "./emscripten-fs.js";
import { FilePageCache } from "./page-cache.js";

const BASE_STAT: LinuxFileStat = {
  device: 1n, inode: 10n, links: 1n, mode: 0o100600, uid: 1000, gid: 1000, size: 0n,
  accessedNs: 1_000_000_000n, modifiedNs: 2_000_000_000n, changedNs: 3_000_000_000n,
};

/** One host file; descriptors keep their inode across rename and unlink, as on Linux. */
interface FakeInode {
  data: Uint8Array;
}

function makeFakeHost(initialFiles: Record<string, Uint8Array> = {}) {
  const nodes = new Map<string, FakeInode>(Object.entries(initialFiles).map(([path, bytes]) => [path, { data: bytes.slice() }]));
  const files = { get: (path: string): Uint8Array | undefined => nodes.get(path)?.data };
  const openFds = new Map<FileDescriptor, { node: FakeInode; offset: number; flags: number }>();
  let nextFd = 3;
  const counts = { pread: 0, pwrite: 0, seek: 0, read: 0, write: 0, fsync: 0, fdatasync: 0, batch: 0, lstat: 0, fstat: 0, open: 0, close: 0 };
  let failBatchErrno: number | undefined;
  let shortBatchWriteBytes: number | undefined;

  const ensureFile = (path: string, flags: number): FakeInode => {
    let node = nodes.get(path);
    if (node === undefined) {
      if ((flags & 0o100) === 0) throw new LinuxError(2);
      node = { data: new Uint8Array(0) };
      nodes.set(path, node);
    } else if ((flags & 0o300) === 0o300) {
      throw new LinuxError(17);
    } else if ((flags & 0o1000) !== 0) {
      node.data = new Uint8Array(0);
    }
    return node;
  };

  const writeAt = (node: FakeInode, bytes: Uint8Array, offset: number): number => {
    const existing = node.data;
    const needed = offset + bytes.byteLength;
    const next = needed > existing.byteLength ? new Uint8Array(needed) : existing.slice();
    if (needed > existing.byteLength) next.set(existing, 0);
    next.set(bytes, offset);
    node.data = next;
    return bytes.byteLength;
  };

  const pread = (fd: FileDescriptor, count: number, offset: bigint): Uint8Array => {
    counts.pread++;
    const entry = openFds.get(fd);
    if (entry === undefined) throw new LinuxError(9);
    const start = Number(offset);
    return entry.node.data.slice(start, start + count);
  };

  const pwrite = (fd: FileDescriptor, bytes: Uint8Array, offset: bigint): number => {
    counts.pwrite++;
    const entry = openFds.get(fd);
    if (entry === undefined) throw new LinuxError(9);
    return writeAt(entry.node, bytes, Number(offset));
  };

  const host: BufferedFsHost = {
    open(path, flags = 0) {
      counts.open++;
      const name = typeof path === "string" ? path : new TextDecoder().decode(path);
      const node = name === "/data" ? { data: new Uint8Array(0) } : ensureFile(name, flags);
      const fd = descriptor(nextFd++);
      openFds.set(fd, { node, offset: 0, flags });
      return fd;
    },
    close(fd) {
      counts.close++;
      if (!openFds.delete(fd)) throw new LinuxError(9);
    },
    seek(fd, offset) {
      counts.seek++;
      const entry = openFds.get(fd);
      if (entry === undefined) throw new LinuxError(9);
      entry.offset = Number(offset);
      return offset;
    },
    read(fd, count) {
      counts.read++;
      const entry = openFds.get(fd);
      if (entry === undefined) throw new LinuxError(9);
      const out = pread(fd, count, BigInt(entry.offset));
      entry.offset += out.byteLength;
      return out;
    },
    write(fd, bytes) {
      counts.write++;
      const entry = openFds.get(fd);
      if (entry === undefined) throw new LinuxError(9);
      const pos = (entry.flags & 0o2000) !== 0 ? entry.node.data.byteLength : entry.offset;
      const wrote = writeAt(entry.node, bytes, pos);
      entry.offset = pos + wrote;
      return wrote;
    },
    pread,
    pwrite,
    fsync(fd) {
      counts.fsync++;
      if (!openFds.has(fd)) throw new LinuxError(9);
    },
    fdatasync(fd) {
      counts.fdatasync++;
      if (!openFds.has(fd)) throw new LinuxError(9);
    },
    batch(ops: readonly LinuxFileBatchOp[]): LinuxFileBatchResult {
      counts.batch++;
      const results: Array<LinuxFileBatchResult["results"][number]> = [];
      for (let index = 0; index < ops.length; index++) {
        const op = ops[index];
        if (op === undefined) break;
        if (failBatchErrno !== undefined && (op.kind === "fdatasync" || op.kind === "fsync")) {
          const errno = failBatchErrno;
          failBatchErrno = undefined;
          return { results, error: { index, errno } };
        }
        switch (op.kind) {
          case "open": results.push({ kind: "open", fd: host.open(op.path, op.flags, op.mode) }); break;
          case "close": host.close(op.fd); results.push({ kind: "close" }); break;
          case "pread": results.push({ kind: "pread", bytes: pread(op.fd, op.count, op.offset) }); break;
          case "pwrite": {
            const limit = shortBatchWriteBytes;
            shortBatchWriteBytes = undefined;
            const bytes = limit === undefined ? op.bytes : op.bytes.subarray(0, limit);
            results.push({ kind: "pwrite", written: pwrite(op.fd, bytes, op.offset) });
            break;
          }
          case "fstat": results.push({ kind: "fstat", stat: host.fstat(op.fd) }); break;
          case "lstat": results.push({ kind: "lstat", stat: host.lstat(op.path) }); break;
          case "ftruncate": results.push({ kind: "ftruncate" }); break;
          case "fdatasync": host.fdatasync?.(op.fd); results.push({ kind: "fdatasync" }); break;
          case "fsync": host.fsync(op.fd); results.push({ kind: "fsync" }); break;
        }
      }
      return { results };
    },
    lstat(path) {
      counts.lstat++;
      const name = typeof path === "string" ? path : new TextDecoder().decode(path);
      const node = nodes.get(name);
      if (node === undefined) throw new LinuxError(2);
      return { ...BASE_STAT, size: BigInt(node.data.byteLength) };
    },
    fstat(fd) {
      counts.fstat++;
      const entry = openFds.get(fd);
      if (entry === undefined) throw new LinuxError(9);
      return { ...BASE_STAT, size: BigInt(entry.node.data.byteLength) };
    },
    mkdir() { /* no-op */ },
    rename(from, to) {
      const a = typeof from === "string" ? from : new TextDecoder().decode(from);
      const b = typeof to === "string" ? to : new TextDecoder().decode(to);
      const node = nodes.get(a);
      if (node === undefined) throw new LinuxError(2);
      nodes.delete(a);
      nodes.set(b, node);
    },
    unlink(path) {
      const name = typeof path === "string" ? path : new TextDecoder().decode(path);
      if (!nodes.delete(name)) throw new LinuxError(2);
    },
    readdir() { return []; },
    chmod() { /* no-op */ },
    truncate(path, length) {
      const name = typeof path === "string" ? path : new TextDecoder().decode(path);
      const node = nodes.get(name);
      if (node === undefined) throw new LinuxError(2);
      const size = Number(length);
      const next = new Uint8Array(size);
      next.set(node.data.subarray(0, Math.min(size, node.data.byteLength)));
      node.data = next;
    },
    utimes() { /* no-op */ },
  };

  return {
    host,
    files,
    counts,
    failNextSyncWith(errno: number) { failBatchErrno = errno; },
    shortNextBatchWrite(bytes: number) { shortBatchWriteBytes = bytes; },
  };
}

describe("FilePageCache", () => {
  it("coalesces contiguous dirty extents and flushes dirty pages before LRU eviction", () => {
    const flushed: Array<{ path: string; offset: number; length: number }> = [];
    const cache = new FilePageCache({
      pageBytes: 4096,
      maxBytes: 8192, // Holds at most 2 pages
      onFlushDirty: (path, extents) => {
        for (const ext of extents) flushed.push({ path, offset: ext.offset, length: ext.bytes.byteLength });
      },
    });
    const a = new Uint8Array(4096).fill(0xaa);
    const b = new Uint8Array(4096).fill(0xbb);
    const c = new Uint8Array(4096).fill(0xcc);

    cache.writeRange("/f1", 0, a, 0, 4096, undefined);
    cache.writeRange("/f1", 4096, b, 0, 4096, undefined);
    expect(cache.collectDirtyExtents("/f1")).toHaveLength(1);
    expect(cache.collectDirtyExtents("/f1")[0]?.bytes.byteLength).toBe(8192);

    // Writing a 3rd page exceeds maxBytes (8192) -> flushes /f1 coalesced dirty extent first!
    cache.writeRange("/f2", 0, c, 0, 4096, undefined);
    expect(flushed).toEqual([{ path: "/f1", offset: 0, length: 8192 }]);
    expect(cache.stats().cachedBytes).toBeLessThanOrEqual(8192);
  });
});

describe("host.kit.posix.bufferedFs and emscriptenFs", () => {
  it("serves 8x 8 KiB reads from one 64 KiB pread and coalesces writes + fdatasync into 1 batch", () => {
    const seed = new Uint8Array(64 * 1024);
    for (let i = 0; i < seed.length; i++) seed[i] = i & 0xff;
    const fake = makeFakeHost({ "/data/rel1": seed });
    const fs = bufferedFs(fake.host, { root: "/data", mode: "exclusive", pageBytes: 64 * 1024 });

    const fd = fs.open("/rel1", 0o2);
    const buf = new Uint8Array(8192);
    for (let page = 0; page < 8; page++) {
      expect(fs.read(fd, buf, 0, 8192, page * 8192)).toBe(8192);
      expect(buf[0]).toBe((page * 8192) & 0xff);
    }
    // 8 reads served by 1 single 64 KiB pread and 0 seeks!
    expect(fake.counts.pread).toBe(1);
    expect(fake.counts.seek).toBe(0);

    // 4 scattered 8 KiB writes + flushSync -> 0 individual writes, 1 single batch with 1 fdatasync!
    const patch = new Uint8Array(8192).fill(0x42);
    fs.write(fd, patch, 0, 8192, 0);
    fs.write(fd, patch, 0, 8192, 8192);
    fs.write(fd, patch, 0, 8192, 32768);
    expect(fake.counts.pwrite).toBe(0);
    expect(fake.counts.batch).toBe(0);

    fs.flushSync();
    expect(fake.counts.batch).toBe(1);
    expect(fake.counts.fdatasync).toBe(1);
    expect(fake.counts.fsync).toBe(0);
    // Pages 0+1+4 share one dirty span inside the single 64 KiB page -> 1 coalesced pwrite!
    expect(fake.counts.pwrite).toBe(1);
    expect(fake.files.get("/data/rel1")?.slice(0, 16)).toEqual(new Uint8Array(16).fill(0x42));

    // Repeated lstat/fstat hit metadata cache in exclusive mode.
    expect(fs.lstat("/rel1").size).toBe(65536n);
    expect(fs.fstat(fd).size).toBe(65536n);
    expect(fake.counts.lstat).toBe(1);
    expect(fake.counts.fstat).toBe(0);
    fs.close(fd);
  });

  it("preserves dirty sync state on trailing durability error and retries cleanly", () => {
    const fake = makeFakeHost({ "/data/wal": new Uint8Array(4096) });
    const fs = bufferedFs(fake.host, { root: "/data", mode: "exclusive" });
    const fd = fs.open("/wal", 0o2);
    fs.write(fd, new TextEncoder().encode("TXN1"), 0, 4, 0);

    fake.failNextSyncWith(28); // ENOSPC on fdatasync
    expect(() => { fs.flushSync(); }).toThrow(LinuxError);
    // Retry succeeds and persists the barrier cleanly.
    fs.flushSync();
    expect(fake.counts.batch).toBe(2);
    expect(fake.counts.fdatasync).toBe(1);
    expect(new TextDecoder().decode(fake.files.get("/data/wal")?.slice(0, 4))).toBe("TXN1");
    fs.close(fd);
  });

  it("keeps a dirty page whose file record lost its last clean page to eviction", () => {
    const fake = makeFakeHost({
      "/data/a": new Uint8Array(8192).fill(0x61),
      "/data/b": new Uint8Array(4096).fill(0x62),
    });
    const fs = bufferedFs(fake.host, { root: "/data", mode: "exclusive", pageBytes: 4096, maxCacheBytes: 8192 });
    const fdA = fs.open("/a", 0o2);
    const fdB = fs.open("/b", 0o2);
    const page = new Uint8Array(4096);
    expect(fs.read(fdA, page, 0, 4096, 0)).toBe(4096);
    expect(fs.read(fdB, page, 0, 4096, 0)).toBe(4096);
    // Inserting /a's second page evicts /a's first (clean, size unknown) page.
    fs.write(fdA, new TextEncoder().encode("X"), 0, 1, 4097);

    fs.flushSync();
    expect(fake.files.get("/data/a")?.[4097]).toBe(0x58);
    fs.close(fdA);
    fs.close(fdB);
  });

  it("preserves untouched bytes between separated writes on a write-only descriptor", () => {
    const fake = makeFakeHost({ "/data/w": new TextEncoder().encode("AAAAAAAAAAAAAAAA") });
    const fs = bufferedFs(fake.host, { root: "/data", mode: "exclusive", pageBytes: 4096 });
    const fd = fs.open("/w", 0o1);
    expect(fs.write(fd, new TextEncoder().encode("B"), 0, 1, 1)).toBe(1);
    expect(fs.write(fd, new TextEncoder().encode("C"), 0, 1, 4)).toBe(1);

    fs.flushSync();
    expect(new TextDecoder().decode(fake.files.get("/data/w"))).toBe("ABAACAAAAAAAAAAA");
    fs.close(fd);
    expect(new TextDecoder().decode(fake.files.get("/data/w"))).toBe("ABAACAAAAAAAAAAA");
  });

  it("retries the unwritten suffix of a short batched pwrite before marking it clean", () => {
    const fake = makeFakeHost({ "/data/s": new Uint8Array(16) });
    const fs = bufferedFs(fake.host, { root: "/data", mode: "exclusive", pageBytes: 4096 });
    const fd = fs.open("/s", 0o2);
    fs.write(fd, new TextEncoder().encode("xyz"), 0, 3, 0);
    fake.shortNextBatchWrite(1);

    fs.flushSync();
    expect(new TextDecoder().decode(fake.files.get("/data/s")?.slice(0, 3))).toBe("xyz");
    // The durability barrier must follow the retried suffix.
    expect(fake.counts.fdatasync).toBe(2);
    fs.close(fd);
  });

  it("retries the unwritten suffix of a short pwrite in the batched close", () => {
    const fake = makeFakeHost({ "/data/c": new Uint8Array(16) });
    const fs = bufferedFs(fake.host, { root: "/data", mode: "exclusive", pageBytes: 4096 });
    const fd = fs.open("/c", 0o2);
    fs.write(fd, new TextEncoder().encode("xyz"), 0, 3, 0);
    fake.shortNextBatchWrite(1);

    fs.close(fd);
    expect(new TextDecoder().decode(fake.files.get("/data/c")?.slice(0, 3))).toBe("xyz");
    expect(() => fs.fstat(fd)).toThrow(LinuxError);
    fs.flushSync();
    expect(fake.counts.pwrite).toBe(2);
  });

  it("reads the zero-filled tail after truncate grows a file with a cached partial page", () => {
    const fake = makeFakeHost({ "/data/t": new Uint8Array(16).fill(0x41) });
    const fs = bufferedFs(fake.host, { root: "/data", mode: "exclusive", pageBytes: 4096 });
    const fd = fs.open("/t", 0o2);
    const buffer = new Uint8Array(32).fill(0xff);
    expect(fs.read(fd, buffer, 0, 16, 0)).toBe(16);

    fs.truncate("/t", 32);
    expect(fs.read(fd, buffer, 0, 32, 0)).toBe(32);
    expect(buffer.subarray(0, 16)).toEqual(new Uint8Array(16).fill(0x41));
    expect(buffer.subarray(16)).toEqual(new Uint8Array(16));
    fs.close(fd);
  });

  it("keeps buffered writes when an exclusive truncating open fails with EEXIST", () => {
    const fake = makeFakeHost({ "/data/x": new TextEncoder().encode("AAAA") });
    const fs = bufferedFs(fake.host, { root: "/data", mode: "exclusive", pageBytes: 4096 });
    const fd = fs.open("/x", 0o2);
    fs.write(fd, new TextEncoder().encode("B"), 0, 1, 1);

    // O_WRONLY | O_CREAT | O_EXCL | O_TRUNC, the Emscripten adapter's "wx" mode.
    expect(() => fs.open("/x", 0o1301)).toThrow(LinuxError);
    fs.flushSync();
    expect(new TextDecoder().decode(fake.files.get("/data/x"))).toBe("ABAA");
    const buffer = new Uint8Array(4);
    expect(fs.read(fd, buffer, 0, 4, 0)).toBe(4);
    expect(new TextDecoder().decode(buffer)).toBe("ABAA");
    fs.close(fd);
  });

  it("reads the zero-filled gap and new data after a write grows a file past a cached partial page", () => {
    const fake = makeFakeHost({ "/data/g": new Uint8Array(16).fill(0x41) });
    const fs = bufferedFs(fake.host, { root: "/data", mode: "exclusive", pageBytes: 4096 });
    const fd = fs.open("/g", 0o2);
    const buffer = new Uint8Array(4097).fill(0xff);
    expect(fs.read(fd, buffer, 0, 16, 0)).toBe(16);
    fs.write(fd, new TextEncoder().encode("Z"), 0, 1, 4096);

    const expected = new Uint8Array(4097);
    expected.fill(0x41, 0, 16);
    expected[4096] = 0x5a;
    expect(fs.read(fd, buffer, 0, 4097, 0)).toBe(4097);
    expect(buffer).toEqual(expected);
    const hole = new Uint8Array(8).fill(0xff);
    expect(fs.read(fd, hole, 0, 8, 100)).toBe(8);
    expect(hole).toEqual(new Uint8Array(8));

    fs.flushSync();
    expect(fake.files.get("/data/g")).toEqual(expected);
    buffer.fill(0xff);
    expect(fs.read(fd, buffer, 0, 4097, 0)).toBe(4097);
    expect(buffer).toEqual(expected);
    fs.close(fd);
  });

  it("reads uncached hole pages as zeros after a write grows a file by several pages", () => {
    const fake = makeFakeHost({ "/data/h": new Uint8Array(16).fill(0x41) });
    const fs = bufferedFs(fake.host, { root: "/data", mode: "exclusive", pageBytes: 4096 });
    const fd = fs.open("/h", 0o2);
    fs.write(fd, new TextEncoder().encode("Z"), 0, 1, 8192);

    const middle = new Uint8Array(4).fill(0xff);
    expect(fs.read(fd, middle, 0, 4, 4096)).toBe(4);
    expect(middle).toEqual(new Uint8Array(4));
    const head = new Uint8Array(32).fill(0xff);
    expect(fs.read(fd, head, 0, 32, 0)).toBe(32);
    expect(head.subarray(0, 16)).toEqual(new Uint8Array(16).fill(0x41));
    expect(head.subarray(16)).toEqual(new Uint8Array(16));
    const tail = new Uint8Array(1);
    expect(fs.read(fd, tail, 0, 1, 8192)).toBe(1);
    expect(tail[0]).toBe(0x5a);
    fs.close(fd);
  });

  it("keeps a rename-replaced destination descriptor on its own file", () => {
    const fake = makeFakeHost({ "/data/A": new TextEncoder().encode("AAAA"), "/data/B": new TextEncoder().encode("BBBB") });
    const fs = bufferedFs(fake.host, { root: "/data", mode: "exclusive", pageBytes: 4096 });
    const fdA = fs.open("/A", 0o2);
    const fdB = fs.open("/B", 0o2);
    const buffer = new Uint8Array(4);
    expect(fs.read(fdA, buffer, 0, 4, 0)).toBe(4);
    fs.write(fdB, new TextEncoder().encode("b"), 0, 1, 0);

    fs.rename("/A", "/B");
    expect(fs.read(fdB, buffer, 0, 4, 0)).toBe(4);
    expect(new TextDecoder().decode(buffer)).toBe("bBBB");
    fs.write(fdB, new TextEncoder().encode("y"), 0, 1, 1);
    fs.write(fdA, new TextEncoder().encode("x"), 0, 1, 1);
    expect(fs.read(fdA, buffer, 0, 4, 0)).toBe(4);
    expect(new TextDecoder().decode(buffer)).toBe("AxAA");
    expect(fs.read(fdB, buffer, 0, 4, 0)).toBe(4);
    expect(new TextDecoder().decode(buffer)).toBe("byBB");

    fs.flushSync();
    expect(new TextDecoder().decode(fake.files.get("/data/B"))).toBe("AxAA");
    fs.close(fdB);
    fs.close(fdA);
    expect(new TextDecoder().decode(fake.files.get("/data/B"))).toBe("AxAA");
  });

  it("keeps writes immediately visible in write-through mode while still using pread/pwrite", () => {
    const fake = makeFakeHost({ "/data/shared": new Uint8Array(16) });
    const fs = bufferedFs(fake.host, { root: "/data", mode: "write-through" });
    const fd = fs.open("/shared", 0o2);
    fs.write(fd, new TextEncoder().encode("live"), 0, 4, 0);
    expect(fake.counts.pwrite).toBe(1);
    expect(new TextDecoder().decode(fake.files.get("/data/shared")?.slice(0, 4))).toBe("live");
    fs.close(fd);
  });

  it("adapts bufferedFs to Emscripten open modes, millisecond stats, and errno codes", () => {
    const fake = makeFakeHost();
    const adapter = emscriptenFs(bufferedFs(fake.host, { root: "/data", mode: "exclusive" }));
    const fd = adapter.open("/pg.dat", "w+", 0o600);
    adapter.write(fd, new TextEncoder().encode("postgres"), 0, 8, 0);
    adapter.flushSync();
    const stat = adapter.lstat("/pg.dat");
    expect(stat.size).toBe(8);
    expect(stat.mtime).toBe(2000);
    adapter.close(fd);

    const spy = vi.fn(() => adapter.lstat("/missing"));
    try {
      spy();
      expect.unreachable("missing file must throw");
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(Error);
      expect(typeof error === "object" && error !== null && "code" in error ? error.code : undefined).toBe(44); // Emscripten ENOENT = 44
    }
  });
});
