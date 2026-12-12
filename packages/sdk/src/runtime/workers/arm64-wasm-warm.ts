import { MAX_LINKED_JIT_MEMBERS } from "../jit-cache.js";

interface Arm64WarmScratch {
  readonly memory: WebAssembly.Memory;
  readonly table: WebAssembly.Table;
}

let arm64Scratch: Arm64WarmScratch | undefined;
let arm64ScratchShared: Arm64WarmScratch | undefined;
let arm64PreferShared = typeof SharedArrayBuffer === "function";

function getArm64Scratch(shared: boolean): Arm64WarmScratch {
  const existing = shared ? arm64ScratchShared : arm64Scratch;
  if (existing !== undefined) return existing;
  const memory = shared
    ? new WebAssembly.Memory({ initial: 33, maximum: 65_536, shared: true })
    : new WebAssembly.Memory({ initial: 33, maximum: 33 });
  // Odd PC guarantees `guard_entry` exits immediately with `WrongEntry (2)` without running guest code.
  new DataView(memory.buffer).setBigUint64(256, 0xffff_ffff_ffff_ffffn, true);
  const created: Arm64WarmScratch = {
    memory,
    table: new WebAssembly.Table({ element: "anyfunc", initial: 0 }),
  };
  if (shared) arm64ScratchShared = created;
  else arm64Scratch = created;
  return created;
}

function warmupImport(): never {
  throw new Error("JIT warm-up reached an engine helper");
}

function warmArm64Entry(entry: unknown): void {
  if (typeof entry !== "function") throw new Error("Invalid ARM64 JIT warm-up entry");
  const exit: unknown = Reflect.apply(entry, undefined, [0, 0]);
  if (exit !== 2 && exit !== 1) throw new Error("ARM64 JIT warm-up did not return an entry guard exit");
}

/** Triggers V8 Liftoff compilation of every ARM64 mapped entry off the guest's execution thread. */
export function warmArm64ModuleEntries(
  module: WebAssembly.Module,
  moduleImports: readonly WebAssembly.ModuleImportDescriptor[],
): void {
  const fnImports = Object.fromEntries(
    moduleImports.filter(entry => entry.kind === "function").map(entry => [entry.name, warmupImport]),
  );
  let instance: WebAssembly.Instance;
  try {
    instance = new WebAssembly.Instance(module, { env: { ...fnImports, ...getArm64Scratch(arm64PreferShared) } });
  } catch (error) {
    if (!(error instanceof WebAssembly.LinkError) || !arm64PreferShared) throw error;
    arm64PreferShared = false;
    instance = new WebAssembly.Instance(module, { env: { ...fnImports, ...getArm64Scratch(false) } });
  }
  const members = instance.exports["member_table"];
  if (members === undefined) {
    warmArm64Entry(instance.exports["run"]);
    return;
  }
  if (!(members instanceof WebAssembly.Table) || members.length === 0 || members.length > MAX_LINKED_JIT_MEMBERS) {
    throw new Error("Invalid ARM64 JIT warm-up member table");
  }
  for (let index = 0; index < members.length; index += 1) warmArm64Entry(members.get(index));
}
