import { describe, expect, it } from "vitest";

import { AotPackPrewarmer, validateAotPackModule } from "./aot-pack.js";

const sourceSha256 = "00".repeat(32);

describe("AOT compiled member capability identity", () => {
  it("accepts exact historical and current contracts", () => {
    for (const [version, capabilityRevision] of [[1, 0], [2, 0], [2, 1]] as const) {
      expect(() => validateAotPackModule(fixture(version, capabilityRevision), {
        sourceSha256, memberCount: 1,
      })).not.toThrow();
    }
  });

  it("rejects historical reinterpretation, unknown capabilities, and reserved bytes", () => {
    for (const [version, capabilityRevision, reserved] of [
      [1, 1, 0], [2, 2, 0], [2, 255, 0], [2, 1, 1], [3, 0, 0],
    ] as const) {
      expect(() => validateAotPackModule(fixture(version, capabilityRevision, reserved), {
        sourceSha256, memberCount: 1,
      })).toThrow(/metadata/u);
    }
    expect(() => validateAotPackModule(fixture(2, 1), {
      sourceSha256: "ff".repeat(32), memberCount: 1,
    })).toThrow(/metadata/u);
    expect(() => validateAotPackModule(fixture(2, 1), {
      sourceSha256, memberCount: 2,
    })).toThrow(/count/u);
  });

  it("rejects obsolete unqualified port imports before admitting a pack", () => {
    expect(() => validateAotPackModule(fixture(2, 1, 0, true), {
      sourceSha256, memberCount: 1,
    })).toThrow(/imports/u);
  });

  it("validates exact Userspace raw AOT imports and rejects cross-mode packs", () => {
    const userspaceModule = fixture(2, 1, 0, false, true);
    expect(() => validateAotPackModule(userspaceModule, {
      sourceSha256, memberCount: 1, executionMode: "userspace",
    })).not.toThrow();
    expect(() => validateAotPackModule(userspaceModule, {
      sourceSha256, memberCount: 1, executionMode: "system",
    })).toThrow(/imports/u);
    expect(() => validateAotPackModule(fixture(2, 1), {
      sourceSha256, memberCount: 1, executionMode: "userspace",
    })).toThrow(/imports/u);
    // wasm-opt -O3 prunes unused helper imports; a strict subset retaining `memory` must be admitted.
    const prunedPack = prunedUserspaceX86PackFixture();
    expect(() => validateAotPackModule(prunedPack, {
      sourceSha256, memberCount: 1, executionMode: "userspace",
    })).not.toThrow();
  });

  it("prewarms every member_table entry off-thread and fails open if an entry traps", () => {
    const prewarmer = new AotPackPrewarmer();
    const runnable = runnableAotPackFixture(3, false);
    expect(prewarmer.prewarm(runnable, { memberCount: 3, sharedMemory: false })).toBe(3);

    const trapping = runnableAotPackFixture(1, true);
    expect(prewarmer.prewarm(trapping, { memberCount: 1, sharedMemory: false })).toBe(0);
  });

  it("validates exact ARM64 Userspace AOT imports, mapped ABI section, and prewarming", () => {
    const arm64Pack = arm64UserspacePackFixture(2, 31, 2_114_704);
    expect(() => validateAotPackModule(arm64Pack, {
      sourceSha256,
      memberCount: 2,
      executionMode: "userspace",
      isa: "aarch64",
    })).not.toThrow();
    expect(() => validateAotPackModule(arm64Pack, {
      sourceSha256,
      memberCount: 2,
      executionMode: "userspace",
      isa: "x86_64",
    })).toThrow(/imports/u);
    const badAbi = arm64UserspacePackFixture(2, 30, 2_114_704);
    expect(() => validateAotPackModule(badAbi, {
      sourceSha256,
      memberCount: 2,
      executionMode: "userspace",
      isa: "aarch64",
    })).toThrow(/ABI metadata/u);
    const prewarmer = new AotPackPrewarmer();
    expect(prewarmer.prewarm(arm64Pack, { memberCount: 2, sharedMemory: false, isa: "aarch64" })).toBe(2);
  });
});

