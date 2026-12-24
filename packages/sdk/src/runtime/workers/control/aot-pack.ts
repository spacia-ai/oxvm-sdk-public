import { decodeJitModuleExit, JIT_CONTEXT_LENGTH } from "../../core-abi.js";
import { JIT_DISPATCH_TABLE_INITIAL_ENTRIES } from "../../jit-cache.js";
import type { AotCompilerRequest } from "./aot-compiler-protocol.js";

const SYSTEM_AOT_IMPORTS: ReadonlyMap<string, string> = new Map([
  ["memory", "memory"],
  ["dispatch_table", "table"],
  ["record_dispatch_table", "table"],
  ["memory_access", "function"],
  ["invalidate_page", "function"],
  ["timestamp_counter", "function"],
  ["side_exit", "function"],
  ["floating_point", "function"],
  ["image_base", "global"],
]);

const USERSPACE_AOT_IMPORTS: ReadonlyMap<string, string> = new Map([
  ["memory", "memory"],
  ["dispatch_table", "table"],
  ["record_dispatch_table", "table"],
  ["memory_access", "function"],
  ["side_exit", "function"],
  ["floating_point", "function"],
  ["raw_state_publication", "function"],
  ["raw_exit_path", "function"],
  ["cold_probe_read", "function"],
  ["cold_probe_write", "function"],
  ["timestamp_counter", "function"],
  ["image_base", "global"],
  ["stack_frame", "function"],
  ["enter_frame", "function"],
  ["stack_registers", "function"],
  ["segment_load", "function"],
  ["cpuid", "function"],
  ["msr", "function"],
  ["control_register", "function"],
  ["descriptor", "function"],
  ["tlb", "function"],
  ["far_control", "function"],
  ["random_word", "function"],
  ["io_instruction", "function"],
]);

const USERSPACE_ARM64_AOT_IMPORTS: ReadonlyMap<string, string> = new Map([
  ["memory", "memory"],
  ["table", "table"],
  ["aarch64_read", "function"],
  ["aarch64_write", "function"],
  ["aarch64_atomic_update", "function"],
  ["aarch64_exclusive", "function"],
  ["image_base", "global"],
  ["aarch64_fp", "function"],
  ["aarch64_plain_svc", "function"],
]);
const USERSPACE_ARM64_OPTIONAL_IMPORTS: ReadonlyMap<string, string> = new Map([
  ["aarch64_qarma", "function"],
]);

const ARM64_CONTEXT_VERSION = 31;
const ARM64_CONTEXT_BYTES = 2_114_704;

export function validateAotPackModule(
  module: WebAssembly.Module,
  request: Pick<AotCompilerRequest, "sourceSha256" | "memberCount"> & {
    readonly executionMode?: AotCompilerRequest["executionMode"];
    readonly isa?: AotCompilerRequest["isa"];
  },
): void {
  const isa = request.isa ?? "x86_64";
  if (isa === "aarch64") {
    if (request.executionMode !== "userspace") {
      throw new Error("ARM64 AOT packs are supported only in Userspace mode");
    }
    const imports = WebAssembly.Module.imports(module);
    const seen = new Set<string>();
    for (const entry of imports) {
      const expectedKind = USERSPACE_ARM64_AOT_IMPORTS.get(entry.name)
        ?? USERSPACE_ARM64_OPTIONAL_IMPORTS.get(entry.name);
      if (entry.module !== "env" || expectedKind !== entry.kind || seen.has(entry.name)) {
        throw new Error("ARM64 AOT pack imports are incompatible");
      }
      seen.add(entry.name);
    }
    if (!seen.has("memory")) {
      throw new Error("ARM64 AOT pack imports are incompatible");
    }

    const exports = WebAssembly.Module.exports(module);
    if (exports.length !== 1 || exports[0]?.name !== "member_table" || exports[0].kind !== "table") {
      throw new Error("ARM64 AOT pack exports are incompatible");
    }
    const abiSections = WebAssembly.Module.customSections(module, "oxidevm.aarch64.mapped");
    const abi = abiSections[0];
    if (abi === undefined || abiSections.length !== 1 || abi.byteLength !== 8) {
      throw new Error("ARM64 AOT pack ABI metadata is missing");
    }
    const abiView = new DataView(abi);
    if (abiView.getUint32(0, true) !== ARM64_CONTEXT_VERSION || abiView.getUint32(4, true) !== ARM64_CONTEXT_BYTES) {
      throw new Error("ARM64 AOT pack ABI metadata is incompatible");
    }
  } else {
    const expectedImports = request.executionMode === "userspace"
      ? USERSPACE_AOT_IMPORTS
      : SYSTEM_AOT_IMPORTS;
    const imports = WebAssembly.Module.imports(module);
    const seen = new Set<string>();
    for (const entry of imports) {
      if (
        entry.module !== "oxidevm"
        || expectedImports.get(entry.name) !== entry.kind
        || seen.has(entry.name)
      ) {
        throw new Error("AOT pack imports are incompatible");
      }
      seen.add(entry.name);
    }
    if (!seen.has("memory")) {
      throw new Error("AOT pack imports are incompatible");
    }

    // Packs are entered through the core's dispatcher module, so they export only member tables.
    const expectedExports = new Map([
      ["member_table", "table"],
      ["record_member_table", "table"],
    ]);
    const exports = WebAssembly.Module.exports(module);
    if (exports.length !== expectedExports.size || exports.some((entry) =>
      expectedExports.get(entry.name) !== entry.kind
    )) throw new Error("AOT pack exports are incompatible");
  }

  const sections = WebAssembly.Module.customSections(module, "oxidevm.aot-pack");
  if (sections.length !== request.memberCount) throw new Error("AOT pack member metadata count is invalid");
  let previousOffset = -1n;
  for (const raw of sections) {
    const bytes = new Uint8Array(raw);
    if (bytes.byteLength !== 48) throw new Error("AOT pack member metadata length is invalid");
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const sourceDigest = [...bytes.subarray(4, 36)]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
    const offset = view.getBigUint64(36, true);
    const instructions = view.getUint16(44, true);
    const version = view.getUint32(0, true);
    const capabilityRevision = view.getUint8(46);
    if (
      (version !== 1 && version !== 2)
      || sourceDigest !== request.sourceSha256
      || offset <= previousOffset
      || (isa === "aarch64" && (offset & 3n) !== 0n)
      || instructions === 0
      || instructions > 128
      || capabilityRevision > 1
      || version === 1 && capabilityRevision !== 0
      || view.getUint8(47) !== 0
    ) throw new Error("AOT pack member metadata is invalid");
    previousOffset = offset;
  }
}

