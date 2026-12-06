import { describe, expect, it } from "vitest";
import type { SystemTraceJitModule } from "./system.js";

import {
  decodeSystemJitModuleMap,
  decodeSystemJitModuleForInstall,
  decodeSystemJitAliasSuffix,
  decodeSystemJitRipMap,
  readSystemJitContextDiagnostics,
  readSystemJitExecutionDiagnostics,
  readSystemJitLastDispatchSlot,
} from "./system-trace-jit.js";
import {
  JIT_CONTEXT_LENGTH,
} from "../core-abi/jit.js";
import {
  JIT_DISPATCH_TABLE_ENTRIES,
  JIT_REGION_MAX_INSTRUCTIONS,
} from "../jit-cache.js";

describe("system JIT trace protocol", () => {
  it("keeps process binding identity distinct from the shared executable name", () => {
    const artifact = withProfileName(generatedModule(16, false, 1, true),
      "oxidevm_tb_0123456789abcdef_r0000000000000010");
    for (const id of [7n, 8n]) {
      expect(decodeSystemJitModuleMap(withBindingIdentity(artifact, id, 3n))).toMatchObject({
        profileModuleId: id.toString(16).padStart(16, "0"),
        artifactProfileModuleId: "0123456789abcdef",
        bindingIdentity: { id, originBindingId: 3n },
      });
    }
  });

  it("rejects malformed or duplicate process binding identities", () => {
    const artifact = generatedModule(16, false, 1, true);
    for (const [id, origin] of [[0n, 0n], [7n, 0n], [7n, 8n]] as const) {
      expect(() => decodeSystemJitModuleMap(withBindingIdentity(artifact, id, origin))).toThrow();
    }
    const valid = withBindingIdentity(artifact, 7n, 3n);
    expect(() => decodeSystemJitModuleMap(withBindingIdentity(valid, 8n, 3n))).toThrow();
  });
  it("decodes the generated instruction map without compiling the module", () => {
    expect(decodeSystemJitRipMap(generatedModule(16, false, 1, true))).toEqual([
      { rip: 16n, semantic: 0, retired: 1, instructionForm: 0 },
    ]);
    expect(() =>
      decodeSystemJitRipMap(generatedModule(16, false, 1, true).subarray(0, 8)),
    ).toThrow(TypeError);
    expect(() =>
      decodeSystemJitRipMap(
        generatedModule(16, false, JIT_REGION_MAX_INSTRUCTIONS + 1, true),
      ),
    ).toThrow(TypeError);
    expect(decodeSystemJitRipMap(generatedModule(16, false, 1, true, 1))).toEqual([
      { rip: 16n, semantic: 0, retired: 1, instructionForm: 0 },
    ]);
    expect(() =>
      decodeSystemJitRipMap(generatedModule(16, false, 1, true, 2)),
    ).toThrow(TypeError);
    const memory = new WebAssembly.Memory({ initial: 1 });
    new DataView(memory.buffer).setUint32(
      23_400,
      JIT_DISPATCH_TABLE_ENTRIES,
      true,
    );
    expect(readSystemJitLastDispatchSlot(memory, 0)).toBeNull();
    expect(() =>
      readSystemJitLastDispatchSlot(memory, memory.buffer.byteLength),
    ).toThrow(TypeError);
  });

  it("decodes emitted IR disposition without erasing source identity", () => {
    expect(decodeSystemJitModuleMap(generatedModule(16, false, 1, true))).toEqual({
      profileModuleId: null,
      recordedProfileGeneration: null,
      runtimeIdentity: null,
      aotTrainingSource: null,
      loopPolicy: null,
      instructions: [{ rip: 16n, semantic: 0, retired: 1, instructionForm: 0 }],
      operations: [
        {
          instructionIndex: 0,
          sourceIndex: 0,
          disposition: "emitted",
          emittedStart: 0,
          emittedEnd: 1,
          wireStart: 281,
          wireEnd: 282,
          instructionForm: 0,
          operationKind: 0,
          proofCostClass: "unchanged-generated-work",
          span: "ordinary",
        },
      ],
      tier: "tier1",
      plan: {
        initialStateMask: 3n,
        dirtyStateMask: 5n,
        stateMaterializationBoundaries: 2,
        segmentGuards: 1,
      },
    });
  });

  it("decodes every documented profile trace function suffix", () => {
    for (const suffix of ["", "_record", "_profile"] as const) {
      expect(
        decodeSystemJitModuleMap(
          withProfileName(
            generatedModule(16, false, 1, true),
            `oxidevm_tb_0123456789abcdef_r0000000000000010${suffix}`,
          ),
        ).profileModuleId,
      ).toBe("0123456789abcdef");
    }
    expect(
      decodeSystemJitModuleMap(
        withProfileName(
          generatedModule(16, false, 1, true),
          "oxidevm_tb_0123456789abcdef_r0000000000000010_unknown",
        ),
      ).profileModuleId,
    ).toBeNull();
  });

  it("keeps specialized and guard spans attached to the original operation", () => {
    const bytes = generatedModule(16, false, 2, true, 0, 2, 1n, false, 0, false, 0, false, [0, 1, 8, 8, 13]);
    const decoded = decodeSystemJitModuleMap(bytes);
    expect(decoded.operations.slice(0, 5).map((operation) => operation.span)).toEqual(["ordinary", "specialized", "guard-page", "guard-page", "loop-control"]);
    expect(decoded.operations.slice(0, 5).every((operation) => operation.instructionIndex === 0 && operation.sourceIndex === 0)).toBe(true);
    expect(() => decodeSystemJitModuleMap(generatedModule(16, false, 2, true, 0, 2, 1n, false, 0, false, 0, false, [0, 14]))).toThrow();
    expect(() => decodeSystemJitModuleMap(generatedModule(16, false, 2, true, 0, 2, 1n, false, 0, false, 0, false, [1, 0]))).toThrow();
    const policy: number[] = [];
    name(policy, "oxidevm.loop-policy");
    policy.push(1, 0, 0, 0, 1, 10, 2, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 8, ...new Uint8Array(16));
    const selected = Array.from(bytes); section(selected, 0, policy);
    expect(decodeSystemJitModuleMap(new Uint8Array(selected)).loopPolicy?.decision).toBe("selected");
    const wrongTier = Array.from(generatedModule(16, false, 2, true, 0, 1, null, false, 0, false, 0, false, [0, 1]));
    section(wrongTier, 0, policy);
    expect(() => decodeSystemJitModuleMap(new Uint8Array(wrongTier))).toThrow("source spans");
    const missingBody = Array.from(generatedModule(16, false, 2, true, 0, 2, 1n, false, 0, false, 0, false, [0]));
    section(missingBody, 0, policy);
    expect(() => decodeSystemJitModuleMap(new Uint8Array(missingBody))).toThrow("source spans");
  });

  it("decodes exact Tier-2 profile-generation identity", () => {
    expect(
      decodeSystemJitModuleMap(
        generatedModule(16, false, 1, true, 0, 2, 0x1020_3040_5060_7080n),
      ),
    ).toMatchObject({
      tier: "tier2",
      recordedProfileGeneration: 0x1020_3040_5060_7080n,
    });
    expect(() =>
      decodeSystemJitModuleMap(generatedModule(16, false, 1, true, 0, 1, 1n))
    ).toThrow(TypeError);
  });

  it("decodes versioned exact Tier-2 source without admitting it as Tier-1", () => {
    const bytes = generatedModule(16, false, 256, true, 0, 2, 7n, true, 0, true);
    const decoded = decodeSystemJitModuleMap(bytes);
    expect(decoded.tier).toBe("tier2");
    expect(decoded.aotTrainingSource?.version).toBe(2);
    expect(decoded.aotTrainingSource?.instructions).toHaveLength(256);
    expect(decoded.aotTrainingSource?.instructions[0]).toMatchObject({
      rip: 16n, bytes: "90", semantic: 0, instructionForm: 0,
    });
    expect(decoded.instructions).toHaveLength(256);
  });

  it("decodes exact code-segment dependencies in runtime identity version 4", () => {
    const bytes = generatedModule(16, false, 1, true, 0, 1, null, true, 0, false, 0, true, undefined, true);
    expect(decodeSystemJitModuleMap(bytes).runtimeIdentity).toMatchObject({
      mode: "protected", codeSegmentBase: 0x1000n, codeSegmentLimit: 0x1234,
    });
  });

  it("decodes capability revisions and rejects malformed runtime identity", () => {
    const bytes = generatedModule(16, false, 1, true, 0, 1, null, true, 0, false, 0, true);
    const section = new Uint8Array(WebAssembly.Module.customSections(new WebAssembly.Module(bytes), "oxidevm.runtime-identity")[0] ?? new ArrayBuffer(0));
    const start = bytes.findIndex((_, index) => section.every((value, offset) => bytes[index + offset] === value));
    expect(start).toBeGreaterThan(0);
    new DataView(bytes.buffer).setUint32(start, 3, true);
    bytes[start + 10] = 1;
    expect(decodeSystemJitModuleMap(bytes).runtimeIdentity?.capabilityRevision).toBe(1);
    bytes[start + 10] = 0;
    expect(decodeSystemJitModuleMap(bytes).runtimeIdentity?.capabilityRevision).toBe(0);
    for (const revision of [2, 255]) {
      bytes[start + 10] = revision;
      expect(() => decodeSystemJitModuleMap(bytes)).toThrow(TypeError);
    }
    bytes[start + 10] = 1;
    bytes[start + 11] = 1;
    expect(() => decodeSystemJitModuleMap(bytes)).toThrow(TypeError);
  });

  it("decodes exact runtime CPU and physical-code identity", () => {
    expect(
      decodeSystemJitModuleMap(
        generatedModule(16, false, 1, true, 0, 1, null, true),
      ).runtimeIdentity,
    ).toEqual({
      mode: "long",
      cpl: 3,
      profile: "x86-64-v2",
      codeAttributes: 0x1234,
      codeSegmentBase: null,
      codeSegmentLimit: null,
      capabilityRevision: 0,
      addressSpaceId: null,
      addressSpaceScoped: false,
      codePages: [{
        linear: 0x1000n,
        physical: 0x9000n,
        generation: 17n,
        globalSupervisor: true,
      }],
    });
    expect(() =>
      decodeSystemJitModuleMap(
        generatedModule(16, false, 1, true, 0, 1, null, true, 1),
      )
    ).toThrow(TypeError);
  });

  it("decodes profile-only address-space identity without weakening page identity", () => {
    expect(
      decodeSystemJitModuleMap(
        generatedModule(16, false, 1, true, 0, 1, null, true, 0, false, 0, true),
      ).runtimeIdentity,
    ).toMatchObject({
      addressSpaceId: 0x1234_5000n,
      addressSpaceScoped: true,
    });
  });

  it("decodes exact AOT training bytes and regional edge identity", () => {
    expect(
      decodeSystemJitModuleMap(
        generatedModule(16, false, 1, true, 0, 1, null, true, 0, true),
      ).aotTrainingSource,
    ).toEqual({
      version: 1,
      instructions: [{
        rip: 16n,
        bytes: "90",
        semantic: 0,
        instructionForm: 0,
        edge: { kind: "direct", target: 32n },
      }],
    });
    expect(() =>
      decodeSystemJitModuleMap(
        generatedModule(16, false, 1, true, 0, 1, null, true, 0, true, 1),
      )
    ).toThrow(TypeError);
  });

  it("decodes cache epochs and pending writes at the Rust JIT boundary", () => {
    const bytes = new Uint8Array(JIT_CONTEXT_LENGTH);
    const view = new DataView(bytes.buffer);
    view.setBigUint64(224, 1n, true);
    view.setUint32(232, 7, true);
    view.setUint32(236, 11, true);
    view.setBigUint64(22_768, 13n, true);
    view.setBigUint64(22_856, 0x1234_5000n, true);
    view.setUint32(23_400, 17, true);
    view.setUint32(23_404, 31, true);
    view.setBigUint64(23_408, 19n, true);
    view.setBigUint64(23_416, 23n, true);
    view.setBigUint64(140, 0x1234n, true);
    view.setUint8(156, 1);
    view.setBigUint64(208, 29n, true);

    expect(
      readSystemJitContextDiagnostics({ buffer: bytes.buffer }, 0),
    ).toEqual({
      cr3: 0x1234_5000n,
      forceExit: true,
      entryIndex: 7,
      readEpoch: 11,
      writeEpoch: 13n,
      lastDispatchSlot: 17,
      dispatchEpoch: 19n,
      pendingWrites: 23n,
    });
    expect(
      readSystemJitExecutionDiagnostics({ buffer: bytes.buffer }, 0),
    ).toEqual({
      rip: 0x1234n,
      retired: 29n,
      halted: true,
      lastDispatchSlot: 17,
      chainTransitions: 31,
    });
  });
});

