import { describe, expect, it } from "vitest";
import { descriptor, JS_FILE_BATCH, Writer } from "./codec.js";
import { files } from "./file-operations.js";
import { encodeJSRequest, OXJR_VERSION } from "./native-abi.js";
import { decodeJSIdentity } from "./codec.js";
import { VMError } from "../errors.js";

describe("OXJR 5 positional I/O and bounded file batching (op 65559)", () => {
  it("encodes pread, pwrite, and fdatasync on LinuxSyncFiles/LinuxFiles operations", () => {
    const fd = descriptor(5);
    const preadOp = files.pread(fd, 16, 4096n);
    expect(preadOp.number).toBe(17);
    expect(preadOp.decode({ value: 3n, bytes: Uint8Array.of(1, 2, 3) })).toEqual(Uint8Array.of(1, 2, 3));
    expect(() => preadOp.decode({ value: 4n, bytes: Uint8Array.of(1, 2, 3) })).toThrow(VMError);

    const pwriteOp = files.pwrite(fd, Uint8Array.of(9, 8), 8192n);
    expect(pwriteOp.number).toBe(18);
    expect(pwriteOp.decode({ value: 2n, bytes: new Uint8Array() })).toBe(2);
    expect(() => pwriteOp.decode({ value: 3n, bytes: new Uint8Array() })).toThrow(VMError);

    const fdatasyncOp = files.fdatasync(fd);
    expect(fdatasyncOp.number).toBe(75);
    expect(() => { fdatasyncOp.decode({ value: 0n, bytes: new Uint8Array() }); }).not.toThrow();
  });

  it("encodes valid batches with OXJR 5 and decodes full and partial-error replies", () => {
    const fd = descriptor(7);
    const op = files.batch([
      { kind: "pwrite", fd, bytes: new TextEncoder().encode("abc"), offset: 10n },
      { kind: "pread", fd, count: 4, offset: 10n },
      { kind: "fdatasync", fd },
    ]);
    expect(op.number).toBe(JS_FILE_BATCH);
    const wire = encodeJSRequest(decodeJSIdentity(1n, 2n), 3, op.number, op.payload);
    expect(new DataView(wire.buffer).getUint32(4, true)).toBe(OXJR_VERSION);

    // Full success reply: 3 completed, no error.
    const okReply = new Writer()
      .u32(3).u8(0)
      .u64(3n).blob(new Uint8Array())
      .u64(3n).blob(new TextEncoder().encode("abc"))
      .u64(0n).blob(new Uint8Array())
      .finish();
    const decoded = op.decode({ value: 3n, bytes: okReply });
    expect(decoded.error).toBeUndefined();
    expect(decoded.results).toEqual([
      { kind: "pwrite", written: 3 },
      { kind: "pread", bytes: new TextEncoder().encode("abc") },
      { kind: "fdatasync" },
    ]);

    // Partial failure reply: step 0 succeeded, step 1 failed with EBADF (9).
    const partialReply = new Writer()
      .u32(1).u8(1).u32(1).u32(9)
      .u64(3n).blob(new Uint8Array())
      .finish();
    expect(op.decode({ value: 1n, bytes: partialReply })).toEqual({
      results: [{ kind: "pwrite", written: 3 }],
      error: { index: 1, errno: 9 },
    });
  });

  it("refuses empty, oversized, or non-trailing-sync batches before sending", () => {
    const fd = descriptor(4);
    expect(() => files.batch([])).toThrow(VMError);
    expect(() => files.batch(Array.from({ length: 65 }, () => ({ kind: "close" as const, fd })))).toThrow(VMError);
    expect(() => files.batch([
      { kind: "fdatasync", fd },
      { kind: "close", fd },
    ])).toThrow(/final operation/u);
    expect(() => files.batch([
      { kind: "pread", fd, count: 9 * 1024 * 1024, offset: 0n },
      { kind: "pread", fd, count: 9 * 1024 * 1024, offset: 0n },
    ])).toThrow(/byte limit/u);
  });
});
