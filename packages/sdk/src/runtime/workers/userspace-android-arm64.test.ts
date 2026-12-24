import { expect, it, vi } from "vitest";
import { CORE_API_VERSION } from "../core-abi.js";
import { JIT_API_VERSION } from "../core-abi/jit.js";
import { MAX_ARM64_DISPATCHES_PER_ACTION } from "../userspace-protocol.js";
import { createCore } from "./control/core.js";
import * as compilerClient from "./control/jit-compiler-client.js";
import { decodeJitCompilerRequest } from "./control/jit-compiler-protocol.js";
import { jitEnginePolicy } from "./control/jit-engine-policy.js";
import { AndroidArm64Execution, assertAndroidCheckpointSupport, mountAndroidArm64 } from "./userspace-android-arm64.js";
import { Arm64ResidentDispatcher } from "./userspace-android-arm64-resident.js";
import { configureMountedRuntime, mountSettings } from "./userspace-settings.js";

function engineExports(arm64: WebAssembly.Exports): WebAssembly.Exports {
  return new Proxy(Object.fromEntries(Object.entries(arm64)
    .map(([key, value]) => [`oxidevm_userspace_arm64_probe_${key}`, value])), {
    get(target, key: string) {
      if (key === "oxidevm_api_version") return () => CORE_API_VERSION;
      if (key === "oxidevm_jit_api_version") return () => JIT_API_VERSION;
      if (key === "oxidevm_userspace_arm64_probe_resident_version"
        || key === "oxidevm_userspace_arm64_probe_threaded_tier0_version"
        || key === "oxidevm_userspace_arm64_probe_compilation_metric"
        || key === "oxidevm_userspace_arm64_probe_enable_read_page_cache"
        || key === "oxidevm_userspace_arm64_probe_enable_write_page_cache"
        || key === "oxidevm_userspace_arm64_probe_diagnostic_resident_limit") return target[key];
      return target[key] ?? (() => 0);
    },
  });
}

it("admits only the matching ARM64 translation context before mounting", () => {
  const mount = vi.fn(() => 0);
  const mountVersion = (version: number, profile = 4) => mountAndroidArm64({
    exports: {
      oxidevm_userspace_android_arm64_api_version: () => profile,
      oxidevm_userspace_arm64_probe_abi_version: () => version,
      oxidevm_userspace_mount_android_arm64: mount,
    },
  }, 64, 256);

  expect(() => mountVersion(30)).toThrow(expect.objectContaining({ code: "FEATURE_NOT_AVAILABLE" }));
  expect(() => mountVersion(32)).toThrow(expect.objectContaining({ code: "FEATURE_NOT_AVAILABLE" }));
  expect(() => mountVersion(31, 3)).toThrow(expect.objectContaining({ code: "FEATURE_NOT_AVAILABLE" }));
  expect(mount).not.toHaveBeenCalled();
  mountVersion(31);
  mountVersion(31, 5);
  expect(mount.mock.calls).toEqual([[64, 256, 37, 4096], [64, 256, 37, 4096]]);
  const engine = (version: number) => ({ exports: { oxidevm_userspace_android_arm64_api_version: () => version } });
  for (const version of [2, 3, 4, 6]) {
    expect(() => assertAndroidCheckpointSupport(engine(version))).toThrow(expect.objectContaining({ code: "FEATURE_NOT_AVAILABLE" }));
  }
  assertAndroidCheckpointSupport(engine(5));
});

it("maps ARM64 builtin native-yield status 6 to native-yield instead of blocked", () => {
  const memory = new WebAssembly.Memory({ initial: 1 });
  const exports = engineExports({
    execution_budget: () => 0,
    exit_status: () => 6,
    last_builtin_work: () => 131_072,
  });
  const core = createCore(exports, memory, "arm64-builtin-native-yield", 4 * 1024 * 1024);
  const execution = new AndroidArm64Execution({ instance: { exports }, core, memory }, 1, false);
  try {
    expect(execution.run(1_000)).toEqual({
      result: { kind: "native-yield", work: 131_072n, model: 1 },
      retired: 131_072,
    });
  } finally {
    execution.dispose();
  }
});

