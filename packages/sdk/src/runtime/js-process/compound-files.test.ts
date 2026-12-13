import { describe, expect, it } from "vitest";
import { VMError } from "../errors.js";
import { Writer } from "./codec.js";
import { compoundFileOperations as compound, MAX_COMPOUND_IO_BYTES, MAX_REMOVE_TREE_NODES } from "./compound-files.js";

function dirent(inode: bigint, next: bigint, type: number, name: string): Uint8Array {
  const encoded = new TextEncoder().encode(name);
  const length = Math.ceil((19 + encoded.byteLength + 1) / 8) * 8;
  const record = new Uint8Array(length);
  const view = new DataView(record.buffer);
  view.setBigUint64(0, inode, true);
  view.setBigUint64(8, next, true);
  view.setUint16(16, length, true);
  view.setUint8(18, type);
  record.set(encoded, 19);
  return record;
}

describe("compound file operations (OXJR 6, Userspace API 162)", () => {
  it("encodes and decodes ReadFile complete, fallback, and staged errors", () => {
    const op = compound.readFile("/tmp/a.txt", 0, 1024);
    expect(op.number).toBe(65560);
    expect(op.decode({ value: 5n, bytes: Uint8Array.of(0, 104, 101, 108, 108, 111) })).toEqual({
      kind: "complete",
      bytes: Uint8Array.of(104, 101, 108, 108, 111),
    });
    expect(op.decode({ value: 7n, bytes: Uint8Array.of(1) })).toEqual({ kind: "fallback", fd: 7 });
    expect(op.decode({ value: 0n, bytes: new Writer().u8(2).u8(0).u32(2).finish() })).toEqual({
      kind: "error",
      stage: "open",
      errno: 2,
    });
    expect(() => op.decode({ value: 6n, bytes: Uint8Array.of(0, 1, 2) })).toThrow(VMError);
    expect(() => op.decode({ value: 7n, bytes: Uint8Array.of(1, 0) })).toThrow(VMError);
    expect(() => op.decode({ value: 0n, bytes: new Writer().u8(2).u8(9).u32(2).finish() })).toThrow(VMError);
    expect(() => compound.readFile("/tmp/a.txt", 0, MAX_COMPOUND_IO_BYTES + 1)).toThrow();
  });

  it("encodes and decodes WriteFile complete and staged errors", () => {
    const body = new TextEncoder().encode("hello");
    const op = compound.writeFile("/tmp/b.txt", 0o1101, 0o644, true, body);
    expect(op.number).toBe(65561);
    expect(op.decode({ value: 5n, bytes: Uint8Array.of(0) })).toEqual({ kind: "complete", written: 5 });
    expect(op.decode({ value: 0n, bytes: new Writer().u8(2).u8(2).u32(5).finish() })).toEqual({
      kind: "error",
      stage: "fsync",
      errno: 5,
    });
    expect(() => op.decode({ value: 6n, bytes: Uint8Array.of(0) })).toThrow(VMError);
    expect(() => op.decode({ value: 0n, bytes: Uint8Array.of(1) })).toThrow(VMError);
  });

  it("encodes and decodes ReadDir complete, partial fd continuation, and errors", () => {
    const op = compound.readDir("/tmp/dir", 65536);
    expect(op.number).toBe(65562);
    const entry = dirent(10n, 1n, 8, "file.txt");
    const complete = new Uint8Array(1 + entry.byteLength);
    complete[0] = 0;
    complete.set(entry, 1);
    const decoded = op.decode({ value: 0n, bytes: complete });
    expect(decoded.kind).toBe("complete");
    if (decoded.kind === "complete") {
      expect(decoded.entries.map(item => ({ name: item.name, type: item.type }))).toEqual([{ name: "file.txt", type: 8 }]);
    }
    const partial = complete.slice();
    partial[0] = 1;
    expect(op.decode({ value: 11n, bytes: partial })).toMatchObject({ kind: "partial", fd: 11 });
    expect(op.decode({ value: 0n, bytes: new Writer().u8(2).u8(1).u32(20).finish() })).toEqual({
      kind: "error",
      stage: "scandir",
      errno: 20,
    });
  });

  it("encodes and decodes RemoveTree complete, continuation, and exact failing path errors", () => {
    const op = compound.removeTree("/tmp/tree", true, false, 100);
    expect(op.number).toBe(65563);
    expect(op.decode({ value: 42n, bytes: Uint8Array.of(0) })).toEqual({ kind: "complete", removed: 42 });
    expect(op.decode({ value: 100n, bytes: Uint8Array.of(1) })).toEqual({ kind: "more", removed: 100 });
    const errPayload = new Writer().u8(2).u8(1).u32(30).path("/tmp/tree/ro/file.js").finish();
    expect(op.decode({ value: 0n, bytes: errPayload })).toEqual({
      kind: "error",
      stage: "unlink",
      errno: 30,
      path: "/tmp/tree/ro/file.js",
    });
    expect(() => op.decode({ value: 101n, bytes: Uint8Array.of(0) })).toThrow(VMError);
    expect(() => compound.removeTree("/tmp/tree", true, true, MAX_REMOVE_TREE_NODES + 1)).toThrow();
  });
});
