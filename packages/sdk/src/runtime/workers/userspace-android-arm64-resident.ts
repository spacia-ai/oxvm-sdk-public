import { VMError } from "../errors.js";
import type { Arm64ResidentDispatchProfile } from "../userspace-protocol.js";
import { callUserspaceU32 } from "./userspace-exports.js";

const PREFIX = "oxidevm_userspace_arm64_probe_";
const RESIDENT_VERSION = 7;
const THREADED_TIER0_ABI_VERSION = 2;
const MAX_SLOTS = 524_288;
const INTERPRETED_RETIRED_OFFSET = 1_020;
const EMPTY_ARGS: readonly number[] = [];

export interface Arm64ResidentOpenOptions {
  readonly guestMemory64?: WebAssembly.Memory;
  readonly threadedTier0Module?: WebAssembly.Module;
}

export interface ResidentDispatch {
  readonly status: number;
  readonly interpreted: bigint;
  readonly tier1: bigint;
  readonly tier2: bigint;
  readonly dispatches: number;
}

/** Owns the table slots for one ARM64 engine instance. The engine validates guest mappings. */
export class Arm64ResidentDispatcher {
  readonly #memory: WebAssembly.Memory;
  readonly #table: WebAssembly.Table;
  readonly #run: CallableFunction;
  readonly #threadedTier0Module: WebAssembly.Module | undefined;
  readonly #installSlot: CallableFunction;
  readonly #installAotSlot: CallableFunction | undefined;
  readonly #releasedBinding: CallableFunction;
  readonly #pairArgs: [number, number] = [0, 0];
  readonly #runArgs: [number, number, number, number, number] = [0, 0, 0, 0, 0];
  readonly #free: number[];
  readonly #bindings = new Map<number, number>();
  #viewBuffer: ArrayBufferLike | undefined;
  #view: DataView | undefined;
  #workerCalls = 0;
  #memberDispatches = 0;

  static open(
    instance: WebAssembly.Instance,
    memory: WebAssembly.Memory,
    options?: Arm64ResidentOpenOptions,
  ): Arm64ResidentDispatcher | undefined {
    if (instance.exports[PREFIX + "resident_version"] === undefined) return undefined;
    if (callUserspaceU32(instance, PREFIX + "resident_version") !== RESIDENT_VERSION) {
      throw new VMError("FEATURE_NOT_AVAILABLE", "This engine has an unsupported ARM64 resident dispatch version");
    }
    return new Arm64ResidentDispatcher(instance, memory, options);
  }

  private constructor(
    instance: WebAssembly.Instance,
    memory: WebAssembly.Memory,
    options?: Arm64ResidentOpenOptions,
  ) {
    this.#memory = memory;
    const pointer = callUserspaceU32(instance, PREFIX + "resident_ptr");
    const bytes = callUserspaceU32(instance, PREFIX + "resident_len");
    const slots = callUserspaceU32(instance, PREFIX + "resident_slots");
    const buffer = memory.buffer;
    if (slots === 0 || slots > MAX_SLOTS || pointer === 0 || bytes === 0 || pointer + bytes > buffer.byteLength) {
      throw new VMError("PROTOCOL_ERROR", "ARM64 resident dispatch has an invalid layout");
    }
    this.#table = new WebAssembly.Table({ initial: slots, maximum: slots, element: "anyfunc" });
    this.#free = Array.from({ length: slots }, (_, index) => slots - 1 - index);
    const selectedSlot = instance.exports[PREFIX + "selected_slot"];
    const finish = instance.exports[PREFIX + "finish_resident"];
    const finishFast = instance.exports[PREFIX + "finish_fast"];
    const installSlot = instance.exports[PREFIX + "install_slot"];
    const releasedBinding = instance.exports[PREFIX + "released_binding"];
    if (typeof selectedSlot !== "function" || typeof finish !== "function" || typeof finishFast !== "function"
      || typeof installSlot !== "function" || typeof releasedBinding !== "function") {
      throw new VMError("PROTOCOL_ERROR", "ARM64 resident dispatch imports are missing");
    }
    this.#installSlot = installSlot;
    const installAotSlot = instance.exports[PREFIX + "aot_install_slot"];
    this.#installAotSlot = typeof installAotSlot === "function" ? installAotSlot : undefined;
    this.#releasedBinding = releasedBinding;
    const threaded = openArm64ThreadedTier0(instance, memory, options);
    this.#threadedTier0Module = threaded?.module;
    const threadedTier0Import = threaded?.run ?? ((_opPtr: number, budget: number) => ((budget << 2) | 2));
    const module = new WebAssembly.Module(new Uint8Array(buffer, pointer, bytes).slice());
    const dispatcher = new WebAssembly.Instance(module, { env: {
      memory,
      table: this.#table,
      selected_slot: selectedSlot,
      finish_resident: finish,
      finish_fast: finishFast,
      threaded_tier0: threadedTier0Import,
    } });
    const run = dispatcher.exports["run"];
    if (typeof run !== "function") throw new VMError("PROTOCOL_ERROR", "ARM64 resident dispatcher has no entry");
    this.#run = run;
  }

