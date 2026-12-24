import { JIT_THREADED_OP_PTR_OFFSET } from "../../core-abi/jit.js";
import { VMError } from "../../errors.js";
import { assertStatus, callNumber, localBytes, type Core } from "./core.js";

const THREADED_TIER0_ABI_VERSION = 2;
const THREADED_EXIT_BUDGET = 1;
const THREADED_EXIT_BAIL = 2;
const MAX_THREADED_BLOCKS_PER_BURST = 64;

/**
 * Single owner of the static raw-Wasm `return_call_indirect` x86-64 Threaded Tier-0 interpreter
 * module for one core worker (Phase 3A).
 *
 * Compiles the static module once per VM (and accepts a precompiled `WebAssembly.Module` on
 * secondary vCPUs) so cold and transient anonymous RWX blocks execute without per-block Wasm
 * emission or V8 compilation until they cross the raised JIT admission threshold.
 */
export class JitThreadedX86 {
  readonly #module: WebAssembly.Module;
  readonly #run: CallableFunction;
  readonly #prepare: CallableFunction;
  readonly #commit: CallableFunction;
  readonly #contextPtr: CallableFunction;
  readonly #runArgs: [number, number, number] = [0, 0, 0];
  readonly #prepareArgs: [number] = [0];
  readonly #commitArgs: [number, number] = [0, 0];
  #viewBuffer: ArrayBufferLike | undefined;
  #view: DataView | undefined;

  static open(
    loaded: Core,
    precompiledModule?: WebAssembly.Module,
  ): JitThreadedX86 | undefined {
    const versionFn = loaded.exports["oxidevm_jit_threaded_tier0_version"];
    const ptrFn = loaded.exports["oxidevm_jit_threaded_tier0_ptr"];
    const lenFn = loaded.exports["oxidevm_jit_threaded_tier0_len"];
    const enableFn = loaded.exports["oxidevm_jit_enable_threaded_tier0"];
    const prepareFn = loaded.exports["oxidevm_jit_prepare_threaded_block"];
    const commitFn = loaded.exports["oxidevm_jit_commit_threaded_block"];
    const contextPtrFn = loaded.exports["oxidevm_jit_context_ptr"];
    if (
      typeof versionFn !== "function"
      || typeof ptrFn !== "function"
      || typeof lenFn !== "function"
      || typeof enableFn !== "function"
      || typeof prepareFn !== "function"
      || typeof commitFn !== "function"
      || typeof contextPtrFn !== "function"
    ) {
      return undefined;
    }
    const version = callNumber(loaded, "oxidevm_jit_threaded_tier0_version");
    if (version !== THREADED_TIER0_ABI_VERSION) {
      throw new VMError("FEATURE_NOT_AVAILABLE", "Unsupported x86-64 Threaded Tier-0 ABI version", {
        version,
      });
    }
    const mem64Flag = loaded.guestMemory64 !== undefined ? 1 : 0;
    let module = precompiledModule;
    if (module === undefined) {
      const ptr = callNumber(loaded, "oxidevm_jit_threaded_tier0_ptr", [mem64Flag]);
      const len = callNumber(loaded, "oxidevm_jit_threaded_tier0_len", [mem64Flag]);
      const buffer = loaded.memory.buffer;
      if (ptr === 0 || len === 0 || ptr + len > buffer.byteLength) {
        throw new VMError("PROTOCOL_ERROR", "x86-64 Threaded Tier-0 module bytes are invalid");
      }
      try {
        module = new WebAssembly.Module(localBytes(new Uint8Array(buffer, ptr, len)));
      } catch {
        // Low-code-memory browser: fail safely back to the Rust Tier-0 interpreter.
        return undefined;
      }
    }
    const envImports: Record<string, WebAssembly.ImportValue> = {
      memory: loaded.memory,
      ...(loaded.guestMemory64 === undefined ? {} : { guest_memory: loaded.guestMemory64 }),
    };
    let instance: WebAssembly.Instance;
    try {
      instance = new WebAssembly.Instance(module, { env: envImports });
    } catch {
      return undefined;
    }
    const run = instance.exports["run"];
    if (typeof run !== "function") {
      throw new VMError("PROTOCOL_ERROR", "x86-64 Threaded Tier-0 module has no run export");
    }
    assertStatus(callNumber(loaded, "oxidevm_jit_enable_threaded_tier0", [1]));
    return new JitThreadedX86(module, run, prepareFn, commitFn, contextPtrFn);
  }