function arm64UserspacePackFixture(
  memberCount: number,
  abiVersion: number,
  contextBytes: number,
): WebAssembly.Module {
  const bytes = [0, 97, 115, 109, 1, 0, 0, 0];
  const section = (id: number, payload: readonly number[]) => bytes.push(id, ...uleb(payload.length), ...payload);
  // Type 0: () -> (), Type 1: (i32, i32) -> i32
  section(1, [2, 0x60, 0, 0, 0x60, 2, 0x7f, 0x7f, 1, 0x7f]);
  section(2, [
    9,
    ...text("env"), ...text("memory"), 2, 0, 1,
    ...text("env"), ...text("table"), 1, 0x70, 0, 1,
    ...text("env"), ...text("aarch64_read"), 0, 0,
    ...text("env"), ...text("aarch64_write"), 0, 0,
    ...text("env"), ...text("aarch64_atomic_update"), 0, 0,
    ...text("env"), ...text("aarch64_exclusive"), 0, 0,
    ...text("env"), ...text("image_base"), 3, 0x7e, 0,
    ...text("env"), ...text("aarch64_fp"), 0, 0,
    ...text("env"), ...text("aarch64_plain_svc"), 0, 0,
  ]);
  const importedFuncs = 6;
  section(3, [memberCount, ...Array.from({ length: memberCount }, () => 1)]);
  // Table 1: member_table (table 0 is imported env.table).
  section(4, [1, 0x70, 1, ...uleb(memberCount), ...uleb(memberCount)]);
  section(7, [1, ...text("member_table"), 1, 1]);
  section(9, [
    1,
    2, 1, 0x41, 0, 0x0b, 0,
    ...uleb(memberCount),
    ...Array.from({ length: memberCount }, (_, idx) => importedFuncs + idx),
  ]);
  const body = [0, 0x41, 0, 0x0b];
  const codePayload = [memberCount];
  for (let i = 0; i < memberCount; i += 1) codePayload.push(...uleb(body.length), ...body);
  section(10, codePayload);
  for (let i = 0; i < memberCount; i += 1) {
    const identity = new Uint8Array(48);
    const idView = new DataView(identity.buffer);
    idView.setUint32(0, 2, true);
    idView.setBigUint64(36, BigInt(0x1000 + i * 0x10), true);
    idView.setUint16(44, 1, true);
    idView.setUint8(46, 1);
    section(0, [...text("oxidevm.aot-pack"), ...identity]);
  }
  const mappedAbi = new Uint8Array(8);
  const abiView = new DataView(mappedAbi.buffer);
  abiView.setUint32(0, abiVersion, true);
  abiView.setUint32(4, contextBytes, true);
  section(0, [...text("oxidevm.aarch64.mapped"), ...mappedAbi]);
  return new WebAssembly.Module(new Uint8Array(bytes));
}

function runnableAotPackFixture(memberCount: number, callHelper: boolean): WebAssembly.Module {
  const bytes = [0, 97, 115, 109, 1, 0, 0, 0];
  const section = (id: number, payload: readonly number[]) => bytes.push(id, ...uleb(payload.length), ...payload);
  // Type 0: () -> (), Type 1: (i32, i64, i32) -> i32
  section(1, [2, 0x60, 0, 0, 0x60, 3, 0x7f, 0x7e, 0x7f, 1, 0x7f]);
  section(2, [
    5,
    ...text("oxidevm"), ...text("memory"), 2, 0, 1,
    ...text("oxidevm"), ...text("dispatch_table"), 1, 0x70, 0, 1,
    ...text("oxidevm"), ...text("record_dispatch_table"), 1, 0x70, 0, 1,
    ...text("oxidevm"), ...text("image_base"), 3, 0x7e, 0,
    ...text("oxidevm"), ...text("side_exit"), 0, 0,
  ]);
  // Define `memberCount` functions of type 1 (function indices 1..=memberCount; 0 is imported side_exit).
  section(3, [memberCount, ...Array.from({ length: memberCount }, () => 1)]);
  // Table 2: member_table of size `memberCount` (tables 0 and 1 are the two imported dispatch tables).
  section(4, [1, 0x70, 1, ...uleb(memberCount), ...uleb(memberCount)]);
  section(7, [1, ...text("member_table"), 1, 2]);
  // Element segment populating table 2 at offset 0 with function indices 1..=memberCount.
  section(9, [
    1,
    2, 2, 0x41, 0, 0x0b, 0,
    ...uleb(memberCount),
    ...Array.from({ length: memberCount }, (_, idx) => idx + 1),
  ]);
  // Code bodies: either call imported helper 0 then return 1 (guard) or return 1 (guard) directly.
  const body = callHelper ? [0, 0x10, 0, 0x41, 1, 0x0b] : [0, 0x41, 1, 0x0b];
  const codePayload = [memberCount];
  for (let i = 0; i < memberCount; i += 1) {
    codePayload.push(...uleb(body.length), ...body);
  }
  section(10, codePayload);
  return new WebAssembly.Module(new Uint8Array(bytes));
}

