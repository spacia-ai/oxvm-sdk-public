import { describe, expect, it } from "vitest";

import { CoreAbiError } from "../core-abi.js";
import { decodeAotIndex, decodeAotMemberSpans } from "./aot-index.js";

function fixture(): Uint8Array {
  const sourceOffset = 64;
  const packOffset = sourceOffset + 40;
  const memberOffset = packOffset + 48;
  const spanOffset = memberOffset + 64;
  const dataOffset = spanOffset + 48;
  const sourceAnchorLength = 64;
  const bytes = new Uint8Array(dataOffset + sourceAnchorLength + 1);
  const view = new DataView(bytes.buffer);
  bytes.set([0x4f, 0x58, 0x41, 0x49]);
  view.setUint16(4, 1, true);
  view.setUint16(6, 64, true);
  view.setUint32(8, bytes.byteLength, true);
  view.setUint16(12, 1, true);
  view.setUint16(14, 1, true);
  view.setUint32(16, 1, true);
  view.setUint32(20, 1, true);
  view.setUint32(24, sourceAnchorLength + 1, true);
  view.setUint32(28, sourceOffset, true);
  view.setUint32(32, packOffset, true);
  view.setUint32(36, memberOffset, true);
  view.setUint32(40, spanOffset, true);
  view.setUint32(44, dataOffset, true);
  bytes.fill(1, sourceOffset, sourceOffset + 32);
  view.setUint32(sourceOffset + 32, 0, true);
  view.setUint16(sourceOffset + 36, sourceAnchorLength, true);
  view.setUint16(sourceOffset + 38, 1, true);
  bytes.set([0x7f, 0x45, 0x4c, 0x46], dataOffset);
  bytes.fill(2, packOffset, packOffset + 32);
  view.setUint16(packOffset + 32, 0, true);
  view.setUint32(packOffset + 36, 0, true);
  view.setUint16(packOffset + 40, 1, true);
  view.setUint32(packOffset + 44, 1024, true);
  view.setUint16(memberOffset, 0, true);
  view.setUint16(memberOffset + 2, 0, true);
  view.setUint16(memberOffset + 4, 0, true);
  view.setUint8(memberOffset + 6, 3);
  view.setUint32(memberOffset + 8, 1, true);
  view.setBigUint64(memberOffset + 12, 0x1234n, true);
  view.setBigUint64(memberOffset + 20, fnv1a64([0x90]), true);
  view.setUint16(memberOffset + 28, 1, true);
  view.setUint16(memberOffset + 30, 1, true);
  view.setBigUint64(memberOffset + 36, 9n, true);
  view.setBigUint64(spanOffset, 0x1234n, true);
  view.setUint32(spanOffset + 8, sourceAnchorLength, true);
  view.setUint16(spanOffset + 12, 1, true);
  view.setUint32(spanOffset + 16, 1, true);
  view.setUint16(spanOffset + 20, 2, true);
  view.setBigUint64(spanOffset + 24, 0x1235n, true);
  view.setBigUint64(spanOffset + 40, 0x3344n, true);
  bytes[dataOffset + sourceAnchorLength] = 0x90;
  return bytes;
}

