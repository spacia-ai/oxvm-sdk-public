import { describe, expect, it } from "vitest";
import {
  MEM64_ARENA_MAX_PAGES,
  allocateGuestMemory64,
  buildMem64BridgeWasm,
  createMem64Bridge,
  createUnavailableMem64Imports,
  detectMemory64Support,
} from "./memory64-support.js";

describe("Phase 3B Multi-Memory shared memory64 detection and static Mem64Bridge", () => {
  it("fails closed cleanly when forceDisable is set or unavailable imports are used", () => {
    const disabled = detectMemory64Support({ shared: true, forceDisable: true });
    expect(disabled).toEqual({ supported: false, reason: "disabled-by-configuration" });
    expect(allocateGuestMemory64({ shared: true, forceDisable: true })).toBeUndefined();

    const stubs = createUnavailableMem64Imports();
    expect(stubs.mem64_size()).toBe(0);
    expect(stubs.mem64_grow(1n)).toBe(0xffff_ffff);
    expect(stubs.mem64_copy_to(0n, 0, 16)).toBe(1);
    expect(stubs.mem64_copy_from(0, 0n, 16)).toBe(1);
    expect(stubs.mem64_zero(0n, 16n)).toBe(1);
  });

  it("emits a compact ~218-byte Wasm bridge and copies/grows/zeros across memory 0 and 8 GiB shared memory 1", () => {
    const probe = detectMemory64Support({ shared: true });
    expect(probe).toEqual({ supported: true, maxPages: MEM64_ARENA_MAX_PAGES, shared: true });

    const wasmBytes = buildMem64BridgeWasm(true, MEM64_ARENA_MAX_PAGES);
    expect(wasmBytes.byteLength).toBeLessThan(256);
    expect(WebAssembly.validate(wasmBytes)).toBe(true);

    const mem0 = new WebAssembly.Memory({ initial: 2, maximum: 64, shared: true });
    const allocated = allocateGuestMemory64({ shared: true });
    expect(allocated).toBeDefined();
    if (allocated === undefined) return;

    const bridge = createMem64Bridge(mem0, allocated.memory, allocated.maxPages);
    expect(bridge.imports.mem64_size()).toBe(1);

    // Lazily grow past 2 GiB (Region B V8 4 GiB pointer-compressed heap cage offset).
    const prev = bridge.imports.mem64_grow(32_768n);
    expect(prev).toBe(1);
    expect(bridge.imports.mem64_size()).toBe(32_769);

    const view0 = new Uint8Array(mem0.buffer);
    view0.set([0xde, 0xad, 0xbe, 0xef, 0xca, 0xfe, 0xba, 0xbe], 4096);

    const cageOffset = 2n * 1024n * 1024n * 1024n + 4096n;
    expect(bridge.imports.mem64_copy_to(cageOffset, 4096, 8)).toBe(0);
    expect(bridge.imports.mem64_copy_from(8192, cageOffset, 8)).toBe(0);
    expect([...view0.slice(8192, 8200)]).toEqual([0xde, 0xad, 0xbe, 0xef, 0xca, 0xfe, 0xba, 0xbe]);

    expect(bridge.imports.mem64_zero(cageOffset, 8n)).toBe(0);
    expect(bridge.imports.mem64_copy_from(8192, cageOffset, 8)).toBe(0);
    expect([...view0.slice(8192, 8200)]).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
  });

  it("rejects mismatched unshared memory1 paired with shared memory0", () => {
    const mem0 = new WebAssembly.Memory({ initial: 1, maximum: 4, shared: true });
    const unsharedMem1 = allocateGuestMemory64({ shared: false });
    expect(unsharedMem1).toBeDefined();
    if (unsharedMem1 === undefined) return;
    expect(() => createMem64Bridge(mem0, unsharedMem1.memory)).toThrow(
      expect.objectContaining({ code: "PROTOCOL_ERROR" }),
    );
  });
});
