import { exactKeys, integer, record, string } from "../decode.js";
import { VMError } from "../errors.js";
import { isAttentionCounter, type AttentionCounter } from "../host-attention.js";
import { MAX_LINKED_JIT_MEMBERS } from "../jit-cache.js";
import { decodeUserspaceJitTier, type UserspaceJitTier } from "../jit-tier-option.js";

/**
 * Protocol between the primary Userspace worker (`vcpu 0`) and secondary ADR 0032 guest CPU
 * workers (`vcpu 1..7`). Each secondary worker joins the shared `WebAssembly.Memory`, attaches
 * its own thread-local vCPU slot, executes checked-out guest tasks concurrently, shares compiled
 * `WebAssembly.Module` objects (standalone and linked Tier-1 batches) across vCPUs, and signals
 * `wake` whenever the primary worker must drain output, exits, or host requests.
 */
export const USERSPACE_VCPU_PROTOCOL_VERSION = 4;

const MAX_GUEST_CPUS = 8;
const MAX_ERROR_NAME = 64;
const MAX_SOURCE_LENGTH = 4_096;
const MAX_MODULE_KEY_LENGTH = 128;
const MAX_LINKED_MODULE_BYTES = 0xffff_ffff;
export const MAX_SHARED_MODULE_DELTA_ENTRIES = 4_096;
const MAX_LOG_INDEX = 0x7fff_ffff;

export type UserspaceVcpuTarget = "x86_64" | "android-arm64";
export type UserspaceVcpuFailurePhase = "instantiate" | "engine";

/** One compiled JIT module shared across guest vCPUs: standalone or one member of a linked batch. */
export type SharedCompiledEntry =
  | { readonly kind: "standalone"; readonly module: WebAssembly.Module }
  | {
      readonly kind: "linked";
      readonly module: WebAssembly.Module;
      readonly members: number;
      readonly memberIndex: number;
      readonly linkedBytes: number;
    };

/** Shared content-addressed cache of compiled JIT `WebAssembly.Module` objects across guest vCPUs. */
export interface SharedCompiledModuleCache {
  lookupKey(key: string): WebAssembly.Module | undefined;
  lookupEntry?(key: string): SharedCompiledEntry | undefined;
  publishKey(key: string, module: WebAssembly.Module): void;
  publishLinkedBatch?(
    keys: readonly string[],
    module: WebAssembly.Module,
    linkedBytes: number,
  ): void;
}

/**
 * Fast, deterministic 128-bit content fingerprint for raw Wasm JIT module bytes.
 * Used as the cross-vCPU dedup key before transferring `bytes.buffer` to compiler workers.
 */
export function wasmModuleContentKey(bytes: Uint8Array): string {
  let h0 = 0x811c9dc5;
  let h1 = 0x9e3779b9;
  let h2 = 0x85ebca6b;
  let h3 = 0xc2b2ae35;
  const length = bytes.byteLength;
  const view = new DataView(bytes.buffer, bytes.byteOffset, length);
  const words = length >>> 2;
  for (let i = 0; i < words; i += 1) {
    const word = view.getUint32(i << 2, true);
    h0 = Math.imul(h0 ^ word, 0x01000193);
    h1 = Math.imul(h1 ^ ((word << 13) | (word >>> 19)), 0x85ebca6b);
    h2 = Math.imul(h2 ^ ((word << 7) | (word >>> 25)) ^ i, 0xc2b2ae35);
    h3 = Math.imul(h3 ^ word ^ (h0 >>> 16), 0x27d4eb2d);
  }
  for (let i = words << 2; i < length; i += 1) {
    const b = bytes[i] ?? 0;
    h0 = Math.imul(h0 ^ b, 0x01000193);
    h1 = Math.imul(h1 ^ (b + i), 0x85ebca6b);
    h2 = Math.imul(h2 ^ (b << 3), 0xc2b2ae35);
    h3 = Math.imul(h3 ^ b ^ (h1 >>> 13), 0x27d4eb2d);
  }
  return `${length.toString(16)}:${(h0 >>> 0).toString(16)}:${(h1 >>> 0).toString(16)}:${(h2 >>> 0).toString(16)}:${(h3 >>> 0).toString(16)}`;
}

