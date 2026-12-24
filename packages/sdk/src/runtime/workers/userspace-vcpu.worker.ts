/// <reference lib="webworker" />

import { createCoreEntropyImport, type CoreRunExit, unsignedWasmPointer } from "../core-abi.js";
import { record } from "../decode.js";
import { VMError } from "../errors.js";
import { postCounted } from "../host-attention.js";
import { USERSPACE_JIT_CACHE_BYTES } from "../jit-cache.js";
import { USERSPACE_API_VERSION } from "../userspace-abi.js";
import { AotRuntime } from "./control/aot-runtime.js";
import { createCore } from "./control/core.js";
import {
  JitCompilerClient,
  type JitCompilerHost,
  type JitCompilerTransport,
} from "./control/jit-compiler-client.js";
import {
  JIT_COMPILER_PROTOCOL_VERSION,
  type JitCompilerResponse,
  decodeJitCompilerRequest,
} from "./control/jit-compiler-protocol.js";
import { JitDeferredInstall } from "./control/jit-deferred-install.js";
import { userspaceJitEnginePolicy } from "./control/jit-engine-policy.js";
import { JitRuntime } from "./control/jit-runtime.js";
import { AndroidArm64Execution } from "./userspace-android-arm64.js";
import { assertUserspaceStatus as assertStatus, callUserspaceU32 as call } from "./userspace-exports.js";
import { createMem64Bridge, createUnavailableMem64Imports } from "./memory64-support.js";
import { initializeFurtherSharedInstance } from "./userspace-shared-engine.js";
import {
  USERSPACE_VCPU_PROTOCOL_VERSION,
  type SharedCompiledEntry,
  type SharedCompiledModuleCache,
  type UserspaceVcpuAttach,
  type UserspaceVcpuEvent,
  type UserspaceVcpuFailurePhase,
  decodeUserspaceVcpuAttach,
  decodeUserspaceVcpuCommand,
} from "./userspace-vcpu-protocol.js";

/** Maximum guest instructions retired per secondary vCPU dispatch action (coherent threads are capped in Rust). */
const SECONDARY_ACTION_STEPS = 4_000_000;
/** Work units per secondary vCPU lock-free Rust builtin pipeline call (~5-10 ms of real compute). */
const SECONDARY_BUILTIN_BUDGET = 131_072;
/** Timeout (ms) for idle `memory.atomic.wait32` parking between work epochs (`notify_smp_work` wakes immediately;
 *  50 ms drains proactively pushed `shared-module-delta` batches while idle at ~0% CPU). */
const IDLE_WAIT_MILLISECONDS = 50;
const MAX_SHARED_GENERATION = 131_072;

class SecondarySharedModules implements SharedCompiledModuleCache {
  #current = new Map<string, SharedCompiledEntry>();
  #previous = new Map<string, SharedCompiledEntry>();
  #vcpu = 0;
  #post: ((message: UserspaceVcpuEvent) => void) | undefined;

  bind(vcpu: number, post: (message: UserspaceVcpuEvent) => void): void {
    this.#vcpu = vcpu;
    this.#post = post;
  }

  receive(key: string, module: WebAssembly.Module): void {
    this.#insert(key, { kind: "standalone", module });
  }

  receiveLinkedBatch(keys: readonly string[], module: WebAssembly.Module, linkedBytes: number): void {
    const members = keys.length;
    for (let memberIndex = 0; memberIndex < members; memberIndex += 1) {
      const key = keys[memberIndex];
      if (key === undefined) continue;
      this.#insert(key, { kind: "linked", module, members, memberIndex, linkedBytes });
    }
  }