  private constructor(
    module: WebAssembly.Module,
    run: CallableFunction,
    prepare: CallableFunction,
    commit: CallableFunction,
    contextPtr: CallableFunction,
  ) {
    this.#module = module;
    this.#run = run;
    this.#prepare = prepare;
    this.#commit = commit;
    this.#contextPtr = contextPtr;
  }

  get module(): WebAssembly.Module {
    return this.#module;
  }

  /**
   * Executes up to `MAX_THREADED_BLOCKS_PER_BURST` consecutive cold/transient x86-64 blocks
   * inside the static `return_call_indirect` module, returning total retired guest steps (`0`
   * when the current RIP should immediately enter normal JIT/AOT/interpreter dispatch).
   */
  tryRunBurst(loaded: Core, remaining: number): number {
    if (remaining <= 0) return 0;
    let totalSteps = 0;
    for (let block = 0; block < MAX_THREADED_BLOCKS_PER_BURST && totalSteps < remaining; block += 1) {
      const sliceBudget = remaining - totalSteps;
      this.#prepareArgs[0] = sliceBudget;
      const entryBudget = decodeU32(
        Reflect.apply(this.#prepare, undefined, this.#prepareArgs),
        "oxidevm_jit_prepare_threaded_block",
      );
      if (entryBudget === 0) break;
      const ctxPtr = decodeU32(
        Reflect.apply(this.#contextPtr, undefined, EMPTY_ARGS),
        "oxidevm_jit_context_ptr",
      );
      const buffer = loaded.memory.buffer;
      if (this.#viewBuffer !== buffer || this.#view === undefined) {
        this.#viewBuffer = buffer;
        this.#view = new DataView(buffer);
      }
      const opPtr = this.#view.getUint32(ctxPtr + JIT_THREADED_OP_PTR_OFFSET, true);
      if (opPtr === 0) {
        throw new VMError(
          "PROTOCOL_ERROR",
          "x86-64 Threaded Tier-0 prepare returned nonzero budget with null op pointer",
        );
      }
      this.#runArgs[0] = opPtr;
      this.#runArgs[1] = entryBudget;
      this.#runArgs[2] = ctxPtr;
      const packed = decodeU32(
        Reflect.apply(this.#run, undefined, this.#runArgs),
        "oxidevm_x86_threaded_tier0.run",
      );
      this.#commitArgs[0] = packed;
      this.#commitArgs[1] = entryBudget;
      assertStatus(
        decodeU32(
          Reflect.apply(this.#commit, undefined, this.#commitArgs),
          "oxidevm_jit_commit_threaded_block",
        ),
      );
      const remainingBudget = packed >>> 2;
      const exitKind = packed & 3;
      const steps = entryBudget - remainingBudget;
      if (steps <= 0) break;
      totalSteps += steps;
      if (exitKind === THREADED_EXIT_BUDGET || exitKind === THREADED_EXIT_BAIL) break;
    }
    return totalSteps;
  }
}

const EMPTY_ARGS: readonly number[] = [];

function decodeU32(result: unknown, name: string): number {
  if (
    typeof result !== "number"
    || !Number.isInteger(result)
    || result < -0x8000_0000
    || result > 0xffff_ffff
  ) {
    throw new VMError("PROTOCOL_ERROR", `${name} returned an invalid u32 result`);
  }
  return result >>> 0;
}