const WASM_PAGE_BYTES = 65_536;
const SHARED_MEMORY_MAX_PAGES = 65_536;

/**
 * Reusable off-thread scratch environment that triggers V8 Liftoff compilation of every
 * `member_table` entry in a validated AOT pack before the `WebAssembly.Module` reaches the
 * guest execution worker.
 */
export class AotPackPrewarmer {
  #table: WebAssembly.Table | undefined;
  #imageBase: WebAssembly.Global | undefined;
  #sharedMemory: WebAssembly.Memory | undefined;
  #unsharedMemory: WebAssembly.Memory | undefined;

  /**
   * Instantiates `module` against a zeroed scratch context and invokes each `member_table` entry
   * with zero budget so V8 compiles its Liftoff machine code off the execution thread.
   *
   * Returns the number of member entries warmed, or `0` when warm-up cannot run; never throws,
   * because skipping warm-up changes no guest semantics.
   */
  prewarm(
    module: WebAssembly.Module,
    request: Pick<AotCompilerRequest, "memberCount" | "sharedMemory"> & {
      readonly isa?: AotCompilerRequest["isa"];
    },
  ): number {
    try {
      const memory = this.#resolveMemory(request.sharedMemory);
      if (memory === undefined) return 0;
      const table = this.#resolveTable();
      const imageBase = this.#resolveImageBase();
      const isArm64 = request.isa === "aarch64";
      let instance: WebAssembly.Instance;
      if (isArm64) {
        const imports: WebAssembly.ModuleImports = {
          memory,
          table,
          image_base: imageBase,
        };
        for (const entry of WebAssembly.Module.imports(module)) {
          if (entry.module === "env" && entry.kind === "function") {
            imports[entry.name] = warmupImport;
          }
        }
        instance = new WebAssembly.Instance(module, { env: imports });
      } else {
        const imports: WebAssembly.ModuleImports = {
          memory,
          dispatch_table: table,
          record_dispatch_table: table,
          image_base: imageBase,
        };
        for (const entry of WebAssembly.Module.imports(module)) {
          if (entry.module === "oxidevm" && entry.kind === "function") {
            imports[entry.name] = warmupImport;
          }
        }
        instance = new WebAssembly.Instance(module, { oxidevm: imports });
      }
      const members: unknown = instance.exports["member_table"];
      if (!(members instanceof WebAssembly.Table)) return 0;
      const limit = Math.min(request.memberCount, members.length);
      let warmed = 0;
      for (let index = 0; index < limit; index += 1) {
        const entry: unknown = members.get(index);
        if (typeof entry !== "function") continue;
        if (isArm64) {
          // Zeroed scratch context fails the mapped header/entry guard immediately with zero side effects.
          Reflect.apply(entry, undefined, [0, 0]);
        } else {
          // Zero budget with a zeroed scratch context exits at the entry guard before executing
          // any guest instruction or reaching any imported engine helper.
          decodeJitModuleExit(Reflect.apply(entry, undefined, [0, 0n, 0]));
        }
        warmed += 1;
      }
      return warmed;
    } catch {
      // Warm-up only shifts Liftoff compilation off the guest thread; a skip is always safe.
      return 0;
    }
  }

  #resolveMemory(shared: boolean): WebAssembly.Memory | undefined {
    const pages = Math.ceil(JIT_CONTEXT_LENGTH / WASM_PAGE_BYTES);
    if (shared) {
      if (typeof SharedArrayBuffer !== "function") return undefined;
      this.#sharedMemory ??= new WebAssembly.Memory({
        initial: pages,
        maximum: SHARED_MEMORY_MAX_PAGES,
        shared: true,
      });
      return this.#sharedMemory;
    }
    this.#unsharedMemory ??= new WebAssembly.Memory({
      initial: pages,
      maximum: pages,
    });
    return this.#unsharedMemory;
  }

  #resolveTable(): WebAssembly.Table {
    this.#table ??= new WebAssembly.Table({
      element: "anyfunc",
      initial: JIT_DISPATCH_TABLE_INITIAL_ENTRIES,
    });
    return this.#table;
  }

  #resolveImageBase(): WebAssembly.Global {
    this.#imageBase ??= new WebAssembly.Global({ value: "i64", mutable: false }, 0n);
    return this.#imageBase;
  }
}

function warmupImport(): never {
  throw new Error("AOT warm-up reached an engine helper");
}
