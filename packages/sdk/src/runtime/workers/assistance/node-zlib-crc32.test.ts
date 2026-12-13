import { Buffer } from "buffer";
import { describe, expect, it } from "vitest";
import { nodeZlib } from "./node-zlib.ts";

describe("zlib.crc32 (Node 24 parity)", () => {
  it("computes exact IEEE 802.3 CRC-32 values for strings, buffers, slices, and chained calls", () => {
    expect(nodeZlib.crc32("")).toBe(0);
    expect(nodeZlib.crc32("hello")).toBe(907060870);
    expect(nodeZlib.crc32("żółć😀")).toBe(2220565537);
    expect(nodeZlib.crc32(" world", nodeZlib.crc32("hello"))).toBe(222957957);
    expect(nodeZlib.crc32("hello world")).toBe(222957957);

    const backing = new Uint8Array([0, 104, 101, 108, 108, 111, 0]);
    expect(nodeZlib.crc32(backing.subarray(1, 6))).toBe(907060870);
    expect(nodeZlib.crc32(new DataView(backing.buffer, 1, 5))).toBe(907060870);
    expect(nodeZlib.crc32(Buffer.from("hello"))).toBe(907060870);
    expect(nodeZlib.crc32("hello", 0)).toBe(907060870);
    expect(nodeZlib.crc32("hello", 0xffffffff)).toBe(265137764);
  });

  it("throws Node 24 ERR_INVALID_ARG_TYPE and ERR_OUT_OF_RANGE on invalid arguments", () => {
    expect(() => nodeZlib.crc32(123)).toThrow(expect.objectContaining({ name: "TypeError", code: "ERR_INVALID_ARG_TYPE" }));
    expect(() => nodeZlib.crc32(new ArrayBuffer(4))).toThrow(expect.objectContaining({ name: "TypeError", code: "ERR_INVALID_ARG_TYPE" }));
    expect(() => nodeZlib.crc32("a", "0")).toThrow(expect.objectContaining({ name: "TypeError", code: "ERR_INVALID_ARG_TYPE" }));
    expect(() => nodeZlib.crc32("a", -1)).toThrow(expect.objectContaining({ name: "RangeError", code: "ERR_OUT_OF_RANGE" }));
    expect(() => nodeZlib.crc32("a", 0x1_0000_0000)).toThrow(expect.objectContaining({ name: "RangeError", code: "ERR_OUT_OF_RANGE" }));
    expect(() => nodeZlib.crc32("a", 1.5)).toThrow(expect.objectContaining({ name: "RangeError", code: "ERR_OUT_OF_RANGE" }));
    expect(() => nodeZlib.crc32("a", Number.NaN)).toThrow(expect.objectContaining({ name: "RangeError", code: "ERR_OUT_OF_RANGE" }));
  });
});
