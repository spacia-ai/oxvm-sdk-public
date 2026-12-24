import { UserspaceCheckpoints } from "./userspace-checkpoint.js";
import { createCoreEntropyImport } from "../core-abi.js";
/// <reference lib="webworker" />
import { VMError } from "../errors.js";
import { record } from "../decode.js";
import { USERSPACE_API_VERSION } from "../userspace-abi.js";
import { unsignedWasmPointer } from "../core-abi.js";
import { USERSPACE_JIT_CACHE_BYTES } from "../jit-cache.js";
import { createCore } from "./control/core.js";
import { AotRuntime } from "./control/aot-runtime.js";
import { JitRuntime } from "./control/jit-runtime.js";
import { browserJitCompilerHost, JitCompilerClient } from "./control/jit-compiler-client.js";
import { JitDeferredInstall } from "./control/jit-deferred-install.js";
import { JitTranslatedInstall } from "./control/jit-translated-install.js";
import { browserJitTranslatorHost, JitTranslatorClient } from "./control/jit-translator-client.js";
import { createSharedEngineMemory, importsSharedMemory, initializeFirstSharedInstance } from "./userspace-shared-engine.js";
import { userspaceJitEnginePolicy, warmUserspaceJitEntries } from "./control/jit-engine-policy.js";
import type { JitDegradation } from "./control/jit-health.js";
import { DEFAULT_JIT_INSTALL_MODE, type SystemJitInstallMode } from "../protocol/system-trace-background-compile.js";
import { callUserspaceU32 as call } from "./userspace-exports.js";
import type { ExecutionTimingMode } from "../protocol/common.js";
import {
  allocateGuestMemory64,
  createLazyMem64Imports,
  createMem64Bridge,
  createUnavailableMem64Imports,
} from "./memory64-support.js";

export interface InstantiateRuntimeOptions {
  /** Force-disables `memory64` (`memory 1`) so tests and A/B benchmarks verify ADR 0033 fallback. */
  readonly disableMemory64?: boolean;
}