it("keeps Tier 1 as the default and refuses an unavailable Tier 2 on mount", () => {
  const configure = vi.fn(() => 0);
  const instance = { exports: {
    oxidevm_userspace_jit_configure: configure,
    oxidevm_userspace_jit_tier: () => 1,
    oxidevm_userspace_configure_initial_user: () => 0,
  } };
  const request = { wasmUrl: "/userspace.wasm", memoryMiB: 256, target: "android-arm64" } as const;
  configureMountedRuntime(instance, mountSettings(request), false);
  expect(configure).toHaveBeenCalledExactlyOnceWith(1);
  expect(() => configureMountedRuntime(instance, mountSettings({ ...request, jitTier: "tier2" }), false))
    .toThrow(expect.objectContaining({ code: "CORE_LOAD_FAILED" }));
  expect(configure.mock.calls).toEqual([[1], [2]]);
});

it("rejects an incompatible resident dispatcher before admitting entries", () => {
  const memory = new WebAssembly.Memory({ initial: 1 });
  for (const version of [1, 2, 3, 4, 5, 6, 8]) {
    const exports = engineExports({ resident_version: () => version });
    const core = createCore(exports, memory, `arm64-resident-version-${String(version)}`, 4 * 1024 * 1024);
    expect(() => new AndroidArm64Execution({ instance: { exports }, core, memory }, 1, false))
      .toThrow(expect.objectContaining({ code: "FEATURE_NOT_AVAILABLE" }));
  }
});

it("reads the ARM64 compilation counters from the mounted engine", () => {
  const memory = new WebAssembly.Memory({ initial: 1 });
  const values = [1n, 6n, 5n, 1n, 2n, 4n, 0n, 2n, 1n, 2n, 300n, 400n];
  const exports = engineExports({ compilation_metric: (index: number) => values[index] ?? -1n });
  const core = createCore(exports, memory, "arm64-compilation-profile", 4 * 1024 * 1024);
  const execution = new AndroidArm64Execution({ instance: { exports }, core, memory }, 2, false);
  try {
    const compilation = {
      version: 1, prepared: 6, installed: 5, replacements: 1, evictions: 2, evictionProbes: 4,
      abandonedPending: 0, peakPending: 2, pending: 1, resident: 2, retainedWasmBytes: 300, peakRetainedWasmBytes: 400,
    };
    expect(execution.profile().compilation).toEqual(compilation);
    values.push(4n, 2n, 0n);
    const withSources = {
      ...compilation, sourceActivity: { distinctRoots: 4, repeatPreparations: 2, unclassifiedPreparations: 0 },
    };
    expect(execution.profile().compilation).toEqual(withSources);
    values.push(1n, 158n, 3n);
    const withProtection = {
      ...withSources, protectedRetention: { bindings: 1, wasmBytes: 158, admissions: 3 },
    };
    expect(execution.profile().compilation).toEqual(withProtection);
    values[0] = 2n;
    expect(() => execution.profile()).toThrow();
    values.push(2n, 64n, 23n, 7n, 4n);
    expect(execution.profile().compilation).toEqual({
      ...withProtection, version: 2,
      selectionMisses: { unavailablePage: 2, belowThreshold: 64, pendingLimit: 23, noCandidate: 7, prepared: 4 },
    });
    values[22] = 7n;
    expect(() => execution.profile()).toThrow();
  } finally { execution.dispose(); }
});