function withBindingIdentity(module: Uint8Array, id: bigint, origin: bigint): Uint8Array<ArrayBuffer> {
  const bytes = Array.from(module);
  const identity: number[] = [];
  name(identity, "oxidevm.binding-identity");
  littleU32(identity, 1);
  littleU64(identity, id);
  littleU64(identity, origin);
  section(bytes, 0, identity);
  return new Uint8Array(bytes);
}

function generatedModule(
  result: number,
  withShaHelper = false,
  instructionCount = 1,
  withIrMap = false,
  nameSections = 0,
  tier: 1 | 2 = 1,
  recordedProfileGeneration: bigint | null = null,
  withRuntimeIdentity = false,
  runtimeReserved = 0,
  withAotTrainingSource = false,
  aotReserved = 0,
  runtimeIdentityV2 = false,
  spans?: readonly number[],
  runtimeIdentityV4 = false,
): Uint8Array<ArrayBuffer> {
  const module = [0, 97, 115, 109, 1, 0, 0, 0];
  section(module, 1, [
    7,
    0x60, 2, 0x7f, 0x7e, 1, 0x7f,
    0x60, 6, 0x7f, 0x7e, 0x7f, 0x7e, 0x7e, 0x7e, 1, 0x7f,
    0x60, 4, 0x7f, 0x7f, 0x7e, 0x7e, 1, 0x7e,
    0x60, 5, 0x7f, 0x7f, 0x7e, 0x7e, 0x7e, 1, 0x7f,
    0x60, 2, 0x7e, 0x7e, 1, 0x7f,
    0x60, 3, 0x7f, 0x7e, 0x7f, 1, 0x7f,
    0x60, 4, 0x7f, 0x7f, 0x7f, 0x7f, 0,
  ]);
  const imports: number[] = [];
  u32(imports, 8);
  imported(imports, "memory", [2, 0, 0]);
  imported(imports, "dispatch_table", [1, 0x70, 0, 0x80, 0x40]);
  imported(imports, "memory_access", [0, 1]);
  imported(imports, "port_input", [0, 2]);
  imported(imports, "port_output", [0, 3]);
  imported(imports, "invalidate_page", [0, 4]);
  imported(imports, "timestamp_counter", [0, 4]);
  imported(imports, "side_exit", [0, 5]);
  section(module, 2, imports);
  section(module, 3, withShaHelper ? [3, 0, 0, 6] : [2, 0, 0]);
  const exports: number[] = [];
  u32(exports, 2);
  name(exports, "run");
  exports.push(0, 7);
  name(exports, "trace");
  exports.push(0, 6);
  section(module, 7, exports);
  const code: number[] = [];
  u32(code, withShaHelper ? 3 : 2);
  sized(
    code,
    withShaHelper
      ? [0, 0x41, 0, 0x41, 0, 0x41, 0, 0x41, 0, 0x10, 8, 0x41, result, 0x0b]
      : [0, 0x41, result, 0x0b],
  );
  sized(code, [0, 0x41, 0, 0x0b]);
  if (withShaHelper) sized(code, [0, 0x0b]);
  section(module, 10, code);
  for (let index = 0; index < nameSections; index += 1) {
    const names: number[] = [];
    name(names, "name");
    section(module, 0, names);
  }
  const ripMap: number[] = [];
  name(ripMap, "oxidevm.rip-map");
  littleU32(ripMap, 2);
  littleU32(ripMap, instructionCount);
  for (let index = 0; index < instructionCount; index += 1) {
    littleU64(ripMap, BigInt(result + index));
    ripMap.push(0, 0, 0, 0, 1, 0, 0);
  }
  section(module, 0, ripMap);
  if (withIrMap) {
    const irMap: number[] = [];
    name(irMap, "oxidevm.ir-map");
    littleU32(irMap, spans === undefined ? 5 : 6);
    littleU32(irMap, instructionCount * (spans?.length ?? 1));
    littleU32(irMap, 3);
    littleU32(irMap, 0);
    littleU32(irMap, 5);
    littleU32(irMap, 0);
    littleU32(irMap, 2);
    littleU32(irMap, 1);
    irMap.push(tier, 0, 0, 0);
    for (let index = 0; index < instructionCount; index += 1) {
      for (const [spanIndex, span] of (spans ?? [0]).entries()) {
      irMap.push(index & 0xff, index >> 8, 0, 0);
      littleU32(irMap, spanIndex);
      littleU32(irMap, spanIndex + 1);
      irMap.push(0, 0, 0, 0, 7, span);
      }
    }
    section(module, 0, irMap);
  }
  if (recordedProfileGeneration !== null) {
    const identity: number[] = [];
    name(identity, "oxidevm.tier2-profile");
    littleU32(identity, 1);
    littleU64(identity, recordedProfileGeneration);
    section(module, 0, identity);
  }
  if (withRuntimeIdentity) {
    const identity: number[] = [];
    name(identity, "oxidevm.runtime-identity");
    littleU32(identity, runtimeIdentityV4 ? 4 : runtimeIdentityV2 ? 2 : 1);
    identity.push(runtimeIdentityV4 ? 1 : 3, 3, 1, runtimeIdentityV2 ? 1 : runtimeReserved, 0x34, 0x12, 0, 0);
    littleU32(identity, 1);
    if (runtimeIdentityV2) littleU64(identity, 0x1234_5000n);
    if (runtimeIdentityV4) {
      littleU64(identity, 0x1000n);
      littleU32(identity, 0x1234);
      littleU32(identity, 0);
    }
    littleU64(identity, 0x1000n);
    littleU64(identity, 0x9000n);
    littleU64(identity, 17n);
    identity.push(1, 0, 0, 0, 0, 0, 0, 0);
    section(module, 0, identity);
  }
  if (withAotTrainingSource) {
    const training: number[] = [];
    name(training, "oxidevm.aot-training");
    littleU32(training, tier);
    littleU32(training, instructionCount);
    for (let index = 0; index < instructionCount; index += 1) {
      littleU64(training, BigInt(result + index));
      training.push(1, 0x90, ...Array.from({ length: 14 }, () => 0));
      training.push(1, 0, 0, 0, 0, 0, 0, aotReserved);
      littleU64(training, 32n);
      littleU64(training, 0n);
    }
    section(module, 0, training);
  }
  return new Uint8Array(module);
}

