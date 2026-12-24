import { VMError } from "../errors.js";

/** `8 GiB` `memory64` guest arena page limit (`131_072 * 64 KiB`). */
export const MEM64_ARENA_MAX_PAGES = 131_072n;

/** Maximum `wasm32` `memory 0` page limit (`4 GiB = 65_536 * 64 KiB`) for shared-memory import subtyping. */
const MAX_WASM32_PAGES = 65_536;

export type Memory64Support =
  | { readonly supported: true; readonly maxPages: bigint; readonly shared: boolean }
  | { readonly supported: false; readonly reason: string };

export interface Memory64ProbeOptions {
  readonly shared: boolean;
  readonly forceDisable?: boolean;
  readonly maxPages?: bigint;
}

export interface Mem64BridgeImports {
  readonly mem64_copy_to: (dstMem1: bigint, srcMem0: number, len: number) => number;
  readonly mem64_copy_from: (dstMem0: number, srcMem1: bigint, len: number) => number;
  readonly mem64_zero: (dstMem1: bigint, len: bigint) => number;
  readonly mem64_grow: (deltaPages: bigint) => number;
  readonly mem64_size: () => number;
}

export interface Mem64Bridge {
  readonly memory: WebAssembly.Memory;
  readonly maxPages: bigint;
  readonly imports: Mem64BridgeImports;
}

interface Memory64Descriptor {
  readonly initial: bigint;
  readonly maximum: bigint;
  readonly address: "i64";
  readonly shared: boolean;
}

const bridgeModuleCache = new Map<string, WebAssembly.Module>();

/** Returns fail-closed host imports used whenever `memory64` is unavailable or disabled. */
export function createUnavailableMem64Imports(): Mem64BridgeImports {
  return {
    mem64_copy_to: () => 1,
    mem64_copy_from: () => 1,
    mem64_zero: () => 1,
    mem64_grow: () => 0xffff_ffff,
    mem64_size: () => 0,
  };
}

/**
 * Feature-detects WebAssembly Multi-Memory + `memory64` (shared when requested) without throwing.
 * Set `forceDisable: true` to force the ADR 0033 32-bit `ContiguousArena` fallback path.
 */
export function detectMemory64Support(options: Memory64ProbeOptions): Memory64Support {
  if (options.forceDisable === true) {
    return { supported: false, reason: "disabled-by-configuration" };
  }
  const maxPages = options.maxPages ?? MEM64_ARENA_MAX_PAGES;
  if (maxPages < 1n || maxPages > MEM64_ARENA_MAX_PAGES) {
    return { supported: false, reason: "invalid-max-pages" };
  }
  if (options.shared && typeof SharedArrayBuffer !== "function") {
    return { supported: false, reason: "shared-array-buffer-unavailable" };
  }
  const bridgeBytes = buildMem64BridgeWasm(options.shared, maxPages);
  if (!WebAssembly.validate(bridgeBytes)) {
    return { supported: false, reason: "multi-memory-memory64-unsupported" };
  }
  try {
    const trial = constructMemory64({
      initial: 1n,
      maximum: maxPages,
      address: "i64",
      shared: options.shared,
    });
    if (options.shared && !(trial.buffer instanceof SharedArrayBuffer)) {
      return { supported: false, reason: "shared-memory64-not-sab" };
    }
    if (trial.buffer.byteLength < 65_536) {
      return { supported: false, reason: "memory64-initial-size-invalid" };
    }
    return { supported: true, maxPages, shared: options.shared };
  } catch (error) {
    const message = error instanceof Error ? error.message : "memory64 allocation rejected";
    return { supported: false, reason: message };
  }
}

/**
 * Allocates the VM's lazy `8 GiB` `memory64` arena (`initial = 64 KiB`, `maximum = 8 GiB`),
 * returning `undefined` when the browser lacks Multi-Memory `memory64` or `forceDisable` is set.
 */
export function allocateGuestMemory64(
  options: Memory64ProbeOptions,
): { readonly memory: WebAssembly.Memory; readonly maxPages: bigint } | undefined {
  const probe = detectMemory64Support(options);
  if (!probe.supported) return undefined;
  try {
    const memory = constructMemory64({
      initial: 1n,
      maximum: probe.maxPages,
      address: "i64",
      shared: probe.shared,
    });
    return { memory, maxPages: probe.maxPages };
  } catch {
    return undefined;
  }
}

/**
 * Instantiates the ~218-byte static raw-Wasm `Mem64Bridge` connecting `mem0` (`wasm32`) and
 * `mem1` (`memory64`) via native `memory.copy 1 0` / `0 1`, `memory.fill 1`, `memory.grow 1`,
 * and `memory.size 1` with zero JS byte copying and zero `unsafe_code` in core Rust.
 */
