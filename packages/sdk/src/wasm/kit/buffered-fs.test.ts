import { describe, expect, it, vi } from "vitest";
import type { FileDescriptor, LinuxFileBatchOp, LinuxFileBatchResult, LinuxFileStat } from "../../js-process-types.js";
import { descriptor, LinuxError } from "../../runtime/js-process/codec.js";
import { bufferedFs, type BufferedFsHost, type BufferedPosixFs } from "./buffered-fs.js";
import { emscriptenFs } from "./emscripten-fs.js";
import { FilePageCache } from "./page-cache.js";

const BASE_STAT: LinuxFileStat = {
  device: 1n, inode: 10n, links: 1n, mode: 0o100600, uid: 1000, gid: 1000, size: 0n,
  accessedNs: 1_000_000_000n, modifiedNs: 2_000_000_000n, changedNs: 3_000_000_000n,
};

const S_IFREG = 0o100000, S_IFDIR = 0o040000, S_IFLNK = 0o120000, S_IFCHR = 0o020000;
const O_ACCMODE = 0o3, O_RDONLY = 0, O_WRONLY = 0o1, O_APPEND = 0o2000;

const text = (value: string): Uint8Array => new TextEncoder().encode(value);

/** Reads up to `limit` bytes from offset 0 as text. */
function readAll(fs: BufferedPosixFs, fd: FileDescriptor, limit: number): string {
  const buffer = new Uint8Array(limit);
  return new TextDecoder().decode(buffer.subarray(0, fs.read(fd, buffer, 0, limit, 0)));
}

function errnoOf(operation: () => unknown): number | undefined {
  try {
    operation();
  } catch (error: unknown) {
    return error instanceof LinuxError ? error.errno : undefined;
  }
  return undefined;
}

/** One host file; descriptors keep their inode across rename and unlink, as on Linux. */
interface FakeInode {
  readonly ino: bigint;
  readonly kind: "file" | "dir" | "symlink" | "device";
  data: Uint8Array;
  perm: number;
  modifiedNs: bigint;
  readonly target?: string;
}

const TYPE_BITS: Readonly<Record<FakeInode["kind"], number>> = { file: S_IFREG, dir: S_IFDIR, symlink: S_IFLNK, device: S_IFCHR };