function littleU32(output: number[], value: number): void {
  output.push(value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, value >>> 24);
}

function withProfileName(module: Uint8Array, functionName: string): Uint8Array<ArrayBuffer> {
  const output = Array.from(module);
  const functionNames: number[] = [];
  u32(functionNames, 1);
  u32(functionNames, 7);
  name(functionNames, functionName);
  const nameSection = [1];
  sized(nameSection, functionNames);
  const payload: number[] = [];
  name(payload, "name");
  payload.push(...nameSection);
  section(output, 0, payload);
  return new Uint8Array(output);
}

function littleU64(output: number[], value: bigint): void {
  for (let shift = 0n; shift < 64n; shift += 8n) {
    output.push(Number(value >> shift & 0xffn));
  }
}

function imported(output: number[], field: string, descriptor: readonly number[]): void {
  name(output, "oxidevm");
  name(output, field);
  output.push(...descriptor);
}

function section(output: number[], id: number, payload: readonly number[]): void {
  output.push(id);
  sized(output, payload);
}

function sized(output: number[], payload: ArrayLike<number>): void {
  u32(output, payload.length);
  for (let index = 0; index < payload.length; index += 1) {
    const value = payload[index];
    if (value === undefined) throw new TypeError("invalid test Wasm bytes");
    output.push(value);
  }
}