export interface UserspaceVcpuAttach {
  readonly version: typeof USERSPACE_VCPU_PROTOCOL_VERSION;
  readonly type: "attach";
  readonly vcpu: number;
  readonly module: WebAssembly.Module;
  readonly memory: WebAssembly.Memory;
  readonly source: string;
  readonly target: UserspaceVcpuTarget;
  readonly jitTier: UserspaceJitTier;
  readonly wake: AttentionCounter;
  readonly moduleEpoch: AttentionCounter;
}

export interface UserspaceVcpuSharedModuleCommand {
  readonly version: typeof USERSPACE_VCPU_PROTOCOL_VERSION;
  readonly type: "shared-module";
  readonly key: string;
  readonly module: WebAssembly.Module;
}

export interface UserspaceVcpuSharedModuleBatchCommand {
  readonly version: typeof USERSPACE_VCPU_PROTOCOL_VERSION;
  readonly type: "shared-module-batch";
  readonly keys: readonly string[];
  readonly module: WebAssembly.Module;
  readonly linkedBytes: number;
}

export type SharedModuleDeltaEntry =
  | {
      readonly kind: "standalone";
      readonly key: string;
      readonly module: WebAssembly.Module;
    }
  | {
      readonly kind: "linked";
      readonly keys: readonly string[];
      readonly module: WebAssembly.Module;
      readonly linkedBytes: number;
    };

export interface UserspaceVcpuSharedModuleDeltaCommand {
  readonly version: typeof USERSPACE_VCPU_PROTOCOL_VERSION;
  readonly type: "shared-module-delta";
  readonly entries: readonly SharedModuleDeltaEntry[];
  readonly nextIndex: number;
}

export type UserspaceVcpuCommand =
  | UserspaceVcpuAttach
  | UserspaceVcpuSharedModuleCommand
  | UserspaceVcpuSharedModuleBatchCommand
  | UserspaceVcpuSharedModuleDeltaCommand;

export type UserspaceVcpuEvent =
  | { readonly version: typeof USERSPACE_VCPU_PROTOCOL_VERSION; readonly type: "started"; readonly vcpu: number }
  | { readonly version: typeof USERSPACE_VCPU_PROTOCOL_VERSION; readonly type: "detached"; readonly vcpu: number }
  | { readonly version: typeof USERSPACE_VCPU_PROTOCOL_VERSION; readonly type: "wake"; readonly vcpu: number }
  | {
      readonly version: typeof USERSPACE_VCPU_PROTOCOL_VERSION;
      readonly type: "sync-modules";
      readonly vcpu: number;
      readonly fromIndex: number;
    }
  | {
      readonly version: typeof USERSPACE_VCPU_PROTOCOL_VERSION;
      readonly type: "shared-module";
      readonly vcpu: number;
      readonly key: string;
      readonly module: WebAssembly.Module;
    }
  | {
      readonly version: typeof USERSPACE_VCPU_PROTOCOL_VERSION;
      readonly type: "shared-module-batch";
      readonly vcpu: number;
      readonly keys: readonly string[];
      readonly module: WebAssembly.Module;
      readonly linkedBytes: number;
    }
  | {
      readonly version: typeof USERSPACE_VCPU_PROTOCOL_VERSION;
      readonly type: "failed";
      readonly vcpu: number;
      readonly phase: UserspaceVcpuFailurePhase;
      readonly errorName: string;
      readonly reason: string;
    };

export function decodeUserspaceVcpuAttach(value: unknown): UserspaceVcpuAttach {
  const message = record(value, "Userspace vCPU attach request");
  exactKeys(message, ["version", "type", "vcpu", "module", "memory", "source", "target", "jitTier", "wake", "moduleEpoch"]);
  if (message["version"] !== USERSPACE_VCPU_PROTOCOL_VERSION || message["type"] !== "attach") {
    throw protocol("Userspace vCPU attach version or type is invalid");
  }
  const vcpu = integer(message["vcpu"], "Userspace vCPU index", 1, MAX_GUEST_CPUS - 1);
  const { module, memory, wake, moduleEpoch } = message;
  if (!(module instanceof WebAssembly.Module)) throw protocol("Userspace vCPU engine module is invalid");
  if (!(memory instanceof WebAssembly.Memory) || !(memory.buffer instanceof SharedArrayBuffer)) {
    throw protocol("Userspace vCPU engine memory must be shared");
  }
  const source = string(message["source"], "Userspace vCPU source");
  if (source.length === 0 || source.length > MAX_SOURCE_LENGTH) {
    throw protocol("Userspace vCPU source URL is invalid");
  }
  const target = message["target"];
  if (target !== "x86_64" && target !== "android-arm64") {
    throw protocol("Userspace vCPU target architecture is invalid");
  }
  const jitTier = decodeUserspaceJitTier(message["jitTier"]);
  if (!isAttentionCounter(wake)) throw protocol("Userspace vCPU wake counter is invalid");
  if (!isAttentionCounter(moduleEpoch)) throw protocol("Userspace vCPU module epoch counter is invalid");
  return {
    version: USERSPACE_VCPU_PROTOCOL_VERSION,
    type: "attach",
    vcpu,
    module,
    memory,
    source,
    target,
    jitTier,
    wake,
    moduleEpoch,
  };
}

