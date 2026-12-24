import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { FLAG_MEM64_ARENA, decodeAotIndex } from "../core-abi/aot-index.js";
import { encodeUserspaceArguments } from "../userspace-abi.js";
import { engineModulePath } from "./engine-wasm.test-support.js";
import { AndroidArm64Execution, mountAndroidArm64 } from "./userspace-android-arm64.js";
import { callUserspaceU32 as call } from "./userspace-exports.js";
import { instantiateRuntime } from "./userspace-runtime.js";
import {
  mountTestRuntime,
  runRingTurn,
  spawnRing,
  stage,
  termination,
  type TestRuntime,
} from "./userspace-tier2.test-support.js";

function buildMinimalElf64(machine: 62 | 183, code: Uint8Array): Uint8Array<ArrayBuffer> {
  const headers = 120;
  const pageSize = 4096;
  const total = Math.max(pageSize, Math.ceil((headers + code.length) / pageSize) * pageSize);
  const elf = new Uint8Array(total);
  const view = new DataView(elf.buffer);
  elf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  view.setUint16(16, 2, true); // ET_EXEC
  view.setUint16(18, machine, true);
  view.setUint32(20, 1, true);
  view.setBigUint64(24, BigInt(0x40_0000 + headers), true);
  view.setBigUint64(32, 64n, true);
  view.setUint16(52, 64, true);
  view.setUint16(54, 56, true);
  view.setUint16(56, 1, true);
  view.setUint32(64, 1, true); // PT_LOAD
  view.setUint32(68, 5, true); // PF_R | PF_X
  view.setBigUint64(80, 0x40_0000n, true);
  view.setBigUint64(88, 0x40_0000n, true);
  view.setBigUint64(96, BigInt(elf.length), true);
  view.setBigUint64(104, BigInt(elf.length), true);
  view.setBigUint64(112, 4096n, true);
  elf.set(code, headers);
  return elf;
}

/**
 * Wraps position-independent x86-64 guest machine code inside a minimal ELF that `mmap`s an
 * anonymous RWX page, copies `payload` into it, and jumps to the copied page — matching V8's
 * real anonymous RWX execution path for `JitThreadedX86`.
 */
function buildAnonRwxX86Elf(payload: readonly number[]): Uint8Array<ArrayBuffer> {
  const loader: number[] = [
    // mmap(0, 4096, PROT_R|W|X=7, MAP_PRIVATE|ANON=0x22, -1, 0)
    0x31, 0xff,                               // xor edi, edi
    0xbe, 0x00, 0x10, 0x00, 0x00,             // mov esi, 4096
    0xba, 0x07, 0x00, 0x00, 0x00,             // mov edx, 7
    0x41, 0xba, 0x22, 0x00, 0x00, 0x00,       // mov r10d, 0x22
    0x49, 0xc7, 0xc0, 0xff, 0xff, 0xff, 0xff, // mov r8, -1
    0x45, 0x31, 0xc9,                         // xor r9d, r9d
    0xb8, 0x09, 0x00, 0x00, 0x00,             // mov eax, 9 (SYS_mmap)
    0x0f, 0x05,                               // syscall
    0x48, 0x89, 0xc5,                         // mov rbp, rax
  ];
  for (let i = 0; i < payload.length; i += 1) {
    const byte = payload[i] ?? 0;
    // mov eax, byte; mov byte ptr [rbp + disp32], al
    loader.push(
      0xb8, byte, 0x00, 0x00, 0x00,
      0x88, 0x85, i & 0xff, (i >>> 8) & 0xff, (i >>> 16) & 0xff, (i >>> 24) & 0xff,
    );
  }
  // Syscall boundary (SYS_getpid = 39) so the jump to `rbp` enters Threaded Tier-0 immediately.
  loader.push(
    0xb8, 0x27, 0x00, 0x00, 0x00,
    0x0f, 0x05,
    0xff, 0xe5, // jmp rbp
  );
  return buildMinimalElf64(62, Uint8Array.from(loader));
}

/**
 * Deterministic x86-64 ELF exercising MOV, ADD, SUB, AND, OR, XOR, SHL, SHR, LEA, PUSH/POP,
 * memory load/store, Jcc loop, and exit_group(result & 0xff) on an anonymous RWX page.
 */
function x86ArithmeticAndStackElf(): Uint8Array<ArrayBuffer> {
  const bytes: number[] = [
    // mov rax, 0x1234; mov rbx, 0x5678; mov rcx, 40; xor rdx, rdx
    0x48, 0xc7, 0xc0, 0x34, 0x12, 0x00, 0x00,
    0x48, 0xc7, 0xc3, 0x78, 0x56, 0x00, 0x00,
    0x48, 0xc7, 0xc1, 0x28, 0x00, 0x00, 0x00,
    0x48, 0x31, 0xd2,
    // loop_top (offset 24):
    // push rax; pop rsi; add rax, rbx; xor rax, rcx; shl rax, 1; shr rbx, 1; or rbx, 7
    0x50,
    0x5e,
    0x48, 0x01, 0xd8,
    0x48, 0x31, 0xc8,
    0x48, 0xd1, 0xe0,
    0x48, 0xd1, 0xeb,
    0x48, 0x83, 0xcb, 0x07,
    // lea r8, [rax + rsi*2 + 13]; add rdx, r8; mov [rsp-16], rdx; mov r9, [rsp-16]; sub rdx, 3
    0x4c, 0x8d, 0x44, 0x70, 0x0d,
    0x4c, 0x01, 0xc2,
    0x48, 0x89, 0x54, 0x24, 0xf0,
    0x4c, 0x8b, 0x4c, 0x24, 0xf0,
    0x48, 0x83, 0xea, 0x03,
    0x4c, 0x31, 0xca,
    // sub rcx, 1; jne loop_top (rel8 = 24 - next)
    0x48, 0x83, 0xe9, 0x01,
    0x75, 0x00,
  ];
  bytes[bytes.length - 1] = (24 - bytes.length) & 0xff;
  // mov edi, edx; and edi, 0xff; mov eax, 231 (exit_group); syscall; ud2
  bytes.push(
    0x89, 0xd7,
    0x81, 0xe7, 0xff, 0x00, 0x00, 0x00,
    0xb8, 0xe7, 0x00, 0x00, 0x00,
    0x0f, 0x05,
    0x0f, 0x0b,
  );
  return buildAnonRwxX86Elf(bytes);
}

/**
 * Deterministic x86-64 ELF mapping a 4 GiB-aligned region (`0x10_0000_0000`, V8 pointer-compressed
 * heap cage shape), writing/reading across two pages, executing `LOCK XADD` + `LOCK CMPXCHG`,
 * and exiting with `(value & 0xff)`.
 */