function name(output: number[], value: string): void {
  sized(output, new TextEncoder().encode(value));
}

function u32(output: number[], value: number): void {
  do {
    const byte = value % 128;
    value = Math.floor(value / 128);
    output.push(byte | (value === 0 ? 0 : 0x80));
  } while (value !== 0);
}


describe("branch hints of a translated module", () => {
  /** One function entry for function 9: an unlikely branch at offset 5 and a likely one at 300. */
  const HINTS = [1, 9, 2, 5, 1, 0, 0xac, 0x02, 1, 1];

  it("accepts one hint section before the code and decodes the same map, moved by the section's length", () => {
    const plain = generatedModule(16, false, 1, true);
    const hinted = withSectionBeforeCode(plain, "metadata.code.branch_hint", HINTS);
    const moved = hinted.byteLength - plain.byteLength;
    expect(moved).toBeGreaterThan(HINTS.length);
    const expected = decodeSystemJitModuleMap(plain);
    expect(decodeSystemJitModuleMap(hinted)).toEqual({
      ...expected,
      operations: expected.operations.map(operation => ({
        ...operation, wireStart: operation.wireStart + moved, wireEnd: operation.wireEnd + moved,
      })),
    });
  });

  it("keeps a hinted static prefix reusable", () => {
    const prefix = withSectionBeforeCode(generatedModule(16, false, 1, true), "metadata.code.branch_hint", HINTS);
    const prepared = decodeSystemJitModuleForInstall(aliasConcat(prefix, aliasSuffix()), prefix.byteLength);
    expect(prepared.executablePrefixReusable).toBe(true);
  });

  it("still refuses a custom section it does not know, wherever it stands", () => {
    const plain = generatedModule(16, false, 1, true);
    expect(() => decodeSystemJitModuleMap(withSectionBeforeCode(plain, "metadata.code.other", HINTS))).toThrow(TypeError);
    expect(() => decodeSystemJitModuleMap(withSectionBeforeCode(plain, "oxidevm.unknown", []))).toThrow(TypeError);
  });

  it("refuses hints after the code and a second hint section", () => {
    const plain = generatedModule(16, false, 1, true);
    const after = Array.from(plain), payload: number[] = [];
    name(payload, "metadata.code.branch_hint"); payload.push(...HINTS); section(after, 0, payload);
    expect(() => decodeSystemJitModuleMap(new Uint8Array(after))).toThrow("JIT Wasm branch hints");
    const once = withSectionBeforeCode(plain, "metadata.code.branch_hint", HINTS);
    expect(() => decodeSystemJitModuleMap(withSectionBeforeCode(once, "metadata.code.branch_hint", HINTS)))
      .toThrow("unexpected JIT Wasm custom section");
  });

  it.each([
    ["a hint of two bytes", [1, 9, 1, 5, 2, 0, 0]],
    ["a value other than 0 or 1", [1, 9, 1, 5, 1, 2]],
    ["offsets that do not ascend", [1, 9, 2, 5, 1, 0, 5, 1, 1]],
    ["functions that do not ascend", [2, 9, 1, 5, 1, 0, 9, 1, 6, 1, 0]],
    ["a function without hints", [1, 9, 0]],
    ["trailing bytes", [1, 9, 1, 5, 1, 0, 0]],
    ["a truncated entry", [1, 9, 1, 5, 1]],
  ])("refuses %s", (_what, hints) => {
    const module = withSectionBeforeCode(generatedModule(16, false, 1, true), "metadata.code.branch_hint", hints);
    expect(() => decodeSystemJitModuleMap(module)).toThrow(TypeError);
  });
});

/** `module` with a custom section named `sectionName` inserted right before its code section. */
function withSectionBeforeCode(module: Uint8Array, sectionName: string, data: readonly number[]): Uint8Array<ArrayBuffer> {
  let offset = 8;
  for (;;) {
    const id = module[offset];
    if (id === undefined) throw new TypeError("the test module has no code section");
    if (id === 10) break;
    let length = 0, shift = 0, at = offset + 1;
    for (;;) {
      const byte = module[at];
      if (byte === undefined) throw new TypeError("truncated test module");
      at += 1;
      length += (byte & 0x7f) * 2 ** shift;
      shift += 7;
      if ((byte & 0x80) === 0) break;
    }
    offset = at + length;
  }
  const output = Array.from(module.subarray(0, offset)), payload: number[] = [];
  name(payload, sectionName);
  payload.push(...data);
  section(output, 0, payload);
  output.push(...module.subarray(offset));
  return new Uint8Array(output);
}