  #has(key: string): boolean {
    return this.#current.has(key) || this.#previous.has(key);
  }

  #insert(key: string, entry: SharedCompiledEntry): void {
    if (this.#has(key)) return;
    if (this.#current.size >= MAX_SHARED_GENERATION) {
      this.#previous = this.#current;
      this.#current = new Map();
    }
    this.#current.set(key, entry);
  }

  lookupEntry(key: string): SharedCompiledEntry | undefined {
    const current = this.#current.get(key);
    if (current !== undefined) return current;
    const previous = this.#previous.get(key);
    if (previous !== undefined) {
      if (this.#current.size >= MAX_SHARED_GENERATION) {
        this.#previous = this.#current;
        this.#current = new Map();
      }
      this.#current.set(key, previous);
    }
    return previous;
  }

  lookupKey(key: string): WebAssembly.Module | undefined {
    const cached = this.lookupEntry(key);
    return cached?.kind === "standalone" ? cached.module : undefined;
  }

  publishKey(key: string, module: WebAssembly.Module): void {
    if (this.#has(key)) return;
    this.receive(key, module);
    this.#post?.({
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "shared-module",
      vcpu: this.#vcpu,
      key,
      module,
    });
  }

  publishLinkedBatch(keys: readonly string[], module: WebAssembly.Module, linkedBytes: number): void {
    if (keys.length < 2) return;
    let added = false;
    for (const key of keys) {
      if (!this.#has(key)) {
        added = true;
        break;
      }
    }
    if (!added) return;
    this.receiveLinkedBatch(keys, module, linkedBytes);
    this.#post?.({
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "shared-module-batch",
      vcpu: this.#vcpu,
      keys,
      module,
      linkedBytes,
    });
  }

  clear(): void {
    this.#current.clear();
    this.#previous.clear();
  }
}

const sharedModules = new SecondarySharedModules();
const secondaryAotRuntime = new AotRuntime({ mode: "userspace" });
const secondaryArm64AotPacks = new Map<string, WebAssembly.Module>();
let activeArm64Execution: AndroidArm64Execution | undefined;
let started = false;
let seenModuleLogIndex = 0;
let moduleSyncInFlight = false;
let moduleDeltaWaiter: (() => void) | undefined;
let activeModuleEpoch: Int32Array<SharedArrayBuffer> | undefined;
let activeVcpuIndex = 0;

self.addEventListener("message", (event: MessageEvent<unknown>) => {
  if (!started) {
    started = true;
    const attach = decodeUserspaceVcpuAttach(event.data);
    activeModuleEpoch = attach.moduleEpoch;
    activeVcpuIndex = attach.vcpu;
    void runSecondaryWorker(attach);
    return;
  }
  const command = decodeUserspaceVcpuCommand(event.data);
  if (command.type === "shared-module") {
    sharedModules.receive(command.key, command.module);
  } else if (command.type === "shared-module-batch") {
    sharedModules.receiveLinkedBatch(command.keys, command.module, command.linkedBytes);
  } else if (command.type === "aot-index-ready") {
    if (command.isa === "aarch64") {
      secondaryArm64AotPacks.clear();
    } else {
      secondaryAotRuntime.configureSecondaryShadow(command.indexBytes, command.isa, command.catalogGeneration);
    }
  } else if (command.type === "aot-pack-ready") {
    if (command.isa === "aarch64") {
      secondaryArm64AotPacks.set(command.sha256, command.module);
      activeArm64Execution?.notifyAotPackReady(command.sha256, false);
    } else {
      secondaryAotRuntime.receiveBroadcastPack({
        sha256: command.sha256,
        sourceSha256: command.sourceSha256,
        phase: command.phase,
        bytes: command.bytes,
        memberCount: command.memberCount,
        score: command.score,
        isa: command.isa,
        module: command.module,
      });
    }
  } else if (command.type === "shared-module-delta") {
    for (const entry of command.entries) {
      if (entry.kind === "standalone") {
        sharedModules.receive(entry.key, entry.module);
      } else {
        sharedModules.receiveLinkedBatch(entry.keys, entry.module, entry.linkedBytes);
      }
    }
    const progressed = command.nextIndex > seenModuleLogIndex;
    if (progressed) {
      seenModuleLogIndex = command.nextIndex;
    }
    const watermark = activeModuleEpoch === undefined ? 0 : Atomics.load(activeModuleEpoch, 0);
    // When explicitly pulling, drain every remaining chunk before waking the execution loop so
    // large warm binaries (e.g. Node.js > 4,096 linked batches) are populated before dispatch.
    // Proactive idle pushes simply ingest delivered entries without bouncing `sync-modules` back.
    if (moduleSyncInFlight && progressed && command.entries.length > 0 && watermark > seenModuleLogIndex) {
      self.postMessage({
        version: USERSPACE_VCPU_PROTOCOL_VERSION,
        type: "sync-modules",
        vcpu: activeVcpuIndex,
        fromIndex: seenModuleLogIndex,
      } satisfies UserspaceVcpuEvent);
      return;
    }
    moduleSyncInFlight = false;
    const resolve = moduleDeltaWaiter;
    moduleDeltaWaiter = undefined;
    resolve?.();
  }
});

