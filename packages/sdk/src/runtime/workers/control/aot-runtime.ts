import {
  CORE_API_VERSION,
  type AotIndexExecutionMode,
  type AotIndexIsa,
  type AotIndexMember,
  type AotIndexPhase,
  type CorePendingAot,
  type DecodedAotIndex,
  decodeAotIndex,
  decodeAotMemberSpans,
  decodeCorePendingAot,
} from "../../core-abi.js";
import { USERSPACE_API_VERSION } from "../../userspace-abi.js";
import { VMError } from "../../errors.js";
import type { PreparedManagedImage } from "../../protocol.js";
import type { SystemAotStatus } from "../../protocol/system-aot.js";
import type { JitTraceInstruction } from "../../protocol/system-trace-jit.js";
import {
  type Core,
  assertStatus,
  callNumber,
  readExportedBytes,
  stage,
} from "./core.js";
import {
  AOT_COMPILER_PROTOCOL_VERSION,
  type AotCompilerRequest,
  decodeAotCompilerResponse,
} from "./aot-compiler-protocol.js";
import { validateAotPackModule } from "./aot-pack.js";
import { releaseAotPackBytes, reserveAotPackBytes } from "./jit-blocks.js";
import type { WasmCodeCacheScope } from "./wasm-code-cache.js";

export interface AotRuntimeOptions {
  readonly mode: AotIndexExecutionMode;
  readonly factory?: CompilerFactory;
  readonly codeCacheScope?: WasmCodeCacheScope | null;
  readonly maxWorkers?: number;
}

export interface AotRuntimeEnvironmentCheck {
  readonly isa?: AotIndexIsa;
  readonly flatWindowMode?: boolean;
  readonly smpCoherent?: boolean;
  readonly sharedMemory?: boolean;
  readonly arm64Instance?: WebAssembly.Instance;
}

export interface CompiledAotPackBroadcast {
  readonly sha256: string;
  readonly sourceSha256: string;
  readonly phase: AotIndexPhase;
  readonly bytes: number;
  readonly memberCount: number;
  readonly score: number;
  readonly isa: AotIndexIsa;
  readonly module: WebAssembly.Module;
}

export interface AotCatalogBroadcast {
  readonly indexBytes: Uint8Array;
  readonly isa: AotIndexIsa;
  readonly catalogGeneration: bigint;
  readonly packs: readonly CompiledAotPackBroadcast[];
}

export interface PreloadedAotPack {
  readonly sha256: string;
  readonly sourceSha256: string;
  readonly phase: Pack["phase"];
  readonly bytes: number;
  readonly memberCount: number;
  readonly score: number;
  readonly module: WebAssembly.Module;
}

interface CompilerTransport {
  postMessage(message: unknown): void;
  terminate(): void;
  addEventListener(type: "message" | "error" | "messageerror", listener: (event: Event) => void): void;
  removeEventListener(type: "message" | "error" | "messageerror", listener: (event: Event) => void): void;
}

type CompilerFactory = () => CompilerTransport;
type ReadyAot = Extract<PreparedManagedImage["aot"], { readonly kind: "ready" }>;
type Pack = ReadyAot["packs"][number];

interface CompiledPack {
  readonly descriptor: Pack;
  readonly module: WebAssembly.Module;
  readonly fetchMilliseconds: number;
  readonly hashMilliseconds: number;
  readonly compileMilliseconds: number;
  readonly beforeFirstEncounter: boolean;
}

export interface PreparedAotMember {
  readonly pending: CorePendingAot;
  readonly instance: WebAssembly.Instance;
  readonly trace: CallableFunction;
  readonly recordTrace: CallableFunction;
  readonly pack: Pack;
  readonly instructions: readonly JitTraceInstruction[];
  readonly profileModuleId: string | null;
}

const PHASE_PRIORITY: Readonly<Record<Pack["phase"], number>> = {
  command: 0,
  ready: 1,
  "first-request": 2,
  "warm-request": 3,
  rebuild: 4,
};

export function compareAotPackPriority(
  left: Pick<Pack, "phase" | "score" | "sha256">,
  right: Pick<Pack, "phase" | "score" | "sha256">,
): number {
  return PHASE_PRIORITY[left.phase] - PHASE_PRIORITY[right.phase]
    || right.score - left.score
    || left.sha256.localeCompare(right.sha256);
}

const MAX_COMPILER_WORKERS = 8;
const MAX_INFLIGHT_PER_WORKER = 2;
const TIER_A_PACK_COUNT = 16;
const TIER_B_MAX_WORKERS = 4;
const TIER_B_MAX_INFLIGHT_PER_WORKER = 1;

interface CompilerSlot {
  readonly transport: CompilerTransport;
  readonly inflight: Map<number, Pack>;
  readonly onMessage: (event: Event) => void;
  readonly onError: () => void;
}