function fixture(
  version: number,
  capabilityRevision: number,
  reserved = 0,
  obsoletePorts = false,
  userspaceRaw = false,
): WebAssembly.Module {
  const bytes = [0, 97, 115, 109, 1, 0, 0, 0];
  const section = (id: number, payload: readonly number[]) => bytes.push(id, ...uleb(payload.length), ...payload);
  section(1, [1, 0x60, 0, 0]);
  const baseImports = userspaceRaw
    ? ([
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
    ] as const)
    : ([
      ["memory", [2, 0, 1]],
      ["dispatch_table", [1, 0x70, 0, 1]],
      ["record_dispatch_table", [1, 0x70, 0, 1]],
      ["memory_access", [0, 0]],
      ["invalidate_page", [0, 0]], ["timestamp_counter", [0, 0]], ["side_exit", [0, 0]],
      ["floating_point", [0, 0]], ["image_base", [3, 0x7e, 0]],
    ] as const);
  const rawHelpers = userspaceRaw
    ? [
      "stack_frame", "enter_frame", "stack_registers", "segment_load", "cpuid", "msr",
      "control_register", "descriptor", "tlb", "far_control", "random_word", "io_instruction",
    ]
    : [];
  const imports = [baseImports.length + (obsoletePorts ? 2 : 0) + rawHelpers.length];
  for (const [name, descriptor] of baseImports) imports.push(...text("oxidevm"), ...text(name), ...descriptor);
  for (const name of rawHelpers) imports.push(...text("oxidevm"), ...text(name), 0, 0);
  if (obsoletePorts) {
    for (const name of ["port_input", "port_output"]) imports.push(...text("oxidevm"), ...text(name), 0, 0);
  }
  section(2, imports);
  section(3, [2, 0, 0]);
  section(7, [2, ...text("member_table"), 1, 0, ...text("record_member_table"), 1, 1]);
  section(10, [2, 2, 0, 0x0b, 2, 0, 0x0b]);
  const identity = new Uint8Array(48);
  const view = new DataView(identity.buffer);
  view.setUint32(0, version, true);
  view.setUint16(44, 1, true);
  view.setUint8(46, capabilityRevision);
  view.setUint8(47, reserved);
  section(0, [...text("oxidevm.aot-pack"), ...identity]);
  return new WebAssembly.Module(new Uint8Array(bytes));
}

function prunedUserspaceX86PackFixture(): WebAssembly.Module {
  const bytes = [0, 97, 115, 109, 1, 0, 0, 0];
  const section = (id: number, payload: readonly number[]) => bytes.push(id, ...uleb(payload.length), ...payload);
  section(1, [1, 0x60, 0, 0]);
  section(2, [
    3,
    ...text("oxidevm"), ...text("memory"), 2, 0, 1,
    ...text("oxidevm"), ...text("dispatch_table"), 1, 0x70, 0, 1,
    ...text("oxidevm"), ...text("image_base"), 3, 0x7e, 0,
  ]);
  section(3, [2, 0, 0]);
  section(4, [2, 0x70, 0, 1, 0x70, 0, 1]);
  section(7, [2, ...text("member_table"), 1, 1, ...text("record_member_table"), 1, 2]);
  section(10, [2, 2, 0, 0x0b, 2, 0, 0x0b]);
  const identity = new Uint8Array(48);
  const view = new DataView(identity.buffer);
  view.setUint32(0, 2, true);
  view.setUint16(44, 1, true);
  view.setUint8(46, 1);
  section(0, [...text("oxidevm.aot-pack"), ...identity]);
  return new WebAssembly.Module(new Uint8Array(bytes));
}

function text(value: string): number[] {
  const bytes = new TextEncoder().encode(value);
  return [...uleb(bytes.length), ...bytes];
}

function uleb(value: number): number[] {
  const bytes: number[] = [];
  do {
    bytes.push((value & 0x7f) | (value > 0x7f ? 0x80 : 0));
    value >>>= 7;
  } while (value !== 0);
  return bytes;
}