it("clears rejected and evicted ARM64 table slots before reusing them", () => {
  const memory = new WebAssembly.Memory({ initial: 1 });
  const header = [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0];
  new Uint8Array(memory.buffer, 16, header.length).set(header);
  const member = new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.from([
    ...header, 1, 4, 1, 0x60, 0, 0, 3, 2, 1, 0, 7, 7, 1, 3, 114, 117, 110, 0, 0, 10, 4, 1, 2, 0, 0x0b,
  ]))).exports;
  const fixture: { table?: WebAssembly.Table } = {};
  let released = 0;
  const install = vi.fn((id: number, slot: number) => {
    expect(fixture.table?.get(slot)).toBe(member["run"]);
    released = id === 3 ? 2 : 0;
    return id === 1 ? 4 : 0;
  });
  const exports = engineExports({
    resident_version: () => 7, resident_ptr: () => 16, resident_len: () => header.length,
    resident_slots: () => 2, install_slot: install, released_binding: () => { const r = released; released = 0; return r; },
  });
  const bind = vi.spyOn(WebAssembly, "Instance").mockImplementation(class {
    readonly exports = { run: () => [0, 1, 0, 1] };
    constructor(_module: WebAssembly.Module, imports?: WebAssembly.Imports) {
      const imported = imports?.["env"]?.["table"];
      if (!(imported instanceof WebAssembly.Table)) throw new Error("Missing test dispatch table");
      fixture.table = imported;
    }
  });
  try {
    const dispatcher = Arm64ResidentDispatcher.open({ exports }, memory);
    if (dispatcher === undefined) throw new Error("Missing resident dispatcher");
    expect(dispatcher.install(1, member)).toBeUndefined();
    expect(fixture.table?.get(0)).toBeNull();
    expect(dispatcher.install(2, member)).toBe(0);
    expect(dispatcher.install(3, member)).toBe(2);
    expect(install.mock.calls).toEqual([[1, 0], [2, 0], [3, 1]]);
    expect(fixture.table?.get(0)).toBeNull();
    expect(fixture.table?.get(1)).toBe(member["run"]);
    expect(dispatcher.profile()).toEqual({ workerCalls: 0, memberDispatches: 0 });
    expect(dispatcher.run(16, 1, 1, 3, 1)).toEqual({ status: 0, interpreted: 0n, tier1: 1n, tier2: 0n, dispatches: 1 });
    new DataView(memory.buffer).setUint32(16 + 1_020, 2, true);
    expect(() => dispatcher.run(16, 2, 1, 3, 1)).toThrow(expect.objectContaining({ code: "PROTOCOL_ERROR" }));
    expect(dispatcher.run(16, 3, 1, 3, 1)).toEqual({ status: 0, interpreted: 2n, tier1: 1n, tier2: 0n, dispatches: 1 });
    expect(dispatcher.profile()).toEqual({ workerCalls: 2, memberDispatches: 2 });
    dispatcher.clear();
    expect(fixture.table?.get(1)).toBeNull();
  } finally { bind.mockRestore(); }
});

it("reuses exact code through the ordinary resident worker", () => {
  const context = 256;
  const memory = new WebAssembly.Memory({ initial: 33 });
  const retired = new DataView(memory.buffer, context + 264, 8);
  const inlinePending = new DataView(memory.buffer, context + 1_024, 4);
  const run = Uint8Array.of(
    0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 4, 1, 0x60, 0, 0, 3, 2, 1, 0,
    7, 7, 1, 3, 114, 117, 110, 0, 0, 10, 4, 1, 2, 0, 0x0b,
  );
  const name = new TextEncoder().encode("oxidevm.aarch64.mapped");
  const member = Uint8Array.of(...run, 0, name.length + 9, name.length, ...name, 31, 0, 0, 0, 0x90, 0x44, 0x20, 0);
  const bytes = new Uint8Array(memory.buffer);
  bytes.set(run, 16);
  bytes.set(member, 64);
  const pending = new Set([1, 2]);
  inlinePending.setUint32(0, pending.size, true);
  const install = vi.fn((id: number) => { pending.delete(id); inlinePending.setUint32(0, pending.size, true); return 0; });
  const exports = engineExports({
    resident_version: () => 7, resident_ptr: () => 16, resident_len: () => run.length,
    resident_slots: () => 3, install_slot: install,
    execution_budget: (requested: number) => requested, context_ptr: () => context,
    interpret_until_translation: () => {
      retired.setBigUint64(0, retired.getBigUint64(0, true) + 1n, true);
      return 0;
    },
    pending_translation: () => pending.values().next().value ?? 0,
    module_len: (id: number) => pending.has(id) ? member.length : 0,
    module_ptr: () => 64,
  });
  const core = createCore(exports, memory, "arm64-resident-code-reuse", 4 * 1024 * 1024);
  const replies: (() => void)[] = [];
  class Compiler extends EventTarget {
    postMessage(message: unknown, transfer: Transferable[]): void {
      const request = decodeJitCompilerRequest(structuredClone(message, { transfer }));
      if (request.type === "compile") {
        const { version, id, epoch, bytes: source } = request;
        replies.push(() => this.dispatchEvent(new MessageEvent("message", { data: {
          version, id, epoch, type: "compiled", module: new WebAssembly.Module(source), compileMilliseconds: 1,
        } })));
      }
    }
    terminate(): void {}
  }
  const host = vi.spyOn(compilerClient, "browserJitCompilerHost").mockReturnValue({
    createTransport: () => new Compiler(), now: () => 0,
    timer: { arm() {}, cancel() {} }, sharedCounter: () => null,
  });
  const execution = new AndroidArm64Execution({ instance: { exports }, core, memory }, 2, false);
  try {
    expect(execution.run(1).retired).toBe(1);
    expect(replies).toHaveLength(1);
    replies.shift()?.();
    expect(execution.run(1).retired).toBe(1);
    expect(install.mock.calls).toEqual([[1, 0], [2, 1]]);
    expect(replies).toHaveLength(0);
    expect(core.jitCode.profile()).toMatchObject({ units: 1, liveUnits: 1, deadUnits: 0 });
  } finally {
    execution.dispose();
    host.mockRestore();
  }
  expect(core.jitCode.profile()).toMatchObject({ units: 1, liveUnits: 0, deadUnits: 1, reservedBytes: 0 });
});

