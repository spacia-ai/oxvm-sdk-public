import { VMError } from "../errors.js";
import type { Arm64ResidentDispatchProfile } from "../userspace-protocol.js";
import { callUserspaceU32 } from "./userspace-exports.js";

const PREFIX = "oxidevm_userspace_arm64_probe_";
const RESIDENT_VERSION = 6;
const MAX_SLOTS = 524_288;
const INTERPRETED_RETIRED_OFFSET = 1_020;
const EMPTY_ARGS: readonly number[] = [];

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
  readonly #installSlot: CallableFunction;
  readonly #releasedBinding: CallableFunction;
  readonly #pairArgs: [number, number] = [0, 0];
  readonly #runArgs: [number, number, number, number, number] = [0, 0, 0, 0, 0];
  readonly #free: number[];
  readonly #bindings = new Map<number, number>();
  #viewBuffer: ArrayBufferLike | undefined;
  #view: DataView | undefined;
  #workerCalls = 0;
  #memberDispatches = 0;

  static open(instance: WebAssembly.Instance, memory: WebAssembly.Memory): Arm64ResidentDispatcher | undefined {
    if (instance.exports[PREFIX + "resident_version"] === undefined) return undefined;
    if (callUserspaceU32(instance, PREFIX + "resident_version") !== RESIDENT_VERSION) {
      throw new VMError("FEATURE_NOT_AVAILABLE", "This engine has an unsupported ARM64 resident dispatch version");
    }
    return new Arm64ResidentDispatcher(instance, memory);
  }

  private constructor(instance: WebAssembly.Instance, memory: WebAssembly.Memory) {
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
    this.#releasedBinding = releasedBinding;
    const module = new WebAssembly.Module(new Uint8Array(buffer, pointer, bytes).slice());
    const dispatcher = new WebAssembly.Instance(module, { env: {
      memory, table: this.#table, selected_slot: selectedSlot, finish_resident: finish, finish_fast: finishFast,
    } });
    const run = dispatcher.exports["run"];
    if (typeof run !== "function") throw new VMError("PROTOCOL_ERROR", "ARM64 resident dispatcher has no entry");
    this.#run = run;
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