describe("certified executable prefixes", () => {
  it.each([false, true])("certifies a complete static prefix with a named artifact=%s", named => {
    const plain = generatedModule(16, false, 1, true);
    const prefix = named ? withProfileName(plain, "oxidevm_tb_0123456789abcdef_r0000000000000010") : plain;
    const bytes = aliasConcat(prefix, aliasSuffix());
    const prepared = decodeSystemJitModuleForInstall(bytes, prefix.byteLength);
    expect(prepared.moduleMap).toEqual(decodeSystemJitModuleMap(bytes));
    expect(prepared.executablePrefixReusable).toBe(true);
  });

  it("withholds proof for cuts inside sections or before static maps", () => {
    const prefix = generatedModule(16, false, 1, true);
    const bytes = aliasConcat(prefix, aliasSuffix());
    for (const cut of [0, 7, 8, prefix.byteLength - 1, prefix.byteLength + 1, bytes.byteLength]) {
      const prepared = decodeSystemJitModuleForInstall(bytes, cut);
      expect(prepared.moduleMap).toEqual(decodeSystemJitModuleMap(bytes));
      expect(prepared.executablePrefixReusable).toBe(false);
    }
  });

  it("withholds proof when optional static metadata follows the artifact cut", () => {
    const plain = generatedModule(16, false, 1, true);
    const named = withProfileName(plain, "oxidevm_tb_0123456789abcdef_r0000000000000010");
    const training = generatedModule(16, false, 1, true, 0, 1, null, false, 0, true);
    for (const prefix of [named, training]) {
      const bytes = aliasConcat(prefix, aliasSuffix());
      expect(decodeSystemJitModuleForInstall(bytes, plain.byteLength).executablePrefixReusable).toBe(false);
    }
    const bytes = aliasConcat(training, aliasSuffix());
    expect(decodeSystemJitModuleForInstall(bytes, training.byteLength).executablePrefixReusable)
      .toBe(true);
  });

  it("withholds proof for binding-specific sections in the prefix and retains duplicate rejection", () => {
    const prefix = aliasConcat(generatedModule(16, false, 1, true), aliasSuffix({ bindingId: 3n }));
    const prepared = decodeSystemJitModuleForInstall(prefix, prefix.byteLength);
    expect(prepared.executablePrefixReusable).toBe(false);
    const duplicate = aliasConcat(prefix, aliasSuffix({ bindingId: 7n }));
    expect(() => decodeSystemJitModuleMap(duplicate)).toThrow(TypeError);
    expect(() => decodeSystemJitModuleForInstall(duplicate, prefix.byteLength)).toThrow(TypeError);
  });

  it("withholds proof when a prior long suffix makes an IR wire bound appear valid", () => {
    const prefix = generatedModule(16, false, 1, true);
    const original = aliasConcat(prefix, aliasSuffix({ pages: 2 }));
    const operation = decodeSystemJitModuleMap(original).operations[0];
    if (operation === undefined) throw new Error("IR fixture missing");
    const traceBodyStart = operation.wireStart - operation.emittedStart;
    aliasPayload(original, "oxidevm.ir-map").setUint32(44, original.byteLength - traceBodyStart - 1, true);
    const prepared = decodeSystemJitModuleForInstall(original, prefix.byteLength);
    expect(prepared.moduleMap).toEqual(decodeSystemJitModuleMap(original));
    expect(prepared.executablePrefixReusable).toBe(false);
    const shorter = aliasConcat(original.subarray(0, prefix.byteLength), aliasSuffix({ pages: 1 }));
    expect(() => decodeSystemJitModuleMap(shorter)).toThrow(TypeError);
    expect(() => decodeSystemJitModuleForInstall(shorter, prefix.byteLength)).toThrow(TypeError);
  });

  it.each(["disposition", "proof class", "source index"] as const)("validates every %s before certifying", field => {
    const prefix = generatedModule(16, false, 1, true);
    const bytes = aliasConcat(prefix, aliasSuffix());
    const ir = aliasPayload(bytes, "oxidevm.ir-map");
    ir.setUint8(field === "disposition" ? 39 : field === "proof class" ? 52 : 38, 255);
    expect(() => decodeSystemJitModuleMap(bytes)).toThrow(TypeError);
    expect(() => decodeSystemJitModuleForInstall(bytes, prefix.byteLength)).toThrow(TypeError);
  });

  it.each([false, true])("matches full decoding with a fresh identity and nullable artifact name=%s", named => {
    const plain = generatedModule(16, false, 1, true);
    const prefix = named ? withProfileName(plain, "oxidevm_tb_0123456789abcdef_r0000000000000010") : plain;
    const prepared = decodeSystemJitModuleForInstall(aliasConcat(prefix, aliasSuffix({ bindingId: 3n })), prefix.byteLength);
    const proof = prepared.executablePrefixReusable;
    if (!proof) throw new Error("Canonical prefix was not certified");
    const suffix = aliasSuffix({ bindingId: 9n, addressSpaceId: 5n, generation: 27n });
    const alias = decodeSystemJitAliasSuffix(suffix, prepared.moduleMap);
    expect(alias).toEqual(decodeSystemJitModuleMap(aliasConcat(prefix, suffix)));
    expect(alias?.instructions).toBe(prepared.moduleMap.instructions);
    expect(alias?.operations).toBe(prepared.moduleMap.operations);
    expect(alias?.artifactProfileModuleId).toBe(named ? "0123456789abcdef" : null);
    expect(alias?.bindingIdentity).toEqual({ id: 9n, originBindingId: 3n });
    expect(alias?.runtimeIdentity?.codePages[0]?.generation).toBe(27n);
  });

  it("takes Tier-2 profile generation from each fresh suffix", () => {
    const prefix = generatedModule(16, false, 1, true, 0, 2);
    const prepared = decodeSystemJitModuleForInstall(aliasConcat(prefix, aliasSuffix({ profileGeneration: 7n })), prefix.byteLength);
    const proof = prepared.executablePrefixReusable;
    if (!proof) throw new Error("Tier-2 prefix was not certified");
    const suffix = aliasSuffix({ bindingId: 9n, profileGeneration: 11n });
    const alias = decodeSystemJitAliasSuffix(suffix, prepared.moduleMap);
    expect(alias).toEqual(decodeSystemJitModuleMap(aliasConcat(prefix, suffix)));
    expect(alias?.recordedProfileGeneration).toBe(11n);
  });

  it("preserves full rejection for duplicate, malformed and incompatible identity sections", () => {
    const prefix = generatedModule(16, false, 1, true);
    const prepared = decodeSystemJitModuleForInstall(aliasConcat(prefix, aliasSuffix()), prefix.byteLength);
    const proof = prepared.executablePrefixReusable;
    if (!proof) throw new Error("Canonical prefix was not certified");
    const malformed = aliasSuffix();
    const invalidRuntime = malformed.slice();
    // The runtime payload precedes the final binding section. Find it through a complete module.
    const invalidModule = aliasConcat(prefix, invalidRuntime);
    aliasPayload(invalidModule, "oxidevm.runtime-identity").setUint8(5, 255);
    const variants = [
      aliasConcat(aliasSuffix(), aliasSuffix()),
      aliasSuffix({ bindingId: 0n }), aliasSuffix({ bindingId: 2n, originBindingId: 3n }),
      aliasSuffix({ profileGeneration: 1n }), invalidModule.subarray(prefix.byteLength),
      malformed.subarray(0, malformed.byteLength - 1),
    ];
    for (const suffix of variants) {
      expect(() => decodeSystemJitModuleMap(aliasConcat(prefix, suffix))).toThrow(TypeError);
      expect(() => decodeSystemJitAliasSuffix(suffix, prepared.moduleMap)
        ?? decodeSystemJitModuleMap(aliasConcat(prefix, suffix))).toThrow(TypeError);
    }
  });

  it("falls back for static suffix metadata and preserves the full decoder change on the next alias", () => {
    const prefix = generatedModule(16, false, 1, true);
    const prepared = decodeSystemJitModuleForInstall(aliasConcat(prefix, aliasSuffix()), prefix.byteLength);
    const proof = prepared.executablePrefixReusable;
    if (!proof) throw new Error("Canonical prefix was not certified");
    const named = withProfileName(aliasConcat(prefix, aliasSuffix({ bindingId: 8n })), "oxidevm_tb_0123456789abcdef_r0000000000000010");
    const suffix = named.subarray(prefix.byteLength);
    expect(decodeSystemJitAliasSuffix(suffix, prepared.moduleMap)).toBeUndefined();
    const fromFallback = decodeSystemJitModuleMap(named);
    expect(fromFallback.artifactProfileModuleId).toBe("0123456789abcdef");
    expect(decodeSystemJitModuleMap(aliasConcat(prefix, aliasSuffix({ bindingId: 9n }))).artifactProfileModuleId).toBeNull();
    const training = generatedModule(16, false, 1, true, 0, 1, null, false, 0, true);
    const trainingBase = decodeSystemJitModuleMap(aliasConcat(training, aliasSuffix({ bindingId: 8n })));
    expect(trainingBase.aotTrainingSource).not.toBeNull();
    expect(decodeSystemJitModuleMap(aliasConcat(prefix, aliasSuffix({ bindingId: 9n }))).aotTrainingSource).toBeNull();
  });
});