it("keeps running when the shared executable memory budget refuses an ARM64 compile", () => {
  const context = 256;
  const memory = new WebAssembly.Memory({ initial: 33 });
  const retired = new DataView(memory.buffer, context + 264, 8);
  new DataView(memory.buffer, context + 1_024, 4).setUint32(0, 1, true);
  const discard = vi.fn(() => 0);
  const exports = engineExports({
    execution_budget: () => 1, context_ptr: () => context,
    interpret_until_translation: () => { retired.setBigUint64(0, 1n, true); return 0; },
    pending_translation: () => 1, module_len: () => 8, module_ptr: () => 16, discard_translation: discard,
  });
  const policy = jitEnginePolicy("spidermonkey");
  if (policy.codeBudget === null) throw new Error("Missing browser code budget");
  const { budgetBytes } = policy.codeBudget;
  const core = createCore(exports, memory, "arm64-code-budget", 4 * 1024 * 1024, policy);
  core.jitCode.reserve(budgetBytes);
  const submit = vi.spyOn(compilerClient.JitCompilerClient.prototype, "submit").mockReturnValue(1);
  const execution = new AndroidArm64Execution({ instance: { exports }, core, memory }, 2, false);
  try {
    expect(execution.run(1)).toEqual({ result: { kind: "step-limit" }, retired: 1 });
    expect(submit).not.toHaveBeenCalled();
    expect(discard).toHaveBeenCalledExactlyOnceWith(1);
    expect(core.jitCode.profile().refusals["live-budget"]).toBe(1);
  } finally {
    execution.dispose();
    submit.mockRestore();
    expect(core.jitCode.reservedBytes).toBe(budgetBytes);
    core.jitCode.releaseReservation(budgetBytes);
  }
});

