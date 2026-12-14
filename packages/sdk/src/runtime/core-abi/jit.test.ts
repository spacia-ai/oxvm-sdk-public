import { describe, expect, it } from "vitest";
import {
  decodeJitAction,
  decodeJitRetiredInstructions,
  decodeJitModuleExit,
  isJitGuardExit,
  jitInterpretReason,
  JIT_CONTEXT_LENGTH,
  JIT_CONTEXT_VERSION,
  JIT_OWNER_ACTION_PAYLOAD_LENGTH,
  JIT_OWNER_ACTION_RECORD_VERSION,
} from "./jit.js";

function context(): Uint8Array {
  const bytes = new Uint8Array(JIT_CONTEXT_LENGTH);
  bytes.set(new TextEncoder().encode("OXJC"));
  const view = new DataView(bytes.buffer);
  view.setUint16(4, JIT_CONTEXT_VERSION, true);
  view.setUint32(8, bytes.byteLength - 12, true);
  view.setBigUint64(208, 0xffff_ffff_ffff_ffffn, true);
  return bytes;
}

describe("committed JIT retirement", () => {
  it("retains the pending virtual interrupt admission reason", () => {
    expect(jitInterpretReason(16)).toBe("pending-virtual-interrupt");
  });
  it("distinguishes the PMU boundary from ordinary guard exits", () => {
    expect(decodeJitModuleExit(5)).toBe("performance-overflow-boundary");
    expect(decodeJitModuleExit(1)).toBe("guard");
    expect(isJitGuardExit(5)).toBe(true);
    expect(isJitGuardExit(1)).toBe(true);
    expect(isJitGuardExit(2)).toBe(false);
    for (const value of [-1, 6, 0.5, NaN, "5", null]) expect(() => decodeJitModuleExit(value)).toThrow();
  });
  it("retains the precise PMU overflow admission reason", () => {
    expect(jitInterpretReason(15)).toBe("performance-overflow-boundary");
  });
  it("retains all 64 bits and reads a nonzero byte offset", () => {
    const source = context();
    const padded = new Uint8Array(source.length + 8);
    padded.set(source, 8);
    expect(decodeJitRetiredInstructions(padded.subarray(8))).toBe(0xffff_ffff_ffff_ffffn);
  });
  it("rejects the previous context even when its retirement prefix is readable", () => {
    for (const [version, length] of [[42, 6_316_072], [48, 6_450_880]] as const) {
      const old = context().slice(0, length);
      const view = new DataView(old.buffer);
      view.setUint16(4, version, true);
      view.setUint32(8, old.length - 12, true);
      expect(() => decodeJitRetiredInstructions(old)).toThrow();
    }
  });
  it("rejects incomplete, stale or malformed context records", () => {
    expect(() => decodeJitRetiredInstructions(context().subarray(1))).toThrow();
    for (const offset of [0, 4, 6, 8]) {
      const bytes = context();
      bytes[offset] = 0xff;
      expect(() => decodeJitRetiredInstructions(bytes)).toThrow();
    }
  });
  it("accepts cached Userspace AOT compile actions with moduleLength=0 and nonzero pack artifact length", () => {
    const bytes = new Uint8Array(12 + JIT_OWNER_ACTION_PAYLOAD_LENGTH);
    bytes.set(new TextEncoder().encode("OXJA"));
    const view = new DataView(bytes.buffer);
    view.setUint16(4, JIT_OWNER_ACTION_RECORD_VERSION, true);
    view.setUint16(6, 0, true); // reserved
    view.setUint32(8, JIT_OWNER_ACTION_PAYLOAD_LENGTH, true);
    view.setUint8(12, 0); // kind = Compile
    view.setUint8(13, 0); // interpretReason
    view.setUint16(14, 0, true); // reserved
    view.setUint32(16, 12, true); // instructionCount
    view.setBigUint64(20, 0x0040_1000n, true); // startRip
    view.setBigUint64(28, 0x1234_5678_9abc_def0n, true); // cacheKey
    view.setUint32(36, 0, true); // moduleLength = 0 (cached Userspace AOT member)
    view.setUint32(40, JIT_CONTEXT_LENGTH, true); // contextLength
    view.setUint32(44, 1024, true); // maximumInstructions
    view.setBigUint64(48, 0xfedc_ba98_7654_3210n, true); // artifactCacheKey (pack hash)
    view.setUint32(56, 65_536, true); // artifactModuleLength (pack byte length)
    view.setUint32(60, 0, true); // reserved
    const action = decodeJitAction(bytes);
    expect(action).toEqual({
      kind: "compile",
      instructionCount: 12,
      startRip: 0x0040_1000n,
      cacheKey: 0x1234_5678_9abc_def0n,
      moduleLength: 0,
      contextLength: JIT_CONTEXT_LENGTH,
      maximumInstructions: 1024,
      artifactCacheKey: 0xfedc_ba98_7654_3210n,
      artifactModuleLength: 65_536,
    });
    // Still rejects zero artifactCacheKey when moduleLength=0 and artifactModuleLength>0.
    view.setBigUint64(48, 0n, true);
    expect(() => decodeJitAction(bytes)).toThrow();
  });
});