async function runSecondaryWorker(attach: UserspaceVcpuAttach): Promise<void> {
  const post = (message: UserspaceVcpuEvent): void => {
    postCounted(attach.wake, () => { self.postMessage(message); });
  };
  // Shared module publications are advisory cache fills and must not interrupt vCPU 0's guest slice.
  sharedModules.bind(attach.vcpu, (message: UserspaceVcpuEvent) => { self.postMessage(message); });
  const yieldChannel = new MessageChannel();
  let yieldResolve: (() => void) | undefined;
  yieldChannel.port1.onmessage = () => {
    const resolve = yieldResolve;
    yieldResolve = undefined;
    resolve?.();
  };
  const yieldOneTurn = (): Promise<void> => new Promise<void>(resolve => {
    yieldResolve = resolve;
    yieldChannel.port2.postMessage(null);
  });
  let initialSyncDone = false;
  const syncSharedModules = (): Promise<void> | undefined => {
    const watermark = Atomics.load(attach.moduleEpoch, 0);
    if (watermark <= seenModuleLogIndex) return undefined;
    // Drain any proactively pushed `shared-module-delta` commands already queued in this worker's
    // inbox first (0-ms local macrotask turn, zero round-trip to vCPU 0) before falling back to
    // pull-on-demand `sync-modules`.
    return (async (): Promise<void> => {
      await yieldOneTurn();
      const latestWatermark = Atomics.load(attach.moduleEpoch, 0);
      if (latestWatermark <= seenModuleLogIndex) {
        initialSyncDone = true;
        return;
      }
      if (!moduleSyncInFlight) {
        moduleSyncInFlight = true;
        self.postMessage({
          version: USERSPACE_VCPU_PROTOCOL_VERSION,
          type: "sync-modules",
          vcpu: attach.vcpu,
          fromIndex: seenModuleLogIndex,
        } satisfies UserspaceVcpuEvent);
      }
      // On first wakeup with warm primary modules (or large multi-chunk bursts >= 64 modules),
      // wait briefly for the full delta chain so secondary vCPUs hit precompiled linked batches
      // instead of synchronously compiling warm primary code.
      const backlog = latestWatermark - seenModuleLogIndex;
      if (!initialSyncDone || backlog >= 64) {
        const waitMs = !initialSyncDone ? 50 : 15;
        initialSyncDone = true;
        await new Promise<void>(resolve => {
          const timer = setTimeout(() => {
            if (moduleDeltaWaiter === finish) moduleDeltaWaiter = undefined;
            resolve();
          }, waitMs);
          const finish = (): void => {
            clearTimeout(timer);
            resolve();
          };
          moduleDeltaWaiter = finish;
        });
        return;
      }
      await yieldOneTurn();
    })();
  };
  let phase: UserspaceVcpuFailurePhase = "instantiate";
  let instance: WebAssembly.Instance | undefined;
  let attached = false;
  try {
    instance = instantiateSecondaryEngine(attach);
    if (call(instance, "oxidevm_userspace_smp_is_stopped") !== 0) return;
    phase = "engine";
    assertStatus(call(instance, "oxidevm_userspace_vcpu_attach", attach.vcpu), "oxidevm_userspace_vcpu_attach");
    attached = true;
    post({ version: USERSPACE_VCPU_PROTOCOL_VERSION, type: "started", vcpu: attach.vcpu });
    if (attach.target === "android-arm64") {
      await runArm64Loop(attach, instance, post, syncSharedModules);
    } else {
      await runX86Loop(attach, instance, post, syncSharedModules);
    }
  } catch (error) {
    if (phase === "engine" && instance !== undefined) {
      try {
        call(instance, "oxidevm_userspace_smp_signal_fatal");
      } catch {
        // Best-effort fatal notification when the shared Wasm instance itself trapped.
      }
    }
    post({
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "failed",
      vcpu: attach.vcpu,
      phase,
      errorName: error instanceof Error ? error.name.slice(0, 64) : "non-Error",
      reason: error instanceof Error ? error.message : "non-Error Userspace vCPU failure",
    });
  } finally {
    sharedModules.clear();
    yieldChannel.port1.close();
    yieldChannel.port2.close();
    if (attached && instance !== undefined) {
      try {
        call(instance, "oxidevm_userspace_vcpu_detach", attach.vcpu);
      } catch {
        // Worker is closing.
      }
    }
    post({ version: USERSPACE_VCPU_PROTOCOL_VERSION, type: "detached", vcpu: attach.vcpu });
    self.close();
  }
}