it.each([false, true])("settles ARM64 code accounting for a compiler failure or shutdown (dispose early: %s)", disposeEarly => {
  const context = 256;
  const memory = new WebAssembly.Memory({ initial: 33 });
  const retired = new DataView(memory.buffer, context + 264, 8);
  const inlinePending = new DataView(memory.buffer, context + 1_024, 4);
  const retire = () => { retired.setBigUint64(0, retired.getBigUint64(0, true) + 1n, true); return 0; };
  const name = new TextEncoder().encode("oxidevm.aarch64.mapped");
  const bytecode = (tag: number) => Uint8Array.of(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
    0, name.length + 9, name.length, ...name, 31, 0, 0, 0, 0x90, 0x44, 0x20, 0,
    0, 3, 1, 120, tag);
  const address = (id: number) => 16 + (id - 1) * 64;
  for (const id of [1, 2, 3]) new Uint8Array(memory.buffer).set(bytecode(id), address(id));
  const length = bytecode(1).length;

  const pending = new Set([1, 2, 3]);
  inlinePending.setUint32(0, pending.size, true);
  const install = vi.fn((id: number) => { pending.delete(id); inlinePending.setUint32(0, pending.size, true); return 0; });
  const discard = vi.fn((id: number) => { pending.delete(id); inlinePending.setUint32(0, pending.size, true); return 0; });
  const enableReadCache = vi.fn(() => 0);
  const enableWriteCache = vi.fn(() => 0);
  let dispatch = false;
  const arm64 = {
    execution_budget: (requested: number) => requested, context_ptr: () => context,
    interpret_until_translation: () => dispatch ? 0x8000_0001 : 0,
    interpret: retire, finish_translation: () => 1,
    pending_translation: () => pending.values().next().value ?? 0,
    module_len: (id: number) => pending.has(id) ? length : 0,
    module_ptr: address, install, discard_translation: discard,
    enable_read_page_cache: enableReadCache,
    enable_write_page_cache: enableWriteCache,
    diagnostic_resident_limit: () => 0,
    compilation_metric: (index: number) => index === 0 ? 1n : index < 12 ? 0n : -1n,
  };
  const exports = engineExports(arm64);
  const core = createCore(exports, memory, "android-jit-failure-test", 4 * 1024 * 1024);
  const replies: (() => void)[] = [];
  class Compiler extends EventTarget {
    postMessage(message: unknown, transfer: Transferable[]): void {
      const request = decodeJitCompilerRequest(structuredClone(message, { transfer }));
      if (request.type === "compile") {
        const { version, id, epoch, bytes } = request;
        replies.push(() => this.dispatchEvent(new MessageEvent("message", { data: {
          version, id, epoch, type: "compiled", module: new WebAssembly.Module(bytes), compileMilliseconds: 1,
        } })));
      }
    }
    terminate(): void {}
  }
  const host = vi.spyOn(compilerClient, "browserJitCompilerHost").mockReturnValue({
    createTransport: () => new Compiler(), now: () => 0,
    timer: { arm() {}, cancel() {} }, sharedCounter: () => null,
  });
  const bind = vi.spyOn(WebAssembly, "Instance")
    .mockImplementationOnce(class {
      readonly exports = { run: retire };
      constructor(_module: WebAssembly.Module, imports?: WebAssembly.Imports) {
        expect(imports?.["env"]?.["aarch64_read_page"]).toBeUndefined();
        expect(imports?.["env"]?.["aarch64_write_page"]).toBeUndefined();
        expect(typeof imports?.["env"]?.["aarch64_read"]).toBe("function");
        expect(typeof imports?.["env"]?.["aarch64_write"]).toBe("function");
        expect(typeof imports?.["env"]?.["aarch64_plain_svc"]).toBe("function");
      }
    })
    .mockImplementationOnce(class {
      readonly exports = {};
      constructor() { throw new RangeError("out of memory"); }
    });
  const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const execution = new AndroidArm64Execution({ instance: { exports }, core, memory }, 2, false);
  try {
    expect(enableReadCache).toHaveBeenCalledExactlyOnceWith();
    expect(enableWriteCache).toHaveBeenCalledExactlyOnceWith();
    expect(execution.run(1).retired).toBe(1);
    expect(execution.profile().compilation?.compilerTiming).toMatchObject({
      submittedUnits: 1, settledUnits: 0, compiledUnits: 0,
    });
    expect(core.jitCode.reservedBytes).toBeGreaterThan(0);
    expect(replies).toHaveLength(1);
    if (disposeEarly) {
      execution.dispose();
      replies.shift()?.();
      expect(execution.resultReady()).toBe(false);
      expect(core.jitCode.profile()).toMatchObject({ units: 0, liveUnits: 0, reservedBytes: 0 });
      return;
    }
    replies.shift()?.();
    expect(execution.resultReady()).toBe(true);
    expect(execution.run(1).retired).toBe(1);
    expect(core.jitHealth.firstFailure).toBeNull();
    expect(install.mock.calls).toEqual([[1]]);
    expect(execution.profile().compilation?.compilerTiming).toMatchObject({
      settledUnits: 1, compiledUnits: 1, workerMilliseconds: 1,
    });
    expect(core.jitCode.profile()).toMatchObject({ units: 1, liveUnits: 1, deadUnits: 0 });
    dispatch = true;
    expect(replies).toHaveLength(1);
    replies.shift()?.();
    expect(execution.run(4).retired).toBe(4);
    dispatch = false;
    expect(execution.run(1).retired).toBe(1);
    expect(execution.profile()).toMatchObject({ interpreter: 3n, tier1: 4n, tier2: 0n });
    expect(install.mock.calls).toEqual([[1]]);
    expect(discard.mock.calls).toEqual([[2], [3]]);
    expect(bind).toHaveBeenCalledTimes(2);
    expect(replies).toHaveLength(0);
    expect(core.jitHealth).toMatchObject({ state: "exhausted", reason: "code-memory",
      firstFailure: { phase: "instantiation", cacheKey: 2n } });
    expect(warning).toHaveBeenCalledTimes(1);
  } finally {
    execution.dispose();
    host.mockRestore();
    bind.mockRestore();
    warning.mockRestore();
  }
  expect(core.jitCode.profile()).toMatchObject({ units: 1, liveUnits: 0, deadUnits: 1, reservedBytes: 0 });
});

