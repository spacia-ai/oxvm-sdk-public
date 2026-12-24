import { equalBytes } from "../equal-bytes.js";
import { VMError } from "../errors.js";
import type { UserspaceRunResult } from "../userspace-abi.js";
import { MAX_ARM64_DISPATCHES_PER_ACTION, type AndroidArm64ExecutionProfile } from "../userspace-protocol.js";
import {
  ARM64_COMPILATION_FIELDS, ARM64_COMPILATION_PROTECTION_FIELDS, ARM64_COMPILATION_SOURCE_FIELDS,
  ARM64_SELECTION_MISS_FIELDS,
  decodeArm64CompilationProfile, type Arm64CompilationProfile, type Arm64CompilerTiming,
} from "../protocol/userspace-arm64-compilation.js";
import { JitCompilerClient, browserJitCompilerHost, type JitCompilerHost } from "./control/jit-compiler-client.js";
import { JitCompileGovernor } from "./control/jit-compile-governor.js";
import type { JitCodeUnit } from "./control/jit-code-budget.js";
import { type SharedCompiledModuleCache, wasmModuleContentKey } from "./userspace-vcpu-protocol.js";
import type { JitTranslatorClient } from "./control/jit-translator-client.js";
import type { Core } from "./control/core.js";
import { JitModuleFailure, engineJitCall, jitDegradationWarning, recordJitFailure } from "./control/jit-health.js";
import { jitLinkSignature, linkJitModules, MAX_LINKED_BYTES } from "./control/jit-link.js";
import { assertUserspaceStatus, callUserspaceU32, callUserspaceU64 } from "./userspace-exports.js";
import { Arm64CodeReuse, type CompiledArm64Member } from "./userspace-android-arm64-code.js";
import { Arm64ResidentDispatcher, type ResidentDispatch } from "./userspace-android-arm64-resident.js";

const PROFILE_ABI = 4;
const PROFILE_CHECKPOINT_ABI = 5;
const CONTEXT_VERSION = 31;
const CONTEXT_BYTES = 2_114_704;
const PROGRAM_COUNTER = 256;
const RETIRED = 264;
const FAULT_ADDRESS = 280;
const INLINE_PENDING = 1_024;
const MAX_ACTION_STEPS = 16_000_000;
const FAST_SYSCALL_CHAIN_MIN_STEPS = 100_000;
const MAX_FAST_SYSCALL_CHAINS = 256;
const FAST_SYSCALL_CHAIN_MILLISECONDS = 4;
const BUDGET_RENEWAL_MIN_PERMITTED = 1_000_000;
const BUDGET_RENEWAL_MILLISECONDS = 8;
const MAX_INTERPRETER_STEPS = 4_096;
/** Maximum resident table dispatches while background compiles are in flight so hot Tier-1 loops
 *  install newly compiled Tier-2 modules promptly. */
const RESIDENT_DISPATCH_SLICE = 4_096;
/** Larger resident dispatch slice when no compiler batches are pending or ready, avoiding
 *  unnecessary JS round-trips during warm syscall/event-loop bursts. */
const RESIDENT_DISPATCH_IDLE_SLICE = 32_768;
/** Minimum slice duration (ms) before yielding early while running translated ARM64 JIT code.
 *  `hasDeliveredResults()` settles already-received batches inline without yielding; keeping a
 *  2 ms yield floor balances Run 1/2 Tier-2 installation latency against Run 3 yield overhead. */
const RESULT_READY_JIT_YIELD_MILLISECONDS = 2;
/** Minimum slice duration (ms) before yielding early while stuck interpreting pending translations. */
const RESULT_READY_INTERPRETED_YIELD_MILLISECONDS = 1;
const MAX_COMPILER_MEMBERS = 64;
const IDLE_SEAL_MILLISECONDS = 0.4;
const ELEVATED_REUSE_TRIM_BYTES = 4 * 1024 * 1024;
const SELECTED_TRANSLATION = 0x8000_0000;
const CONTINUE = 0;
const TRACE_EDGE_MISS = 12;
const SUPERVISOR_CALL = 11;
const PRCTL = 167;
const NO_PROCESS = 0;
const PROCESS_EXIT = 0x100;

interface EngineBinding {
  readonly instance: WebAssembly.Instance;
  readonly memory: WebAssembly.Memory;
}

function enableDirectPageCache(instance: WebAssembly.Instance, direction: "read" | "write"): void {
  const enable = `oxidevm_userspace_arm64_probe_enable_${direction}_page_cache`;
  if (instance.exports[enable] !== undefined) {
    assertUserspaceStatus(callUserspaceU32(instance, enable), `enable ARM64 direct ${direction} TLB`);
  }
}

interface CompilerRequest {
  readonly ids: readonly number[];
  readonly compilerId: number;
  readonly wasmBytes: number;
  readonly estimatedBytes: number;
  readonly submittedAt: number;
  readonly timingSubmittedAt: number | undefined;
  readonly sources: readonly Uint8Array[] | undefined;
  readonly sharedKeys: readonly string[] | undefined;
  readonly linkedBytes: number | null;
}

function androidProfileVersion(instance: Pick<WebAssembly.Instance, "exports">): number {
  const version = "oxidevm_userspace_android_arm64_api_version";
  return typeof instance.exports[version] === "function" ? callUserspaceU32(instance, version) : 0;
}

export function mountAndroidArm64(instance: Pick<WebAssembly.Instance, "exports">, length: number, memoryMiB: number): void {
  const profile = androidProfileVersion(instance);
  if ((profile !== PROFILE_ABI && profile !== PROFILE_CHECKPOINT_ABI)
    || callUserspaceU32(instance, "oxidevm_userspace_arm64_probe_abi_version") !== CONTEXT_VERSION) {
    throw new VMError("FEATURE_NOT_AVAILABLE", "This engine does not support the Android ARM64 profile");
  }
  assertUserspaceStatus(callUserspaceU32(instance, "oxidevm_userspace_mount_android_arm64",
    length, memoryMiB, 37, 4096), "mount Android ARM64");
}

export function assertAndroidCheckpointSupport(instance: Pick<WebAssembly.Instance, "exports">): void {
  if (androidProfileVersion(instance) !== PROFILE_CHECKPOINT_ABI) {
    throw new VMError("FEATURE_NOT_AVAILABLE", "This Android ARM64 engine does not include checkpoint support", { reason: "snapshot-incompatible" });
  }
}

