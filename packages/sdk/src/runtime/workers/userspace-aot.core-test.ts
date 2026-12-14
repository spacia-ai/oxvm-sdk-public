import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { engineModulePath } from "./engine-wasm.test-support.js";
import { instantiateRuntime } from "./userspace-runtime.js";
import { mountTestRuntime } from "./userspace-tier2.test-support.js";

const SOURCE_SHA256 = "01".repeat(32);
const PACK_SHA256 = "02".repeat(32);

function uleb(value: number): number[] {
  const bytes: number[] = [];
  let remaining = value;
  do {
    bytes.push((remaining & 0x7f) | (remaining > 0x7f ? 0x80 : 0));
    remaining >>>= 7;
  } while (remaining !== 0);
  return bytes;
}

function text(value: string): number[] {
  const encoded = new TextEncoder().encode(value);
  return [...uleb(encoded.length), ...encoded];
}

function fnv1a64(bytes: readonly number[]): bigint {
  let hash = 0xcbf29ce484222325n;
  for (const byte of bytes) {
    hash = ((hash ^ BigInt(byte)) * 0x100000001b3n) & 0xffff_ffff_ffff_ffffn;
  }
  return hash;
}

function userspaceAotPackModule(): { readonly module: WebAssembly.Module; readonly bytes: number } {
  const bytes = [0, 97, 115, 109, 1, 0, 0, 0];
  const section = (id: number, payload: readonly number[]) => {
    bytes.push(id, ...uleb(payload.length), ...payload);
  };
  section(1, [1, 0x60, 0, 0]);
  const rawHelpers = [
    "stack_frame", "enter_frame", "stack_registers", "segment_load", "cpuid", "msr",
    "control_register", "descriptor", "tlb", "far_control", "random_word", "io_instruction",
  ] as const;
  const baseImports = [
    ["memory", [2, 0, 1]],
    ["dispatch_table", [1, 0x70, 0, 1]],
    ["record_dispatch_table", [1, 0x70, 0, 1]],
    ["memory_access", [0, 0]],
    ["side_exit", [0, 0]],
    ["floating_point", [0, 0]],
    ["raw_state_publication", [0, 0]],
    ["raw_exit_path", [0, 0]],
    ["cold_probe_read", [0, 0]],
    ["cold_probe_write", [0, 0]],
    ["timestamp_counter", [0, 0]],
    ["image_base", [3, 0x7e, 0]],
  ] as const;
  const imports = [baseImports.length + rawHelpers.length];
  for (const [name, descriptor] of baseImports) {
    imports.push(...text("oxidevm"), ...text(name), ...descriptor);
  }
  for (const helper of rawHelpers) {
    imports.push(...text("oxidevm"), ...text(helper), 0, 0);
  }
  section(2, imports);
  section(3, [2, 0, 0]);
  section(7, [2, ...text("member_table"), 1, 0, ...text("record_member_table"), 1, 1]);
  section(10, [2, 2, 0, 0x0b, 2, 0, 0x0b]);
  const identity = new Uint8Array(48);
  const view = new DataView(identity.buffer);
  view.setUint32(0, 2, true);
  for (let i = 0; i < 32; i += 1) identity[4 + i] = 0x01;
  view.setUint16(44, 1, true);
  view.setUint8(46, 1);
  view.setUint8(47, 0);
  section(0, [...text("oxidevm.aot-pack"), ...identity]);
  const raw = new Uint8Array(bytes);
  return { module: new WebAssembly.Module(raw), bytes: raw.byteLength };
}

