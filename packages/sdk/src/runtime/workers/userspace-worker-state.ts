import type { JsProcessWorkers } from "./js-process/driver.js";
import type { UserspaceRuntimeProbes } from "./userspace-runtime-probes.js";
import type { ProcessAttachmentState } from "./userspace-worker-attachments.js";
import type { CoreRunExit } from "../core-abi.js";
import type { UserspaceRunResult } from "../userspace-abi.js";
import type { Core } from "./control/core.js";
import type { AotRuntime } from "./control/aot-runtime.js";
import type { JitRuntime } from "./control/jit-runtime.js";
import type { UserspaceRootPersistence } from "./userspace-root-persistence.js";
import type { UserspaceWorkspacePersistence } from "./userspace-workspace-persistence.js";
import type { UserspaceVolumePersistence } from "./userspace-volume-persistence.js";
import type { UserspaceHostService } from "./userspace-host-service.js";
import type { UserspaceCheckpoints } from "./userspace-checkpoint.js";
import { AttentionFairness } from "../host-attention.js";
import { emptyUserspaceSliceProfile, type UserspaceSliceProfile } from "../protocol/userspace-slices.js";
import { UserspaceStorageFailures } from "./userspace-storage-failures.js";
import { ACTION_STEPS_MIN } from "./userspace-run-slices.js";
import type { AndroidArm64Execution } from "./userspace-android-arm64.js";
import type { DeferredWorkerBootstrap } from "./userspace-deferred-workers.js";
import type { UserspaceVcpuPool } from "./userspace-vcpu-pool.js";
import type { VMError } from "../errors.js";

export interface RuntimeState {
  startup: "scaffold" | "ready";
  readonly instance: WebAssembly.Instance;
  readonly core: Core;
  readonly memory: WebAssembly.Memory;
  readonly guestMemory64?: WebAssembly.Memory;
  readonly jitRuntime: JitRuntime;
  readonly aotRuntime: AotRuntime;
  readonly checkpoints: UserspaceCheckpoints;
  readonly rootTreeSha256: string | undefined;
  readonly workspaceBaseSha256: string | undefined;
  smpCpus: number;
  deferredWorkers?: DeferredWorkerBootstrap;
  vcpuPool?: UserspaceVcpuPool;
  vcpuFatalError?: VMError;
  androidExecution?: AndroidArm64Execution;
  rootPersistence?: UserspaceRootPersistence;
  workspacePersistence?: UserspaceWorkspacePersistence;
  volumePersistence?: UserspaceVolumePersistence;
  jsProcesses?: JsProcessWorkers;
  runtimeProbes?: UserspaceRuntimeProbes;
  hostService?: UserspaceHostService;
  pendingResult: UserspaceRunResult | undefined;
  /** The output generation an interactive run slice last ended for (`userspace-run-slices.ts`). */
  outputYieldGeneration: bigint;
  /** The instruction budget of the next action (`actionSteps` in `userspace-run-slices.ts`). */
  actionSteps: number;
  /** Instructions the last action retired when it used up its budget; zero when it ended earlier. */
  actionRetired: number;
  /** Remaining work allowance for the interpreter before the first JIT action of a cold VM. */
  coldInterpreterWork: number;
  workerRunTurns: number;
  workerYields: number;
  workerMessages: number;
  hostRequests: number;
  hostRequestBytes: bigint;
  pendingWorkPolls: number;
  hostRequestServicePolls: number;
  outputServicePolls: number;
  exitServicePolls: number;
  timerServicePolls: number;
  /** How run slices ended (`userspace-run-loop.ts`). */
  readonly slices: UserspaceSliceProfile;
  /** Image reads answered with a guest error, with the storage owner's typed causes. */
  readonly storageFailures: UserspaceStorageFailures;
  /** The guest's share between host-attention yields. */
  readonly fairness: AttentionFairness;
  lastException: Extract<CoreRunExit, { readonly kind: "exception" }>["exception"] | undefined;
}
/** The parts of a runtime its Wasm instantiation produces (`userspace-runtime.ts`). */
export type RuntimeBinding = Pick<RuntimeState, "instance" | "core" | "memory" | "guestMemory64" | "jitRuntime" | "aotRuntime" | "checkpoints">;

/** A freshly mounted runtime with zeroed worker counters. */
export function newRuntimeState(
  binding: RuntimeBinding,
  startup: RuntimeState["startup"],
  rootTreeSha256: string | undefined,
  workspaceBaseSha256: string | undefined,
): RuntimeState {
  return {
    ...binding, startup, rootTreeSha256, workspaceBaseSha256, smpCpus: 1, pendingResult: undefined, outputYieldGeneration: -1n,
    actionSteps: ACTION_STEPS_MIN, actionRetired: 0, coldInterpreterWork: 0,
    workerRunTurns: 0, workerYields: 0, workerMessages: 0, hostRequests: 0, hostRequestBytes: 0n,
    pendingWorkPolls: 0, hostRequestServicePolls: 0, outputServicePolls: 0, exitServicePolls: 0, timerServicePolls: 0,
    slices: emptyUserspaceSliceProfile(), storageFailures: new UserspaceStorageFailures(), fairness: new AttentionFairness(), lastException: undefined,
  };
}

export interface ProcessState extends ProcessAttachmentState {
  runtime: RuntimeState;
  readonly port: MessagePort;
}