/** Runs bounded ARM64 actions inside the existing Userspace execution worker. */
export class AndroidArm64Execution {
  readonly #compiler: JitCompilerClient;
  readonly #governor = new JitCompileGovernor();
  readonly #translator: JitTranslatorClient | undefined;
  readonly #canOffload: boolean;
  #offloadEnabled = false;
  readonly #compiled = new Map<number, CompiledArm64Member>();
  readonly #sharedLinkedInstances = new Map<
    WebAssembly.Module,
    { readonly instance: WebAssembly.Instance; readonly members: readonly WebAssembly.Exports[]; readonly unit: JitCodeUnit }
  >();
  readonly #aotPackInstances = new Map<
    string,
    { readonly instance: WebAssembly.Instance; readonly members: WebAssembly.Table; readonly unit: JitCodeUnit }
  >();
  readonly #declinedAotPacks = new Set<string>();
  #aotPackLookup: ((sha256: string) => WebAssembly.Module | undefined) | undefined;
  readonly #hasAotExports: boolean;
  #sharedModules: SharedCompiledModuleCache | undefined;
  readonly #reuse: Arm64CodeReuse | undefined;
  readonly #resident: Arm64ResidentDispatcher | undefined;
  readonly #binding: EngineBinding & { readonly core: Core };
  readonly #tier: 1 | 2;
  readonly #batched: boolean;
  readonly #smpVcpu: number | undefined;
  readonly #guestMemory64: WebAssembly.Memory | undefined;
  readonly #threadedTier0Module: WebAssembly.Module | undefined;
  readonly #compilerTiming: { -readonly [Key in keyof Arm64CompilerTiming]: number } | undefined;
  readonly #retired: [bigint, bigint, bigint] = [0n, 0n, 0n];
  #linkedBatches = 0;
  #linkedMembers = 0;
  readonly #requests = new Map<number, CompilerRequest>();
  readonly #inFlightIds = new Set<number>();
  readonly #stagedPending: number[] = [];
  #lastPolledId = 0;
  readonly #exports = new Map<string, CallableFunction>();
  readonly #oneArg: [number] = [0];
  readonly #twoArgs: [number, number] = [0, 0];
  #isPendingFn: CallableFunction | undefined;
  #setPendingBytesFn: CallableFunction | undefined;
  #importObject: WebAssembly.Imports | undefined;
  #pendingSince: number | undefined;
  #scope = 0;
  #contextView: DataView | undefined;
  #lastActionInterpreted = false;