export function createMem64Bridge(
  mem0: WebAssembly.Memory,
  mem1: WebAssembly.Memory,
  maxPages: bigint = MEM64_ARENA_MAX_PAGES,
): Mem64Bridge {
  const shared = mem0.buffer instanceof SharedArrayBuffer;
  if (shared && !(mem1.buffer instanceof SharedArrayBuffer)) {
    throw new VMError("PROTOCOL_ERROR", "memory64 arena must be shared when engine memory is shared");
  }
  const cacheKey = `${shared ? "shared" : "unshared"}:${maxPages.toString()}`;
  let compiled = bridgeModuleCache.get(cacheKey);
  if (compiled === undefined) {
    const bytes = buildMem64BridgeWasm(shared, maxPages);
    compiled = new WebAssembly.Module(bytes);
    bridgeModuleCache.set(cacheKey, compiled);
  }
  const instance = new WebAssembly.Instance(compiled, {
    env: { mem0, mem1 },
  });
  return {
    memory: mem1,
    maxPages,
    imports: {
      mem64_copy_to: expectCopyTo(instance.exports["mem64_copy_to"]),
      mem64_copy_from: expectCopyFrom(instance.exports["mem64_copy_from"]),
      mem64_zero: expectZero(instance.exports["mem64_zero"]),
      mem64_grow: expectGrow(instance.exports["mem64_grow"]),
      mem64_size: expectSize(instance.exports["mem64_size"]),
    },
  };
}

/**
 * Lazy `Mem64HostImports` wrapper for unshared Wasm modules that export their own `memory 0`
 * after `WebAssembly.instantiate` completes; instantiates `Mem64Bridge` on first use.
 */
export function createLazyMem64Imports(
  getMem0: () => WebAssembly.Memory | undefined,
  mem1: WebAssembly.Memory,
  maxPages: bigint = MEM64_ARENA_MAX_PAGES,
): Mem64BridgeImports {
  let cached: Mem64BridgeImports | undefined;
  const resolve = (): Mem64BridgeImports | undefined => {
    if (cached !== undefined) return cached;
    const mem0 = getMem0();
    if (mem0 === undefined) return undefined;
    cached = createMem64Bridge(mem0, mem1, maxPages).imports;
    return cached;
  };
  return {
    mem64_copy_to: (dst, src, len) => resolve()?.mem64_copy_to(dst, src, len) ?? 1,
    mem64_copy_from: (dst, src, len) => resolve()?.mem64_copy_from(dst, src, len) ?? 1,
    mem64_zero: (dst, len) => resolve()?.mem64_zero(dst, len) ?? 1,
    mem64_grow: delta => resolve()?.mem64_grow(delta) ?? 0xffff_ffff,
    mem64_size: () => resolve()?.mem64_size() ?? 0,
  };
}

/**
 * Emits the exact deterministic ~218-byte raw-Wasm `Mem64Bridge` module:
 * - Imports `env.mem0` (memory 0, `wasm32`) and `env.mem1` (memory 1, `memory64` `1..maxPages`)
 * - Exports `mem64_copy_to`, `mem64_copy_from`, `mem64_zero`, `mem64_grow`, `mem64_size`.
 */