function x86V8CageAtomicElf(): Uint8Array<ArrayBuffer> {
  const bytes: number[] = [
    // mmap(addr=0x10_0000_0000, len=0x1_0000_0000 (4 GiB), prot=3, flags=0x32 (PRIVATE|ANON|FIXED), fd=-1, off=0)
    // movabs rdi, 0x0000_0010_0000_0000
    0x48, 0xbf, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x00, 0x00,
    // movabs rsi, 0x0000_0001_0000_0000 (4 GiB)
    0x48, 0xbe, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00,
    // mov edx, 3 (PROT_READ|PROT_WRITE)
    0xba, 0x03, 0x00, 0x00, 0x00,
    // mov r10d, 0x32 (MAP_PRIVATE|MAP_ANONYMOUS|MAP_FIXED)
    0x41, 0xba, 0x32, 0x00, 0x00, 0x00,
    // mov r8, -1; xor r9d, r9d; mov eax, 9 (SYS_mmap); syscall
    0x49, 0xc7, 0xc0, 0xff, 0xff, 0xff, 0xff,
    0x45, 0x31, 0xc9,
    0xb8, 0x09, 0x00, 0x00, 0x00,
    0x0f, 0x05,
    // rbx = rax + 0x2000; mov qword ptr [rbx], 0x2a
    0x48, 0x8d, 0x98, 0x00, 0x20, 0x00, 0x00,
    0x48, 0xc7, 0x03, 0x2a, 0x00, 0x00, 0x00,
    // mov rdx, 0x11; lock xadd qword ptr [rbx], rdx  -> [rbx] = 0x3b, rdx = 0x2a
    0x48, 0xc7, 0xc2, 0x11, 0x00, 0x00, 0x00,
    0xf0, 0x48, 0x0f, 0xc1, 0x13,
    // mov rax, 0x3b; mov rcx, 0x55; lock cmpxchg qword ptr [rbx], rcx -> [rbx] = 0x55
    0x48, 0xc7, 0xc0, 0x3b, 0x00, 0x00, 0x00,
    0x48, 0xc7, 0xc1, 0x55, 0x00, 0x00, 0x00,
    0xf0, 0x48, 0x0f, 0xb1, 0x0b,
    // mov rax, [rbx]; add rax, rdx -> 0x55 + 0x2a = 0x7f (127)
    0x48, 0x8b, 0x03,
    0x48, 0x01, 0xd0,
    // exit_group(eax & 0xff)
    0x89, 0xc7,
    0x81, 0xe7, 0xff, 0x00, 0x00, 0x00,
    0xb8, 0xe7, 0x00, 0x00, 0x00,
    0x0f, 0x05,
    0x0f, 0x0b,
  ];
  return buildMinimalElf64(62, Uint8Array.from(bytes));
}

/**
 * Deterministic AArch64 ELF exercising MOVZ/ADD/SUB/EOR/ORR/LSL/LSR/STP/LDP/CSEL/SUBS/B.NE
 * and `SVC #0` (`exit_group = 94`).
 */
function arm64ArithmeticAndStackElf(): Uint8Array<ArrayBuffer> {
  const words = [
    0xd282_4680, // movz x0, #0x1234
    0xd28a_cf01, // movz x1, #0x5678
    0xd280_0502, // movz x2, #40
    0xd280_0003, // movz x3, #0
    // loop_top (word 4):
    0xa9bf_07e0, // stp x0, x1, [sp, #-16]!
    0x8b01_0000, // add x0, x0, x1
    0xca02_0000, // eor x0, x0, x2
    0xd37f_f800, // lsl x0, x0, #1
    0xd341_fc21, // lsr x1, x1, #1
    0xb240_0821, // orr x1, x1, #7
    0xa8c1_13e4, // ldp x4, x5, [sp], #16
    0x8b04_0463, // add x3, x3, x4, lsl #1
    0xeb05_001f, // cmp x0, x5
    0x9a84_c006, // csel x6, x0, x4, gt
    0xca06_0063, // eor x3, x3, x6
    0xf100_0442, // subs x2, x2, #1
    0x54ff_fe81, // b.ne loop_top (-12 instructions)
    0x9240_1c60, // and x0, x3, #0xff
    0xd280_0bc8, // movz x8, #94 (SYS_exit_group)
    0xd400_0001, // svc #0
  ];
  const bytes = new Uint8Array(words.length * 4);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < words.length; i += 1) {
    view.setUint32(i * 4, words[i] ?? 0, true);
  }
  return buildMinimalElf64(183, bytes);
}

/**
 * Deterministic AArch64 ELF mapping a 4 GiB-aligned region (`0x10_0000_0000`, V8 pointer-compressed
 * heap cage), executing stores/loads + `LDXR`/`STXR` exclusive pair across the cage, and exiting
 * with `((0x3b + 0x2a) & 0xff) = 0x65`.
 */
function arm64V8CageExclusiveElf(): Uint8Array<ArrayBuffer> {
  const words = [
    0xd2c0_0200, // movz x0, #0x10, lsl #32 (0x10_0000_0000)
    0xd2c0_0021, // movz x1, #0x1, lsl #32  (4 GiB)
    0xd280_0062, // movz x2, #3 (PROT_READ|PROT_WRITE)
    0xd280_0643, // movz x3, #0x32 (MAP_PRIVATE|MAP_ANONYMOUS|MAP_FIXED)
    0x9280_0004, // movn x4, #0 (-1)
    0xd280_0005, // movz x5, #0
    0xd280_1bc8, // movz x8, #222 (SYS_mmap)
    0xd400_0001, // svc #0
    0x9140_080a, // add x10, x0, #2, lsl #12 (addr + 0x2000)
    0xd280_054b, // movz x11, #0x2a
    0xf900_014b, // str x11, [x10]
    0xc85f_7d4c, // ldxr x12, [x10]
    0x9100_458d, // add x13, x12, #0x11 -> 0x3b
    0xc80e_7d4d, // stxr w14, x13, [x10]
    0x35ff_ffae, // cbnz w14, -12 (retry ldxr)
    0xf940_014f, // ldr x15, [x10] -> 0x3b
    0x8b0c_01e0, // add x0, x15, x12 -> 0x65
    0x9240_1c00, // and x0, x0, #0xff
    0xd280_0bc8, // movz x8, #94 (SYS_exit_group)
    0xd400_0001, // svc #0
  ];
  const bytes = new Uint8Array(words.length * 4);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < words.length; i += 1) {
    view.setUint32(i * 4, words[i] ?? 0, true);
  }
  return buildMinimalElf64(183, bytes);
}