  constructor(
    binding: EngineBinding & { readonly core: Core },
    tier: 1 | 2,
    batched: boolean,
    translator?: JitTranslatorClient,
    smp?: {
      readonly vcpu?: number;
      readonly compilerHost?: JitCompilerHost;
      readonly guestMemory64?: WebAssembly.Memory;
      readonly threadedTier0Module?: WebAssembly.Module;
    },
  ) {
    this.#binding = binding;
    this.#tier = tier;
    this.#batched = batched;
    this.#smpVcpu = smp?.vcpu;
    this.#guestMemory64 = smp?.guestMemory64 ?? binding.core.guestMemory64;
    this.#translator = batched ? translator : undefined;
    this.#canOffload = this.#translator !== undefined
      && typeof binding.instance.exports["oxidevm_userspace_arm64_probe_enable_offload"] === "function"
      && typeof binding.instance.exports["oxidevm_userspace_arm64_probe_is_pending"] === "function"
      && typeof binding.instance.exports["oxidevm_userspace_arm64_probe_set_pending_bytes"] === "function";
    this.#hasAotExports = typeof binding.instance.exports["oxidevm_userspace_arm64_probe_aot_pending_len"] === "function"
      && typeof binding.instance.exports["oxidevm_userspace_arm64_probe_aot_pending_ptr"] === "function"
      && typeof binding.instance.exports["oxidevm_userspace_arm64_probe_aot_install_slot"] === "function"
      && typeof binding.instance.exports["oxidevm_userspace_arm64_probe_aot_decline"] === "function";
    enableDirectPageCache(binding.instance, "read");
    enableDirectPageCache(binding.instance, "write");
    this.#compilerTiming = typeof binding.instance.exports["oxidevm_userspace_arm64_probe_diagnostic_resident_limit"] === "function"
      ? { submittedUnits: 0, settledUnits: 0, compiledUnits: 0, workerMilliseconds: 0,
        submitToSettlementMilliseconds: 0, instantiationMilliseconds: 0 }
      : undefined;
    this.#resident = Arm64ResidentDispatcher.open(binding.instance, binding.memory, {
      ...(this.#guestMemory64 === undefined ? {} : { guestMemory64: this.#guestMemory64 }),
      ...(smp?.threadedTier0Module === undefined ? {} : { threadedTier0Module: smp.threadedTier0Module }),
    });
    this.#threadedTier0Module = this.#resident?.threadedTier0Module ?? smp?.threadedTier0Module;
    this.#reuse = this.#resident === undefined && this.#compilerTiming === undefined
      ? undefined
      : new Arm64CodeReuse(binding.core.jitCode, 8 * 1024 * 1024);
    this.#compiler = new JitCompilerClient(smp?.compilerHost ?? browserJitCompilerHost(true));
    this.#syncOffload();
  }

  get threadedTier0Module(): WebAssembly.Module | undefined {
    return this.#threadedTier0Module;
  }

  resultReady(): boolean {
    return this.#compiler.resultReady() || this.#translator?.resultReady() === true;
  }

  /** Whether compiled results are already buffered in JS memory and can settle inline without yielding. */
  hasDeliveredResults(): boolean {
    return this.#compiler.hasResults() || this.#translator?.hasResults() === true;
  }

  /** Dual-threshold slice yield policy matching x86-64: settle promptly while interpreting pending
   *  translations, but avoid fragmenting hot JIT slices every 1 ms on background compile storms. */
  shouldYieldForCompiledModule(sliceMilliseconds: number): boolean {
    if (!this.resultReady()) return false;
    const threshold = this.#lastActionInterpreted
      ? RESULT_READY_INTERPRETED_YIELD_MILLISECONDS
      : RESULT_READY_JIT_YIELD_MILLISECONDS;
    return sliceMilliseconds >= threshold;
  }

  /** Attaches or detaches a cross-vCPU shared compiled-module cache (ADR 0032 SMP). */
  setSharedModules(cache: SharedCompiledModuleCache | undefined): void {
    this.#sharedModules = cache;
    this.#compiler.setSharedModules(cache);
  }

  /** Attaches a lookup function returning precompiled `OXAI v4` ARM64 AOT pack modules by SHA-256. */
  setAotPackLookup(lookup: ((sha256: string) => WebAssembly.Module | undefined) | undefined): void {
    this.#aotPackLookup = lookup;
  }

  /** Clears per-vCPU declined ARM64 AOT sites only when all declined packs or the full AOT
   *  prewarm queue become ready, avoiding redundant decline/retry storms per arriving pack. */
  notifyAotPackReady(sha256?: string, allCompiled = false): void {
    if (!this.#hasAotExports || typeof this.#binding.instance.exports["oxidevm_userspace_arm64_probe_aot_clear_declined"] !== "function") {
      return;
    }
    if (sha256 === undefined) {
      if (this.#declinedAotPacks.size > 0) {
        this.#declinedAotPacks.clear();
        this.#call("aot_clear_declined");
      }
      return;
    }
    const wasDeclined = this.#declinedAotPacks.delete(sha256);
    if (allCompiled || (wasDeclined && this.#declinedAotPacks.size === 0)) {
      this.#declinedAotPacks.clear();
      this.#call("aot_clear_declined");
    }
  }

  profile(): AndroidArm64ExecutionProfile {
    const [interpreter, tier1, tier2] = this.#retired;
    const compilation = this.#compilationProfile();
    return {
      interpreter, tier1, tier2, linkedBatches: this.#linkedBatches, linkedMembers: this.#linkedMembers,
      ...(this.#resident === undefined ? {} : { residentDispatch: this.#resident.profile() }),
      ...(compilation === undefined ? {} : { compilation }),
    };
  }

  #compilationProfile(): Arm64CompilationProfile | undefined {
    const name = "oxidevm_userspace_arm64_probe_compilation_metric";
    const { instance } = this.#binding;
    if (instance.exports[name] === undefined) return undefined;
    const metric = (index: number) => callUserspaceU64(instance, name, index);
    const profile = Object.fromEntries(ARM64_COMPILATION_FIELDS.map((field, index) => [field, Number(metric(index))]));
    const sourceStart = ARM64_COMPILATION_FIELDS.length;
    const distinctRoots = metric(sourceStart);
    const sourceActivity = distinctRoots === 0xffff_ffff_ffff_ffffn ? undefined
      : Object.fromEntries(ARM64_COMPILATION_SOURCE_FIELDS.map((field, index) => [
        field, Number(index === 0 ? distinctRoots : metric(sourceStart + index)),
      ]));
    const protectionStart = sourceStart + ARM64_COMPILATION_SOURCE_FIELDS.length;
    const protectedBindings = metric(protectionStart);
    const protectedRetention = protectedBindings === 0xffff_ffff_ffff_ffffn ? undefined
      : Object.fromEntries(ARM64_COMPILATION_PROTECTION_FIELDS.map((field, index) => [
        field, Number(index === 0 ? protectedBindings : metric(protectionStart + index)),
      ]));
    const selectionStart = protectionStart + ARM64_COMPILATION_PROTECTION_FIELDS.length;
    const selectionMisses = profile["version"] === 2 ? Object.fromEntries(
      ARM64_SELECTION_MISS_FIELDS.map((field, index) => [field, Number(metric(selectionStart + index))]),
    ) : undefined;
    const compilerTiming = this.#compilerTiming;
    return decodeArm64CompilationProfile({
      ...profile,
      ...(sourceActivity === undefined ? {} : { sourceActivity }),
      ...(compilerTiming === undefined ? {} : { compilerTiming }),
      ...(protectedRetention === undefined ? {} : { protectedRetention }),
      ...(selectionMisses === undefined ? {} : { selectionMisses }),
    });
  }

  startTranslator(module: WebAssembly.Module): void {
    if (this.#batched) this.#translator?.start(module, this.#binding.memory);
  }

  restartAfterRestore(module: WebAssembly.Module | undefined, deferTranslator = false): AndroidArm64Execution {
    this.dispose();
    if (!deferTranslator && this.#batched && module !== undefined) this.#translator?.start(module, this.#binding.memory);
    return new AndroidArm64Execution(
      this.#binding,
      this.#tier,
      this.#batched,
      this.#translator,
      {
        ...(this.#smpVcpu === undefined ? {} : { vcpu: this.#smpVcpu }),
        ...(this.#guestMemory64 === undefined ? {} : { guestMemory64: this.#guestMemory64 }),
        ...(this.#threadedTier0Module === undefined ? {} : { threadedTier0Module: this.#threadedTier0Module }),
      },
    );
  }

  dispose(): void {
    if (this.#offloadEnabled) {
      this.#offloadEnabled = false;
      this.#call("enable_offload", 0);
    }
    this.#translator?.dispose();
    this.#compiler.dispose();
    for (const request of this.#requests.values()) {
      this.#binding.core.jitCode.releaseReservation(request.estimatedBytes);
    }
    this.#requests.clear();
    this.#inFlightIds.clear();
    this.#governor.reset();
    this.#clearCompiled();
  }

  #clearCompiled(): void {
    this.#resetPendingScan();
    this.#resident?.clear();
    for (const { unit } of this.#compiled.values()) this.#binding.core.jitCode.releaseMember(unit);
    this.#compiled.clear();
    this.#sharedLinkedInstances.clear();
    this.#aotPackInstances.clear();
    this.#declinedAotPacks.clear();
    this.#reuse?.clear();
  }

  #syncBindingScope(): void {
    const scope = this.#call("binding_scope");
    if (this.#scope === scope) return;
    this.#clearCompiled();
    this.#scope = scope;
  }

  run(steps: number): { readonly result: UserspaceRunResult; readonly retired: number } {
    const targetSteps = Math.min(steps, MAX_ACTION_STEPS);
    const allowFastSyscallChain = targetSteps >= FAST_SYSCALL_CHAIN_MIN_STEPS;
    const runStarted = performance.now();
    let settled = false;
    let totalRetired = 0;
    let sliceInterpreted = 0n;
    let sliceTranslated = 0n;
    let dispatch = 0;
    let fastSyscalls = 0;
    let context = 0;
    while (totalRetired < targetSteps && dispatch < MAX_ARM64_DISPATCHES_PER_ACTION) {
      const permitted = this.#call("execution_budget", targetSteps - totalRetired);
      if (permitted === 0) {
        const result = this.#processBoundary(this.#call("exit_status"));
        const retired = result.kind === "native-yield"
          ? totalRetired + Number(result.work)
          : totalRetired;
        return { result, retired };
      }
      if (!settled) {
        this.#settleCompilation();
        settled = true;
      }

      if (context === 0) context = this.#call("context_ptr");
      const start = this.#context(context).getBigUint64(RETIRED, true);
      let before = start;
      let secondaryPendingInstallRetry = false;
      for (; ; ) {
        dispatch += 1;
        const remaining = permitted - Number(before - start);
        if (this.#smpVcpu !== undefined
          && callUserspaceU32(this.#binding.instance, "oxidevm_userspace_vcpu_enter_guest", this.#smpVcpu) !== 0) {
          return { result: { kind: "step-limit" }, retired: totalRetired + Number(before - start) };
        }
        let status: number;
        let prefix: bigint | undefined;
        let tier: 1 | 2 | undefined;
        let resident: ResidentDispatch | undefined;
        let settledSecondaryPending = false;
        let settledAotPending = false;
        try {
          const selection = this.#call("interpret_until_translation", remaining, this.#tier);
          status = selection;
          if (selection >= SELECTED_TRANSLATION) {
            secondaryPendingInstallRetry = false;
            const id = selection - SELECTED_TRANSLATION;
            prefix = this.#context(context).getBigUint64(RETIRED, true) - before;
            if (prefix < 0n || prefix >= BigInt(remaining)) throw new VMError("PROTOCOL_ERROR", "ARM64 dispatch has no remaining instruction budget");
            const translatedBudget = remaining - Number(prefix);
            if (this.#resident !== undefined) {
              const dispatchCap = this.#requests.size === 0
                && this.#stagedPending.length === 0
                && !this.hasDeliveredResults()
                ? RESIDENT_DISPATCH_IDLE_SLICE
                : RESIDENT_DISPATCH_SLICE;
              const sliceLimit = Math.min(dispatchCap, MAX_ARM64_DISPATCHES_PER_ACTION - dispatch + 1);
              resident = this.#resident.run(context, translatedBudget, this.#tier, id, sliceLimit);
              status = resident.status;
              dispatch += resident.dispatches - 1;
            } else {
              const code = this.#compiled.get(id);
              if (code === undefined) throw new VMError("PROTOCOL_ERROR", "ARM64 dispatch selected an invalid binding", { id });
              status = callUserspaceU32(code, "run", context, translatedBudget);
              const finished = this.#call("finish_translation", id, status);
              if (finished !== 1 && (finished !== 2 || this.#tier !== 2)) {
                throw new VMError("PROTOCOL_ERROR", "ARM64 dispatch did not settle its translation", { id, tier: finished });
              }
              tier = finished;
            }
          } else if (status === CONTINUE && this.#context(context).getBigUint64(RETIRED, true) === before) {
            if (this.#hasAotExports && this.#aotPackLookup !== undefined && this.#call("aot_pending_len") > 0) {
              settledAotPending = true;
            } else if (
              this.#smpVcpu !== undefined
              && this.#smpVcpu > 0
              && !secondaryPendingInstallRetry
              && (this.#stagedPending.length > 0 || this.#context(context).getUint32(INLINE_PENDING, true) > 0)
            ) {
              // Secondary vCPUs install shared-catalog hits synchronously (zero compile via
              // `SecondarySharedModules`), so settle pending inline translations immediately instead
              // of burning interpreter steps before re-dispatching.
              settledSecondaryPending = true;
              secondaryPendingInstallRetry = true;
            } else {
              secondaryPendingInstallRetry = false;
              // Submission retires no work. Advance until a real guest boundary while it compiles.
              status = this.#call("interpret", Math.min(remaining, MAX_INTERPRETER_STEPS));
            }
          } else {
            secondaryPendingInstallRetry = false;
          }
        } finally {
          if (this.#smpVcpu !== undefined) {
            callUserspaceU32(this.#binding.instance, "oxidevm_userspace_vcpu_exit_guest", this.#smpVcpu);
          }
        }
        if (settledAotPending) {
          this.#settleAotPending();
          if (dispatch < MAX_ARM64_DISPATCHES_PER_ACTION) continue;
        }
        if (settledSecondaryPending) {
          this.#submitCompilation(true);
          this.#settleCompilation();
          if (dispatch < MAX_ARM64_DISPATCHES_PER_ACTION) continue;
        }
        // Drain any AOT binding queued after non-zero progress (e.g. a cold AOT miss exited
        // `resident.run()` or `interpret_until_translation()`), so hot AOT sites never stall
        // in `pending` and starve both AOT binding and dynamic JIT compilation.
        if (this.#hasAotExports && this.#aotPackLookup !== undefined && this.#call("aot_pending_len") > 0) {
          this.#settleAotPending();
        }
        const isBoundary = status !== CONTINUE && status !== TRACE_EDGE_MISS;
        const after = this.#context(context).getBigUint64(RETIRED, true);
        const retired = after - before;
        if (this.#stagedPending.length > 0 || this.#context(context).getUint32(INLINE_PENDING, true) > 0) {
          this.#submitCompilation(retired === 0n);
        } else {
          this.#pendingSince = undefined;
        }
        if (retired < (prefix ?? 0n) || retired > BigInt(remaining)) {
          throw new VMError("PROTOCOL_ERROR", "ARM64 execution exceeded its instruction budget");
        }
        const interpretedPrefix = prefix ?? retired;
        if (resident !== undefined) {
          if (resident.tier1 + resident.tier2 + resident.interpreted !== retired - interpretedPrefix) {
            throw new VMError("PROTOCOL_ERROR", "ARM64 resident dispatch returned inconsistent retirement counts");
          }
          const stepInterpreted = interpretedPrefix + resident.interpreted;
          const stepTranslated = resident.tier1 + resident.tier2;
          this.#retired[0] += stepInterpreted;
          this.#retired[1] += resident.tier1;
          this.#retired[2] += resident.tier2;
          sliceInterpreted += stepInterpreted;
          sliceTranslated += stepTranslated;
        } else {
          this.#retired[0] += interpretedPrefix;
          sliceInterpreted += interpretedPrefix;
          if (tier !== undefined) {
            const stepTranslated = retired - interpretedPrefix;
            this.#retired[tier] += stepTranslated;
            sliceTranslated += stepTranslated;
          }
        }
        this.#lastActionInterpreted = retired === 0n || sliceInterpreted > sliceTranslated;
        if (this.hasDeliveredResults()) {
          this.#settleCompilation();
        }
        const yieldThreshold = this.#lastActionInterpreted
          ? RESULT_READY_INTERPRETED_YIELD_MILLISECONDS
          : RESULT_READY_JIT_YIELD_MILLISECONDS;
        const readyYield = this.resultReady()
          && performance.now() - runStarted >= yieldThreshold;
        // Renew large ADR 0013 resync-capped budgets inside one action while keeping exact
        // `execution_budget` resync/preemption/signal checks at every segment boundary.
        if (!isBoundary && Number(retired) === remaining && permitted >= BUDGET_RENEWAL_MIN_PERMITTED
          && dispatch < MAX_ARM64_DISPATCHES_PER_ACTION && !readyYield) {
          totalRetired += Number(after - start);
          if (totalRetired < targetSteps && performance.now() - runStarted < BUDGET_RENEWAL_MILLISECONDS) {
            break;
          }
          return { result: this.#complete(status, context), retired: totalRetired };
        }
        // Only dispatch again inside the same engine scheduling budget. Yield once a compiled batch
        // finishes and this action has run at least `RESULT_READY_YIELD_MILLISECONDS`, matching the
        // outer slice loop so `resultReady()` does not force rapid early yields on every batch.
        if (isBoundary || retired === 0n
          || Number(retired) === remaining || dispatch === MAX_ARM64_DISPATCHES_PER_ACTION
          || readyYield) {
          const result = this.#complete(status, context);
          if (
            allowFastSyscallChain
            && (status === SUPERVISOR_CALL || status === 1)
            && result.kind === "step-limit"
            && fastSyscalls < MAX_FAST_SYSCALL_CHAINS
            && dispatch < MAX_ARM64_DISPATCHES_PER_ACTION
            && !readyYield
            && performance.now() - runStarted < FAST_SYSCALL_CHAIN_MILLISECONDS
          ) {
            fastSyscalls += 1;
            totalRetired += Number(after - start);
            if (totalRetired < targetSteps) break;
          }
          // Keep packing batches across fast synchronous syscalls; flush when blocking or exiting.
          if (result.kind !== "step-limit"
            && (this.#stagedPending.length > 0 || this.#context(context).getUint32(INLINE_PENDING, true) > 0)) {
            this.#submitCompilation(true);
          }
          return { result, retired: totalRetired + Number(after - start) };
        }
        before = after;
      }
    }
    return { result: { kind: "step-limit" }, retired: totalRetired };
  }

  #settleAotPending(): boolean {
    const lookup = this.#aotPackLookup;
    const resident = this.#resident;
    if (!this.#hasAotExports || lookup === undefined || resident === undefined) return false;
    let installedAny = false;
    for (;;) {
      const length = this.#call("aot_pending_len");
      if (length === 0) return installedAny;
      if (length !== 64) {
        throw new VMError("PROTOCOL_ERROR", "ARM64 AOT pending record length is invalid", { length });
      }
      const ptr = this.#call("aot_pending_ptr");
      this.#checkRange(ptr, length);
      const bytes = new Uint8Array(this.#binding.memory.buffer, ptr, length);
      const view = new DataView(this.#binding.memory.buffer, ptr, length);
      if (
        bytes[0] !== 0x4f || bytes[1] !== 0x58 || bytes[2] !== 0x41 || bytes[3] !== 0x41
        || view.getUint16(4, true) !== 1 || view.getUint16(6, true) !== 64
      ) {
        throw new VMError("PROTOCOL_ERROR", "ARM64 AOT pending record header is invalid");
      }
      const id = view.getUint32(8, true);
      const memberIndex = view.getUint16(12, true);
      const memberCount = view.getUint16(14, true);
      const imageBase = view.getBigUint64(16, true);
      let packSha256 = "";
      for (let i = 24; i < 56; i += 1) {
        packSha256 += (bytes[i] ?? 0).toString(16).padStart(2, "0");
      }
      const packByteLength = view.getUint32(56, true);
      const module = lookup(packSha256);
      if (module === undefined) {
        this.#declinedAotPacks.add(packSha256);
        this.#call("aot_decline", id);
        continue;
      }
      const instanceKey = `${packSha256}:${imageBase.toString(16)}`;
      let bound = this.#aotPackInstances.get(instanceKey);
      const meter = this.#binding.core.jitCode;
      if (bound === undefined || bound.unit.state === "reclaimed") {
        const estimatedBytes = meter.estimate(packByteLength);
        this.#reuse?.trimFor(estimatedBytes);
        if (meter.admit(estimatedBytes) !== null) {
          this.#call("aot_decline", id);
          continue;
        }
        try {
          const baseImports = this.#imports();
          const instance = engineJitCall("instantiation", () => new WebAssembly.Instance(module, {
            env: {
              ...baseImports["env"],
              image_base: new WebAssembly.Global({ value: "i64", mutable: false }, imageBase),
            },
          }));
          const members: unknown = instance.exports["member_table"];
          if (!(members instanceof WebAssembly.Table) || members.length !== memberCount) {
            throw new VMError("PROTOCOL_ERROR", "ARM64 AOT pack member_table is invalid");
          }
          const unit = meter.register(instance, estimatedBytes);
          bound = { instance, members, unit };
          this.#aotPackInstances.set(instanceKey, bound);
        } catch {
          this.#call("aot_decline", id);
          continue;
        } finally {
          meter.releaseReservation(estimatedBytes);
        }
      }
      const fn: unknown = bound.members.get(memberIndex);
      if (typeof fn !== "function") {
        this.#call("aot_decline", id);
        continue;
      }
      this.#syncBindingScope();
      const released = resident.installAot(id, fn);
      if (released === undefined) continue;
      this.#releaseCompiledBinding(released);
      if (released !== 0) this.#drainReleasedBindings();
      this.#compiled.set(id, { exports: { run: fn }, instance: bound.instance, unit: bound.unit });
      meter.addMember(bound.unit);
      installedAny = true;
    }
  }

  #resetPendingScan(): void {
    this.#stagedPending.length = 0;
    this.#lastPolledId = 0;
  }

  #fillStagedPending(limit: number): readonly number[] {
    if (this.#inFlightIds.size === 0 && this.#stagedPending.length === 0) {
      this.#lastPolledId = 0;
    }
    let cursor = this.#lastPolledId;
    while (this.#stagedPending.length < limit) {
      const next = cursor === 0 ? this.#call("pending_translation") : this.#call("pending_after", cursor);
      if (next === 0) break;
      if (cursor !== 0 && next <= cursor) throw new VMError("PROTOCOL_ERROR", "ARM64 compilation IDs are out of order");
      cursor = next;
      this.#lastPolledId = next;
      if (!this.#inFlightIds.has(next)) this.#stagedPending.push(next);
    }
    return this.#stagedPending;
  }

  #submitCompilation(forceFlush: boolean): void {
    const meter = this.#binding.core.jitCode;
    const budgetBytes = meter.budget?.budgetBytes;
    const deadRatio = budgetBytes !== undefined && budgetBytes > 0 ? meter.deadBytes / budgetBytes : 0;
    for (; ; ) {
      let oldestSubmittedAt: number | undefined;
      for (const req of this.#requests.values()) {
        oldestSubmittedAt = oldestSubmittedAt === undefined
          ? req.submittedAt
          : Math.min(oldestSubmittedAt, req.submittedAt);
      }
      const pacing = this.#governor.evaluate(this.#requests.size, oldestSubmittedAt, deadRatio);
      if (pacing.shouldTrimReuse) {
        this.#reuse?.trimTo(ELEVATED_REUSE_TRIM_BYTES);
      }
      if (!forceFlush && !pacing.allowSubmit) return;
      if (this.#requests.size >= pacing.maxInFlight) return;
      const scanLimit = this.#batched ? MAX_COMPILER_MEMBERS : 1;
      const pendingIds = this.#fillStagedPending(scanLimit);
      const firstId = pendingIds[0];
      if (firstId === undefined) {
        this.#pendingSince = undefined;
        return;
      }
      if (this.#binding.core.jitHealth.state !== "active" || !this.#compiler.accepts()) {
        this.#stagedPending.shift();
        this.#discard(firstId);
        return;
      }
      if (this.#batched && !forceFlush) {
        const now = performance.now();
        this.#pendingSince ??= now;
        if (this.#requests.size > 0) {
          if (pendingIds.length < pacing.minPipelinedBatch) return;
        } else if (pendingIds.length < pacing.minIdleBatch && now - this.#pendingSince < IDLE_SEAL_MILLISECONDS) {
          return;
        }
      }
      this.#pendingSince = undefined;
      if (this.#reuse !== undefined) this.#syncBindingScope();
      const ids: number[] = [];
      const modules: Uint8Array<ArrayBuffer>[] = [];
      const skipped: number[] = [];
      let signature: string | null = null;
      let fastFrame: FastArm64ModuleFrame | undefined;
      let totalBytes = 0;
      for (const candidateId of pendingIds) {
        const length = this.#call("module_len", candidateId);
        if (length === 0) continue; // Abandoned across address-space switch.
        const view = this.#moduleViewWithLength(candidateId, length);
        if (this.#tryReuse(candidateId, view)) continue;
        if (ids.length === 0) {
          ids.push(candidateId);
          const copy = view.slice();
          modules.push(copy);
          totalBytes = copy.byteLength;
          signature = this.#batched ? jitLinkSignature(copy) : null;
          if (signature !== null) fastFrame = extractFastArm64Frame(copy);
          continue;
        }
        if (signature === null || totalBytes + view.byteLength > MAX_LINKED_BYTES) {
          skipped.push(candidateId);
          continue;
        }
        const sameSig = (fastFrame !== undefined && matchesFastArm64Frame(view, fastFrame))
          || jitLinkSignature(view) === signature;
        if (!sameSig) {
          skipped.push(candidateId);
          continue;
        }
        totalBytes += view.byteLength;
        ids.push(candidateId);
        modules.push(view.slice());
      }
      this.#stagedPending.length = 0;
      for (const id of skipped) this.#stagedPending.push(id);
      const headId = ids[0];
      const first = modules[0];
      if (headId === undefined || first === undefined) continue;
      const linked = ids.length > 1 ? linkJitModules(this.#binding.core, modules) : undefined;
      if (linked === undefined && ids.length > 1) {
        for (let index = ids.length - 1; index >= 1; index -= 1) {
          const remainingId = ids[index];
          if (remainingId !== undefined) this.#stagedPending.unshift(remainingId);
        }
      }
      const submittedIds = linked === undefined ? [headId] : ids;
      const bytes = linked ?? first;
      const linkedBytes = linked === undefined ? null : linked.byteLength;
      const sharedKeys = this.#sharedModules === undefined
        ? undefined
        : linked === undefined
          ? [wasmModuleContentKey(first)]
          : modules.map(member => wasmModuleContentKey(member));
      // The compiler transfer detaches the standalone module's buffer. Skip caching multi-member
      // linked batches in the 8 MiB standalone LRU so each single member does not pin an entire
      // linked batch instance and churn eviction across hundreds of MiB of unique PC-bound regions.
      const sources = this.#reuse === undefined || linked !== undefined ? undefined : [first.slice()];
      const meter = this.#binding.core.jitCode;
      const wasmBytes = bytes.byteLength;
      const estimatedBytes = meter.estimate(wasmBytes);
      const timing = this.#compilerTiming;
      const submittedAt = performance.now();
      const timingSubmittedAt = timing === undefined ? undefined : submittedAt;
      this.#reuse?.trimFor(estimatedBytes);
      const refusal = meter.admit(estimatedBytes);
      if (refusal !== null) {
        if (refusal === "unreclaimed-code") this.#governor.recordUnreclaimedRefusal();
        for (const rejected of submittedIds) this.#discard(rejected);
        return;
      }
      let compilerId: number;
      try {
        compilerId = this.#compiler.submit(bytes);
      } catch (error) {
        meter.releaseReservation(estimatedBytes);
        throw error;
      }
      if (linked !== undefined) {
        this.#linkedBatches += 1;
        this.#linkedMembers += submittedIds.length;
      }
      if (timing !== undefined) timing.submittedUnits += 1;
      for (const submitted of submittedIds) this.#inFlightIds.add(submitted);
      this.#requests.set(compilerId, {
        ids: submittedIds,
        compilerId,
        wasmBytes,
        estimatedBytes,
        submittedAt,
        timingSubmittedAt,
        sources,
        sharedKeys,
        linkedBytes,
      });
    }
  }

  #moduleViewWithLength(id: number, length: number): Uint8Array<ArrayBuffer> {
    const pointer = this.#call("module_ptr", id);
    this.#checkRange(pointer, length);
    return new Uint8Array(this.#binding.memory.buffer, pointer, length);
  }

  #syncOffload(): void {
    const translator = this.#translator;
    if (!this.#canOffload || translator === undefined) return;
    if (translator.state === "running" && !this.#offloadEnabled) {
      assertUserspaceStatus(this.#call("enable_offload", 1), "enable ARM64 off-thread emission");
      this.#offloadEnabled = true;
    } else if (translator.state === "unavailable" && this.#offloadEnabled) {
      this.#offloadEnabled = false;
      this.#call("enable_offload", 0);
    } else if (translator.state === "failed") {
      if (this.#offloadEnabled) {
        this.#offloadEnabled = false;
        this.#call("enable_offload", 0);
      }
      throw new VMError("VM_FAULT", "ARM64 JIT translator worker failed", translator.failure);
    }
  }

  #settleOffloaded(): void {
    this.#syncOffload();
    const translator = this.#translator;
    if (translator === undefined || !translator.hasResults()) return;
    const meter = this.#binding.core.jitCode;
    const timing = this.#compilerTiming;
    for (const reply of translator.take()) {
      if (reply.kind === "untranslated") {
        const id = Number(reply.id);
        if (this.#call("is_pending", id) !== 0) this.#discard(id);
        continue;
      }
      const memberCount = reply.members.length;
      const ids = new Array<number>(memberCount);
      const live = new Array<boolean>(memberCount);
      let anyLive = false;
      for (let index = 0; index < memberCount; index += 1) {
        const id = Number(reply.members[index]?.id ?? 0n);
        ids[index] = id;
        const isLive = this.#isPending(id);
        live[index] = isLive;
        if (isLive) anyLive = true;
      }
      if (!anyLive) continue;
      if (this.#binding.core.jitHealth.state !== "active") {
        for (const [index, id] of ids.entries()) if (live[index] === true) this.#discard(id);
        continue;
      }
      const rawBytes = reply.linkedBytes ?? reply.members[0]?.artifact.moduleLength ?? 0;
      this.#governor.recordCompile(rawBytes, reply.compileMilliseconds);
      const estimatedBytes = meter.estimate(rawBytes);
      this.#reuse?.trimFor(estimatedBytes);
      const refusal = meter.admit(estimatedBytes);
      if (refusal !== null) {
        if (refusal === "unreclaimed-code") this.#governor.recordUnreclaimedRefusal();
        for (const [index, id] of ids.entries()) if (live[index] === true) this.#discard(id);
        continue;
      }
      let compiled: { instance: WebAssembly.Instance; members: readonly WebAssembly.Exports[] };
      try {
        const startedAt = timing === undefined ? undefined : performance.now();
        compiled = this.#bind(reply.module, ids.length);
        if (timing !== undefined && startedAt !== undefined) {
          timing.submittedUnits += 1;
          timing.settledUnits += 1;
          timing.compiledUnits += 1;
          timing.workerMilliseconds += reply.compileMilliseconds;
          timing.instantiationMilliseconds += Math.max(0, performance.now() - startedAt);
        }
      } catch (error) {
        meter.releaseReservation(estimatedBytes);
        if (!(error instanceof JitModuleFailure)) throw error;
        for (const [index, id] of ids.entries()) if (live[index] === true) this.#discard(id);
        const { jitHealth, runtimeEpoch } = this.#binding.core;
        const degradation = recordJitFailure(jitHealth, {
          phase: error.phase, generation: runtimeEpoch, cacheKey: BigInt(ids[0] ?? 0), error: error.engineError,
        });
        if (degradation !== undefined) console.warn("OxideVM JIT degraded", jitDegradationWarning("userspace", degradation));
        continue;
      }
      meter.releaseReservation(estimatedBytes);
      if (reply.linkedBytes !== null) {
        this.#linkedBatches += 1;
        this.#linkedMembers += ids.length;
        if (this.#sharedModules !== undefined && reply.members.length >= 2) {
          this.#sharedModules.publishLinkedBatch?.(
            reply.members.map(member => member.contentKey),
            reply.module,
            reply.linkedBytes,
          );
        }
      } else if (this.#sharedModules !== undefined) {
        const only = reply.members[0];
        if (only !== undefined) this.#sharedModules.publishKey(only.contentKey, reply.module);
      }
      this.#syncBindingScope();
      const { instance, members } = compiled;
      const unit = meter.register(instance, estimatedBytes);
      for (let index = 0; index < memberCount; index += 1) {
        const id = ids[index];
        const exports = members[index];
        if (id === undefined || exports === undefined || live[index] !== true) continue;
        const memberBytes = reply.members[index]?.artifact.moduleLength ?? 0;
        if (memberBytes > 0) this.#setPendingBytes(id, memberBytes);
        this.#installMember(id, { exports, instance, unit });
      }
    }
  }

  #settleCompilation(): void {
    this.#drainReleasedBindings();
    this.#settleOffloaded();
    const meter = this.#binding.core.jitCode;
    for (const reply of this.#compiler.take()) {
      const request = this.#requests.get(reply.id);
      if (request === undefined) continue;
      this.#requests.delete(reply.id);
      for (const id of request.ids) this.#inFlightIds.delete(id);
      meter.releaseReservation(request.estimatedBytes);
      if (reply.kind === "compiled") {
        this.#governor.recordCompile(request.wasmBytes, reply.compileMilliseconds);
      }
      const timing = this.#compilerTiming;
      if (timing !== undefined && request.timingSubmittedAt !== undefined) {
        timing.settledUnits += 1;
        timing.submitToSettlementMilliseconds += Math.max(0, performance.now() - request.timingSubmittedAt);
        if (reply.kind === "compiled") {
          timing.compiledUnits += 1;
          timing.workerMilliseconds += reply.compileMilliseconds;
        }
      }
      const live = request.ids.map(id => this.#call("module_len", id) !== 0);
      if (!live.some(Boolean)) continue;
      if (reply.kind !== "compiled") {
        for (const [index, id] of request.ids.entries()) {
          if (live[index] === true) this.#discard(id);
        }
        continue;
      }
      let compiled: { instance: WebAssembly.Instance; members: readonly WebAssembly.Exports[] };
      try {
        const startedAt = timing === undefined ? undefined : performance.now();
        compiled = this.#bind(reply.module, request.ids.length);
        if (timing !== undefined && startedAt !== undefined) {
          timing.instantiationMilliseconds += Math.max(0, performance.now() - startedAt);
        }
      } catch (error) {
        if (!(error instanceof JitModuleFailure)) throw error;
        for (const [index, id] of request.ids.entries()) {
          if (live[index] === true) this.#discard(id);
        }
        const { jitHealth, runtimeEpoch } = this.#binding.core;
        const degradation = recordJitFailure(jitHealth, {
          phase: error.phase, generation: runtimeEpoch, cacheKey: BigInt(request.ids[0] ?? 0), error: error.engineError,
        });
        if (degradation !== undefined) console.warn("OxideVM JIT degraded", jitDegradationWarning("userspace", degradation));
        continue;
      }
      if (this.#sharedModules !== undefined && request.sharedKeys !== undefined) {
        if (request.linkedBytes !== null && request.sharedKeys.length >= 2) {
          this.#sharedModules.publishLinkedBatch?.(
            request.sharedKeys,
            reply.module,
            request.linkedBytes,
          );
        } else {
          const only = request.sharedKeys[0];
          if (only !== undefined) this.#sharedModules.publishKey(only, reply.module);
        }
      }
      this.#syncBindingScope();
      const { instance, members } = compiled;
      const unit = meter.register(instance, request.estimatedBytes);
      for (const [index, id] of request.ids.entries()) {
        const exports = members[index];
        if (exports === undefined || live[index] !== true) continue;
        const member = { exports, instance, unit };
        const source = request.sources?.[index];
        if (this.#installMember(id, member) && source !== undefined) this.#reuse?.remember(source, member);
      }
    }
  }

  #tryReuse(id: number, bytes: Uint8Array): boolean {
    const member = this.#reuse?.find(bytes);
    if (member !== undefined) {
      this.#installMember(id, member);
      return true;
    }
    const shared = this.#sharedModules;
    if (shared === undefined) return false;
    const contentKey = wasmModuleContentKey(bytes);
    const entry = shared.lookupEntry?.(contentKey);
    if (entry === undefined) return false;
    const meter = this.#binding.core.jitCode;
    if (entry.kind === "linked") {
      let bound = this.#sharedLinkedInstances.get(entry.module);
      if (bound === undefined || bound.unit.state === "reclaimed") {
        const estimatedBytes = meter.estimate(entry.linkedBytes);
        this.#reuse?.trimFor(estimatedBytes);
        if (meter.admit(estimatedBytes) !== null) return false;
        try {
          const compiled = this.#bind(entry.module, entry.members);
          const unit = meter.register(compiled.instance, estimatedBytes);
          bound = { instance: compiled.instance, members: compiled.members, unit };
          if (this.#sharedLinkedInstances.size >= 2_048) {
            const oldest = this.#sharedLinkedInstances.keys().next().value;
            if (oldest !== undefined) this.#sharedLinkedInstances.delete(oldest);
          }
          this.#sharedLinkedInstances.set(entry.module, bound);
        } catch {
          return false;
        } finally {
          meter.releaseReservation(estimatedBytes);
        }
      } else {
        this.#sharedLinkedInstances.delete(entry.module);
        this.#sharedLinkedInstances.set(entry.module, bound);
      }
      const exports = bound.members[entry.memberIndex];
      if (exports === undefined) return false;
      this.#installMember(id, { exports, instance: bound.instance, unit: bound.unit });
      return true;
    }
    const estimatedBytes = meter.estimate(bytes.byteLength);
    this.#reuse?.trimFor(estimatedBytes);
    if (meter.admit(estimatedBytes) !== null) return false;
    try {
      const compiled = this.#bind(entry.module, 1);
      const exports = compiled.members[0];
      if (exports === undefined) return false;
      const unit = meter.register(compiled.instance, estimatedBytes);
      this.#installMember(id, { exports, instance: compiled.instance, unit });
      return true;
    } catch {
      return false;
    } finally {
      meter.releaseReservation(estimatedBytes);
    }
  }

  #releaseCompiledBinding(id: number): void {
    if (id === 0) return;
    const previous = this.#compiled.get(id);
    if (previous !== undefined) {
      this.#compiled.delete(id);
      this.#binding.core.jitCode.releaseMember(previous.unit);
    }
  }

  #drainReleasedBindings(): void {
    if (this.#resident !== undefined) {
      this.#resident.drainReleased(id => this.#releaseCompiledBinding(id));
      return;
    }
    for (;;) {
      const released = this.#call("released_binding");
      if (released === 0) return;
      this.#releaseCompiledBinding(released);
    }
  }

  #installMember(id: number, member: CompiledArm64Member): boolean {
    let released: number | undefined;
    if (this.#resident !== undefined) {
      released = this.#resident.install(id, member.exports);
    } else if (this.#call("install", id) === 0) {
      released = this.#call("released_binding");
    }
    if (released === undefined) return false;
    this.#releaseCompiledBinding(released);
    if (released !== 0) this.#drainReleasedBindings();
    const meter = this.#binding.core.jitCode;
    this.#compiled.set(id, member);
    meter.addMember(member.unit);
    return true;
  }

  #discard(id: number): void {
    assertUserspaceStatus(this.#call("discard_translation", id), "discard ARM64 compile");
  }

  #imports(): WebAssembly.Imports {
    const cached = this.#importObject;
    if (cached !== undefined) return cached;
    const transfer = (name: string) => {
      const exported = this.#binding.instance.exports[`oxidevm_userspace_arm64_probe_${name}`];
      if (typeof exported !== "function") throw new VMError("CORE_LOAD_FAILED", "ARM64 memory import is unavailable", { name });
      return exported;
    };
    const imports: WebAssembly.Imports = {
      env: {
        memory: this.#binding.memory,
        ...(this.#guestMemory64 === undefined ? {} : { guest_memory: this.#guestMemory64 }),
        table: this.#resident?.table ?? new WebAssembly.Table({ initial: 0, element: "anyfunc" }),
        aarch64_read: transfer("read"),
        aarch64_write: transfer("write"),
        aarch64_atomic_update: transfer("atomic_update"),
        aarch64_exclusive: transfer("exclusive"),
        aarch64_fp: transfer("fp"),
        aarch64_plain_svc: transfer("plain_svc"),
      },
    };
    this.#importObject = imports;
    return imports;
  }

  #bind(module: WebAssembly.Module, members: number): {
    instance: WebAssembly.Instance; members: readonly WebAssembly.Exports[];
  } {
    if (members === 1) {
      const [context, ...extra] = WebAssembly.Module.customSections(module, "oxidevm.aarch64.mapped");
      if (context === undefined || context.byteLength !== 8 || extra.length !== 0
        || new DataView(context).getUint32(0, true) !== CONTEXT_VERSION
        || new DataView(context).getUint32(4, true) !== CONTEXT_BYTES) {
        throw new VMError("PROTOCOL_ERROR", "Invalid compiled ARM64 context");
      }
    }
    const imports = this.#imports();
    const instance = engineJitCall("instantiation", () => new WebAssembly.Instance(module, imports));
    const { exports } = instance;
    if (members === 1) return { instance, members: [exports] };
    const table = exports["member_table"];
    if (!(table instanceof WebAssembly.Table) || table.length !== members) {
      throw new VMError("PROTOCOL_ERROR", "Invalid compiled ARM64 member table");
    }
    const entries = Array.from({ length: members }, (_, index) => {
      const run: unknown = table.get(index);
      if (typeof run !== "function") throw new VMError("PROTOCOL_ERROR", "ARM64 compilation omitted a member");
      return { run };
    });
    return { instance, members: entries };
  }

  #complete(status: number, context: number): UserspaceRunResult {
    if (status === CONTINUE || status === 1 || status === TRACE_EDGE_MISS) return { kind: "step-limit" };
    const cpu = this.#context(context);
    if (status === SUPERVISOR_CALL) {
      const number = cpu.getUint32(8 * 8, true);
      const option = number === PRCTL ? cpu.getUint32(0, true) : undefined;
      const completed = this.#call("complete_syscall");
      if (completed === 0) return { kind: "step-limit" };
      if (completed === 2) {
        const pc = (cpu.getBigUint64(PROGRAM_COUNTER, true) - 4n).toString(16);
        throw new VMError("UNSUPPORTED_SYSCALL", "Unsupported ARM64 syscall", {
          pc, number, ...(option === undefined ? {} : { option }),
        });
      }
      return this.#processBoundary(completed);
    }
    const pc = cpu.getBigUint64(PROGRAM_COUNTER, true).toString(16);
    if (status === 8) {
      throw new VMError("UNSUPPORTED_INSTRUCTION", "Unsupported ARM64 instruction", { pc, status });
    }
    const completed = this.#call("complete_fault", status);
    if (completed === 0) return { kind: "step-limit" };
    if (completed === 5 || (completed >= PROCESS_EXIT && completed <= PROCESS_EXIT + 255)) {
      return this.#processBoundary(completed);
    }
    const address = cpu.getBigUint64(FAULT_ADDRESS, true).toString(16);
    throw new VMError("VM_FAULT", "ARM64 guest execution fault", { pc, address, status });
  }

  #processBoundary(status: number): UserspaceRunResult {
    if (status === 6) {
      const work = BigInt(Math.max(1, this.#call("last_builtin_work")));
      return { kind: "native-yield", work, model: 1 };
    }
    if (status === NO_PROCESS || status === 5) return { kind: "blocked" };
    if (status >= PROCESS_EXIT && status <= PROCESS_EXIT + 255) {
      return { kind: "exit", code: status - PROCESS_EXIT };
    }
    throw new VMError("PROTOCOL_ERROR", "Invalid ARM64 process boundary", { status });
  }

  #context(pointer: number): DataView {
    const buffer = this.#binding.memory.buffer;
    const existing = this.#contextView;
    if (existing?.buffer === buffer && existing.byteOffset === pointer) return existing;
    this.#checkRange(pointer, CONTEXT_BYTES);
    const view = new DataView(buffer, pointer, CONTEXT_BYTES);
    this.#contextView = view;
    return view;
  }

  #checkRange(pointer: number, length: number): void {
    if (pointer === 0 || length === 0 || pointer + length > this.#binding.memory.buffer.byteLength) {
      throw new VMError("PROTOCOL_ERROR", "ARM64 engine returned an out-of-range record");
    }
  }

  #isPending(id: number): boolean {
    let fn = this.#isPendingFn;
    if (fn === undefined) {
      fn = this.#resolveExport("is_pending");
      this.#isPendingFn = fn;
    }
    this.#oneArg[0] = id;
    return this.#invokeU32(fn, this.#oneArg, "is_pending") !== 0;
  }

  #setPendingBytes(id: number, bytes: number): void {
    let fn = this.#setPendingBytesFn;
    if (fn === undefined) {
      fn = this.#resolveExport("set_pending_bytes");
      this.#setPendingBytesFn = fn;
    }
    this.#twoArgs[0] = id;
    this.#twoArgs[1] = bytes;
    this.#invokeU32(fn, this.#twoArgs, "set_pending_bytes");
  }

  #resolveExport(name: string): CallableFunction {
    let operation = this.#exports.get(name);
    if (operation === undefined) {
      const fullName = `oxidevm_userspace_arm64_probe_${name}`;
      const candidate = this.#binding.instance.exports[fullName];
      if (typeof candidate !== "function") {
        throw new VMError("CORE_LOAD_FAILED", `Userspace export ${fullName} is missing`);
      }
      operation = candidate;
      this.#exports.set(name, operation);
    }
    return operation;
  }

  #invokeU32(operation: CallableFunction, args: readonly (number | bigint)[], name: string): number {
    const result: unknown = Reflect.apply(operation, undefined, args);
    if (
      typeof result !== "number"
      || !Number.isInteger(result)
      || result < -0x8000_0000
      || result > 0xffff_ffff
    ) {
      throw new VMError("PROTOCOL_ERROR", `Userspace export oxidevm_userspace_arm64_probe_${name} returned an invalid value`);
    }
    return result >>> 0;
  }

  #call(name: string, ...args: readonly (number | bigint)[]): number {
    return this.#invokeU32(this.#resolveExport(name), args, name);
  }
}

interface FastArm64ModuleFrame {
  readonly header: Uint8Array;
  readonly bodyCount: number;
  readonly codeTailBytes: number;
  readonly tail: Uint8Array;
}

function readLebU32(bytes: Uint8Array, start: number): { readonly value: number; readonly next: number } | undefined {
  let value = 0;
  for (let shift = 0; shift <= 28; shift += 7) {
    const byte = bytes[start + shift / 7];
    if (byte === undefined) return undefined;
    value |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value: value >>> 0, next: start + shift / 7 + 1 };
  }
  return undefined;
}