function makeFakeHost(initialFiles: Record<string, Uint8Array> = {}) {
  let nextIno = 100n;
  let clock = 2_000_000_000n;
  const makeNode = (kind: FakeInode["kind"], data = new Uint8Array(0), target?: string): FakeInode =>
    ({ ino: nextIno++, kind, data, perm: kind === "dir" ? 0o700 : 0o600, modifiedNs: clock, ...(target === undefined ? {} : { target }) });
  const nodes = new Map<string, FakeInode>([["/data", makeNode("dir")]]);
  for (const [path, bytes] of Object.entries(initialFiles)) nodes.set(path, makeNode("file", bytes.slice()));
  const files = { get: (path: string): Uint8Array | undefined => nodes.get(path)?.data };
  const openFds = new Map<FileDescriptor, { node: FakeInode; offset: number; flags: number }>();
  let nextFd = 3;
  let deviceReads = 0;
  const counts = { pread: 0, pwrite: 0, seek: 0, read: 0, write: 0, fsync: 0, fdatasync: 0, batch: 0, lstat: 0, fstat: 0, open: 0, close: 0 };
  let failBatchErrno: number | undefined;
  let shortBatchWriteBytes: number | undefined;

  const nameOf = (path: string | Uint8Array): string => typeof path === "string" ? path : new TextDecoder().decode(path);
  /** Resolves symlinks in every component, and in the last one only when `followFinal` is set. */
  const resolve = (path: string, followFinal: boolean): string => {
    let parts = path.split("/").filter(part => part !== "");
    for (let hops = 0; hops < 16; hops++) {
      const linkIndex = parts.findIndex((_, index) =>
        (followFinal || index < parts.length - 1) && nodes.get(`/${parts.slice(0, index + 1).join("/")}`)?.kind === "symlink");
      const link = linkIndex < 0 ? undefined : nodes.get(`/${parts.slice(0, linkIndex + 1).join("/")}`);
      if (link?.target === undefined) return `/${parts.join("/")}`;
      parts = [...link.target.split("/").filter(part => part !== ""), ...parts.slice(linkIndex + 1)];
    }
    throw new LinuxError(40);
  };
  const touchParent = (path: string): void => {
    const parent = nodes.get(path.slice(0, path.lastIndexOf("/")));
    clock += 1_000n;
    if (parent !== undefined) parent.modifiedNs = clock;
  };
  const statOf = (node: FakeInode): LinuxFileStat => {
    let links = 0n;
    for (const other of nodes.values()) if (other === node) links++;
    return { ...BASE_STAT, inode: node.ino, links, mode: TYPE_BITS[node.kind] | node.perm, size: BigInt(node.data.byteLength), modifiedNs: node.modifiedNs };
  };

  const ensureFile = (path: string, flags: number): FakeInode => {
    let node = nodes.get(path);
    if (node === undefined) {
      if ((flags & 0o100) === 0) throw new LinuxError(2);
      node = makeNode("file");
      nodes.set(path, node);
      touchParent(path);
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
    if (entry === undefined || (entry.flags & O_ACCMODE) === O_WRONLY) throw new LinuxError(9);
    // A character device hands out fresh bytes on every read.
    if (entry.node.kind === "device") return new Uint8Array(count).fill(++deviceReads);
    const start = Number(offset);
    return entry.node.data.slice(start, start + count);
  };

  const pwrite = (fd: FileDescriptor, bytes: Uint8Array, offset: bigint): number => {
    counts.pwrite++;
    const entry = openFds.get(fd);
    if (entry === undefined || (entry.flags & O_ACCMODE) === O_RDONLY) throw new LinuxError(9);
    // On Linux, pwrite on an O_APPEND descriptor appends whatever offset it is given.
    return writeAt(entry.node, bytes, (entry.flags & O_APPEND) !== 0 ? entry.node.data.byteLength : Number(offset));
  };

  const host: BufferedFsHost = {
    open(path, flags = 0) {
      counts.open++;
      const name = resolve(nameOf(path), true);
      const existing = nodes.get(name);
      const node = existing !== undefined && existing.kind !== "file" ? existing : ensureFile(name, flags);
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
      if (entry === undefined || (entry.flags & O_ACCMODE) === O_RDONLY) throw new LinuxError(9);
      const pos = (entry.flags & O_APPEND) !== 0 ? entry.node.data.byteLength : entry.offset;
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
      const node = nodes.get(resolve(nameOf(path), false));
      if (node === undefined) throw new LinuxError(2);
      return statOf(node);
    },
    fstat(fd) {
      counts.fstat++;
      const entry = openFds.get(fd);
      if (entry === undefined) throw new LinuxError(9);
      return statOf(entry.node);
    },
    mkdir(path) {
      const name = resolve(nameOf(path), false);
      if (nodes.has(name)) throw new LinuxError(17);
      nodes.set(name, makeNode("dir"));
      touchParent(name);
    },
    rename(from, to) {
      const a = resolve(nameOf(from), false);
      const b = resolve(nameOf(to), false);
      const node = nodes.get(a);
      if (node === undefined) throw new LinuxError(2);
      // Renaming a name onto another link of the same file leaves both names in place, as rename(2) does.
      if (a === b || nodes.get(b) === node) return;
      for (const name of Array.from(nodes.keys())) {
        if (!name.startsWith(`${a}/`)) continue;
        const child = nodes.get(name);
        nodes.delete(name);
        if (child !== undefined) nodes.set(`${b}${name.slice(a.length)}`, child);
      }
      nodes.delete(a);
      nodes.set(b, node);
      touchParent(a);
      touchParent(b);
    },
    unlink(path) {
      const name = resolve(nameOf(path), false);
      if (!nodes.delete(name)) throw new LinuxError(2);
      touchParent(name);
    },
    readdir() { return []; },
    chmod(path, mode) {
      const node = nodes.get(resolve(nameOf(path), true));
      if (node === undefined) throw new LinuxError(2);
      node.perm = mode & 0o7777;
    },
    truncate(path, length) {
      const node = nodes.get(resolve(nameOf(path), true));
      if (node === undefined) throw new LinuxError(2);
      const size = Number(length);
      const next = new Uint8Array(size);
      next.set(node.data.subarray(0, Math.min(size, node.data.byteLength)));
      node.data = next;
    },
    utimes(path, _accessed, modified) {
      const node = nodes.get(resolve(nameOf(path), true));
      if (node === undefined) throw new LinuxError(2);
      if (modified instanceof Date) node.modifiedNs = BigInt(modified.getTime()) * 1_000_000n;
    },
  };

  return {
    host,
    files,
    counts,
    failNextSyncWith(errno: number) { failBatchErrno = errno; },
    shortNextBatchWrite(bytes: number) { shortBatchWriteBytes = bytes; },
    /** Adds the name `to` for the file at `from` (a hard link). */
    link(from: string, to: string) {
      const node = nodes.get(from);
      if (node === undefined) throw new Error(`no file at ${from}`);
      nodes.set(to, node);
    },
    symlink(target: string, path: string) { nodes.set(path, makeNode("symlink", new Uint8Array(0), target)); },
    device(path: string) { nodes.set(path, makeNode("device")); },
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

    // Repeated lstat/fstat hit metadata cache in exclusive mode; the one fstat identified the file on its first read.
    expect(fs.lstat("/rel1").size).toBe(65536n);
    expect(fs.fstat(fd).size).toBe(65536n);
    expect(fs.fstat(fd).size).toBe(65536n);
    expect(fake.counts.lstat).toBe(1);
    expect(fake.counts.fstat).toBe(1);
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

  it("keeps buffered data on a descriptor whose file was unlinked, apart from a file recreated at its name", () => {
    const fake = makeFakeHost({ "/data/u": text("AAAA") });
    const fs = bufferedFs(fake.host, { root: "/data", mode: "exclusive", pageBytes: 4096 });
    const fd = fs.open("/u", 0o2);
    fs.write(fd, text("Z"), 0, 1, 0);
    expect(fs.fstat(fd).links).toBe(1n);

    fs.unlink("/u");
    expect(readAll(fs, fd, 8)).toBe("ZAAA");
    expect(fs.fstat(fd).links).toBe(0n);
    const fresh = fs.open("/u", 0o102);
    expect(readAll(fs, fresh, 8)).toBe("");
    fs.write(fresh, text("new"), 0, 3, 0);
    expect(readAll(fs, fd, 8)).toBe("ZAAA");
    expect(fs.fstat(fd).size).toBe(4n);

    fs.flushSync();
    expect(new TextDecoder().decode(fake.files.get("/data/u"))).toBe("new");
    fs.close(fresh);
    fs.close(fd);
  });

  it("frees the pages of an unlinked file when its last descriptor closes", () => {
    const fake = makeFakeHost({ "/data/f": text("AAAA") });
    const fs = bufferedFs(fake.host, { root: "/data", mode: "exclusive", pageBytes: 4096 });
    const fd = fs.open("/f", 0o2);
    fs.unlink("/f");
    fs.write(fd, text("Z"), 0, 1, 0);
    fs.close(fd);
    expect(fs.diagnostics().pageCache.cachedBytes).toBe(0);

    const fresh = fs.open("/f", 0o102);
    expect(readAll(fs, fresh, 8)).toBe("");
    fs.close(fresh);
  });

  it("shares buffered data with a descriptor opened after its directory was renamed", () => {
    const fake = makeFakeHost();
    const fs = bufferedFs(fake.host, { root: "/data", mode: "exclusive", pageBytes: 4096 });
    fs.mkdir("/dir");
    fs.writeFile("/dir/F", text("AAAA"));
    const fd = fs.open("/dir/F", 0o2);
    fs.write(fd, text("Z"), 0, 1, 0);
    expect(fs.lstat("/dir/F").size).toBe(4n);

    fs.rename("/dir", "/moved");
    expect(() => fs.lstat("/dir/F")).toThrow(LinuxError);
    const moved = fs.open("/moved/F", 0o2);
    expect(readAll(fs, moved, 8)).toBe("ZAAA");
    fs.write(moved, text("Y"), 0, 1, 1);
    expect(readAll(fs, fd, 8)).toBe("ZYAA");

    fs.close(fd);
    fs.close(moved);
    expect(new TextDecoder().decode(fake.files.get("/data/moved/F"))).toBe("ZYAA");
  });

  it("rejects writes through read-only descriptors and reads through write-only descriptors with EBADF", () => {
    const fake = makeFakeHost({ "/data/r": text("AAAA") });
    const fs = bufferedFs(fake.host, { root: "/data", mode: "exclusive", pageBytes: 4096 });
    const writer = fs.open("/r", 0o2);
    expect(readAll(fs, writer, 4)).toBe("AAAA");
    const readOnly = fs.open("/r", 0);
    const writeOnly = fs.open("/r", 0o1);

    expect(errnoOf(() => fs.write(readOnly, text("Z"), 0, 1, 0))).toBe(9);
    expect(errnoOf(() => fs.read(writeOnly, new Uint8Array(4), 0, 4, 0))).toBe(9);
    fs.flushSync();
    expect(new TextDecoder().decode(fake.files.get("/data/r"))).toBe("AAAA");
    fs.close(writeOnly);
    fs.close(readOnly);
    fs.close(writer);
  });

  it("shares buffered data and stats between hard-linked names", () => {
    const fake = makeFakeHost({ "/data/a": text("AAAA") });
    fake.link("/data/a", "/data/b");
    const fs = bufferedFs(fake.host, { root: "/data", mode: "exclusive", pageBytes: 4096 });
    const fdA = fs.open("/a", 0o2);
    const fdB = fs.open("/b", 0o2);
    expect(readAll(fs, fdB, 8)).toBe("AAAA");
    expect(fs.lstat("/b").size).toBe(4n);

    fs.write(fdA, text("ZZZZZ"), 0, 5, 0);
    expect(readAll(fs, fdB, 8)).toBe("ZZZZZ");
    expect(fs.lstat("/b").size).toBe(5n);
    fs.chmod("/a", 0o644);
    expect(fs.lstat("/b").mode & 0o7777).toBe(0o644);

    const truncating = fs.open("/b", 0o1002);
    expect(readAll(fs, fdA, 8)).toBe("");
    fs.close(truncating);
    fs.close(fdA);
    fs.close(fdB);
    expect(fake.files.get("/data/a")).toEqual(new Uint8Array(0));
  });

  it("leaves both names in place when renaming a file onto a hard link of itself", () => {
    const fake = makeFakeHost({ "/data/a": text("AAAA") });
    fake.link("/data/a", "/data/b");
    const fs = bufferedFs(fake.host, { root: "/data", mode: "exclusive", pageBytes: 4096 });
    const fdA = fs.open("/a", 0o2);
    const fdB = fs.open("/b", 0o2);
    expect(readAll(fs, fdA, 8)).toBe("AAAA");

    fs.rename("/a", "/b");
    fs.write(fdB, text("Y"), 0, 1, 0);
    expect(readAll(fs, fdA, 8)).toBe("YAAA");
    expect(fs.lstat("/a").size).toBe(4n);
    fs.close(fdA);
    fs.close(fdB);
    expect(new TextDecoder().decode(fake.files.get("/data/a"))).toBe("YAAA");
  });

  it("shares buffered data between a symlink and its target and keeps the link's own lstat", () => {
    const fake = makeFakeHost({ "/data/t": text("AAAA") });
    fake.symlink("/data/t", "/data/l");
    const fs = bufferedFs(fake.host, { root: "/data", mode: "exclusive", pageBytes: 4096 });
    const viaLink = fs.open("/l", 0o2);
    const viaTarget = fs.open("/t", 0o2);
    expect(fs.fstat(viaLink).mode & 0o170000).toBe(S_IFREG);
    expect(fs.lstat("/l").mode & 0o170000).toBe(S_IFLNK);

    expect(readAll(fs, viaTarget, 8)).toBe("AAAA");
    fs.write(viaLink, text("Z"), 0, 1, 0);
    expect(readAll(fs, viaTarget, 8)).toBe("ZAAA");

    fs.truncate("/l", 2);
    expect(readAll(fs, viaTarget, 8)).toBe("ZA");
    expect(fs.lstat("/t").size).toBe(2n);
    const before = fs.lstat("/t").modifiedNs;
    fs.utimes("/l", new Date(5_000), new Date(7_000));
    expect(fs.lstat("/t").modifiedNs).not.toBe(before);
    expect(fs.lstat("/t").modifiedNs).toBe(7_000_000_000n);
    fs.close(viaLink);
    fs.close(viaTarget);
    expect(new TextDecoder().decode(fake.files.get("/data/t"))).toBe("ZA");
  });

  it("forgets the cached stats of every name of a file when an uncached name of it is unlinked", () => {
    const fake = makeFakeHost();
    fake.symlink("/data/d", "/data/sd");
    const fs = bufferedFs(fake.host, { root: "/data", mode: "exclusive", pageBytes: 4096 });
    fs.mkdir("/d");
    fs.writeFile("/d/f", text("AAAA"));
    fake.link("/data/d/f", "/data/b");
    expect(fs.lstat("/b").links).toBe(2n);
    expect(fs.lstat("/sd/f").size).toBe(4n);

    fs.unlink("/d/f");
    expect(fs.lstat("/b").links).toBe(1n);
    expect(errnoOf(() => fs.lstat("/sd/f"))).toBe(2);
  });

  it("serves O_APPEND writes from the host and shows them to every descriptor of the file", () => {
    const fake = makeFakeHost({ "/data/log": text("AAAA") });
    const fs = bufferedFs(fake.host, { root: "/data", mode: "exclusive", pageBytes: 4096 });
    const fd = fs.open("/log", 0o2);
    fs.write(fd, text("Z"), 0, 1, 0);
    expect(fs.fstat(fd).size).toBe(4n);
    const appender = fs.open("/log", 0o2001);
    expect(fs.write(appender, text("X"), 0, 1, 0)).toBe(1);

    expect(readAll(fs, fd, 8)).toBe("ZAAAX");
    expect(fs.fstat(fd).size).toBe(5n);
    expect(fs.lstat("/log").size).toBe(5n);
    fs.close(appender);
    fs.close(fd);
    expect(new TextDecoder().decode(fake.files.get("/data/log"))).toBe("ZAAAX");
  });

  it("flushes pages buffered before an append through a non-append descriptor when that one closes first", () => {
    const fake = makeFakeHost({ "/data/log": text("AAAA") });
    const fs = bufferedFs(fake.host, { root: "/data", mode: "exclusive", pageBytes: 4096 });
    const appender = fs.open("/log", 0o2001);
    // The append descriptor joins the file's group first, so it is the first writable descriptor found.
    expect(fs.fstat(appender).size).toBe(4n);
    const fd = fs.open("/log", 0o2);
    fs.write(fd, text("Z"), 0, 1, 0);
    fs.close(fd);
    expect(new TextDecoder().decode(fake.files.get("/data/log"))).toBe("ZAAA");

    expect(fs.write(appender, text("X"), 0, 1, 0)).toBe(1);
    fs.flushSync();
    fs.close(appender);
    expect(new TextDecoder().decode(fake.files.get("/data/log"))).toBe("ZAAAX");
  });

  it("writes buffered pages back through a non-append descriptor on flushSync and eviction", () => {
    const fake = makeFakeHost({ "/data/log": text("AAAA"), "/data/other": text("") });
    const fs = bufferedFs(fake.host, { root: "/data", mode: "exclusive", pageBytes: 4096, maxCacheBytes: 8192 });
    const appender = fs.open("/log", 0o2001);
    // The append descriptor joins the file's group first, so it is the first writable descriptor found.
    expect(fs.fstat(appender).size).toBe(4n);
    const fd = fs.open("/log", 0o2);
    fs.write(fd, text("Z"), 0, 1, 0);
    fs.flushSync();
    expect(new TextDecoder().decode(fake.files.get("/data/log"))).toBe("ZAAA");

    fs.write(fd, text("Y"), 0, 1, 1);
    const other = fs.open("/other", 0o2);
    fs.write(other, text("O"), 0, 1, 0);
    // The third page evicts the least recently used one, /log's dirty page.
    fs.write(other, text("P"), 0, 1, 4096);
    expect(new TextDecoder().decode(fake.files.get("/data/log"))).toBe("ZYAA");
    fs.close(other);
    fs.close(fd);
    fs.close(appender);
  });

  it("reads non-regular files through the host instead of the page cache", () => {
    const fake = makeFakeHost();
    fake.device("/data/dev");
    const fs = bufferedFs(fake.host, { root: "/data", mode: "exclusive", pageBytes: 4096 });
    const fd = fs.open("/dev", 0);
    const first = new Uint8Array(4), second = new Uint8Array(4);
    expect(fs.read(fd, first, 0, 4, 0)).toBe(4);
    expect(fs.read(fd, second, 0, 4, 0)).toBe(4);
    expect(second).not.toEqual(first);
    fs.close(fd);
  });

  it("forgets a directory's cached stat when an entry is created, renamed or removed in it", () => {
    const fake = makeFakeHost();
    const fs = bufferedFs(fake.host, { root: "/data", mode: "exclusive", pageBytes: 4096 });
    fs.mkdir("/d");
    let seen = fs.lstat("/d").modifiedNs;
    const changed = (): boolean => {
      const now = fs.lstat("/d").modifiedNs;
      const differs = now !== seen;
      seen = now;
      return differs;
    };
    fs.close(fs.open("/d/f", 0o102));
    expect(changed()).toBe(true);
    fs.rename("/d/f", "/d/g");
    expect(changed()).toBe(true);
    fs.unlink("/d/g");
    expect(changed()).toBe(true);
    fs.mkdir("/d/sub");
    expect(changed()).toBe(true);
    fs.rmdir("/d/sub");
    expect(changed()).toBe(true);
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

  it("coalesces per-fd fsync, supports ftruncate/stat, and collapses SQLite DELETE-journal IPC in exclusive mode", () => {
    const runWorkload = (mode: "write-through" | "exclusive") => {
      const fake = makeFakeHost();
      const fs = bufferedFs(fake.host, { root: "/data", mode, pageBytes: 4096 });
      const dbFd = fs.open("/bench.db", 0o102, 0o600);
      const page = new Uint8Array(4096);
      page.set(new TextEncoder().encode("SQLite format 3\0"), 0);
      fs.write(dbFd, page, 0, 4096, 0);
      fs.fsync(dbFd);

      for (let commit = 0; commit < 50; commit += 1) {
        const jFd = fs.open("/bench.db-journal", 0o102, 0o600);
        // Simulate 4 journal page writes + header sync + 4 db page writes + db sync + unlink journal.
        for (let p = 0; p < 4; p += 1) {
          const buf = new Uint8Array(4096).fill((commit + p) & 0xff);
          fs.write(jFd, buf, 0, 4096, p * 4096);
        }
        fs.fsync(jFd);
        for (let p = 1; p <= 4; p += 1) {
          const buf = new Uint8Array(4096).fill((commit + p + 1) & 0xff);
          fs.write(dbFd, buf, 0, 4096, p * 4096);
        }
        fs.fsync(dbFd);
        fs.close(jFd);
        fs.unlink("/bench.db-journal");
        // Verify cached reads and stat hits after commit.
        expect(fs.stat("/bench.db").size).toBe(BigInt(5 * 4096));
        const readBack = new Uint8Array(4096);
        expect(fs.read(dbFd, readBack, 0, 4096, 4096)).toBe(4096);
      }

      fs.ftruncate(dbFd, 4096);
      expect(fs.stat("/bench.db").size).toBe(4096n);
      fs.fsync(dbFd);
      fs.close(dbFd);
      // Exclusive mode turns 4× pwrite + fsync into 1 OXJR 65559 batch per fsync and serves all
      // post-commit reads + stats from memory (`pread === 0`, `lstat <= 2`).
      const writeThroughRoundTrips = fake.counts.open + fake.counts.close + fake.counts.pread + fake.counts.pwrite
        + fake.counts.fsync + fake.counts.fdatasync + fake.counts.lstat + fake.counts.fstat;
      const exclusiveRoundTrips = fake.counts.open + fake.counts.close + fake.counts.pread + fake.counts.batch
        + fake.counts.lstat + fake.counts.fstat;
      return {
        roundTrips: mode === "exclusive" ? exclusiveRoundTrips : writeThroughRoundTrips,
        counts: { ...fake.counts },
        diag: fs.diagnostics(),
        dbBytes: fake.files.get("/data/bench.db"),
      };
    };

    const wt = runWorkload("write-through");
    const ex = runWorkload("exclusive");
    expect(ex.dbBytes?.byteLength).toBe(4096);
    expect(new TextDecoder().decode(ex.dbBytes?.subarray(0, 16))).toBe("SQLite format 3\0");
    expect(ex.diag.batchCalls).toBe(102);
    expect(ex.counts.pread).toBe(0);
    expect(ex.counts.lstat).toBeLessThanOrEqual(2);
    expect(ex.diag.pageCache.hits).toBeGreaterThan(40);
    // Exclusive mode collapses 4× pwrite + fsync into 1 batch and serves reads/stats from cache
    // (1× fstat per O_CREAT file for file-identity tracking keeps total round-trips under 40% of write-through).
    expect(ex.roundTrips).toBeLessThan(wt.roundTrips * 0.4);
  });
});
