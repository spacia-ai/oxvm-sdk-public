/// <reference lib="webworker" />

import { createCoreEntropyImport, type CoreRunExit, unsignedWasmPointer } from "../core-abi.js";
import { record } from "../decode.js";
import { VMError } from "../errors.js";
import { postCounted } from "../host-attention.js";
import { USERSPACE_JIT_CACHE_BYTES } from "../jit-cache.js";
import { USERSPACE_API_VERSION } from "../userspace-abi.js";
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
import { initializeFurtherSharedInstance } from "./userspace-shared-engine.js";
import {
  USERSPACE_VCPU_PROTOCOL_VERSION,
  type UserspaceVcpuAttach,
  type UserspaceVcpuEvent,
  type UserspaceVcpuFailurePhase,
  decodeUserspaceVcpuAttach,
} from "./userspace-vcpu-protocol.js";

/** Maximum guest instructions retired per secondary vCPU dispatch action (coherent threads are capped in Rust). */
const SECONDARY_ACTION_STEPS = 4_000_000;
/** Work units per secondary vCPU lock-free Rust builtin pipeline call (~5-10 ms of real compute). */
const SECONDARY_BUILTIN_BUDGET = 131_072;
/** Timeout (ms) for idle `memory.atomic.wait32` parking between work epochs. */
const IDLE_WAIT_MILLISECONDS = 25;

self.addEventListener("message", (event: MessageEvent<unknown>) => {
  const attach = decodeUserspaceVcpuAttach(event.data);
  const post = (message: UserspaceVcpuEvent): void => {
    postCounted(attach.wake, () => { self.postMessage(message); });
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
      runArm64Loop(attach, instance, post);
    } else {
      runX86Loop(attach, instance, post);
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
}, { once: true });

function instantiateSecondaryEngine(attach: UserspaceVcpuAttach): WebAssembly.Instance {
  const memory = attach.memory;
  const unavailableDisk = () => 1;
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
}

/** Synchronous in-worker compiler host so secondary vCPUs never spawn nested compiler workers. */
export function createInlineJitCompilerHost(hooks?: InlineJitCompilerHooks): JitCompilerHost {
  return {
    now: () => performance.now(),
    sharedCounter: () => null,
    timer: { arm: () => undefined, cancel: () => undefined },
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

function runX86Loop(
  attach: UserspaceVcpuAttach,
  instance: WebAssembly.Instance,
  post: (message: UserspaceVcpuEvent) => void,
): void {
  const jitPolicy = userspaceJitEnginePolicy();
  let inGuest = false;
  const jitRuntime = new JitRuntime(
    { kind: "disabled" },
    undefined,
    new JitDeferredInstall(
      "immediate",
      new JitCompilerClient(createInlineJitCompilerHost({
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
      })),
      jitPolicy.batch,
    ),
  );
  jitRuntime.initialize();
  const core = createCore(
    record(instance.exports, "Secondary Userspace Wasm exports"),
    attach.memory,
    `${attach.source}#vcpu=${attach.vcpu}`,
    USERSPACE_JIT_CACHE_BYTES,
    jitPolicy,
    "userspace-x86_64",
  );
  try {
    while (call(instance, "oxidevm_userspace_smp_is_stopped") === 0) {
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
    void jitRuntime.dispose();
  }
}

function runArm64Loop(
  attach: UserspaceVcpuAttach,
  instance: WebAssembly.Instance,
  post: (message: UserspaceVcpuEvent) => void,
): void {
  const jitPolicy = userspaceJitEnginePolicy();
  const core = createCore(
    record(instance.exports, "Secondary Userspace ARM64 exports"),
    attach.memory,
    `${attach.source}#arm64-vcpu=${attach.vcpu}`,
    USERSPACE_JIT_CACHE_BYTES,
    jitPolicy,
    "userspace-arm64",
  );
  const execution = new AndroidArm64Execution(
    { instance, memory: attach.memory, core },
    attach.jitTier === "tier2" ? 2 : 1,
    false,
    undefined,
    { vcpu: attach.vcpu, compilerHost: createInlineJitCompilerHost() },
  );
  try {
    while (call(instance, "oxidevm_userspace_smp_is_stopped") === 0) {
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
