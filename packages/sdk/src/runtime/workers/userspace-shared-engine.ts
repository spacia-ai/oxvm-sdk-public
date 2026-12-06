import { VMError } from "../errors.js";

/**
 * Set-up of the shared Userspace engine build: a module that imports one shared memory, so that
 * a second instance (the JIT translator's) can run on the guest's memory. The engine names the
 * limits of that memory in a custom section, and every instance after the first needs its own
 * stack and thread-local block before it runs engine code.
 */

/** The custom section holding the memory import's initial and maximum pages (two LE u32). */
const SHARED_MEMORY_SECTION = "oxidevm_shared_memory";
const INITIALIZER = "oxidevm_shared_initialize";
const PAGE_BYTES = 65_536;
/** Stack of every instance after the first; the first keeps the linker's stack. */
const INSTANCE_STACK_BYTES = 2 * 1024 * 1024;
const MAXIMUM_PAGES = 65_536;

/** Whether `module` is the shared build: it imports its memory as `env.memory`. */
export function importsSharedMemory(module: WebAssembly.Module): boolean {
  return WebAssembly.Module.imports(module).some(
    (entry) => entry.kind === "memory" && entry.module === "env" && entry.name === "memory",
  );
}

/** Creates the shared memory `module` asks for. Needs a cross-origin isolated context. */
export function createSharedEngineMemory(module: WebAssembly.Module): WebAssembly.Memory {
  const sections = WebAssembly.Module.customSections(module, SHARED_MEMORY_SECTION);
  const [section] = sections;
  if (sections.length !== 1 || section?.byteLength !== 8) {
    throw new VMError("CORE_LOAD_FAILED", "shared Userspace engine does not name its memory limits");
  }
  const limits = new DataView(section);
  const initial = limits.getUint32(0, true);
  const maximum = limits.getUint32(4, true);
  if (initial === 0 || initial > maximum || maximum > MAXIMUM_PAGES) {
    throw new VMError("CORE_LOAD_FAILED", "shared Userspace engine memory limits are invalid");
  }
  try {
    return new WebAssembly.Memory({ initial, maximum, shared: true });
  } catch (error) {
    throw new VMError("CORE_LOAD_FAILED", "shared Userspace engine memory could not be created", {
      cause: error instanceof Error ? error.message : "non-Error failure",
    });
  }
}

/** Runs the linker's initializer on the first instance of a memory. */
export function initializeFirstSharedInstance(instance: WebAssembly.Instance, memory: WebAssembly.Memory): void {
  if (instance.exports["memory"] !== memory) {
    throw new VMError("CORE_LOAD_FAILED", "shared Userspace engine did not keep its memory");
  }
  exportedFunction(instance, INITIALIZER)();
}

/**
 * Gives a further instance its own stack and thread-local block, grown at the end of `memory`,
 * and binds them. Memory is initialized already, so the initializer only rebinds the static
 * thread-local block, which the instance's own block then replaces.
 */
export function initializeFurtherSharedInstance(instance: WebAssembly.Instance, memory: WebAssembly.Memory): void {
  if (instance.exports["memory"] !== memory) {
    throw new VMError("CORE_LOAD_FAILED", "shared Userspace engine did not keep its memory");
  }
  const threadLocalBytes = exportedGlobal(instance, "__tls_size");
  const stack = instance.exports["__stack_pointer"];
  if (!(stack instanceof WebAssembly.Global)) {
    throw new VMError("CORE_LOAD_FAILED", "shared Userspace engine exports no stack pointer");
  }
  const pages = INSTANCE_STACK_BYTES / PAGE_BYTES + Math.ceil(threadLocalBytes / PAGE_BYTES);
  // Fresh pages are zero and page-aligned, which satisfies any thread-local alignment.
  const stackLow = memory.grow(pages) * PAGE_BYTES;
  const stackTop = stackLow + INSTANCE_STACK_BYTES;
  stack.value = stackTop;
  exportedFunction(instance, INITIALIZER)();
  exportedFunction(instance, "__wasm_init_tls")(stackTop);
}

function exportedFunction(instance: WebAssembly.Instance, name: string): (...values: number[]) => unknown {
  const value = instance.exports[name];
  if (typeof value !== "function") {
    throw new VMError("CORE_LOAD_FAILED", `shared Userspace engine export ${name} is missing`);
  }
  return (...values) => Reflect.apply(value, undefined, values) as unknown;
}

function exportedGlobal(instance: WebAssembly.Instance, name: string): number {
  const global = instance.exports[name];
  const value: unknown = global instanceof WebAssembly.Global ? global.value : undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new VMError("CORE_LOAD_FAILED", `shared Userspace engine global ${name} is invalid`);
  }
  return value;
}