function resolveCompilerWorkerCount(packCount: number, explicit?: number): number {
  if (packCount <= 0) return 0;
  if (explicit !== undefined && Number.isFinite(explicit)) {
    return Math.max(1, Math.min(Math.floor(explicit), MAX_COMPILER_WORKERS, packCount));
  }
  const concurrency = typeof navigator !== "undefined"
    && typeof navigator.hardwareConcurrency === "number"
    && Number.isFinite(navigator.hardwareConcurrency)
    ? Math.floor(navigator.hardwareConcurrency)
    : MAX_COMPILER_WORKERS;
  return Math.max(1, Math.min(MAX_COMPILER_WORKERS, Math.max(1, concurrency - 1), packCount));
}

/**
 * Mode-neutral AOT pack runtime shared by System (`mode: "system"`) and Userspace
 * (`mode: "userspace"`) execution (SL-11). Enforces strict execution-mode, environment
 * (`flatWindowMode`, `smpCoherent`, `sharedMemory`), and digest validation, failing closed to normal dynamic JIT
 * on any mismatch or truncation.
 */
export class AotRuntime {
  readonly #mode: AotIndexExecutionMode;
  readonly #factory: CompilerFactory;
  readonly #explicitCacheScope: WasmCodeCacheScope | null | undefined;
  readonly #maxWorkers: number | undefined;
  readonly #compiled = new Map<string, CompiledPack>();
  readonly #instances = new Map<string, WebAssembly.Instance>();
  readonly #encountered = new Set<string>();
  readonly #failed = new Set<string>();
  readonly #slots: CompilerSlot[] = [];
  readonly #packIndexBySha = new Map<string, number>();
  readonly #membersByPackKey = new Map<string, { readonly member: AotIndexMember; readonly index: number }>();
  readonly #tierAShas = new Set<string>();
  #loaded: Core | undefined;
  #arm64Instance: WebAssembly.Instance | undefined;
  #configuration: ReadyAot | undefined;
  #index: DecodedAotIndex | undefined;
  #indexBytes: Uint8Array | undefined;
  #onPackCompiled: ((pack: CompiledAotPackBroadcast, allCompiled: boolean) => void) | undefined;
  #queue: Pack[] = [];
  #runtimeEpoch = 0;
  #catalogGeneration = 0n;
  #nextRequestId = 1;
  #instantiateMilliseconds = 0;
  #armedForBoot = false;
  #skippedReason: Extract<PreparedManagedImage["aot"], { kind: "skipped" }>["reason"] = "no-catalog";