function instantiateSecondaryEngine(attach: UserspaceVcpuAttach): WebAssembly.Instance {
  const memory = attach.memory;
  const unavailableDisk = () => 1;
  const mem64HostImports = attach.guestMemory64 !== undefined
    ? createMem64Bridge(memory, attach.guestMemory64).imports
    : createUnavailableMem64Imports();
  const instance = new WebAssembly.Instance(attach.module, {
    env: { memory },
    oxidevm_host: {
      entropy_fill: createCoreEntropyImport(() => memory),
      disk_zero: unavailableDisk,
      disk_poll: () => 0,
      disk_read: unavailableDisk,
      disk_flush: unavailableDisk,
      disk_write: unavailableDisk,
      disk_read_start: unavailableDisk,
      disk_flush_start: unavailableDisk,
      disk_discard: unavailableDisk,
    },
    oxidevm_userspace_host: {
      ...mem64HostImports,
      clock_gettime: (clock: number, address: number) => {
        if (clock !== 0 && clock !== 1) return 1;
        const now = clock === 0 ? Date.now() : performance.now();
        new DataView(memory.buffer).setBigUint64(
          unsignedWasmPointer(address),
          BigInt(Math.floor(now * 1_000_000)),
          true,
        );
        return 0;
      },
      entropy_fill: (address: number, length: number) => {
        const bytes = new Uint8Array(
          memory.buffer,
          unsignedWasmPointer(address),
          unsignedWasmPointer(length),
        );
        const chunk = new Uint8Array(Math.min(65_536, bytes.byteLength));
        for (let offset = 0; offset < bytes.byteLength; offset += 65_536) {
          const target = bytes.subarray(offset, Math.min(offset + 65_536, bytes.byteLength));
          target.set(crypto.getRandomValues(chunk.subarray(0, target.byteLength)));
        }
        return 0;
      },
    },
  });
  initializeFurtherSharedInstance(instance, memory);
  if (call(instance, "oxidevm_userspace_api_version") !== USERSPACE_API_VERSION) {
    throw new VMError("CORE_LOAD_FAILED", "Secondary Userspace vCPU API mismatch");
  }
  return instance;
}

export interface InlineJitCompilerHooks {
  readonly onBeforeCompile?: () => void;
  readonly onAfterCompile?: () => void;
  readonly sharedModules?: SharedCompiledModuleCache;
}

/** Synchronous in-worker compiler host so secondary vCPUs never spawn nested compiler workers. */
export function createInlineJitCompilerHost(hooks?: InlineJitCompilerHooks): JitCompilerHost {
  return {
    now: () => performance.now(),
    sharedCounter: () => null,
    timer: { arm: () => undefined, cancel: () => undefined },
    ...(hooks?.sharedModules === undefined ? {} : { sharedModules: hooks.sharedModules }),
    createTransport: (): JitCompilerTransport => {
      const listeners = new Set<(event: Event) => void>();
      return {
        addEventListener(type, listener) {
          if (type === "message") listeners.add(listener);
        },
        removeEventListener(type, listener) {
          if (type === "message") listeners.delete(listener);
        },
        terminate() {
          listeners.clear();
        },
        postMessage(message: unknown) {
          const decoded = decodeJitCompilerRequest(message);
          if (decoded.type !== "compile") return;
          const started = performance.now();
          let response: JitCompilerResponse;
          hooks?.onBeforeCompile?.();
          try {
            const compiled = new WebAssembly.Module(decoded.bytes);
            response = {
              version: JIT_COMPILER_PROTOCOL_VERSION,
              type: "compiled",
              id: decoded.id,
              epoch: decoded.epoch,
              module: compiled,
              compileMilliseconds: performance.now() - started,
            };
          } catch (error) {
            response = {
              version: JIT_COMPILER_PROTOCOL_VERSION,
              type: "failed",
              id: decoded.id,
              epoch: decoded.epoch,
              errorName: error instanceof Error ? error.name.slice(0, 64) : "CompileError",
              reason: error instanceof Error ? error.message : "JIT compile failed",
            };
          } finally {
            hooks?.onAfterCompile?.();
          }
          const event = new MessageEvent("message", { data: response });
          for (const listener of listeners) listener(event);
        },
      };
    },
  };
}