export async function instantiateRuntime(compiled: WebAssembly.Module, source: string, executionTiming: ExecutionTimingMode, jitInstall: SystemJitInstallMode = DEFAULT_JIT_INSTALL_MODE, onJitDegraded?: (degradation: JitDegradation) => void, translator: (warmEntries: boolean) => JitTranslatorClient = warmEntries => new JitTranslatorClient(browserJitTranslatorHost(warmEntries)), deferTranslator = false, target?: "android-arm64", options?: InstantiateRuntimeOptions) {
  const holder: { memory?: WebAssembly.Memory } = {};
  const unavailableDisk = () => 1;
  // The shared build runs on a memory the host creates, so a translator instance can join it.
  const sharedMemory = importsSharedMemory(compiled) ? createSharedEngineMemory(compiled) : undefined;
  const allocatedMemory64 = allocateGuestMemory64({
    shared: sharedMemory !== undefined,
    forceDisable: options?.disableMemory64 === true,
  });
  const mem64HostImports = allocatedMemory64 === undefined
    ? createUnavailableMem64Imports()
    : sharedMemory !== undefined
      ? createMem64Bridge(sharedMemory, allocatedMemory64.memory, allocatedMemory64.maxPages).imports
      : createLazyMem64Imports(() => holder.memory, allocatedMemory64.memory, allocatedMemory64.maxPages);
  const loaded = await WebAssembly.instantiate(compiled, {
    ...(sharedMemory === undefined ? {} : { env: { memory: sharedMemory } }),
    oxidevm_host: {
      entropy_fill: createCoreEntropyImport(() => holder.memory),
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
        new DataView(requireMemory(holder.memory).buffer).setBigUint64(
          unsignedWasmPointer(address),
          BigInt(Math.floor(now * 1_000_000)),
          true,
        );
        return 0;
      },
      entropy_fill: (address: number, length: number) => {
        // Wasm i32 addresses arrive signed in JS, including valid offsets above 2 GiB.
        const bytes = new Uint8Array(
          requireMemory(holder.memory).buffer,
          unsignedWasmPointer(address),
          unsignedWasmPointer(length),
        );
        // Random values cannot be written into shared memory directly.
        const chunk = bytes.buffer instanceof ArrayBuffer ? undefined : new Uint8Array(Math.min(65_536, bytes.byteLength));
        for (let offset = 0; offset < bytes.byteLength; offset += 65_536) {
          const target = bytes.subarray(offset, Math.min(offset + 65_536, bytes.byteLength));
          if (chunk === undefined) crypto.getRandomValues(target);
          else target.set(crypto.getRandomValues(chunk.subarray(0, target.byteLength)));
        }
        return 0;
      },
    },
  });
  const memoryExport = loaded.exports["memory"];
  if (!(memoryExport instanceof WebAssembly.Memory)) {
    throw new VMError("CORE_LOAD_FAILED", "Userspace Wasm memory is missing");
  }
  holder.memory = memoryExport;
  if (sharedMemory !== undefined) initializeFirstSharedInstance(loaded, sharedMemory);
  let guestMemory64: WebAssembly.Memory | undefined;
  if (
    allocatedMemory64 !== undefined
    && typeof loaded.exports["oxidevm_userspace_mem64_enable"] === "function"
  ) {
    const enableStatus = call(loaded, "oxidevm_userspace_mem64_enable", allocatedMemory64.maxPages);
    if (enableStatus === 0) {
      guestMemory64 = allocatedMemory64.memory;
    }
  }
  if (call(loaded, "oxidevm_userspace_api_version") !== USERSPACE_API_VERSION) {
    throw new VMError("CORE_LOAD_FAILED", "Userspace Wasm API is unsupported");
  }
  if (target !== "android-arm64") {
    for (const name of ["oxidevm_jit_aliases_ptr", "oxidevm_jit_aliases_len", "oxidevm_jit_aliases_ack"]) {
      if (typeof loaded.exports[name] !== "function") {
        throw new VMError("CORE_LOAD_FAILED", "Userspace JIT alias exports are missing");
      }
    }
  }
  const jitPolicy = userspaceJitEnginePolicy();
  const warmEntries = memoryExport.buffer instanceof ArrayBuffer && warmUserspaceJitEntries();
  const cacheReleaseId = source.replace(/[^A-Za-z0-9._:-]/gu, "_").slice(-96) || "userspace";
  const codeCacheScope = {
    engineReleaseId: cacheReleaseId,
    jitApiVersion: USERSPACE_API_VERSION,
    cpuKey: target === "android-arm64" ? "userspace-arm64" : "userspace-x86_64",
  };
  const aotRuntime = new AotRuntime({ mode: "userspace", codeCacheScope });
  const jitRuntime = new JitRuntime(
    executionTiming,
    aotRuntime,
    new JitDeferredInstall(
      jitInstall,
      new JitCompilerClient(browserJitCompilerHost(warmEntries, codeCacheScope)),
      jitPolicy.batch,
    ),
    onJitDegraded,
    new JitTranslatedInstall(sharedMemory === undefined ? undefined : translator(warmUserspaceJitEntries())),
  );
  jitRuntime.initialize();
  // Only a deferred install leaves the guest interpreting while a module is prepared.
  if (!deferTranslator && sharedMemory !== undefined && jitInstall !== "immediate") {
    jitRuntime.startTranslator(compiled, sharedMemory);
  }
  const core = createCore(
    record(loaded.exports, "Userspace Wasm exports"), memoryExport, source,
    USERSPACE_JIT_CACHE_BYTES, jitPolicy,
    target === "android-arm64" ? "userspace-arm64" : "userspace-x86_64",
    guestMemory64,
  );
  const checkpoints = new UserspaceCheckpoints({ instance: loaded, memory: memoryExport }, () => {
    jitRuntime.invalidate(); jitRuntime.clearCatalogBindings(core);
  });
  return {
    instance: loaded,
    core,
    memory: memoryExport,
    ...(guestMemory64 === undefined ? {} : { guestMemory64 }),
    jitRuntime,
    aotRuntime,
    checkpoints,
  };
}

function requireMemory(memory: WebAssembly.Memory | undefined): WebAssembly.Memory {
  if (memory === undefined) throw new VMError("CORE_LOAD_FAILED", "Userspace memory has not been installed"); return memory;
}