it("shares an engine budget across ARM64 blocks and returns at kernel boundaries", () => {
  const context = 256;
  const memory = new WebAssembly.Memory({ initial: 33 });
  const retired = new DataView(memory.buffer, context + 264, 8);
  const statuses = [0, 0, 11, 0, 3];
  const select = vi.fn<(remaining: number, ceiling: number) => number>(() => {
    const status = statuses.shift();
    if (status === undefined) throw new Error("The worker advanced past its action.");
    if (status !== 3) retired.setBigUint64(0, retired.getBigUint64(0, true) + 1n, true);
    return status;
  });
  const completeSyscall = vi.fn(() => 0);
  const completeFault = vi.fn<(status: number) => number>(() => 0);
  const budget = vi.fn((steps: number) => Math.min(steps, 5));
  const exports = engineExports({
    execution_budget: budget, context_ptr: () => context, interpret_until_translation: select,
    complete_syscall: completeSyscall, complete_fault: completeFault,
  });
  const core = createCore(exports, memory, "android-action-boundaries", 4 * 1024 * 1024);
  const execution = new AndroidArm64Execution({ instance: { exports }, core, memory }, 2, false);
  try {
    expect(execution.run(12)).toEqual({ result: { kind: "step-limit" }, retired: 3 });
    expect(select.mock.calls).toEqual([[5, 2], [4, 2], [3, 2]]);
    expect(budget).toHaveBeenCalledExactlyOnceWith(12);
    expect(completeSyscall).toHaveBeenCalledTimes(1);
    expect(completeFault).not.toHaveBeenCalled();

    expect(execution.run(12)).toEqual({ result: { kind: "step-limit" }, retired: 1 });
    expect(select.mock.calls.slice(3)).toEqual([[5, 2], [4, 2]]);
    expect(completeSyscall).toHaveBeenCalledTimes(1);
    expect(completeFault).toHaveBeenCalledExactlyOnceWith(3);
    expect(execution.profile()).toMatchObject({ interpreter: 4n, tier1: 0n, tier2: 0n });

    budget.mockImplementationOnce(steps => steps);
    for (let dispatch = 0; dispatch <= MAX_ARM64_DISPATCHES_PER_ACTION; dispatch += 1) statuses.push(0);
    expect(execution.run(MAX_ARM64_DISPATCHES_PER_ACTION + 8)).toEqual({
      result: { kind: "step-limit" }, retired: MAX_ARM64_DISPATCHES_PER_ACTION,
    });
    expect(statuses).toEqual([0]);
  } finally { execution.dispose(); }
});

it("renews large resync-capped ARM64 execution budgets inside one action", () => {
  const context = 256;
  const memory = new WebAssembly.Memory({ initial: 33 });
  const retired = new DataView(memory.buffer, context + 264, 8);
  const budget = vi.fn((requested: number) => Math.min(requested, 4_700_000));
  const select = vi.fn((remaining: number) => {
    retired.setBigUint64(0, retired.getBigUint64(0, true) + BigInt(remaining), true);
    return 0;
  });
  const exports = engineExports({
    execution_budget: budget,
    context_ptr: () => context,
    interpret_until_translation: select,
  });
  const core = createCore(exports, memory, "android-budget-renewal", 4 * 1024 * 1024);
  const execution = new AndroidArm64Execution({ instance: { exports }, core, memory }, 2, false);
  try {
    expect(execution.run(10_000_000)).toEqual({
      result: { kind: "step-limit" },
      retired: 10_000_000,
    });
    expect(budget.mock.calls).toEqual([[10_000_000], [5_300_000], [600_000]]);
    expect(select.mock.calls).toEqual([[4_700_000, 2], [4_700_000, 2], [600_000, 2]]);
  } finally {
    execution.dispose();
  }
});