function oxaiV3Index(executionMode: 0 | 1, flags: number, packBytes: number): Uint8Array {
  const sourceOffset = 64;
  const packOffset = sourceOffset + 40;
  const memberOffset = packOffset + 48;
  const spanOffset = memberOffset + 64;
  const dataOffset = spanOffset + 48;
  const sourceAnchorLength = 64;
  const bytes = new Uint8Array(dataOffset + sourceAnchorLength + 1);
  const view = new DataView(bytes.buffer);
  bytes.set([0x4f, 0x58, 0x41, 0x49]);
  view.setUint16(4, 3, true); // OXAI v3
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
  view.setUint8(48, executionMode);
  view.setUint8(49, flags);
  bytes.fill(1, sourceOffset, sourceOffset + 32);
  view.setUint32(sourceOffset + 32, 0, true);
  view.setUint16(sourceOffset + 36, sourceAnchorLength, true);
  view.setUint16(sourceOffset + 38, 1, true);
  bytes.set([0x7f, 0x45, 0x4c, 0x46], dataOffset);
  bytes.fill(2, packOffset, packOffset + 32);
  view.setUint16(packOffset + 32, 0, true);
  view.setUint32(packOffset + 36, 0, true);
  view.setUint16(packOffset + 40, 1, true);
  view.setUint32(packOffset + 44, packBytes, true);
  view.setUint16(memberOffset, 0, true);
  view.setUint16(memberOffset + 2, 0, true);
  view.setUint16(memberOffset + 4, 0, true);
  view.setUint8(memberOffset + 6, 3);
  view.setUint8(memberOffset + 7, 1); // capabilityRevision = 1
  view.setUint32(memberOffset + 8, 1, true);
  view.setBigUint64(memberOffset + 12, 0x100n, true);
  view.setBigUint64(memberOffset + 20, fnv1a64([0x90]), true);
  view.setUint16(memberOffset + 28, 1, true);
  view.setUint16(memberOffset + 30, 1, true);
  view.setBigUint64(memberOffset + 36, 9n, true);
  view.setBigUint64(spanOffset, 0x100n, true);
  view.setUint32(spanOffset + 8, sourceAnchorLength, true);
  view.setUint16(spanOffset + 12, 1, true);
  view.setUint32(spanOffset + 16, 1, true);
  view.setUint16(spanOffset + 20, 2, true);
  view.setBigUint64(spanOffset + 24, 0x101n, true);
  view.setBigUint64(spanOffset + 40, 0x100n, true);
  bytes[dataOffset + sourceAnchorLength] = 0x90;
  return bytes;
}

describe("Userspace AOT pack catalog over live API 165 Wasm (SL-11)", () => {
  it("loads an OXAI v3 Userspace catalog into live Wasm and fails closed on mode or environment mismatch", async () => {
    const wasmBytes = new Uint8Array(await readFile(engineModulePath("oxidevm_userspace.wasm")));
    const module = await WebAssembly.compile(wasmBytes.buffer);
    const runtime = await instantiateRuntime(module, "userspace-aot-live", { kind: "disabled" });
    try {
      mountTestRuntime(runtime, 1);
      const pack = userspaceAotPackModule();
      const preloaded = [{
        sha256: PACK_SHA256,
        sourceSha256: SOURCE_SHA256,
        phase: "command" as const,
        bytes: pack.bytes,
        memberCount: 1,
        score: 100,
        module: pack.module,
      }];

      // 1. System-mode OXAI v3 index is rejected fail-closed in Userspace mode.
      const systemIndex = oxaiV3Index(0, 0x00, pack.bytes);
      expect(runtime.aotRuntime.configurePreloaded(runtime.core, systemIndex, preloaded, {
        flatWindowMode: false,
        smpCoherent: false,
      })).toBe(false);
      expect(runtime.aotRuntime.status().kind).toBe("disabled");
      expect(runtime.aotRuntime.status().reason).toBe("invalid-catalog");

      // 2. Environment flag mismatch (flatWindowMode=true vs false) is rejected fail-closed.
      const flatWindowIndex = oxaiV3Index(1, 0x01, pack.bytes);
      expect(runtime.aotRuntime.configurePreloaded(runtime.core, flatWindowIndex, preloaded, {
        flatWindowMode: false,
        smpCoherent: false,
      })).toBe(false);
      expect(runtime.aotRuntime.status().kind).toBe("disabled");
      expect(runtime.aotRuntime.status().reason).toBe("invalid-catalog");

      // 3. Matching Userspace OXAI v3 index + raw AOT pack loads cleanly into live Wasm.
      const userspaceIndex = oxaiV3Index(1, 0x00, pack.bytes);
      expect(runtime.aotRuntime.configurePreloaded(runtime.core, userspaceIndex, preloaded, {
        flatWindowMode: false,
        smpCoherent: false,
      })).toBe(true);
      const status = runtime.aotRuntime.status();
      expect(status.kind).toBe("configured");
      expect(status.reason).toBeNull();
      expect(status.packs).toHaveLength(1);
      expect(status.packs[0]?.state).toBe("compiled");
    } finally {
      await runtime.jitRuntime.dispose();
    }
  }, 60_000);
});