function extractFastArm64Frame(module: Uint8Array): FastArm64ModuleFrame | undefined {
  let offset = 8;
  while (offset < module.byteLength) {
    const id = module[offset];
    const size = readLebU32(module, offset + 1);
    if (id === undefined || size === undefined || size.next + size.value > module.byteLength) return undefined;
    if (id === 10) {
      const codeEnd = size.next + size.value;
      const count = readLebU32(module, size.next);
      if (count === undefined || count.value === 0) return undefined;
      const runLength = readLebU32(module, count.next);
      if (runLength === undefined || runLength.next + runLength.value > codeEnd) return undefined;
      const afterRun = runLength.next + runLength.value;
      return {
        header: module.subarray(0, offset),
        bodyCount: count.value,
        codeTailBytes: codeEnd - afterRun,
        tail: module.subarray(afterRun),
      };
    }
    offset = size.next + size.value;
  }
  return undefined;
}

function matchesFastArm64Frame(candidate: Uint8Array, frame: FastArm64ModuleFrame): boolean {
  const codeAt = frame.header.byteLength;
  if (candidate.byteLength < codeAt + frame.tail.byteLength + 3 || candidate[codeAt] !== 10) return false;
  if (!equalBytes(candidate.subarray(0, codeAt), frame.header)) return false;
  const size = readLebU32(candidate, codeAt + 1);
  if (size === undefined || size.next + size.value > candidate.byteLength) return false;
  const codeEnd = size.next + size.value;
  const count = readLebU32(candidate, size.next);
  if (count === undefined || count.value !== frame.bodyCount) return false;
  const runLength = readLebU32(candidate, count.next);
  if (runLength === undefined) return false;
  const afterRun = runLength.next + runLength.value;
  if (codeEnd - afterRun !== frame.codeTailBytes) return false;
  return equalBytes(candidate.subarray(afterRun), frame.tail);
}