export function buildMem64BridgeWasm(
  shared: boolean,
  maxPages: bigint = MEM64_ARENA_MAX_PAGES,
): Uint8Array<ArrayBuffer> {
  const types = [
    5,
    0x60, 3, 0x7e, 0x7f, 0x7f, 1, 0x7f, // 0: copy_to(dst_mem1: i64, src_mem0: i32, len: i32) -> i32
    0x60, 3, 0x7f, 0x7e, 0x7f, 1, 0x7f, // 1: copy_from(dst_mem0: i32, src_mem1: i64, len: i32) -> i32
    0x60, 2, 0x7e, 0x7e, 1, 0x7f,       // 2: zero(dst_mem1: i64, len: i64) -> i32
    0x60, 1, 0x7e, 1, 0x7f,             // 3: grow(delta_pages: i64) -> i32
    0x60, 0, 1, 0x7f,                   // 4: size() -> i32
  ];
  const mem0Limits = shared
    ? [0x03, ...encodeUleb(1n), ...encodeUleb(BigInt(MAX_WASM32_PAGES))]
    : [0x00, ...encodeUleb(1n)];
  const mem1Limits = [
    shared ? 0x07 : 0x05,
    ...encodeUleb(1n),
    ...encodeUleb(maxPages),
  ];
  const imports = [
    2,
    ...encodeName("env"), ...encodeName("mem0"), 0x02, ...mem0Limits,
    ...encodeName("env"), ...encodeName("mem1"), 0x02, ...mem1Limits,
  ];
  const funcs = [5, 0, 1, 2, 3, 4];
  const exportsSec = [
    5,
    ...encodeName("mem64_copy_to"), 0x00, 0,
    ...encodeName("mem64_copy_from"), 0x00, 1,
    ...encodeName("mem64_zero"), 0x00, 2,
    ...encodeName("mem64_grow"), 0x00, 3,
    ...encodeName("mem64_size"), 0x00, 4,
  ];
  const code = [
    5,
    ...encodeBody([0x20, 0, 0x20, 1, 0x20, 2, 0xfc, 0x0a, 1, 0, 0x41, 0]), // memory.copy 1 0
    ...encodeBody([0x20, 0, 0x20, 1, 0x20, 2, 0xfc, 0x0a, 0, 1, 0x41, 0]), // memory.copy 0 1
    ...encodeBody([0x20, 0, 0x41, 0, 0x20, 1, 0xfc, 0x0b, 1, 0x41, 0]),    // memory.fill 1
    ...encodeBody([0x20, 0, 0x40, 1, 0xa7]),                               // memory.grow 1; i32.wrap_i64
    ...encodeBody([0x3f, 1, 0xa7]),                                        // memory.size 1; i32.wrap_i64
  ];
  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...encodeSection(1, types),
    ...encodeSection(2, imports),
    ...encodeSection(3, funcs),
    ...encodeSection(7, exportsSec),
    ...encodeSection(10, code),
  ]);
}

function constructMemory64(descriptor: Memory64Descriptor): WebAssembly.Memory {
  const constructed: unknown = Reflect.construct(WebAssembly.Memory, [descriptor]);
  if (!(constructed instanceof WebAssembly.Memory)) {
    throw new VMError("FEATURE_NOT_AVAILABLE", "WebAssembly.Memory(i64) did not return a Memory instance");
  }
  return constructed;
}

function encodeUleb(value: bigint): number[] {
  const out: number[] = [];
  let remaining = value;
  do {
    let byte = Number(remaining & 0x7fn);
    remaining >>= 7n;
    if (remaining !== 0n) byte |= 0x80;
    out.push(byte);
  } while (remaining !== 0n);
  return out;
}

function encodeName(text: string): number[] {
  const bytes = new TextEncoder().encode(text);
  return [...encodeUleb(BigInt(bytes.byteLength)), ...bytes];
}

function encodeSection(id: number, body: readonly number[]): number[] {
  return [id, ...encodeUleb(BigInt(body.length)), ...body];
}

function encodeBody(ops: readonly number[]): number[] {
  const body = [0, ...ops, 0x0b];
  return [...encodeUleb(BigInt(body.length)), ...body];
}

function expectCopyTo(value: unknown): (dstMem1: bigint, srcMem0: number, len: number) => number {
  if (typeof value !== "function") throw new VMError("PROTOCOL_ERROR", "Mem64Bridge missing mem64_copy_to");
  return (dstMem1, srcMem0, len) => Number(Reflect.apply(value, undefined, [dstMem1, srcMem0, len]));
}

function expectCopyFrom(value: unknown): (dstMem0: number, srcMem1: bigint, len: number) => number {
  if (typeof value !== "function") throw new VMError("PROTOCOL_ERROR", "Mem64Bridge missing mem64_copy_from");
  return (dstMem0, srcMem1, len) => Number(Reflect.apply(value, undefined, [dstMem0, srcMem1, len]));
}

function expectZero(value: unknown): (dstMem1: bigint, len: bigint) => number {
  if (typeof value !== "function") throw new VMError("PROTOCOL_ERROR", "Mem64Bridge missing mem64_zero");
  return (dstMem1, len) => Number(Reflect.apply(value, undefined, [dstMem1, len]));
}

function expectGrow(value: unknown): (deltaPages: bigint) => number {
  if (typeof value !== "function") throw new VMError("PROTOCOL_ERROR", "Mem64Bridge missing mem64_grow");
  return (deltaPages) => Number(Reflect.apply(value, undefined, [deltaPages])) >>> 0;
}

function expectSize(value: unknown): () => number {
  if (typeof value !== "function") throw new VMError("PROTOCOL_ERROR", "Mem64Bridge missing mem64_size");
  return () => Number(Reflect.apply(value, undefined, [])) >>> 0;
}