function maybeWakePrimary(
  instance: WebAssembly.Instance,
  vcpu: number,
  post: (message: UserspaceVcpuEvent) => void,
): void {
  if (call(instance, "oxidevm_userspace_vcpu_needs_primary_wake") !== 0) {
    post({ version: USERSPACE_VCPU_PROTOCOL_VERSION, type: "wake", vcpu });
  }
}

async function runX86Loop(
  attach: UserspaceVcpuAttach,
  instance: WebAssembly.Instance,
  post: (message: UserspaceVcpuEvent) => void,
  syncSharedModules: () => Promise<void> | undefined,
): Promise<void> {
  const jitPolicy = userspaceJitEnginePolicy();
  let inGuest = false;
  const compileHooks = {
    onBeforeCompile: () => {
      if (inGuest) {
        call(instance, "oxidevm_userspace_vcpu_exit_guest", attach.vcpu);
      }
    },
    onAfterCompile: () => {
      if (inGuest) {
        // Re-enter guest; if a shootdown is active, spin briefly until it finishes or stops.
        while (call(instance, "oxidevm_userspace_smp_is_stopped") === 0
          && call(instance, "oxidevm_userspace_vcpu_enter_guest", attach.vcpu) !== 0) {
          // Shootdown in progress; retry until released.
        }
      }
    },
  };
  const jitRuntime = new JitRuntime(
    { kind: "disabled" },
    secondaryAotRuntime,
    new JitDeferredInstall(
      "immediate",
      new JitCompilerClient(createInlineJitCompilerHost({ ...compileHooks, sharedModules })),
      jitPolicy.batch,
    ),
  );
  jitRuntime.setCompiledModulePool({
    lookupKey: key => sharedModules.lookupKey(key),
    lookupEntry: key => sharedModules.lookupEntry(key),
    publishKey: (key, compiled) => { sharedModules.publishKey(key, compiled); },
    publishLinkedBatch: (keys, compiled, linkedBytes) => {
      sharedModules.publishLinkedBatch(keys, compiled, linkedBytes);
    },
    onBeforeCompile: compileHooks.onBeforeCompile,
    onAfterCompile: compileHooks.onAfterCompile,
  });
  jitRuntime.setThreadedTier0Module(attach.threadedTier0Module);
  jitRuntime.initialize();
  const core = createCore(
    record(instance.exports, "Secondary Userspace Wasm exports"),
    attach.memory,
    `${attach.source}#vcpu=${attach.vcpu}`,
    USERSPACE_JIT_CACHE_BYTES,
    jitPolicy,
    "userspace-x86_64",
    attach.guestMemory64,
  );
  try {
    while (call(instance, "oxidevm_userspace_smp_is_stopped") === 0) {
      const sync = syncSharedModules();
      if (sync !== undefined) await sync;
      if (call(instance, "oxidevm_userspace_vcpu_run_builtin", attach.vcpu, SECONDARY_BUILTIN_BUDGET) !== 0) {
        maybeWakePrimary(instance, attach.vcpu, post);
        continue;
      }
      const prepared = call(instance, "oxidevm_userspace_prepare");
      if (prepared === 3 || prepared === 4 || prepared === 5 || prepared === 6) {
        maybeWakePrimary(instance, attach.vcpu, post);
        if (call(instance, "oxidevm_userspace_vcpu_wait", attach.vcpu, IDLE_WAIT_MILLISECONDS) !== 0) {
          break;
        }
        continue;
      }
      assertStatus(prepared, "oxidevm_userspace_prepare");
      if (call(instance, "oxidevm_userspace_vcpu_enter_guest", attach.vcpu) !== 0) {
        continue;
      }
      inGuest = true;
      let exit: CoreRunExit;
      try {
        exit = jitRuntime.runLinuxBlock(core, 0, SECONDARY_ACTION_STEPS, () => undefined)
          ?? jitRuntime.runLinuxGuardFallback(core, SECONDARY_ACTION_STEPS);
      } finally {
        inGuest = false;
        call(instance, "oxidevm_userspace_vcpu_exit_guest", attach.vcpu);
      }
      if (exit.kind === "adapter-exit") {
        const status = call(instance, "oxidevm_userspace_complete_syscall");
        if (status !== 0 && status !== 3 && status !== 4 && status !== 5 && status !== 6) {
          assertStatus(status, "oxidevm_userspace_complete_syscall");
        }
      } else if (exit.kind === "exception") {
        const exc = exit.exception;
        const flags = (exc.errorCode === undefined ? 0 : 1) | (exc.faultAddress === undefined ? 0 : 2);
        assertStatus(call(
          instance,
          "oxidevm_userspace_handle_exception",
          exc.vector.number,
          exceptionClassCode(exc.class),
          flags,
          exc.errorCode ?? 0,
          exc.faultAddress ?? 0n,
          exc.instructionRip,
        ), "oxidevm_userspace_handle_exception");
      } else if (exit.kind === "internal-failure") {
        throw new VMError("GUEST_CRASH", `Secondary vCPU internal failure (${exit.failure?.kind ?? "unknown"})`);
      }
      maybeWakePrimary(instance, attach.vcpu, post);
    }
  } finally {
    jitRuntime.setCompiledModulePool(undefined);
    void jitRuntime.dispose();
  }
}