it("uses a 1ms compiled-module yield threshold when compiled results are ready", () => {
  const context = 256;
  const memory = new WebAssembly.Memory({ initial: 33 });
  const retired = new DataView(memory.buffer, context + 264, 8);
  const select = vi.fn((remaining: number) => {
    retired.setBigUint64(0, retired.getBigUint64(0, true) + BigInt(remaining), true);
    return 0;
  });
  const finish = vi.fn(() => 1);
  const exports = engineExports({
    execution_budget: (steps: number) => steps,
    context_ptr: () => context,
    interpret_until_translation: select,
    finish_translation: finish,
    pending_translation: () => 0,
    pending_after: () => 0,
  });
  const core = createCore(exports, memory, "android-dual-yield", 4 * 1024 * 1024);
  const execution = new AndroidArm64Execution({ instance: { exports }, core, memory }, 2, false);
  const readySpy = vi.spyOn(execution, "resultReady").mockReturnValue(true);
  try {
    // Initially interpreting -> yields at 1ms.
    execution.run(10);
    expect(execution.shouldYieldForCompiledModule(0.5)).toBe(false);
    expect(execution.shouldYieldForCompiledModule(1)).toBe(true);

    // When `resultReady()` is false -> never yields.
    readySpy.mockReturnValue(false);
    expect(execution.shouldYieldForCompiledModule(20)).toBe(false);
  } finally {
    readySpy.mockRestore();
    execution.dispose();
  }
});

it("drains ARM64 AOT pending bindings even after non-zero retired progress and batches declined clears", () => {
  const context = 256;
  const recordPtr = 1024;
  const memory = new WebAssembly.Memory({ initial: 33 });
  const retired = new DataView(memory.buffer, context + 264, 8);
  let pendingLen = 0;
  const declined: number[] = [];
  let clearDeclinedCalls = 0;
  // Minimal 64-byte OXAA v1 record for id=9, packSha256 = "aa" * 32.
  const record = new Uint8Array(memory.buffer, recordPtr, 64);
  const view = new DataView(memory.buffer, recordPtr, 64);
  record.set([0x4f, 0x58, 0x41, 0x41], 0);
  view.setUint16(4, 1, true);
  view.setUint16(6, 64, true);
  view.setUint32(8, 9, true);
  view.setUint16(12, 0, true);
  view.setUint16(14, 1, true);
  view.setBigUint64(16, 0x400000n, true);
  record.fill(0xaa, 24, 56);
  view.setUint32(56, 1024, true);

  let stepsCalled = 0;
  const select = vi.fn((remaining: number) => {
    stepsCalled += 1;
    // Retire 5 instructions AND stage a pending AOT record on the first iteration.
    retired.setBigUint64(0, retired.getBigUint64(0, true) + BigInt(Math.min(remaining, 5)), true);
    if (stepsCalled === 1) pendingLen = 64;
    return 0;
  });
  const exports = engineExports({
    execution_budget: (steps: number) => steps,
    context_ptr: () => context,
    interpret_until_translation: select,
    aot_pending_len: () => pendingLen,
    aot_pending_ptr: () => recordPtr,
    aot_install_slot: () => 0,
    aot_decline: (id: number) => {
      declined.push(id);
      pendingLen = 0;
      return 0;
    },
    aot_clear_declined: () => {
      clearDeclinedCalls += 1;
      return 0;
    },
    resident_version: () => 7,
    resident_ptr: () => 2048,
    resident_len: () => 41,
    resident_slots: () => 4,
    selected_slot: () => 0,
    finish_resident: () => 0,
    finish_fast: () => 0,
    install_slot: () => 0,
    released_binding: () => 0,
  });
  // Minimal valid Wasm module exporting `run(i32, i32, i32, i32, i32) -> i32` with the required imports.
  const residentWasm = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    0x01, 0x0a, 0x01, 0x60, 0x05, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x01, 0x7f,
    0x03, 0x02, 0x01, 0x00,
    0x07, 0x07, 0x01, 0x03, 0x72, 0x75, 0x6e, 0x00, 0x00,
    0x0a, 0x06, 0x01, 0x04, 0x00, 0x41, 0x00, 0x0b,
  ]);
  new Uint8Array(memory.buffer, 2048, residentWasm.byteLength).set(residentWasm);
  const core = createCore(exports, memory, "android-aot-drain", 4 * 1024 * 1024);
  const execution = new AndroidArm64Execution({ instance: { exports }, core, memory }, 2, false);
  execution.setAotPackLookup(() => undefined);
  try {
    execution.run(5);
    expect(declined).toEqual([9]);
    // Unrelated pack arriving must NOT clear declined sites.
    execution.notifyAotPackReady("bb".repeat(32), false);
    expect(clearDeclinedCalls).toBe(0);
    // Declined pack arriving clears declined sites exactly once.
    execution.notifyAotPackReady("aa".repeat(32), false);
    expect(clearDeclinedCalls).toBe(1);
  } finally {
    execution.dispose();
  }
});