export function decodeUserspaceVcpuCommand(value: unknown): UserspaceVcpuCommand {
  const message = record(value, "Userspace vCPU command");
  if (integer(message["version"], "Userspace vCPU protocol") !== USERSPACE_VCPU_PROTOCOL_VERSION) {
    throw protocol("Userspace vCPU command version is invalid");
  }
  const type = string(message["type"], "Userspace vCPU command type");
  if (type === "attach") return decodeUserspaceVcpuAttach(message);
  if (type === "shared-module") {
    exactKeys(message, ["version", "type", "key", "module"]);
    const key = string(message["key"], "Userspace vCPU shared module key");
    if (key.length === 0 || key.length > MAX_MODULE_KEY_LENGTH) {
      throw protocol("Userspace vCPU shared module key is invalid");
    }
    const { module } = message;
    if (!(module instanceof WebAssembly.Module)) {
      throw protocol("Userspace vCPU shared module payload is invalid");
    }
    return { version: USERSPACE_VCPU_PROTOCOL_VERSION, type: "shared-module", key, module };
  }
  if (type === "shared-module-batch") {
    exactKeys(message, ["version", "type", "keys", "module", "linkedBytes"]);
    const keys = decodeSharedModuleBatchKeys(message["keys"]);
    const { module } = message;
    if (!(module instanceof WebAssembly.Module)) {
      throw protocol("Userspace vCPU shared module batch payload is invalid");
    }
    const linkedBytes = integer(
      message["linkedBytes"],
      "Userspace vCPU shared module batch length",
      8,
      MAX_LINKED_MODULE_BYTES,
    );
    return {
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "shared-module-batch",
      keys,
      module,
      linkedBytes,
    };
  }
  if (type === "shared-module-delta") {
    exactKeys(message, ["version", "type", "entries", "nextIndex"]);
    const nextIndex = integer(message["nextIndex"], "Userspace vCPU shared module index", 0, MAX_LOG_INDEX);
    const rawEntries = message["entries"];
    if (!Array.isArray(rawEntries) || rawEntries.length > MAX_SHARED_MODULE_DELTA_ENTRIES) {
      throw protocol("Userspace vCPU shared module delta entries are invalid");
    }
    const entries = new Array<SharedModuleDeltaEntry>(rawEntries.length);
    for (let index = 0; index < rawEntries.length; index += 1) {
      entries[index] = decodeSharedModuleDeltaEntry(rawEntries[index]);
    }
    return {
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "shared-module-delta",
      entries,
      nextIndex,
    };
  }
  throw protocol("Userspace vCPU command type is invalid");
}