async function runArm64Loop(
  attach: UserspaceVcpuAttach,
  instance: WebAssembly.Instance,
  post: (message: UserspaceVcpuEvent) => void,
  syncSharedModules: () => Promise<void> | undefined,
): Promise<void> {
  const jitPolicy = userspaceJitEnginePolicy();
  const core = createCore(
    record(instance.exports, "Secondary Userspace ARM64 exports"),
    attach.memory,
    `${attach.source}#arm64-vcpu=${attach.vcpu}`,
    USERSPACE_JIT_CACHE_BYTES,
    jitPolicy,
    "userspace-arm64",
    attach.guestMemory64,
  );
  const execution = new AndroidArm64Execution(
    { instance, memory: attach.memory, core },
    attach.jitTier === "tier2" ? 2 : 1,
    false,
    undefined,
    {
      vcpu: attach.vcpu,
      compilerHost: createInlineJitCompilerHost({ sharedModules }),
      ...(attach.guestMemory64 === undefined ? {} : { guestMemory64: attach.guestMemory64 }),
      ...(attach.threadedTier0Module === undefined ? {} : { threadedTier0Module: attach.threadedTier0Module }),
    },
  );
  activeArm64Execution = execution;
  execution.setSharedModules(sharedModules);
  execution.setAotPackLookup(sha256 => secondaryArm64AotPacks.get(sha256));
  if (secondaryArm64AotPacks.size > 0) execution.notifyAotPackReady();
  try {
    while (call(instance, "oxidevm_userspace_smp_is_stopped") === 0) {
      const sync = syncSharedModules();
      if (sync !== undefined) await sync;
      if (call(instance, "oxidevm_userspace_vcpu_run_builtin", attach.vcpu, SECONDARY_BUILTIN_BUDGET) !== 0) {
        maybeWakePrimary(instance, attach.vcpu, post);
        continue;
      }
      const { result } = execution.run(SECONDARY_ACTION_STEPS);
      maybeWakePrimary(instance, attach.vcpu, post);
      if (result.kind === "blocked") {
        if (call(instance, "oxidevm_userspace_vcpu_wait", attach.vcpu, IDLE_WAIT_MILLISECONDS) !== 0) {
          break;
        }
      }
    }
  } finally {
    if (activeArm64Execution === execution) activeArm64Execution = undefined;
    execution.dispose();
  }
}

function exceptionClassCode(value: "fault" | "trap" | "abort" | "interrupt"): number {
  switch (value) {
    case "fault": return 0;
    case "trap": return 1;
    case "abort": return 2;
    case "interrupt": return 3;
  }
}