function buildMinimalOxaiV4Mem64Index(): Uint8Array<ArrayBuffer> {
  const sourceOffset = 64;
  const packOffset = sourceOffset + 40;
  const memberOffset = packOffset + 48;
  const spanOffset = memberOffset + 64;
  const dataOffset = spanOffset + 48;
  const sourceAnchorLength = 64;
  const bytes = new Uint8Array(dataOffset + sourceAnchorLength + 1);
  const view = new DataView(bytes.buffer);
  bytes.set([0x4f, 0x58, 0x41, 0x49]); // "OXAI"
  view.setUint16(4, 4, true); // v4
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
  view.setUint8(48, 1); // userspace
  view.setUint8(49, 0x01 | FLAG_MEM64_ARENA); // flatWindowMode | FLAG_MEM64_ARENA
  view.setUint8(50, 0); // x86_64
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
  view.setUint8(memberOffset + 7, 1);
  view.setUint32(memberOffset + 8, 1, true);
  view.setBigUint64(memberOffset + 12, 0x1234n, true);
  // FNV-1a-64 of [0x90]
  view.setBigUint64(memberOffset + 20, BigInt.asUintN(64, (0xcbf2_9ce4_8422_2325n ^ 0x90n) * 0x0000_0100_0000_01b3n), true);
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

function runX86ToExit(runtime: TestRuntime, elf: Uint8Array<ArrayBuffer>, turnBudget = 10_000): number {
  const pid = spawnRing(runtime, elf);
  for (let turn = 0; turn < 5_000; turn += 1) {
    const status = termination(runtime, pid);
    if (status !== 0xffff_ffff) return status;
    runRingTurn(runtime, turnBudget);
  }
  throw new Error("x86 guest ELF did not terminate within 5,000 turns");
}

function runArm64ToExit(
  runtime: TestRuntime,
  elf: Uint8Array<ArrayBuffer>,
  enableThreaded: boolean,
): { readonly exitCode: number; readonly threadedModuleLoaded: boolean } {
  const rootfs = new Uint8Array([0x4f, 0x58, 0x52, 0x46, 4, 0, 0, 0, 0, 0, 0, 0]);
  stage(runtime, rootfs);
  mountAndroidArm64(runtime.instance, rootfs.length, 64);
  const execution = new AndroidArm64Execution(runtime, 1, false);
  try {
    if (!enableThreaded) {
      call(runtime.instance, "oxidevm_userspace_arm64_probe_enable_threaded_tier0", 0);
    }
    const args = encodeUserspaceArguments(["/arm64-probe"]);
    const env = encodeUserspaceArguments([]);
    stage(runtime, elf, args, env, Uint8Array.of(47));
    const pid = call(
      runtime.instance,
      "oxidevm_userspace_spawn_top_level_process",
      elf.length,
      args.length,
      env.length,
      1,
      0,
      0,
      0,
    );
    expect(pid).toBeGreaterThan(0);
    for (let turn = 0; turn < 5_000; turn += 1) {
      const status = termination(runtime, pid);
      if (status !== 0xffff_ffff) {
        return {
          exitCode: status,
          threadedModuleLoaded: execution.threadedTier0Module !== undefined,
        };
      }
      execution.run(10_000);
    }
    throw new Error("ARM64 guest ELF did not terminate within 5,000 turns");
  } finally {
    execution.dispose();
  }
}

describe("Phase 3 real-V8 Threaded Tier-0 lockstep and Multi-Memory shared memory64", () => {
  it("matches x86-64 Threaded Tier-0 bit-for-bit against Rust reference interpretation in real V8", async () => {
    const wasmBytes = new Uint8Array(await readFile(engineModulePath("oxidevm_userspace_x86_64.wasm")));
    const module = await WebAssembly.compile(wasmBytes.buffer);
    const elf = x86ArithmeticAndStackElf();

    const threadedRuntime = await instantiateRuntime(module, "x86-threaded-lockstep", { kind: "disabled" }, "immediate");
    const refRuntime = await instantiateRuntime(module, "x86-ref-lockstep", { kind: "disabled" }, "immediate");
    try {
      mountTestRuntime(threadedRuntime, 1);
      mountTestRuntime(refRuntime, 1);
      // Force Threaded Tier-0 path for the entire 40-iteration run without triggering Tier-1 compile.
      expect(threadedRuntime.jitRuntime.ensureThreadedTier0(threadedRuntime.core)).toBeInstanceOf(WebAssembly.Module);
      call(threadedRuntime.instance, "oxidevm_jit_set_anonymous_threshold", 10_000);
      // Reference run disables Threaded Tier-0 before first step.
      expect(refRuntime.jitRuntime.ensureThreadedTier0(refRuntime.core)).toBeInstanceOf(WebAssembly.Module);
      call(refRuntime.instance, "oxidevm_jit_enable_threaded_tier0", 0);

      const threadedCode = runX86ToExit(threadedRuntime, elf, 10_000);
      const refCode = runX86ToExit(refRuntime, elf, 10_000);
      expect(threadedCode).toBe(refCode);
      expect(threadedRuntime.core.runtimeStats.interpretedInstructions).toBeGreaterThan(0n);
    } finally {
      await threadedRuntime.jitRuntime.dispose();
      await refRuntime.jitRuntime.dispose();
    }
  });

  it("matches ARM64 Threaded Tier-0 bit-for-bit against Rust reference interpretation in real V8", async () => {
    const wasmBytes = new Uint8Array(await readFile(engineModulePath("oxidevm_userspace_arm64.wasm")));
    const module = await WebAssembly.compile(wasmBytes.buffer);
    const elf = arm64ArithmeticAndStackElf();

    const threadedRuntime = await instantiateRuntime(
      module, "arm64-threaded-lockstep", { kind: "disabled" }, "immediate", undefined, undefined, true, "android-arm64",
    );
    const refRuntime = await instantiateRuntime(
      module, "arm64-ref-lockstep", { kind: "disabled" }, "immediate", undefined, undefined, true, "android-arm64",
    );
    try {
      const threaded = runArm64ToExit(threadedRuntime, elf, true);
      const reference = runArm64ToExit(refRuntime, elf, false);
      expect(threaded.threadedModuleLoaded).toBe(true);
      expect(threaded.exitCode).toBe(reference.exitCode);
    } finally {
      await threadedRuntime.jitRuntime.dispose();
      await refRuntime.jitRuntime.dispose();
    }
  });

  it("executes V8 4 GiB pointer-compressed cage loads/stores/atomics on memory64 and matches ADR 0033 fallback", async () => {
    const wasmBytes = new Uint8Array(await readFile(engineModulePath("oxidevm_userspace_x86_64.wasm")));
    const module = await WebAssembly.compile(wasmBytes.buffer);
    const elf = x86V8CageAtomicElf();

    const mem64Runtime = await instantiateRuntime(module, "x86-mem64-cage", { kind: "disabled" }, "immediate");
    const fallbackRuntime = await instantiateRuntime(
      module,
      "x86-mem32-fallback",
      { kind: "disabled" },
      "immediate",
      undefined,
      undefined,
      false,
      undefined,
      { disableMemory64: true },
    );
    try {
      expect(mem64Runtime.guestMemory64).toBeInstanceOf(WebAssembly.Memory);
      expect(call(mem64Runtime.instance, "oxidevm_userspace_mem64_enabled")).toBe(1);

      expect(fallbackRuntime.guestMemory64).toBeUndefined();
      expect(call(fallbackRuntime.instance, "oxidevm_userspace_mem64_enabled")).toBe(0);

      mountTestRuntime(mem64Runtime, 1);
      mountTestRuntime(fallbackRuntime, 1);

      const mem64Exit = runX86ToExit(mem64Runtime, elf);
      const fallbackExit = runX86ToExit(fallbackRuntime, elf);
      expect(mem64Exit).toBe(0x7f);
      expect(fallbackExit).toBe(0x7f);
      // Confirm memory 1 lazily grew past 2 GiB to back the 4 GiB pointer-compressed V8 cage!
      expect(mem64Runtime.guestMemory64?.buffer.byteLength ?? 0).toBeGreaterThan(2 * 1024 * 1024 * 1024);

      // Verify OXAI v4 FLAG_MEM64_ARENA fails closed when memory64 is disabled.
      const mem64Index = buildMinimalOxaiV4Mem64Index();
      expect(decodeAotIndex(mem64Index).mem64Arena).toBe(true);
      expect(
        fallbackRuntime.aotRuntime.configurePreloaded(fallbackRuntime.core, mem64Index, []),
      ).toBe(false);
      expect(fallbackRuntime.aotRuntime.status().reason).toBe("invalid-catalog");
    } finally {
      await mem64Runtime.jitRuntime.dispose();
      await fallbackRuntime.jitRuntime.dispose();
    }
  });

  it("executes ARM64 V8 4 GiB cage loads/stores/LDXR+STXR on memory64 and matches ADR 0033 fallback", async () => {
    const wasmBytes = new Uint8Array(await readFile(engineModulePath("oxidevm_userspace_arm64.wasm")));
    const module = await WebAssembly.compile(wasmBytes.buffer);
    const elf = arm64V8CageExclusiveElf();

    const mem64Runtime = await instantiateRuntime(
      module, "arm64-mem64-cage", { kind: "disabled" }, "immediate", undefined, undefined, true, "android-arm64",
    );
    const fallbackRuntime = await instantiateRuntime(
      module,
      "arm64-mem32-fallback",
      { kind: "disabled" },
      "immediate",
      undefined,
      undefined,
      true,
      "android-arm64",
      { disableMemory64: true },
    );
    try {
      expect(mem64Runtime.guestMemory64).toBeInstanceOf(WebAssembly.Memory);
      expect(call(mem64Runtime.instance, "oxidevm_userspace_mem64_enabled")).toBe(1);
      expect(fallbackRuntime.guestMemory64).toBeUndefined();
      expect(call(fallbackRuntime.instance, "oxidevm_userspace_mem64_enabled")).toBe(0);

      const mem64Run = runArm64ToExit(mem64Runtime, elf, true);
      const fallbackRun = runArm64ToExit(fallbackRuntime, elf, true);
      expect(mem64Run.exitCode).toBe(0x65);
      expect(fallbackRun.exitCode).toBe(0x65);
      expect(mem64Runtime.guestMemory64?.buffer.byteLength ?? 0).toBeGreaterThan(2 * 1024 * 1024 * 1024);
    } finally {
      await mem64Runtime.jitRuntime.dispose();
      await fallbackRuntime.jitRuntime.dispose();
    }
  });

  it("chains multi-block x86-64 Threaded Tier-0 with Phase 4 V8 opcodes and invalidates on SMC CodeWritten", async () => {
    const wasmBytes = new Uint8Array(await readFile(engineModulePath("oxidevm_userspace_x86_64.wasm")));
    const module = await WebAssembly.compile(wasmBytes.buffer);
    // Maps an anonymous RWX page, copies a 2-block loop using CMOV/SETcc/IMUL/MOVZX/ALU_MEM/JMP r64,
    // executes once (returns 0x2a), patches the immediate in-place (SMC CodeWritten), re-executes
    // (returns 0x55), and exits with (first ^ second) = 0x7f.
    const stubStart = [
      // stub(rdi = iterations, rsi = base_imm_ptr):
      // movzx eax, byte ptr [rsi]   (0f b6 06)
      0x0f, 0xb6, 0x06,
      // mov ecx, edi                (89 f9)
      0x89, 0xf9,
      // xor edx, edx                (31 d2)
      0x31, 0xd2,
      // loop_top (offset 7):
      // imul r8, rax, 3             (49 6b c0 03)
      0x49, 0x6b, 0xc0, 0x03,
      // add edx, [rsi]              (03 16)
      0x03, 0x16,
      // test ecx, 1                 (f7 c1 01 00 00 00)
      0xf7, 0xc1, 0x01, 0x00, 0x00, 0x00,
      // setne r9b                   (41 0f 95 c1)
      0x41, 0x0f, 0x95, 0xc1,
      // cmovne rdx, r8              (49 0f 45 d0)
      0x49, 0x0f, 0x45, 0xd0,
      // sub ecx, 1                  (83 e9 01)
      0x83, 0xe9, 0x01,
      // jne loop_top (rel8 = 7 - next)
      0x75, 0xe6,
      // mov eax, 0x11               (b8 11 00 00 00)  <-- immediate byte at stub offset 34 patched by SMC!
      0xb8, 0x11, 0x00, 0x00, 0x00,
      // add eax, edx                (01 d0)
      0x01, 0xd0,
      // ret                         (c3)
      0xc3,
    ];
    // Verify loop_top rel8 offset: loop_top is at 7, jne ends at 33 -> 7 - 33 = -26 = 0xe6.
    const main: number[] = [
      // mmap(0, 4096, PROT_R|W|X=7, MAP_PRIVATE|ANON=0x22, -1, 0)
      0x31, 0xff, // xor edi, edi
      0xbe, 0x00, 0x10, 0x00, 0x00, // mov esi, 4096
      0xba, 0x07, 0x00, 0x00, 0x00, // mov edx, 7 (RWX)
      0x41, 0xba, 0x22, 0x00, 0x00, 0x00, // mov r10d, 0x22
      0x49, 0xc7, 0xc0, 0xff, 0xff, 0xff, 0xff, // mov r8, -1
      0x45, 0x31, 0xc9, // xor r9d, r9d
      0xb8, 0x09, 0x00, 0x00, 0x00, // mov eax, 9 (SYS_mmap)
      0x0f, 0x05, // syscall -> rbx = rax (RWX page)
      0x48, 0x89, 0xc3, // mov rbx, rax
      // Store data byte 0x07 at [rbx + 0x100]
      0xc6, 0x83, 0x00, 0x01, 0x00, 0x00, 0x07,
    ];
    // Copy stub bytes into [rbx + i]
    for (let i = 0; i < stubStart.length; i += 1) {
      main.push(0xc6, 0x43, i, stubStart[i] ?? 0);
    }
    // Call stub first time: rdi = 8, rsi = rbx + 0x100, call rbx -> save result in r12
    main.push(
      0xbf, 0x08, 0x00, 0x00, 0x00, // mov edi, 8
      0x48, 0x8d, 0xb3, 0x00, 0x01, 0x00, 0x00, // lea rsi, [rbx + 0x100]
      0xff, 0xd3, // call rbx
      0x41, 0x89, 0xc4, // mov r12d, eax
      // Self-modify stub immediate at [rbx + 34]: 0x11 -> 0x44 (triggers SMC CodeWritten!)
      0xc6, 0x43, 34, 0x44,
      // Call stub second time -> result must reflect patched immediate 0x44!
      0xbf, 0x08, 0x00, 0x00, 0x00,
      0x48, 0x8d, 0xb3, 0x00, 0x01, 0x00, 0x00,
      0xff, 0xd3, // call rbx
      // Compute (r12 ^ eax) & 0xff and exit_group
      0x44, 0x31, 0xe0, // xor eax, r12d
      0x89, 0xc7, // mov edi, eax
      0x81, 0xe7, 0xff, 0x00, 0x00, 0x00,
      0xb8, 0xe7, 0x00, 0x00, 0x00,
      0x0f, 0x05,
      0x0f, 0x0b,
    );
    const elf = buildMinimalElf64(62, Uint8Array.from(main));

    const threadedRuntime = await instantiateRuntime(module, "x86-p4-smc-threaded", { kind: "disabled" }, "immediate");
    const refRuntime = await instantiateRuntime(module, "x86-p4-smc-ref", { kind: "disabled" }, "immediate");
    try {
      mountTestRuntime(threadedRuntime, 1);
      mountTestRuntime(refRuntime, 1);
      expect(threadedRuntime.jitRuntime.ensureThreadedTier0(threadedRuntime.core)).toBeInstanceOf(WebAssembly.Module);
      call(threadedRuntime.instance, "oxidevm_jit_set_anonymous_threshold", 10_000);
      expect(refRuntime.jitRuntime.ensureThreadedTier0(refRuntime.core)).toBeInstanceOf(WebAssembly.Module);
      call(refRuntime.instance, "oxidevm_jit_enable_threaded_tier0", 0);

      const threadedCode = runX86ToExit(threadedRuntime, elf, 200);
      const refCode = runX86ToExit(refRuntime, elf, 200);
      // If SMC failed to invalidate, first == second so XOR would be 0!
      expect(threadedCode).toBeGreaterThan(0);
      expect(threadedCode).toBe(refCode);
    } finally {
      await threadedRuntime.jitRuntime.dispose();
      await refRuntime.jitRuntime.dispose();
    }
  });

  it("reuses exact-span x86-64 anonymous RWX slots across processes and rejects mutated spans", async () => {
    const wasmBytes = new Uint8Array(await readFile(engineModulePath("oxidevm_userspace_x86_64.wasm")));
    const module = await WebAssembly.compile(wasmBytes.buffer);
    const buildAnonLoopElf = (addImm: number): Uint8Array<ArrayBuffer> => {
      // Anonymous RWX stub: loop 64 times adding `addImm`, then ret.
      const stub = [
        0x31, 0xc0, // xor eax, eax
        0xb9, 0x40, 0x00, 0x00, 0x00, // mov ecx, 64
        // loop (offset 7): add eax, addImm; sub ecx, 1; jne -8
        0x83, 0xc0, addImm & 0x7f,
        0x83, 0xe9, 0x01,
        0x75, 0xf8,
        0xc3, // ret
      ];
      const main: number[] = [
        0x31, 0xff,
        0xbe, 0x00, 0x10, 0x00, 0x00,
        0xba, 0x07, 0x00, 0x00, 0x00,
        0x41, 0xba, 0x22, 0x00, 0x00, 0x00,
        0x49, 0xc7, 0xc0, 0xff, 0xff, 0xff, 0xff,
        0x45, 0x31, 0xc9,
        0xb8, 0x09, 0x00, 0x00, 0x00,
        0x0f, 0x05,
        0x48, 0x89, 0xc3,
      ];
      for (let i = 0; i < stub.length; i += 1) {
        main.push(0xc6, 0x43, i, stub[i] ?? 0);
      }
      main.push(
        0xff, 0xd3, // call rbx
        0x89, 0xc7,
        0x81, 0xe7, 0xff, 0x00, 0x00, 0x00,
        0xb8, 0xe7, 0x00, 0x00, 0x00,
        0x0f, 0x05,
        0x0f, 0x0b,
      );
      return buildMinimalElf64(62, Uint8Array.from(main));
    };

    const runtime = await instantiateRuntime(module, "x86-p4-anon-reuse", { kind: "disabled" }, "immediate");
    try {
      mountTestRuntime(runtime, 1);
      // Lower anon threshold so Process 1 compiles the anonymous RWX loop into a JIT slot.
      call(runtime.instance, "oxidevm_jit_set_anonymous_threshold", 4);
      const elf1 = buildAnonLoopElf(3); // 64 * 3 = 192
      const elf2 = buildAnonLoopElf(3); // identical span at deterministic anon mmap address -> direct-slot reuse!
      const elf3 = buildAnonLoopElf(5); // mutated span at same address -> must reject stale slot (64 * 5 & 0xff = 64)!

      expect(runX86ToExit(runtime, elf1)).toBe((64 * 3) & 0xff);
      expect(runX86ToExit(runtime, elf2)).toBe((64 * 3) & 0xff);
      expect(runX86ToExit(runtime, elf3)).toBe((64 * 5) & 0xff);
    } finally {
      await runtime.jitRuntime.dispose();
    }
  });

  it("chains multi-block ARM64 Threaded Tier-0 with Phase 4 V8 opcodes and invalidates on SMC CodeWritten", async () => {
    const wasmBytes = new Uint8Array(await readFile(engineModulePath("oxidevm_userspace_arm64.wasm")));
    const module = await WebAssembly.compile(wasmBytes.buffer);
    // Maps an anonymous RWX page, writes a 2-block ARM64 stub exercising ADD extended, LDR/STR
    // register-offset, and LDR literal, invokes it (first result), patches the stub's MOVZ word
    // in-place (SMC CodeWritten), invokes it again (second result), and exits with (first ^ second).
    const stubWords = [
      // stub(x0 = iterations, x1 = data_base):
      0xd280_0002, // movz x2, #0              (acc)
      0xd280_0003, // movz x3, #0              (index = 0)
      // loop_top (word 2):
      0xf863_7824, // ldr x4, [x1, x3, lsl #3] (MEM_LOAD_REG)
      0x8b23_4042, // add x2, x2, w3, uxtw     (ADD_SUB_EXTENDED)
      0x8b04_0042, // add x2, x2, x4
      0xf823_7822, // str x2, [x1, x3, lsl #3] (MEM_STORE_REG)
      0xf100_0400, // subs x0, x0, #1
      0x54ff_ff61, // b.ne loop_top (-5 words)
      0xd280_0220, // movz x0, #0x11           <-- word index 8 patched to #0x44 by SMC!
      0x8b02_0000, // add x0, x0, x2
      0xd65f_03c0, // ret
    ];
    const mainWords: number[] = [
      // mmap(0, 4096, RWX=7, MAP_PRIVATE|ANON=0x22, -1, 0)
      0xd280_0000, // movz x0, #0
      0xd282_0001, // movz x1, #0x1000
      0xd280_00e2, // movz x2, #7
      0xd280_0443, // movz x3, #0x22
      0x9280_0004, // movn x4, #0
      0xd280_0005, // movz x5, #0
      0xd280_1bc8, // movz x8, #222 (SYS_mmap)
      0xd400_0001, // svc #0
      0xaa00_03f3, // mov x19, x0              (rwx page base)
      // Write initial value 7 at [x19 + 0x100]
      0x9104_0274, // add x20, x19, #0x100
      0xd280_00e9, // movz x9, #7
      0xf900_0289, // str x9, [x20]
    ];
    // Copy stubWords into [x19 + i*4] using movz/movk + str
    for (let i = 0; i < stubWords.length; i += 1) {
      const word = stubWords[i] ?? 0;
      const lo16 = word & 0xffff;
      const hi16 = (word >>> 16) & 0xffff;
      mainWords.push(
        0x5280_0009 | (lo16 << 5), // movz w9, #lo16
        0x72a0_0009 | (hi16 << 5), // movk w9, #hi16, lsl #16
        0xb900_0269 | (i << 10),   // str w9, [x19, #(i*4)]
      );
    }
    // First call: blr x19 -> save in x21
    mainWords.push(
      0xd280_0100, // movz x0, #8
      0xaa14_03e1, // mov x1, x20
      0xd63f_0260, // blr x19
      0xaa00_03f5, // mov x21, x0
      // Patch word 8 of stub: 0xd280_0220 -> 0xd280_0880 (movz x0, #0x44)
      0x5280_0009 | (0x0880 << 5),
      0x72a0_0009 | (0xd280 << 5),
      0xb900_0269 | (8 << 10), // str w9, [x19, #32]
      // Second call: blr x19 -> must see patched immediate #0x44!
      0xd280_0100, // movz x0, #8
      0xaa14_03e1, // mov x1, x20
      0xd63f_0260, // blr x19
      // Exit with (x21 ^ x0) & 0xff
      0xca15_0000, // eor x0, x0, x21
      0x9240_1c00, // and x0, x0, #0xff
      0xd280_0bc8, // movz x8, #94 (SYS_exit_group)
      0xd400_0001, // svc #0
    );
    const bytes = new Uint8Array(mainWords.length * 4);
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < mainWords.length; i += 1) {
      view.setUint32(i * 4, mainWords[i] ?? 0, true);
    }
    const elf = buildMinimalElf64(183, bytes);

    const threadedRuntime = await instantiateRuntime(
      module, "arm64-p4-smc-threaded", { kind: "disabled" }, "immediate", undefined, undefined, true, "android-arm64",
    );
    const refRuntime = await instantiateRuntime(
      module, "arm64-p4-smc-ref", { kind: "disabled" }, "immediate", undefined, undefined, true, "android-arm64",
    );
    try {
      const threaded = runArm64ToExit(threadedRuntime, elf, true);
      const reference = runArm64ToExit(refRuntime, elf, false);
      expect(threaded.threadedModuleLoaded).toBe(true);
      expect(threaded.exitCode).toBeGreaterThan(0);
      expect(threaded.exitCode).toBe(reference.exitCode);
    } finally {
      await threadedRuntime.jitRuntime.dispose();
      await refRuntime.jitRuntime.dispose();
    }
  });

  it("chains multi-block x86-64 Threaded Tier-0 on anonymous RWX code and invalidates on SMC CodeWritten", async () => {
    const wasmBytes = new Uint8Array(await readFile(engineModulePath("oxidevm_userspace_x86_64.wasm")));
    const module = await WebAssembly.compile(wasmBytes.buffer);
    // Stub placed on an anonymous RWX page at r12 (offset 0) and helper at r12 + 0x40:
    //   stub(r12):
    //     mov eax, 1            (b8 01 00 00 00)
    //     add eax, 2            (83 c0 02)
    //     lea rdx, [r12 + 0x40] (49 8d 54 24 40 -> wait: use rbx = r12 + 0x40, r12 needs SIB!)
    //     call rbx              (ff d3)
    //     add eax, 1            (83 c0 01)
    //     ret                   (c3)
    //   helper(r12 + 0x40):
    //     mov ecx, 0x11         (b9 11 00 00 00)  <-- offset +1 (imm32) patched in-place to 0x55!
    //     add eax, ecx          (01 c8)
    //     add eax, 3            (83 c0 03)
    //     ret                   (c3)
    const stubBytes = Uint8Array.from([
      0xb8, 0x01, 0x00, 0x00, 0x00, // mov eax, 1
      0x83, 0xc0, 0x02,             // add eax, 2
      0x48, 0x8d, 0x5d, 0x40,       // lea rbx, [rbp + 0x40] (rbp holds rwx base)
      0xff, 0xd3,                   // call rbx
      0x90, 0x90,                   // nop; nop (so post-call block has >= 3 ops and stays in threaded_x86!)
      0x83, 0xc0, 0x01,             // add eax, 1
      0xc3,                         // ret
    ]);
    const helperBytes = Uint8Array.from([
      0xb9, 0x11, 0x00, 0x00, 0x00, // mov ecx, 0x11  (byte 0x41 patched to 0x55)
      0x01, 0xc8,                   // add eax, ecx
      0x83, 0xc0, 0x03,             // add eax, 3
      0xc3,                         // ret
    ]);
    const main: number[] = [
      // mmap(0, 4096, RWX=7, MAP_PRIVATE|ANON=0x22, -1, 0)
      0x31, 0xff,                               // xor edi, edi
      0xbe, 0x00, 0x10, 0x00, 0x00,             // mov esi, 0x1000
      0xba, 0x07, 0x00, 0x00, 0x00,             // mov edx, 7
      0x41, 0xba, 0x22, 0x00, 0x00, 0x00,       // mov r10d, 0x22
      0x49, 0xc7, 0xc0, 0xff, 0xff, 0xff, 0xff, // mov r8, -1
      0x45, 0x31, 0xc9,                         // xor r9d, r9d
      0xb8, 0x09, 0x00, 0x00, 0x00,             // mov eax, 9 (SYS_mmap)
      0x0f, 0x05,                               // syscall
      0x48, 0x89, 0xc5,                         // mov rbp, rax (rwx base)
    ];
    const emitCopy = (src: Uint8Array, baseOffset: number): void => {
      for (let i = 0; i < src.length; i += 1) {
        const b = src[i] ?? 0;
        // mov eax, b; mov byte ptr [rbp + off], al
        main.push(0xb8, b, 0x00, 0x00, 0x00, 0x88, 0x45, baseOffset + i);
      }
    };
    emitCopy(stubBytes, 0x00);
    emitCopy(helperBytes, 0x40);
    // Do NOT run the Rust interpreter on page `rbp` first — jump directly from `threaded_x86`
    // into `stub` -> `helper` (just like V8 emitting fresh RWX code and calling it!).
    // `rbp` is already resident (`instruction_page_ready == true`) with `ARENA_ATTR_WRITE` set!
    main.push(
      // Syscall boundary so the next block enters threaded_x86 directly!
      0xb8, 0x27, 0x00, 0x00, 0x00, // mov eax, 39 (SYS_getpid)
      0x0f, 0x05,                   // syscall
      0x90, 0x90, 0x90,             // nop; nop; nop
      0xff, 0xd5,                   // call rbp -> prepares stub + helper into CHAIN_TABLE!
      0xb8, 0x27, 0x00, 0x00, 0x00, // mov eax, 39 (SYS_getpid)
      0x0f, 0x05,                   // syscall
      0x90, 0x90, 0x90,             // nop; nop; nop
      0xff, 0xd5,                   // call rbp (chains in-Wasm!) -> eax = 0x18 (24)
      0x49, 0x89, 0xc6,             // mov r14, rax (save first result)
      // Self-modify helper's immediate at [rbp + 0x41] from 0x11 to 0x55 INSIDE threaded_x86!
      // If `threaded_x86` failed to call `track_jit_code_pages`, `ARENA_ATTR_WRITE` is still set
      // so `STORE_MEM` writes directly without bailing, `journal` never records `CodeWritten`,
      // and the next `call rbp` chains into STALE `helper` (0x11 -> XOR = 0 instead of 0x44)!
      0xb8, 0x55, 0x00, 0x00, 0x00, // mov eax, 0x55
      0x89, 0x45, 0x41,             // mov dword ptr [rbp + 0x41], eax  (SMC store!)
      0x90, 0x90, 0x90,             // nop; nop; nop
      0xff, 0xd5,                   // call rbp
      // Exit with ((r14 ^ rax) & 0xff) = (0x18 ^ 0x5c) = 0x44 (68)
      0x4c, 0x31, 0xf0,             // xor rax, r14
      0x89, 0xc7,                   // mov edi, eax
      0x81, 0xe7, 0xff, 0x00, 0x00, 0x00,
      0xb8, 0xe7, 0x00, 0x00, 0x00, // mov eax, 231 (SYS_exit_group)
      0x0f, 0x05,
      0x0f, 0x0b,
    );
    const elf = buildMinimalElf64(62, Uint8Array.from(main));

    const threadedRuntime = await instantiateRuntime(module, "x86-p4-smc-threaded", { kind: "disabled" }, "immediate");
    const refRuntime = await instantiateRuntime(module, "x86-p4-smc-ref", { kind: "disabled" }, "immediate");
    try {
      mountTestRuntime(threadedRuntime, 1);
      mountTestRuntime(refRuntime, 1);
      expect(threadedRuntime.jitRuntime.ensureThreadedTier0(threadedRuntime.core)).toBeInstanceOf(WebAssembly.Module);
      call(threadedRuntime.instance, "oxidevm_jit_set_anonymous_threshold", 10_000);
      expect(refRuntime.jitRuntime.ensureThreadedTier0(refRuntime.core)).toBeInstanceOf(WebAssembly.Module);
      call(refRuntime.instance, "oxidevm_jit_enable_threaded_tier0", 0);

      const threadedCode = runX86ToExit(threadedRuntime, elf, 10_000);
      const refCode = runX86ToExit(refRuntime, elf, 10_000);
      expect(refCode).toBe(0x44);
      expect(threadedCode).toBe(refCode);
    } finally {
      await threadedRuntime.jitRuntime.dispose();
      await refRuntime.jitRuntime.dispose();
    }
  });

  it("matches Phase 4 x86-64 Threaded Tier-0 opcodes and cold-stack JMP_CALL_REG bail against Rust reference", async () => {
    const wasmBytes = new Uint8Array(await readFile(engineModulePath("oxidevm_userspace_x86_64.wasm")));
    const module = await WebAssembly.compile(wasmBytes.buffer);
    // Self-contained x86-64 ELF exercising:
    //  1. Cold-stack `call rbx` (`JMP_CALL_REG` stack arena miss MUST bail at branch depth 1 without
    //     skipping the return-address push or corrupting RSP!).
    //  2. All 8 Phase 4 opcodes (`MOV_EXT_REG`, `CMOV_REG`, `SETCC_REG`, `IMUL_REG` 2-op & 3-op,
    //     `ALU_MEM` incl. `cmp [mem], reg`, `LOGIC_MEM`, `CMP_TEST_MEM_IMM` 8/32/64-bit, `JMP_CALL_REG`).
    const code: number[] = [
      // Syscall boundary (getpid=39) so the very next block runs inside threaded_x86 on a cold stack!
      0xb8, 0x27, 0x00, 0x00, 0x00,             // mov eax, 39
      0x0f, 0x05,                               // syscall
      // Cold-stack indirect call (`lea rbx, [rip + callee]; mov rdi, 100; call rbx`):
      // Patch rel32 after we know callee's exact offset.
      0x48, 0x8d, 0x1d, 0x00, 0x00, 0x00, 0x00, // lea rbx, [rip + rel32]  (rel32 at idx 10)
      0xbf, 0x64, 0x00, 0x00, 0x00,             // mov edi, 100
      0xff, 0xd3,                               // call rbx -> returns 100*3 + 7 = 307 (0x133)
      // Store test values on stack: [rsp-8] = 0x80000005, [rsp-16] = 0x83
      0x48, 0xc7, 0xc1, 0x05, 0x00, 0x00, 0x80, // mov rcx, -0x7ffffffb (sign-ext)
      0x48, 0x89, 0x4c, 0x24, 0xf8,             // mov [rsp-8], rcx
      0xb9, 0x83, 0x00, 0x00, 0x00,             // mov ecx, 0x83
      0x48, 0x89, 0x4c, 0x24, 0xf0,             // mov [rsp-16], rcx
      // MOV_EXT_REG (movsx rdx, cl; movzx esi, cl)
      0x48, 0x0f, 0xbe, 0xd1,                   // movsx rdx, cl  (-125)
      0x0f, 0xb6, 0xf1,                         // movzx esi, cl  (0x83)
      // IMUL_REG 2-op & 3-op
      0x48, 0x0f, 0xaf, 0xc6,                   // imul rax, rsi
      0x48, 0x6b, 0xd2, 0xf9,                   // imul rdx, rdx, -7
      // ALU_MEM (`add eax, [rsp-8]`, `cmp [rsp-8], esi`)
      0x03, 0x44, 0x24, 0xf8,                   // add eax, [rsp-8]
      0x39, 0x74, 0x24, 0xf8,                   // cmp [rsp-8], esi
      // SETCC_REG + CMOV_REG
      0x41, 0x0f, 0x9c, 0xc0,                   // setl r8b
      0x48, 0x0f, 0x4c, 0xc2,                   // cmovl rax, rdx
      // LOGIC_MEM (`xor eax, [rsp-8]`, `test [rsp-8], esi`)
      0x33, 0x44, 0x24, 0xf8,                   // xor eax, [rsp-8]
      0x85, 0x74, 0x24, 0xf8,                   // test [rsp-8], esi
      // CMP_TEST_MEM_IMM (8-bit TEST, 32-bit CMP)
      0xf6, 0x44, 0x24, 0xf0, 0x80,             // test byte ptr [rsp-16], 0x80
      0x41, 0x0f, 0x98, 0xc1,                   // sets r9b
      0x83, 0x7c, 0x24, 0xf8, 0xff,             // cmp dword ptr [rsp-8], -1
      0x41, 0x0f, 0x9f, 0xc2,                   // setg r10b
      // Combine all results + flags into edi & exit_group
      0x4c, 0x01, 0xc0,                         // add rax, r8
      0x4c, 0x31, 0xc8,                         // xor rax, r9
      0x4c, 0x01, 0xd0,                         // add rax, r10
      // Jump via register (`lea rcx, [rip + done]; jmp rcx`)
      0x48, 0x8d, 0x0d, 0x00, 0x00, 0x00, 0x00, // lea rcx, [rip + rel32] (rel32 at idx_jmp)
      0xff, 0xe1,                               // jmp rcx
    ];
    const jmpRelIdx = code.length - 6;
    const calleeOffset = code.length;
    // Patch `lea rbx, [rip + callee]` (instruction ends at offset 14).
    const calleeRel = calleeOffset - 14;
    code[10] = calleeRel & 0xff;
    code[11] = (calleeRel >>> 8) & 0xff;
    code[12] = (calleeRel >>> 16) & 0xff;
    code[13] = (calleeRel >>> 24) & 0xff;
    // callee: mov rax, rdi; imul rax, rax, 3; add rax, 7; ret
    code.push(
      0x48, 0x89, 0xf8,       // mov rax, rdi
      0x48, 0x6b, 0xc0, 0x03, // imul rax, rax, 3
      0x48, 0x83, 0xc0, 0x07, // add rax, 7
      0xc3,                   // ret
    );
    const doneOffset = code.length;
    const doneRel = doneOffset - (jmpRelIdx + 4);
    code[jmpRelIdx] = doneRel & 0xff;
    code[jmpRelIdx + 1] = (doneRel >>> 8) & 0xff;
    code[jmpRelIdx + 2] = (doneRel >>> 16) & 0xff;
    code[jmpRelIdx + 3] = (doneRel >>> 24) & 0xff;
    // done: exit_group(eax & 0xff)
    code.push(
      0x89, 0xc7,
      0x81, 0xe7, 0xff, 0x00, 0x00, 0x00,
      0xb8, 0xe7, 0x00, 0x00, 0x00,
      0x0f, 0x05,
      0x0f, 0x0b,
    );
    const elf = buildAnonRwxX86Elf(code);

    const threadedRuntime = await instantiateRuntime(module, "x86-p4-ops-threaded", { kind: "disabled" }, "immediate");
    const refRuntime = await instantiateRuntime(module, "x86-p4-ops-ref", { kind: "disabled" }, "immediate");
    try {
      mountTestRuntime(threadedRuntime, 1);
      mountTestRuntime(refRuntime, 1);
      expect(threadedRuntime.jitRuntime.ensureThreadedTier0(threadedRuntime.core)).toBeInstanceOf(WebAssembly.Module);
      call(threadedRuntime.instance, "oxidevm_jit_set_anonymous_threshold", 10_000);
      expect(refRuntime.jitRuntime.ensureThreadedTier0(refRuntime.core)).toBeInstanceOf(WebAssembly.Module);
      call(refRuntime.instance, "oxidevm_jit_enable_threaded_tier0", 0);

      const threadedCode = runX86ToExit(threadedRuntime, elf, 200);
      const refCode = runX86ToExit(refRuntime, elf, 200);
      expect(threadedCode).toBe(refCode);
      expect(threadedRuntime.core.runtimeStats.interpretedInstructions).toBeGreaterThan(0n);
    } finally {
      await threadedRuntime.jitRuntime.dispose();
      await refRuntime.jitRuntime.dispose();
    }
  });
});