export function decodeUserspaceVcpuEvent(value: unknown): UserspaceVcpuEvent {
  const message = record(value, "Userspace vCPU event");
  if (integer(message["version"], "Userspace vCPU protocol") !== USERSPACE_VCPU_PROTOCOL_VERSION) {
    throw protocol("Userspace vCPU event version is invalid");
  }
  const type = string(message["type"], "Userspace vCPU event type");
  const vcpu = integer(message["vcpu"], "Userspace vCPU index", 1, MAX_GUEST_CPUS - 1);
  if (type === "started" || type === "detached" || type === "wake") {
    exactKeys(message, ["version", "type", "vcpu"]);
    return { version: USERSPACE_VCPU_PROTOCOL_VERSION, type, vcpu };
  }
  if (type === "sync-modules") {
    exactKeys(message, ["version", "type", "vcpu", "fromIndex"]);
    const fromIndex = integer(message["fromIndex"], "Userspace vCPU sync index", 0, MAX_LOG_INDEX);
    return { version: USERSPACE_VCPU_PROTOCOL_VERSION, type, vcpu, fromIndex };
  }
  if (type === "shared-module") {
    exactKeys(message, ["version", "type", "vcpu", "key", "module"]);
    const key = string(message["key"], "Userspace vCPU shared module key");
    if (key.length === 0 || key.length > MAX_MODULE_KEY_LENGTH) {
      throw protocol("Userspace vCPU shared module key is invalid");
    }
    const { module } = message;
    if (!(module instanceof WebAssembly.Module)) {
      throw protocol("Userspace vCPU shared module payload is invalid");
    }
    return { version: USERSPACE_VCPU_PROTOCOL_VERSION, type: "shared-module", vcpu, key, module };
  }
  if (type === "shared-module-batch") {
    exactKeys(message, ["version", "type", "vcpu", "keys", "module", "linkedBytes"]);
    const keys = decodeSharedModuleBatchKeys(message["keys"]);
    const { module } = message;
    if (!(module instanceof WebAssembly.Module)) {
      throw protocol("Userspace vCPU shared module batch payload is invalid");
    }
    const linkedBytes = integer(
      message["linkedBytes"],
      "Userspace vCPU shared module batch length",
      8,
      MAX_LINKED_MODULE_BYTES,
    );
    return {
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "shared-module-batch",
      vcpu,
      keys,
      module,
      linkedBytes,
    };
  }
  if (type === "failed") {
    exactKeys(message, ["version", "type", "vcpu", "phase", "errorName", "reason"]);
    const phase = message["phase"];
    if (phase !== "instantiate" && phase !== "engine") {
      throw protocol("Userspace vCPU failure phase is invalid");
    }
    const errorName = string(message["errorName"], "Userspace vCPU error name");
    if (errorName.length === 0 || errorName.length > MAX_ERROR_NAME) {
      throw protocol("Userspace vCPU error name is invalid");
    }
    const reason = string(message["reason"], "Userspace vCPU error reason");
    return { version: USERSPACE_VCPU_PROTOCOL_VERSION, type, vcpu, phase, errorName, reason };
  }
  throw protocol("Userspace vCPU event type is invalid");
}

function decodeSharedModuleBatchKeys(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length < 2 || value.length > MAX_LINKED_JIT_MEMBERS) {
    throw protocol("Userspace vCPU shared module batch keys are invalid");
  }
  const keys = new Array<string>(value.length);
  for (let index = 0; index < value.length; index += 1) {
    const key = string(value[index], "Userspace vCPU shared module batch key");
    if (key.length === 0 || key.length > MAX_MODULE_KEY_LENGTH) {
      throw protocol("Userspace vCPU shared module batch key is invalid");
    }
    keys[index] = key;
  }
  return keys;
}

function decodeSharedModuleDeltaEntry(value: unknown): SharedModuleDeltaEntry {
  const entry = record(value, "Userspace vCPU shared module delta entry");
  const kind = string(entry["kind"], "Userspace vCPU shared module delta kind");
  if (kind === "standalone") {
    exactKeys(entry, ["kind", "key", "module"]);
    const key = string(entry["key"], "Userspace vCPU shared module key");
    if (key.length === 0 || key.length > MAX_MODULE_KEY_LENGTH) {
      throw protocol("Userspace vCPU shared module key is invalid");
    }
    const { module } = entry;
    if (!(module instanceof WebAssembly.Module)) {
      throw protocol("Userspace vCPU shared module payload is invalid");
    }
    return { kind: "standalone", key, module };
  }
  if (kind === "linked") {
    exactKeys(entry, ["kind", "keys", "module", "linkedBytes"]);
    const keys = decodeSharedModuleBatchKeys(entry["keys"]);
    const { module } = entry;
    if (!(module instanceof WebAssembly.Module)) {
      throw protocol("Userspace vCPU shared module batch payload is invalid");
    }
    const linkedBytes = integer(
      entry["linkedBytes"],
      "Userspace vCPU shared module batch length",
      8,
      MAX_LINKED_MODULE_BYTES,
    );
    return { kind: "linked", keys, module, linkedBytes };
  }
  throw protocol("Userspace vCPU shared module delta kind is invalid");
}

function protocol(message: string): VMError {
  return new VMError("PROTOCOL_ERROR", message);
}