function aliasConcat(prefix: Uint8Array, suffix: Uint8Array): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(prefix.byteLength + suffix.byteLength);
  bytes.set(prefix); bytes.set(suffix, prefix.byteLength);
  return bytes;
}

function aliasSuffix(options: { readonly bindingId?: bigint; readonly originBindingId?: bigint; readonly addressSpaceId?: bigint;
  readonly generation?: bigint; readonly pages?: number; readonly profileGeneration?: bigint } = {}): Uint8Array<ArrayBuffer> {
  const payload = new Uint8Array(40 + (options.pages ?? 1) * 32), view = new DataView(payload.buffer);
  view.setUint32(0, 4, true); payload.set([3, 3, 1, 1], 4); view.setUint16(8, 0x2000, true); payload[10] = 1;
  view.setUint32(12, options.pages ?? 1, true); view.setBigUint64(16, options.addressSpaceId ?? 2n, true);
  view.setUint32(32, 0xffff_ffff, true);
  for (let index = 0; index < (options.pages ?? 1); index++) {
    view.setBigUint64(40 + index * 32, 0x1000n + BigInt(index) * 0x1000n, true);
    view.setBigUint64(48 + index * 32, 0x9000n + BigInt(index) * 0x1000n, true);
    view.setBigUint64(56 + index * 32, options.generation ?? 17n, true);
  }
  const output: number[] = [], runtime: number[] = [];
  name(runtime, "oxidevm.runtime-identity"); runtime.push(...payload); section(output, 0, runtime);
  if (options.profileGeneration !== undefined) {
    const profile: number[] = []; name(profile, "oxidevm.tier2-profile"); littleU32(profile, 1); littleU64(profile, options.profileGeneration); section(output, 0, profile);
  }
  return withBindingIdentity(new Uint8Array(output), options.bindingId ?? 7n, options.originBindingId ?? 3n);
}

function aliasPayload(module: Uint8Array<ArrayBuffer>, sectionName: string): DataView {
  const payload = WebAssembly.Module.customSections(new WebAssembly.Module(module), sectionName)[0];
  if (payload === undefined) throw new Error(`Missing fixture section ${sectionName}`);
  const bytes = new Uint8Array(payload);
  const start = module.findIndex((_, index) => bytes.every((byte, offset) => module[index + offset] === byte));
  if (start < 0) throw new Error(`Missing fixture payload ${sectionName}`);
  return new DataView(module.buffer, module.byteOffset + start, bytes.byteLength);
}


it("certifies static loop-policy source spans through the same full validator", () => {
  const prefix = aliasLoopPrefix();
  const prepared = decodeSystemJitModuleForInstall(aliasConcat(prefix, aliasSuffix({ profileGeneration: 7n })), prefix.byteLength);
  const proof = prepared.executablePrefixReusable;
  expect(proof).toBe(true);
  if (!proof) throw new Error("Loop prefix was not certified");
  const suffix = aliasSuffix({ bindingId: 9n, profileGeneration: 11n });
  expect(decodeSystemJitAliasSuffix(suffix, prepared.moduleMap)).toEqual(decodeSystemJitModuleMap(aliasConcat(prefix, suffix)));
  const wrongTier = prefix.slice();
  aliasPayload(wrongTier, "oxidevm.ir-map").setUint8(32, 1);
  const invalid = aliasConcat(wrongTier, aliasSuffix());
  expect(() => decodeSystemJitModuleMap(invalid)).toThrow("source spans");
  expect(() => decodeSystemJitModuleForInstall(invalid, wrongTier.byteLength)).toThrow("source spans");
});

it("shows the full-decoder loop-policy change that requires eligibility revocation", () => {
  const prefix = generatedModule(16, false, 2, true, 0, 2, null, false, 0, false, 0, false, [0, 1, 8, 8, 13]);
  const prepared = decodeSystemJitModuleForInstall(aliasConcat(prefix, aliasSuffix({ profileGeneration: 7n })), prefix.byteLength);
  const proof = prepared.executablePrefixReusable;
  if (!proof) throw new Error("Plain Tier-2 prefix was not certified");
  const fromFallback = decodeSystemJitModuleMap(aliasConcat(aliasLoopPrefix(), aliasSuffix({ profileGeneration: 9n })));
  expect(fromFallback.loopPolicy?.decision).toBe("selected");
  expect(decodeSystemJitModuleMap(aliasConcat(prefix, aliasSuffix({ bindingId: 9n, profileGeneration: 11n }))).loopPolicy).toBeNull();
});

it("preserves unknown-section and single binding-duplicate rejection in the alias suffix", () => {
  const prefix = generatedModule(16, false, 1, true);
  const prepared = decodeSystemJitModuleForInstall(aliasConcat(prefix, aliasSuffix()), prefix.byteLength);
  const proof = prepared.executablePrefixReusable;
  if (!proof) throw new Error("Canonical prefix was not certified");
  const unknown = Array.from(aliasSuffix()), payload: number[] = [];
  name(payload, "oxidevm.unknown"); section(unknown, 0, payload);
  for (const suffix of [new Uint8Array(unknown), withBindingIdentity(aliasSuffix(), 9n, 3n)]) {
    expect(() => decodeSystemJitModuleMap(aliasConcat(prefix, suffix))).toThrow(TypeError);
    expect(() => decodeSystemJitAliasSuffix(suffix, prepared.moduleMap)
      ?? decodeSystemJitModuleMap(aliasConcat(prefix, suffix))).toThrow(TypeError);
  }
});