  get threadedTier0Module(): WebAssembly.Module | undefined {
    return this.#threadedTier0Module;
  }

  get table(): WebAssembly.Table {
    return this.#table;
  }

  install(id: number, code: WebAssembly.Exports): number | undefined {
    const run = code["run"];
    if (typeof run !== "function" || this.#bindings.has(id)) {
      throw new VMError("PROTOCOL_ERROR", "ARM64 resident binding cannot be installed", { id });
    }
    const slot = this.#free.pop();
    if (slot === undefined) throw new VMError("PROTOCOL_ERROR", "ARM64 resident table is full", { id });
    let published = false;
    try {
      this.#table.set(slot, run);
      this.#pairArgs[0] = id;
      this.#pairArgs[1] = slot;
      if (decodeU32Result(Reflect.apply(this.#installSlot, undefined, this.#pairArgs), PREFIX + "install_slot") !== 0) {
        return;
      }
      this.#bindings.set(id, slot);
      published = true;
      const released = decodeU32Result(
        Reflect.apply(this.#releasedBinding, undefined, EMPTY_ARGS),
        PREFIX + "released_binding",
      );
      if (released !== 0) this.#release(released);
      return released;
    } finally {
      if (!published) this.#recycle(slot);
    }
  }

  installAot(id: number, run: CallableFunction): number | undefined {
    const installAotSlot = this.#installAotSlot;
    if (installAotSlot === undefined || this.#bindings.has(id)) {
      throw new VMError("PROTOCOL_ERROR", "ARM64 resident AOT binding cannot be installed", { id });
    }
    const slot = this.#free.pop();
    if (slot === undefined) throw new VMError("PROTOCOL_ERROR", "ARM64 resident table is full", { id });
    let published = false;
    try {
      this.#table.set(slot, run);
      this.#pairArgs[0] = id;
      this.#pairArgs[1] = slot;
      if (decodeU32Result(Reflect.apply(installAotSlot, undefined, this.#pairArgs), PREFIX + "aot_install_slot") !== 0) {
        return;
      }
      this.#bindings.set(id, slot);
      published = true;
      const released = decodeU32Result(
        Reflect.apply(this.#releasedBinding, undefined, EMPTY_ARGS),
        PREFIX + "released_binding",
      );
      if (released !== 0) this.#release(released);
      return released;
    } finally {
      if (!published) this.#recycle(slot);
    }
  }

  /** Drains any additional retired bindings (e.g. private RWX modules of exited processes). */
  drainReleased(onRelease: (id: number) => void): void {
    for (;;) {
      const released = decodeU32Result(
        Reflect.apply(this.#releasedBinding, undefined, EMPTY_ARGS),
        PREFIX + "released_binding",
      );
      if (released === 0) return;
      if (this.#bindings.has(released)) this.#release(released);
      onRelease(released);
    }
  }

  clear(): void {
    for (const slot of this.#bindings.values()) this.#recycle(slot);
    this.#bindings.clear();
  }

  profile(): Arm64ResidentDispatchProfile {
    return { workerCalls: this.#workerCalls, memberDispatches: this.#memberDispatches };
  }

  run(context: number, budget: number, ceiling: 1 | 2, id: number, maxDispatches: number): ResidentDispatch {
    const args = this.#runArgs;
    args[0] = context;
    args[1] = budget;
    args[2] = ceiling;
    args[3] = id;
    args[4] = maxDispatches;
    const raw: unknown = Reflect.apply(this.#run, undefined, args);
    if (!Array.isArray(raw) || raw.length !== 4) {
      throw new VMError("PROTOCOL_ERROR", "ARM64 resident dispatcher returned an invalid result");
    }
    const values: readonly unknown[] = raw;
    const [status, tier1, tier2, dispatches] = values;
    const buffer = this.#memory.buffer;
    if (this.#viewBuffer !== buffer || this.#view === undefined) {
      this.#viewBuffer = buffer;
      this.#view = new DataView(buffer);
    }
    const interpreted = this.#view.getUint32((context >>> 0) + INTERPRETED_RETIRED_OFFSET, true);
    if (!validCount(status, 14) || !validCount(tier1, budget) || !validCount(tier2, budget)
      || !validCount(interpreted, budget)
      || !validCount(dispatches, maxDispatches) || dispatches === 0
      || tier1 + tier2 + interpreted > budget
      || (ceiling === 1 && tier2 !== 0)) {
      throw new VMError("PROTOCOL_ERROR", "ARM64 resident dispatcher did not settle its translation", {
        id, status, tier1, tier2, interpreted, dispatches, budget, maxDispatches, ceiling,
      });
    }
    this.#workerCalls += 1;
    this.#memberDispatches += dispatches;
    return { status, interpreted: BigInt(interpreted), tier1: BigInt(tier1), tier2: BigInt(tier2), dispatches };
  }

  #release(id: number): void {
    const slot = this.#bindings.get(id);
    if (slot === undefined) throw new VMError("PROTOCOL_ERROR", "ARM64 engine released an unknown slot", { id });
    this.#bindings.delete(id);
    this.#recycle(slot);
  }

  #recycle(slot: number): void {
    this.#table.set(slot, null);
    this.#free.push(slot);
  }
}

function validCount(value: unknown, maximum: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= maximum;
}

function decodeU32Result(result: unknown, name: string): number {
  if (typeof result !== "number" || !Number.isInteger(result) || result < -0x8000_0000 || result > 0xffff_ffff) {
    throw new VMError("PROTOCOL_ERROR", `Userspace export ${name} returned an invalid value`);
  }
  return result >>> 0;
}

function openArm64ThreadedTier0(
  instance: WebAssembly.Instance,
  memory: WebAssembly.Memory,
  options?: Arm64ResidentOpenOptions,
): { readonly module: WebAssembly.Module; readonly run: CallableFunction } | undefined {
  if (typeof instance.exports[PREFIX + "threaded_tier0_version"] !== "function") {
    return undefined;
  }
  const version = callUserspaceU32(instance, PREFIX + "threaded_tier0_version");
  if (version !== THREADED_TIER0_ABI_VERSION) {
    throw new VMError("FEATURE_NOT_AVAILABLE", "Unsupported ARM64 Threaded Tier-0 ABI version", { version });
  }
  const mem64Flag = options?.guestMemory64 !== undefined ? 1 : 0;
  let module = options?.threadedTier0Module;
  if (module === undefined) {
    const ptr = callUserspaceU32(instance, PREFIX + "threaded_tier0_ptr", mem64Flag);
    const len = callUserspaceU32(instance, PREFIX + "threaded_tier0_len", mem64Flag);
    const buffer = memory.buffer;
    if (ptr === 0 || len === 0 || ptr + len > buffer.byteLength) {
      throw new VMError("PROTOCOL_ERROR", "ARM64 Threaded Tier-0 module bytes are invalid");
    }
    module = new WebAssembly.Module(new Uint8Array(buffer, ptr, len).slice());
  }
  const envImports: Record<string, WebAssembly.ImportValue> = {
    memory,
    ...(options?.guestMemory64 === undefined ? {} : { guest_memory: options.guestMemory64 }),
  };
  const threadedInstance = new WebAssembly.Instance(module, { env: envImports });
  const run = threadedInstance.exports["run"];
  if (typeof run !== "function") {
    throw new VMError("PROTOCOL_ERROR", "ARM64 Threaded Tier-0 module has no run export");
  }
  if (typeof instance.exports[PREFIX + "enable_threaded_tier0"] === "function") {
    const status = callUserspaceU32(instance, PREFIX + "enable_threaded_tier0", 1);
    if (status !== 0) {
      throw new VMError("PROTOCOL_ERROR", "Failed to enable ARM64 Threaded Tier-0", { status });
    }
  }
  return { module, run };
}