  constructor(options: AotRuntimeOptions = { mode: "system" }) {
    this.#mode = options.mode;
    this.#factory = options.factory ?? (() => new Worker(
      new URL("../aot-compiler.worker.js", import.meta.url),
      { type: "module", name: "oxidevm-aot-compiler" },
    ));
    this.#explicitCacheScope = options.codeCacheScope;
    this.#maxWorkers = options.maxWorkers;
  }

  get mode(): AotIndexExecutionMode {
    return this.#mode;
  }

  /** Whether all Tier A (highest-priority boot/startup) packs have finished compiling or failed. */
  tierAReady(): boolean {
    for (const sha of this.#tierAShas) {
      if (!this.#compiled.has(sha) && !this.#failed.has(sha)) return false;
    }
    return true;
  }

  initialize(): void {
    this.#clearCacheAccounting();
    this.#loaded = undefined;
    this.#arm64Instance = undefined;
    this.#disposeWorker();
    this.#configuration = undefined;
    this.#index = undefined;
    this.#indexBytes = undefined;
    this.#packIndexBySha.clear();
    this.#membersByPackKey.clear();
    this.#tierAShas.clear();
    this.#queue = [];
    this.#compiled.clear();
    this.#instances.clear();
    this.#encountered.clear();
    this.#failed.clear();
    this.#runtimeEpoch = 0;
    this.#catalogGeneration = 0n;
    this.#nextRequestId = 1;
    this.#instantiateMilliseconds = 0;
    this.#armedForBoot = false;
    this.#skippedReason = "no-catalog";
  }

  setOnPackCompiled(listener: ((pack: CompiledAotPackBroadcast, allCompiled: boolean) => void) | undefined): void {
    this.#onPackCompiled = listener;
  }

  lookupCompiledModule(sha256: string): WebAssembly.Module | undefined {
    this.#encountered.add(sha256);
    const compiled = this.#compiled.get(sha256);
    if (compiled !== undefined) return compiled.module;
    const queuedIdx = this.#queue.findIndex((item) => item.sha256 === sha256);
    if (queuedIdx > 0) {
      const [promoted] = this.#queue.splice(queuedIdx, 1);
      if (promoted !== undefined) this.#queue.unshift(promoted);
    }
    return undefined;
  }

  catalogBroadcast(): AotCatalogBroadcast | undefined {
    const index = this.#index;
    const indexBytes = this.#indexBytes;
    if (index === undefined || indexBytes === undefined) return undefined;
    const packs: CompiledAotPackBroadcast[] = [];
    for (const [sha256, compiled] of this.#compiled) {
      packs.push({
        sha256,
        sourceSha256: compiled.descriptor.sourceSha256,
        phase: compiled.descriptor.phase,
        bytes: compiled.descriptor.bytes,
        memberCount: compiled.descriptor.memberCount,
        score: compiled.descriptor.score,
        isa: index.isa,
        module: compiled.module,
      });
    }
    return {
      indexBytes: indexBytes.slice(),
      isa: index.isa,
      catalogGeneration: this.#catalogGeneration,
      packs,
    };
  }

  /** Hydrates a secondary x86-64 vCPU's shadow AOT map from the primary vCPU's verified index
   *  (Rust already shares `Arc<AotIndex>` across vCPUs, so no catalog install call is made). */
  configureSecondaryShadow(
    indexBytes: Uint8Array,
    isa: AotIndexIsa,
    catalogGeneration: bigint,
  ): boolean {
    let index: DecodedAotIndex;
    try {
      index = decodeAotIndex(indexBytes, { includeSpans: false });
    } catch {
      return false;
    }
    if (index.executionMode !== this.#mode || index.isa !== isa) return false;
    this.#disposeWorker();
    this.#configuration = undefined;
    this.#index = undefined;
    this.#indexBytes = indexBytes.slice();
    this.#packIndexBySha.clear();
    this.#membersByPackKey.clear();
    this.#tierAShas.clear();
    this.#queue = [];
    this.#compiled.clear();
    this.#instances.clear();
    this.#encountered.clear();
    this.#failed.clear();
    this.#catalogGeneration = catalogGeneration;
    this.#armedForBoot = false;
    this.#installDecodedIndex(index);
    return true;
  }

  /** Installs a structured-cloned precompiled AOT pack received from vCPU 0 into this secondary worker. */
  receiveBroadcastPack(pack: CompiledAotPackBroadcast): void {
    const index = this.#index;
    if (index === undefined || index.isa !== pack.isa) return;
    if (this.#compiled.has(pack.sha256)) return;
    this.#compiled.set(pack.sha256, {
      descriptor: {
        url: `https://oxvm-broadcast.invalid/${pack.sha256}.wasm`,
        sha256: pack.sha256,
        sourceSha256: pack.sourceSha256,
        phase: pack.phase,
        bytes: pack.bytes,
        memberCount: pack.memberCount,
        score: pack.score,
      },
      module: pack.module,
      fetchMilliseconds: 0,
      hashMilliseconds: 0,
      compileMilliseconds: 0,
      beforeFirstEncounter: true,
    });
  }

  configure(
    loaded: Core,
    configuration: PreparedManagedImage["aot"],
    environment?: AotRuntimeEnvironmentCheck,
  ): void {
    this.#clearCacheAccounting();
    this.#loaded = loaded;
    this.#arm64Instance = environment?.arm64Instance;
    this.#disposeWorker();
    this.#configuration = undefined;
    this.#index = undefined;
    this.#indexBytes = undefined;
    this.#packIndexBySha.clear();
    this.#membersByPackKey.clear();
    this.#tierAShas.clear();
    this.#queue = [];
    this.#compiled.clear();
    this.#instances.clear();
    this.#encountered.clear();
    this.#failed.clear();
    this.#runtimeEpoch += 1;
    this.#catalogGeneration += 1n;
    this.#instantiateMilliseconds = 0;
    this.#armedForBoot = true;
    const isArm64Target = environment?.isa === "aarch64";
    if (configuration.kind === "skipped") {
      this.#skippedReason = configuration.reason;
      this.#clearEngineCatalog(loaded, isArm64Target);
      return;
    }
    if (!isArm64Target && configuration.coreRuntimeKey !== loaded.runtimeKey) {
      this.#skippedReason = "invalid-catalog";
      this.#clearEngineCatalog(loaded, isArm64Target);
      return;
    }
    let index: DecodedAotIndex;
    try {
      index = decodeAotIndex(configuration.index, { includeSpans: false });
      reconcileIndex(index, configuration);
    } catch {
      this.#skippedReason = "invalid-catalog";
      this.#clearEngineCatalog(loaded, isArm64Target);
      return;
    }
    if (
      index.executionMode !== this.#mode
      || (environment?.isa !== undefined && index.isa !== environment.isa)
      || (environment?.flatWindowMode !== undefined && index.flatWindowMode !== environment.flatWindowMode)
      || (environment?.smpCoherent === true && !index.smpCoherent)
      || (environment?.sharedMemory !== undefined && index.sharedMemory !== environment.sharedMemory)
      || (index.mem64Arena && loaded.guestMemory64 === undefined)
    ) {
      this.#skippedReason = "invalid-catalog";
      this.#clearEngineCatalog(loaded, isArm64Target);
      return;
    }
    const installStatus = this.#installEngineCatalog(loaded, configuration.index, index.isa);
    if (installStatus !== 0) {
      this.#skippedReason = "invalid-catalog";
      this.#clearEngineCatalog(loaded, index.isa === "aarch64");
      return;
    }
    this.#syncCatalogGeneration(loaded, index.isa);
    this.#configuration = configuration;
    this.#indexBytes = configuration.index.slice();
    this.#installDecodedIndex(index);
    this.#queue = [...configuration.packs].sort(compareAotPackPriority);
    this.#tierAShas.clear();
    for (const pack of this.#queue.slice(0, TIER_A_PACK_COUNT)) {
      this.#tierAShas.add(pack.sha256);
    }
    this.#spawnWorkers(resolveCompilerWorkerCount(this.#queue.length, this.#maxWorkers));
    this.#compileNext();
  }

  /**
   * Installs a precompiled AOT index and validated pack modules without spawning a fetch worker
   * (used by Userspace offline/staged pack loading and live-Wasm core tests). Fails closed by
   * clearing the Rust catalog on any mode, environment, digest, or structural mismatch.
   */
  configurePreloaded(
    loaded: Core,
    indexBytes: Uint8Array,
    packs: readonly PreloadedAotPack[],
    environment?: AotRuntimeEnvironmentCheck,
  ): boolean {
    this.#clearCacheAccounting();
    this.#loaded = loaded;
    this.#arm64Instance = environment?.arm64Instance;
    this.#disposeWorker();
    this.#configuration = undefined;
    this.#index = undefined;
    this.#indexBytes = undefined;
    this.#packIndexBySha.clear();
    this.#membersByPackKey.clear();
    this.#tierAShas.clear();
    this.#queue = [];
    this.#compiled.clear();
    this.#instances.clear();
    this.#encountered.clear();
    this.#failed.clear();
    this.#runtimeEpoch += 1;
    this.#catalogGeneration += 1n;
    this.#instantiateMilliseconds = 0;
    this.#armedForBoot = true;
    const isArm64Target = environment?.isa === "aarch64";
    let index: DecodedAotIndex;
    try {
      index = decodeAotIndex(indexBytes, { includeSpans: false });
    } catch {
      this.#skippedReason = "invalid-catalog";
      this.#clearEngineCatalog(loaded, isArm64Target);
      return false;
    }
    if (
      index.executionMode !== this.#mode
      || (environment?.isa !== undefined && index.isa !== environment.isa)
      || (environment?.flatWindowMode !== undefined && index.flatWindowMode !== environment.flatWindowMode)
      || (environment?.smpCoherent === true && !index.smpCoherent)
      || (environment?.sharedMemory !== undefined && index.sharedMemory !== environment.sharedMemory)
      || (index.mem64Arena && loaded.guestMemory64 === undefined)
    ) {
      this.#skippedReason = "invalid-catalog";
      this.#clearEngineCatalog(loaded, isArm64Target);
      return false;
    }
    const syntheticPacks: Pack[] = packs.map((pack) => ({
      url: `https://oxvm-preloaded.invalid/${pack.sha256}.wasm`,
      sha256: pack.sha256,
      sourceSha256: pack.sourceSha256,
      phase: pack.phase,
      bytes: pack.bytes,
      memberCount: pack.memberCount,
      score: pack.score,
    }));
    const configuration: ReadyAot = {
      kind: "ready",
      catalogUrl: "https://oxvm-preloaded.invalid/catalog.json",
      catalogSha256: "0".repeat(64),
      machineSha256: "0".repeat(64),
      indexSha256: "0".repeat(64),
      coreRuntimeKey: loaded.runtimeKey,
      keyId: "preloaded",
      signatureVerified: true,
      index: indexBytes.slice(),
      packs: syntheticPacks,
    };
    try {
      reconcileIndex(index, configuration);
      for (const pack of packs) {
        validateAotPackModule(pack.module, {
          sourceSha256: pack.sourceSha256,
          memberCount: pack.memberCount,
          executionMode: this.#mode,
          isa: index.isa,
        });
      }
    } catch {
      this.#skippedReason = "invalid-catalog";
      this.#clearEngineCatalog(loaded, index.isa === "aarch64");
      return false;
    }
    if (this.#installEngineCatalog(loaded, indexBytes, index.isa) !== 0) {
      this.#skippedReason = "invalid-catalog";
      this.#clearEngineCatalog(loaded, index.isa === "aarch64");
      return false;
    }
    this.#syncCatalogGeneration(loaded, index.isa);
    this.#configuration = configuration;
    this.#indexBytes = indexBytes.slice();
    this.#installDecodedIndex(index);
    for (const [idx, pack] of packs.entries()) {
      const descriptor = syntheticPacks[idx];
      if (descriptor === undefined || !reserveAotPackBytes(loaded, descriptor.bytes)) {
        this.#failed.add(pack.sha256);
        continue;
      }
      this.#compiled.set(pack.sha256, {
        descriptor,
        module: pack.module,
        fetchMilliseconds: 0,
        hashMilliseconds: 0,
        compileMilliseconds: 0,
        beforeFirstEncounter: true,
      });
      const allCompiled = idx === packs.length - 1;
      this.#onPackCompiled?.({
        sha256: pack.sha256,
        sourceSha256: descriptor.sourceSha256,
        phase: descriptor.phase,
        bytes: descriptor.bytes,
        memberCount: descriptor.memberCount,
        score: descriptor.score,
        isa: index.isa,
        module: pack.module,
      }, allCompiled);
    }
    return true;
  }

  prepareBoot(loaded: Core): void {
    if (!this.#armedForBoot) {
      this.#disposeWorker();
      this.#configuration = undefined;
      this.#index = undefined;
      this.#packIndexBySha.clear();
      this.#membersByPackKey.clear();
      this.#queue = [];
      this.#compiled.clear();
      this.#instances.clear();
      this.#encountered.clear();
      this.#failed.clear();
      this.#catalogGeneration += 1n;
      this.#skippedReason = "no-catalog";
      assertStatus(callNumber(loaded, "oxidevm_jit_aot_catalog_clear"));
    }
    this.#armedForBoot = false;
  }

  dispose(): void {
    this.initialize();
  }

  pending(loaded: Core): CorePendingAot | undefined {
    const length = callNumber(loaded, "oxidevm_jit_aot_pending_len");
    if (length === 0) return undefined;
    const record = readExportedBytes(loaded, "oxidevm_jit_aot_pending");
    if (record.byteLength !== length) {
      throw new VMError("VM_FAULT", "pending AOT record changed while being read");
    }
    return decodeCorePendingAot(record);
  }

  decline(loaded: Core, pending: CorePendingAot): void {
    assertStatus(callNumber(loaded, "oxidevm_jit_aot_decline", pending.token));
  }

  resolve(
    pending: CorePendingAot,
    imports: WebAssembly.Imports,
    includeInstructions = true,
  ): PreparedAotMember | undefined {
    this.#encountered.add(pending.packSha256);
    if (pending.generation !== this.#catalogGeneration) return undefined;
    const compiled = this.#compiled.get(pending.packSha256);
    const index = this.#index;
    if (
      compiled === undefined || index === undefined
      || compiled.descriptor.bytes !== pending.packByteLength
      || pending.packMemberIndex >= compiled.descriptor.memberCount
    ) {
      // Promote an encountered queued pack to the head of the prewarm queue so it compiles next.
      const queuedIdx = this.#queue.findIndex((item) => item.sha256 === pending.packSha256);
      if (queuedIdx > 0) {
        const [promoted] = this.#queue.splice(queuedIdx, 1);
        if (promoted !== undefined) this.#queue.unshift(promoted);
      }
      return undefined;
    }
    const instanceKey = `${pending.packSha256}:${pending.imageBase.toString(16)}`;
    let instance = this.#instances.get(instanceKey);
    if (instance === undefined) {
      const started = performance.now();
      instance = new WebAssembly.Instance(compiled.module, {
        ...imports,
        oxidevm: {
          ...imports["oxidevm"],
          image_base: new WebAssembly.Global(
            { value: "i64", mutable: false },
            pending.imageBase,
          ),
        },
      });
      this.#instantiateMilliseconds += performance.now() - started;
      this.#instances.set(instanceKey, instance);
    }
    const memberTable: unknown = instance.exports["member_table"];
    const recordMemberTable: unknown = instance.exports["record_member_table"];
    if (!(memberTable instanceof WebAssembly.Table) || !(recordMemberTable instanceof WebAssembly.Table)) {
      throw new VMError("VM_FAULT", "AOT pack member tables are invalid");
    }
    const trace: unknown = memberTable.get(pending.packMemberIndex);
    const recordTrace: unknown = recordMemberTable.get(pending.packMemberIndex);
    if (typeof trace !== "function" || typeof recordTrace !== "function") {
      throw new VMError("VM_FAULT", "AOT pack member function is unavailable");
    }
    const packIndex = this.#packIndexBySha.get(pending.packSha256);
    const entry = packIndex === undefined
      ? undefined
      : this.#membersByPackKey.get(`${String(packIndex)}:${String(pending.packMemberIndex)}`);
    const member = entry?.member;
    const validInstructionCount = member !== undefined && (
      this.#mode === "userspace"
        // Raw Userspace layout (`finish_raw_layout`) may prune unreachable call-continuation runs
        // from the member's OXAI spans, leaving a strict non-empty prefix/subset of instructions.
        ? pending.instructionCount >= 1 && pending.instructionCount <= member.instructionCount
        : member.instructionCount === pending.instructionCount
    );
    if (
      packIndex === undefined || entry === undefined || member === undefined
      || member.entryOffset !== pending.memberEntryOffset
      || !validInstructionCount
    ) throw new VMError("VM_FAULT", "AOT pack member does not match the verified index");
    const spans = includeInstructions
      ? (member.spans.length > 0
        ? member.spans
        : this.#indexBytes !== undefined
          ? decodeAotMemberSpans(this.#indexBytes, entry.index)
          : [])
      : [];
    return {
      pending,
      instance,
      trace,
      recordTrace,
      pack: compiled.descriptor,
      instructions: includeInstructions
        ? spans.map((span) => ({
            rip: pending.imageBase + span.imageOffset,
            semantic: span.semantic,
            retired: 1,
            instructionForm: span.instructionForm === 0xffff ? null : span.instructionForm,
          }))
        : [],
      profileModuleId: member.profileModuleId === 0n
        ? null
        : member.profileModuleId.toString(16).padStart(16, "0"),
    };
  }

  status(): SystemAotStatus {
    const configuration = this.#configuration;
    const compilingShas = new Set<string>();
    for (const slot of this.#slots) {
      for (const inflight of slot.inflight.values()) compilingShas.add(inflight.sha256);
    }
    return {
      kind: configuration === undefined ? "disabled" : "configured",
      reason: configuration === undefined ? this.#skippedReason : null,
      catalogSha256: configuration?.catalogSha256 ?? null,
      indexSha256: configuration?.indexSha256 ?? null,
      keyId: configuration?.keyId ?? null,
      signatureVerified: configuration?.signatureVerified ?? false,
      encounters: this.#encountered.size,
      instantiateMilliseconds: this.#instantiateMilliseconds,
      packs: (configuration?.packs ?? []).map((pack) => {
        const compiled = this.#compiled.get(pack.sha256);
        const state = compiled !== undefined
          ? "compiled"
          : this.#failed.has(pack.sha256)
            ? "failed"
            : compilingShas.has(pack.sha256)
              ? "compiling"
              : "queued";
        return {
          sha256: pack.sha256,
          phase: pack.phase,
          bytes: pack.bytes,
          memberCount: pack.memberCount,
          state,
          beforeFirstEncounter: compiled?.beforeFirstEncounter ?? false,
          fetchMilliseconds: compiled?.fetchMilliseconds ?? 0,
          hashMilliseconds: compiled?.hashMilliseconds ?? 0,
          compileMilliseconds: compiled?.compileMilliseconds ?? 0,
        };
      }),
    };
  }

  #spawnWorkers(count: number): void {
    for (let index = 0; index < count; index += 1) {
      const transport = this.#factory();
      const slot: CompilerSlot = {
        transport,
        inflight: new Map(),
        onMessage: (event: Event) => this.#receive(slot, event),
        onError: () => this.#failWorker(),
      };
      transport.addEventListener("message", slot.onMessage);
      transport.addEventListener("error", slot.onError);
      transport.addEventListener("messageerror", slot.onError);
      this.#slots.push(slot);
    }
  }

  #receive(slot: CompilerSlot, event: Event): void {
    if (!this.#slots.includes(slot)) return;
    if (!(event instanceof MessageEvent)) return this.#failWorker();
    let response;
    try {
      response = decodeAotCompilerResponse(event.data);
    } catch {
      this.#failWorker();
      return;
    }
    if (
      response.runtimeEpoch !== this.#runtimeEpoch
      || response.catalogGeneration !== this.#catalogGeneration
    ) return;
    const inflightPack = slot.inflight.get(response.id);
    if (inflightPack === undefined || response.sha256 !== inflightPack.sha256) {
      this.#failWorker();
      return;
    }
    slot.inflight.delete(response.id);
    if (response.type === "failed") {
      this.#failed.add(response.sha256);
    } else {
      this.#compiled.set(response.sha256, {
        descriptor: inflightPack,
        module: response.module,
        fetchMilliseconds: response.fetchMilliseconds,
        hashMilliseconds: response.hashMilliseconds,
        compileMilliseconds: response.compileMilliseconds,
        beforeFirstEncounter: !this.#encountered.has(response.sha256),
      });
      const loaded = this.#loaded;
      if (loaded === undefined || !reserveAotPackBytes(loaded, inflightPack.bytes)) {
        this.#compiled.delete(response.sha256);
        this.#failed.add(response.sha256);
      } else {
        const allCompiled = this.#queue.length === 0 && !this.#hasInflight();
        this.#onPackCompiled?.({
          sha256: response.sha256,
          sourceSha256: inflightPack.sourceSha256,
          phase: inflightPack.phase,
          bytes: inflightPack.bytes,
          memberCount: inflightPack.memberCount,
          score: inflightPack.score,
          isa: this.#index?.isa ?? "x86_64",
          module: response.module,
        }, allCompiled);
      }
    }
    this.#compileNext();
  }

  #compileNext(): void {
    if (this.#slots.length === 0) return;
    const sharedMemory = this.#index?.sharedMemory ?? false;
    const isa = this.#index?.isa ?? "x86_64";
    const cacheScope = this.#resolveCacheScope();
    const tierBOnly = this.tierAReady();
    const maxDepth = tierBOnly ? TIER_B_MAX_INFLIGHT_PER_WORKER : MAX_INFLIGHT_PER_WORKER;
    const activeWorkerLimit = tierBOnly ? Math.min(this.#slots.length, TIER_B_MAX_WORKERS) : this.#slots.length;
    for (let depth = 1; depth <= maxDepth && this.#queue.length > 0; depth += 1) {
      for (let slotIndex = 0; slotIndex < activeWorkerLimit; slotIndex += 1) {
        const slot = this.#slots[slotIndex];
        if (slot === undefined || slot.inflight.size >= depth) continue;
        const pack = this.#queue.shift();
        if (pack === undefined) break;
        const id = this.#nextRequestId++;
        slot.inflight.set(id, pack);
        const request: AotCompilerRequest = {
          version: AOT_COMPILER_PROTOCOL_VERSION,
          type: "compile",
          id,
          runtimeEpoch: this.#runtimeEpoch,
          catalogGeneration: this.#catalogGeneration,
          executionMode: this.#mode,
          isa,
          sharedMemory,
          cacheScope,
          url: pack.url,
          byteLength: pack.bytes,
          sha256: pack.sha256,
          sourceSha256: pack.sourceSha256,
          memberCount: pack.memberCount,
        };
        slot.transport.postMessage(request);
      }
    }
    if (tierBOnly && this.#slots.length > TIER_B_MAX_WORKERS) {
      // Release idle excess compiler workers once Tier A completes so Tier B stays background-throttled.
      for (let i = this.#slots.length - 1; i >= TIER_B_MAX_WORKERS; i -= 1) {
        const slot = this.#slots[i];
        if (slot !== undefined && slot.inflight.size === 0) {
          slot.transport.removeEventListener("message", slot.onMessage);
          slot.transport.removeEventListener("error", slot.onError);
          slot.transport.removeEventListener("messageerror", slot.onError);
          slot.transport.terminate();
          this.#slots.splice(i, 1);
        }
      }
    }
    if (this.#queue.length === 0 && !this.#hasInflight()) {
      // All packs finished compiling and prewarming; release worker threads and scratch Wasm memory.
      this.#disposeWorker();
    }
  }

  #installEngineCatalog(loaded: Core, indexBytes: Uint8Array, isa: AotIndexIsa): number {
    if (isa === "aarch64") {
      const instance = this.#arm64Instance;
      if (instance === undefined) return 1;
      const resize = instance.exports["oxidevm_userspace_staging_resize"];
      const ptr = instance.exports["oxidevm_userspace_staging_ptr"];
      const install = instance.exports["oxidevm_userspace_arm64_probe_aot_catalog_install"];
      if (typeof resize !== "function" || typeof ptr !== "function" || typeof install !== "function") {
        return 1;
      }
      const resized: unknown = Reflect.apply(resize, undefined, [indexBytes.byteLength]);
      if (resized !== 0) return 1;
      const address: unknown = Reflect.apply(ptr, undefined, []);
      if (typeof address !== "number" || address === 0) return 1;
      new Uint8Array(loaded.memory.buffer, address >>> 0, indexBytes.byteLength).set(indexBytes);
      const status: unknown = Reflect.apply(install, undefined, [indexBytes.byteLength]);
      return typeof status === "number" ? status >>> 0 : 1;
    }
    stage(loaded, indexBytes);
    return callNumber(loaded, "oxidevm_jit_aot_catalog_install", [indexBytes.byteLength]);
  }

  #syncCatalogGeneration(loaded: Core, isa: AotIndexIsa): void {
    if (isa !== "x86_64") return;
    const getter = loaded.exports["oxidevm_jit_aot_catalog_generation"];
    if (typeof getter !== "function") return;
    const raw: unknown = Reflect.apply(getter, undefined, []);
    if (typeof raw === "bigint" && raw > 0n) {
      this.#catalogGeneration = BigInt.asUintN(64, raw);
    } else if (typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0) {
      this.#catalogGeneration = BigInt(raw);
    }
  }

  #clearEngineCatalog(loaded: Core, isArm64: boolean): void {
    if (isArm64) {
      const clear = this.#arm64Instance?.exports["oxidevm_userspace_arm64_probe_aot_catalog_clear"];
      if (typeof clear === "function") {
        Reflect.apply(clear, undefined, []);
      }
      return;
    }
    if (typeof loaded.exports["oxidevm_jit_aot_catalog_clear"] === "function") {
      assertStatus(callNumber(loaded, "oxidevm_jit_aot_catalog_clear"));
      this.#syncCatalogGeneration(loaded, "x86_64");
    }
  }

  #hasInflight(): boolean {
    for (const slot of this.#slots) {
      if (slot.inflight.size > 0) return true;
    }
    return false;
  }

  #resolveCacheScope(): WasmCodeCacheScope | null {
    if (this.#explicitCacheScope !== undefined) return this.#explicitCacheScope;
    const loaded = this.#loaded;
    if (loaded === undefined) return null;
    const releaseId = loaded.runtimeKey.replace(/[^A-Za-z0-9._:-]/gu, "_").slice(0, 96) || "default";
    const isaTag = this.#index?.isa === "aarch64" ? "arm64" : "x86-64-v3";
    return {
      engineReleaseId: releaseId,
      jitApiVersion: this.#mode === "userspace" ? USERSPACE_API_VERSION : CORE_API_VERSION,
      cpuKey: `${this.#mode}-${isaTag}${this.#index?.sharedMemory === true ? "-shared" : ""}`,
    };
  }

  #failWorker(): void {
    for (const slot of this.#slots) {
      for (const pack of slot.inflight.values()) this.#failed.add(pack.sha256);
    }
    for (const pack of this.#queue) this.#failed.add(pack.sha256);
    this.#queue = [];
    this.#disposeWorker();
  }

  #disposeWorker(): void {
    if (this.#slots.length === 0) return;
    for (const slot of this.#slots) {
      slot.transport.removeEventListener("message", slot.onMessage);
      slot.transport.removeEventListener("error", slot.onError);
      slot.transport.removeEventListener("messageerror", slot.onError);
      slot.transport.terminate();
      slot.inflight.clear();
    }
    this.#slots.length = 0;
  }

  #installDecodedIndex(index: DecodedAotIndex): void {
    this.#index = index;
    this.#packIndexBySha.clear();
    this.#membersByPackKey.clear();
    for (let i = 0; i < index.packs.length; i += 1) {
      const pack = index.packs[i];
      if (pack !== undefined) this.#packIndexBySha.set(pack.sha256, i);
    }
    for (let indexPos = 0; indexPos < index.members.length; indexPos += 1) {
      const member = index.members[indexPos];
      if (member !== undefined) {
        this.#membersByPackKey.set(
          `${String(member.packIndex)}:${String(member.packMemberIndex)}`,
          { member, index: indexPos },
        );
      }
    }
  }

  #clearCacheAccounting(): void {
    if (this.#loaded === undefined) return;
    releaseAotPackBytes(this.#loaded);
  }
}

/** Backward-compatible System-mode AOT runtime adapter over the mode-neutral `AotRuntime`. */
export class SystemAotRuntime extends AotRuntime {
  constructor(factory?: CompilerFactory, codeCacheScope?: WasmCodeCacheScope | null) {
    super({
      mode: "system",
      ...(factory === undefined ? {} : { factory }),
      ...(codeCacheScope === undefined ? {} : { codeCacheScope }),
    });
  }
}

function reconcileIndex(index: DecodedAotIndex, configuration: ReadyAot): void {
  if (index.packs.length !== configuration.packs.length) {
    throw new VMError("PROTOCOL_ERROR", "AOT catalog and index pack counts differ");
  }
  const catalogPacks = new Map(configuration.packs.map((pack) => [pack.sha256, pack]));
  for (const pack of index.packs) {
    const catalog = catalogPacks.get(pack.sha256);
    const source = index.sources[pack.sourceIndex];
    if (
      catalog === undefined || source === undefined
      || catalog.bytes !== pack.byteLength
      || catalog.memberCount !== pack.memberCount
      || catalog.phase !== pack.phase
      || catalog.sourceSha256 !== source
    ) throw new VMError("PROTOCOL_ERROR", "AOT catalog and index pack identity differ");
  }
}