it("preserves duplicate Tier-2 profile-generation rejection in the alias suffix", () => {
  const prefix = generatedModule(16, false, 1, true, 0, 2);
  const prepared = decodeSystemJitModuleForInstall(aliasConcat(prefix, aliasSuffix({ profileGeneration: 7n })), prefix.byteLength);
  const proof = prepared.executablePrefixReusable;
  if (!proof) throw new Error("Tier-2 prefix was not certified");
  const suffix = Array.from(aliasSuffix({ profileGeneration: 9n })), payload: number[] = [];
  name(payload, "oxidevm.tier2-profile"); littleU32(payload, 1); littleU64(payload, 11n); section(suffix, 0, payload);
  const duplicate = new Uint8Array(suffix);
  expect(() => decodeSystemJitModuleMap(aliasConcat(prefix, duplicate))).toThrow(TypeError);
  expect(() => decodeSystemJitAliasSuffix(duplicate, prepared.moduleMap)
    ?? decodeSystemJitModuleMap(aliasConcat(prefix, duplicate))).toThrow(TypeError);
});

function aliasLoopPrefix(): Uint8Array<ArrayBuffer> {
  const prefix = Array.from(generatedModule(16, false, 2, true, 0, 2, null, false, 0, false, 0, false, [0, 1, 8, 8, 13]));
  const policy: number[] = [];
  name(policy, "oxidevm.loop-policy");
  policy.push(1, 0, 0, 0, 1, 10, 2, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 8, ...new Uint8Array(16));
  section(prefix, 0, policy);
  return new Uint8Array(prefix);
}


it("clears a previous Tier-2 generation when the fresh canonical suffix omits it", () => {
  const prefix = generatedModule(16, false, 1, true, 0, 2);
  const prepared = decodeSystemJitModuleForInstall(aliasConcat(prefix, aliasSuffix({ profileGeneration: 7n })), prefix.byteLength);
  expect(prepared.executablePrefixReusable).toBe(true);
  expect(prepared.moduleMap.recordedProfileGeneration).toBe(7n);
  const suffix = aliasSuffix({ bindingId: 9n });
  const alias = decodeSystemJitAliasSuffix(suffix, prepared.moduleMap);
  expect(alias).toStrictEqual(decodeSystemJitModuleMap(aliasConcat(prefix, suffix)));
  expect(alias?.recordedProfileGeneration).toBeNull();
});

it.each(["runtime", "binding"] as const)("selects full fallback when a fresh suffix omits %s identity", missing => {
  const prefix = generatedModule(16, false, 1, true);
  const prepared = decodeSystemJitModuleForInstall(aliasConcat(prefix, aliasSuffix()), prefix.byteLength);
  expect(prepared.executablePrefixReusable).toBe(true);
  const complete = aliasSuffix({ bindingId: 9n });
  const binding = withBindingIdentity(new Uint8Array(), 9n, 3n);
  const suffix = missing === "runtime" ? binding : complete.subarray(0, complete.byteLength - binding.byteLength);
  expect(decodeSystemJitAliasSuffix(suffix, prepared.moduleMap)).toBeUndefined();
  const decoded = decodeSystemJitModuleMap(aliasConcat(prefix, suffix));
  if (missing === "runtime") expect(decoded.runtimeIdentity).toBeNull();
  else expect(decoded.bindingIdentity).toBeUndefined();
});

it.each([false, true])("keeps a named artifact=%s in full fallback when either creation identity is absent", named => {
  const plain = generatedModule(16, false, 1, true);
  const prefix = named ? withProfileName(plain, "oxidevm_tb_0123456789abcdef_r0000000000000010") : plain;
  const complete = aliasSuffix();
  const binding = withBindingIdentity(new Uint8Array(), 7n, 3n);
  for (const suffix of [binding, complete.subarray(0, complete.byteLength - binding.byteLength)]) {
    const bytes = aliasConcat(prefix, suffix);
    const prepared = decodeSystemJitModuleForInstall(bytes, prefix.byteLength);
    expect(prepared.moduleMap).toStrictEqual(decodeSystemJitModuleMap(bytes));
    expect(prepared.executablePrefixReusable).toBe(false);
  }
});

it("projects a store-shaped base without leaking cache, artifact or training fields", () => {
  const prefix = generatedModule(16, false, 1, true);
  const prepared = decodeSystemJitModuleForInstall(aliasConcat(prefix, aliasSuffix()), prefix.byteLength);
  expect(prepared.executablePrefixReusable).toBe(true);
  const stored: SystemTraceJitModule = { ...prepared.moduleMap, profileModuleId: "0000000000000007",
    artifactIdentity: { cacheKey: 9n, moduleLength: prefix.byteLength }, cacheKey: 123n,
    aotTraining: { emissions: 42, emittedBytes: 1000, compilationMilliseconds: 17,
      instantiationMilliseconds: 19, installationMilliseconds: 23, outerEntries: 29, outerRetired: 31n } };
  const suffix = aliasSuffix({ bindingId: 9n, addressSpaceId: 5n, generation: 27n });
  const alias = decodeSystemJitAliasSuffix(suffix, stored);
  expect(alias).toStrictEqual(decodeSystemJitModuleMap(aliasConcat(prefix, suffix)));
  if (alias === undefined) throw new Error("Canonical alias unexpectedly required full fallback");
  for (const field of ["cacheKey", "aotTraining", "artifactIdentity"]) expect(Object.hasOwn(alias, field)).toBe(false);
  expect(stored.cacheKey).toBe(123n);
  expect(stored.aotTraining.emissions).toBe(42);
});