describe("AOT binary index", () => {
  it("retains versioned CPU capabilities and rejects historical reinterpretation", () => {
    expect(decodeAotIndex(fixture()).members[0]?.capabilityRevision).toBe(0);
    for (const capabilityRevision of [0, 1]) {
      const bytes = fixture();
      const view = new DataView(bytes.buffer);
      view.setUint16(4, 2, true);
      view.setUint8(159, capabilityRevision);
      expect(decodeAotIndex(bytes).members[0]?.capabilityRevision).toBe(capabilityRevision);
    }
    for (const [version, capability] of [[1, 1], [2, 2], [2, 255], [3, 2], [4, 2], [5, 0]]) {
      const bytes = fixture();
      const view = new DataView(bytes.buffer);
      if (version === undefined || capability === undefined) throw new Error("missing fixture");
      view.setUint16(4, version, true);
      view.setUint8(159, capability);
      expect(() => decodeAotIndex(bytes)).toThrow(CoreAbiError);
    }

    const v3 = fixture();
    const v3View = new DataView(v3.buffer);
    v3View.setUint16(4, 3, true);
    v3View.setUint8(48, 1); // userspace
    v3View.setUint8(49, 0x07); // flatWindowMode + smpCoherent + sharedMemory
    v3View.setUint8(159, 1);
    const decodedV3 = decodeAotIndex(v3);
    expect(decodedV3.executionMode).toBe("userspace");
    expect(decodedV3.flatWindowMode).toBe(true);
    expect(decodedV3.smpCoherent).toBe(true);
    expect(decodedV3.sharedMemory).toBe(true);

    const badMode = v3.slice();
    badMode[48] = 2;
    expect(() => decodeAotIndex(badMode)).toThrow(CoreAbiError);
    const badFlags = v3.slice();
    badFlags[49] = 0x08;
    expect(() => decodeAotIndex(badFlags)).toThrow(CoreAbiError);

    // OXAI v4: x86-64 + wasmOptimized (0x08) + mem64Arena (0x10) flags and ARM64 (isa = 1).
    const v4X86 = v3.slice();
    const v4X86View = new DataView(v4X86.buffer);
    v4X86View.setUint16(4, 4, true);
    v4X86View.setUint8(49, 0x1f); // flatWindow + smpCoherent + sharedMemory + wasmOptimized + mem64Arena
    v4X86View.setUint8(50, 0); // x86_64
    const decodedV4X86 = decodeAotIndex(v4X86);
    expect(decodedV4X86.isa).toBe("x86_64");
    expect(decodedV4X86.wasmOptimized).toBe(true);
    expect(decodedV4X86.mem64Arena).toBe(true);
    expect(decodedV4X86.smpCoherent).toBe(true);

    const badV4Flag = v4X86.slice();
    badV4Flag[49] = 0x20;
    expect(() => decodeAotIndex(badV4Flag)).toThrow(CoreAbiError);

    const badIsa = v4X86.slice();
    badIsa[50] = 2;
    expect(() => decodeAotIndex(badIsa)).toThrow(CoreAbiError);

    // Build a valid OXAI v4 ARM64 fixture (4-byte aligned entryOffset + 4-byte instruction).
    const sourceOffset = 64;
    const packOffset = sourceOffset + 40;
    const memberOffset = packOffset + 48;
    const spanOffset = memberOffset + 64;
    const dataOffset = spanOffset + 48;
    const sourceAnchorLength = 64;
    const arm64Bytes = new Uint8Array(dataOffset + sourceAnchorLength + 4);
    const arm64View = new DataView(arm64Bytes.buffer);
    arm64Bytes.set([0x4f, 0x58, 0x41, 0x49]);
    arm64View.setUint16(4, 4, true);
    arm64View.setUint16(6, 64, true);
    arm64View.setUint32(8, arm64Bytes.byteLength, true);
    arm64View.setUint16(12, 1, true);
    arm64View.setUint16(14, 1, true);
    arm64View.setUint32(16, 1, true);
    arm64View.setUint32(20, 1, true);
    arm64View.setUint32(24, sourceAnchorLength + 4, true);
    arm64View.setUint32(28, sourceOffset, true);
    arm64View.setUint32(32, packOffset, true);
    arm64View.setUint32(36, memberOffset, true);
    arm64View.setUint32(40, spanOffset, true);
    arm64View.setUint32(44, dataOffset, true);
    arm64View.setUint8(48, 1); // userspace
    arm64View.setUint8(49, 0x0f); // flatWindow + smpCoherent + sharedMemory + wasmOptimized
    arm64View.setUint8(50, 1); // aarch64
    arm64Bytes.fill(1, sourceOffset, sourceOffset + 32);
    arm64View.setUint32(sourceOffset + 32, 0, true);
    arm64View.setUint16(sourceOffset + 36, sourceAnchorLength, true);
    arm64View.setUint16(sourceOffset + 38, 1, true);
    arm64Bytes.set([0x7f, 0x45, 0x4c, 0x46], dataOffset);
    const nopWord = [0x1f, 0x20, 0x03, 0xd5];
    arm64Bytes.set(nopWord, dataOffset + sourceAnchorLength);
    arm64Bytes.fill(2, packOffset, packOffset + 32);
    arm64View.setUint16(packOffset + 32, 0, true);
    arm64View.setUint32(packOffset + 36, 0, true);
    arm64View.setUint16(packOffset + 40, 1, true);
    arm64View.setUint32(packOffset + 44, 1024, true);
    arm64View.setUint16(memberOffset, 0, true);
    arm64View.setUint16(memberOffset + 2, 0, true);
    arm64View.setUint16(memberOffset + 4, 0, true);
    arm64View.setUint8(memberOffset + 6, 3);
    arm64View.setUint8(memberOffset + 7, 1);
    arm64View.setUint32(memberOffset + 8, 1, true);
    arm64View.setBigUint64(memberOffset + 12, 0x1000n, true);
    arm64View.setBigUint64(memberOffset + 20, fnv1a64(nopWord), true);
    arm64View.setUint16(memberOffset + 28, 1, true);
    arm64View.setUint16(memberOffset + 30, 1, true);
    arm64View.setBigUint64(memberOffset + 36, 9n, true);
    arm64View.setBigUint64(spanOffset, 0x1000n, true);
    arm64View.setUint32(spanOffset + 8, sourceAnchorLength, true);
    arm64View.setUint16(spanOffset + 12, 4, true);
    arm64View.setUint32(spanOffset + 16, 1, true);
    arm64View.setUint16(spanOffset + 20, 2, true);
    arm64View.setBigUint64(spanOffset + 24, 0x1004n, true);
    arm64View.setBigUint64(spanOffset + 40, 0x1000n, true);
    const decodedArm64 = decodeAotIndex(arm64Bytes);
    expect(decodedArm64.isa).toBe("aarch64");
    expect(decodedArm64.wasmOptimized).toBe(true);
    expect(decodedArm64.members[0]?.spans[0]?.bytes).toEqual(new Uint8Array(nopWord));

    // Reject unaligned ARM64 entry offset.
    const unalignedArm64 = arm64Bytes.slice();
    new DataView(unalignedArm64.buffer).setBigUint64(memberOffset + 12, 0x1002n, true);
    new DataView(unalignedArm64.buffer).setBigUint64(spanOffset, 0x1002n, true);
    expect(() => decodeAotIndex(unalignedArm64)).toThrow(CoreAbiError);
  });
  it("decodes exact source, pack, member, and span identity", () => {
    const index = decodeAotIndex(fixture());
    expect(index.sources).toEqual(["01".repeat(32)]);
    expect(index.packs).toEqual([{
      sha256: "02".repeat(32),
      sourceIndex: 0,
      phase: "command",
      memberStart: 0,
      memberCount: 1,
      byteLength: 1024,
    }]);
    expect(index.members[0]?.entryOffset).toBe(0x1234n);
    expect(index.members[0]?.spans[0]?.fileOffset).toBe(0x3344n);
    expect(index.members[0]?.spans[0]?.bytes).toEqual(new Uint8Array([0x90]));
  });

  it("rejects reserved, truncated, and fingerprint-corrupt indexes", () => {
    const reserved = fixture();
    reserved[48] = 1;
    expect(() => decodeAotIndex(reserved)).toThrow(CoreAbiError);
    expect(() => decodeAotIndex(fixture().subarray(0, -1))).toThrow(CoreAbiError);
    const corrupt = fixture();
    corrupt[corrupt.byteLength - 1] = 0xcc;
    expect(() => decodeAotIndex(corrupt)).toThrow(/fingerprint/u);
    expect(() => decodeAotIndex(corrupt, { includeSpans: false })).toThrow(/fingerprint/u);
  });

  it("validates spans in place without allocating objects when includeSpans is false and decodes single members lazily", () => {
    const raw = fixture();
    const eager = decodeAotIndex(raw);
    const lean = decodeAotIndex(raw, { includeSpans: false });
    expect(lean.sources).toEqual(eager.sources);
    expect(lean.packs).toEqual(eager.packs);
    expect(lean.members).toHaveLength(1);
    expect(lean.members[0]?.spans).toEqual([]);
    expect(lean.members[0]?.entryOffset).toBe(eager.members[0]?.entryOffset);
    expect(decodeAotMemberSpans(raw, 0)).toEqual(eager.members[0]?.spans);
    expect(() => decodeAotMemberSpans(raw, 1)).toThrow(CoreAbiError);
  });
});

function fnv1a64(bytes: readonly number[]): bigint {
  let hash = 0xcbf2_9ce4_8422_2325n;
  for (const byte of bytes) hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x0000_0100_0000_01b3n);
  return hash;
}