describe("compact oxidevm.meta install metadata", () => {
  function compactMetaModule(options: Readonly<{
    version?: number;
    instructionCount?: number;
    initialStateMask?: bigint;
    dirtyStateMask?: bigint;
    stateMaterializationBoundaries?: number;
    segmentGuards?: number;
    tier?: number;
    reserved?: readonly [number, number, number];
    emitted?: number;
    folded?: number;
    elided?: number;
    extraBytes?: readonly number[];
  }> = {}): Uint8Array<ArrayBuffer> {
    const out: number[] = [0, 97, 115, 109, 1, 0, 0, 0];
    // Minimal code section with one trace body.
    section(out, 10, [1, 2, 0, 0x0b]);
    const meta: number[] = [];
    name(meta, "oxidevm.meta");
    littleU32(meta, options.version ?? 1);
    littleU32(meta, options.instructionCount ?? 4);
    littleU64(meta, options.initialStateMask ?? 0x0000_0001_0000_0003n);
    littleU64(meta, options.dirtyStateMask ?? 0x0000_0001_0000_0001n);
    littleU32(meta, options.stateMaterializationBoundaries ?? 1);
    littleU32(meta, options.segmentGuards ?? 2);
    meta.push(options.tier ?? 1);
    const reserved = options.reserved ?? [0, 0, 0];
    meta.push(reserved[0], reserved[1], reserved[2]);
    littleU32(meta, options.emitted ?? 10);
    littleU32(meta, options.folded ?? 2);
    littleU32(meta, options.elided ?? 1);
    littleU64(meta, 0x1234_5678_9abc_def0n);
    if (options.extraBytes !== undefined) meta.push(...options.extraBytes);
    section(out, 0, meta);
    return new Uint8Array(out);
  }

  function unitRelocPayload(helperCount: number, unitCount: number, relocsPerFn?: readonly (readonly number[])[]): number[] {
    const payload: number[] = [];
    name(payload, "oxidevm.unit-reloc");
    littleU32(payload, 1);
    littleU32(payload, helperCount);
    littleU32(payload, unitCount);
    const lists = relocsPerFn ?? Array.from({ length: 1 + unitCount }, () => []);
    for (const list of lists) {
      littleU32(payload, list.length);
      for (const offset of list) littleU32(payload, offset);
    }
    return payload;
  }

  it("decodes compact oxidevm.meta without per-instruction or per-operation rows", () => {
    const prefix = compactMetaModule();
    const bytes = aliasConcat(prefix, aliasSuffix());
    const prepared = decodeSystemJitModuleForInstall(bytes, prefix.byteLength);
    expect(prepared.executablePrefixReusable).toBe(true);
    expect(prepared.moduleMap.tier).toBe("tier1");
    expect(prepared.moduleMap.instructions).toEqual([]);
    expect(prepared.moduleMap.operations).toEqual([]);
    expect(prepared.moduleMap.operationCounts).toEqual({ emitted: 10, folded: 2, elided: 1 });
    expect(prepared.moduleMap.plan).toEqual({
      initialStateMask: 0x0000_0001_0000_0003n,
      dirtyStateMask: 0x0000_0001_0000_0001n,
      stateMaterializationBoundaries: 1,
      segmentGuards: 2,
    });
    const alias = decodeSystemJitAliasSuffix(aliasSuffix({ bindingId: 9n }), prepared.moduleMap);
    expect(alias?.operationCounts).toEqual({ emitted: 10, folded: 2, elided: 1 });
  });

  it("validates oxidevm.unit-reloc with compact metadata and rejects malformed or misplaced ones", () => {
    const base = Array.from(compactMetaModule());
    section(base, 0, unitRelocPayload(3, 2, [[8], [12], []]));
    const valid = new Uint8Array(base);
    const prepared = decodeSystemJitModuleForInstall(aliasConcat(valid, aliasSuffix()), valid.byteLength);
    expect(prepared.executablePrefixReusable).toBe(true);
    expect(prepared.moduleMap.tier).toBe("tier1");

    // Duplicate oxidevm.unit-reloc rejected.
    const dup = Array.from(valid);
    section(dup, 0, unitRelocPayload(3, 2));
    expect(() => decodeSystemJitModuleMap(new Uint8Array(dup))).toThrow(TypeError);

    // oxidevm.unit-reloc mixed with detailed rip-map/ir-map rejected.
    const mixedDetailed = Array.from(generatedModule(16, false, 1, true));
    section(mixedDetailed, 0, unitRelocPayload(3, 2));
    expect(() => decodeSystemJitModuleMap(new Uint8Array(mixedDetailed))).toThrow(TypeError);

    // Invalid unitCount (< 2) rejected.
    const badCount = Array.from(compactMetaModule());
    section(badCount, 0, unitRelocPayload(3, 1));
    expect(() => decodeSystemJitModuleMap(new Uint8Array(badCount))).toThrow(TypeError);
  });

  it("rejects malformed, out-of-bounds, duplicate, or mixed oxidevm.meta payloads", () => {
    expect(() => decodeSystemJitModuleMap(compactMetaModule({ version: 2 }))).toThrow(TypeError);
    expect(() => decodeSystemJitModuleMap(compactMetaModule({ instructionCount: 0 }))).toThrow(TypeError);
    expect(() => decodeSystemJitModuleMap(compactMetaModule({ instructionCount: 10_000 }))).toThrow(TypeError);
    expect(() => decodeSystemJitModuleMap(compactMetaModule({ tier: 0 }))).toThrow(TypeError);
    expect(() => decodeSystemJitModuleMap(compactMetaModule({ tier: 3 }))).toThrow(TypeError);
    expect(() => decodeSystemJitModuleMap(compactMetaModule({ reserved: [0, 1, 0] }))).toThrow(TypeError);
    expect(() => decodeSystemJitModuleMap(compactMetaModule({ initialStateMask: 1n << 40n }))).toThrow(TypeError);
    expect(() => decodeSystemJitModuleMap(compactMetaModule({ emitted: 500, instructionCount: 1 }))).toThrow(TypeError);
    expect(() => decodeSystemJitModuleMap(compactMetaModule({ extraBytes: [0] }))).toThrow(TypeError);
    // Duplicate oxidevm.meta rejected.
    const once = compactMetaModule();
    const dupMeta: number[] = [];
    name(dupMeta, "oxidevm.meta");
    dupMeta.push(...new Uint8Array(56));
    const dupOut = Array.from(once);
    section(dupOut, 0, dupMeta);
    expect(() => decodeSystemJitModuleMap(new Uint8Array(dupOut))).toThrow(TypeError);
    // Mixing compact oxidevm.meta with oxidevm.rip-map rejected.
    const mixed = Array.from(generatedModule(16, false, 1, true));
    const metaPayload: number[] = [];
    name(metaPayload, "oxidevm.meta");
    littleU32(metaPayload, 1);
    littleU32(metaPayload, 1);
    littleU64(metaPayload, 0n);
    littleU64(metaPayload, 0n);
    littleU32(metaPayload, 0);
    littleU32(metaPayload, 1);
    metaPayload.push(1, 0, 0, 0);
    littleU32(metaPayload, 1);
    littleU32(metaPayload, 0);
    littleU32(metaPayload, 0);
    littleU64(metaPayload, 0n);
    section(mixed, 0, metaPayload);
    expect(() => decodeSystemJitModuleMap(new Uint8Array(mixed))).toThrow(TypeError);
  });
});
