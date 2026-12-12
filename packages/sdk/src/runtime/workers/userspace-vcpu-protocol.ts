import { exactKeys, integer, record, string } from "../decode.js";
import { VMError } from "../errors.js";
import { isAttentionCounter, type AttentionCounter } from "../host-attention.js";
import { decodeUserspaceJitTier, type UserspaceJitTier } from "../jit-tier-option.js";

/**
 * Protocol between the primary Userspace worker (`vcpu 0`) and secondary ADR 0032 guest CPU
 * workers (`vcpu 1..7`). Each secondary worker joins the shared `WebAssembly.Memory`, attaches
 * its own thread-local vCPU slot, executes checked-out guest tasks concurrently, and signals
 * `wake` whenever the primary worker must drain output, exits, or host requests.
 */
export const USERSPACE_VCPU_PROTOCOL_VERSION = 1;

const MAX_GUEST_CPUS = 8;
const MAX_ERROR_NAME = 64;
const MAX_SOURCE_LENGTH = 4_096;

export type UserspaceVcpuTarget = "x86_64" | "android-arm64";
export type UserspaceVcpuFailurePhase = "instantiate" | "engine";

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
}

export type UserspaceVcpuEvent =
  | { readonly version: typeof USERSPACE_VCPU_PROTOCOL_VERSION; readonly type: "started"; readonly vcpu: number }
  | { readonly version: typeof USERSPACE_VCPU_PROTOCOL_VERSION; readonly type: "detached"; readonly vcpu: number }
  | { readonly version: typeof USERSPACE_VCPU_PROTOCOL_VERSION; readonly type: "wake"; readonly vcpu: number }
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
  exactKeys(message, ["version", "type", "vcpu", "module", "memory", "source", "target", "jitTier", "wake"]);
  if (message["version"] !== USERSPACE_VCPU_PROTOCOL_VERSION || message["type"] !== "attach") {
    throw protocol("Userspace vCPU attach version or type is invalid");
  }
  const vcpu = integer(message["vcpu"], "Userspace vCPU index", 1, MAX_GUEST_CPUS - 1);
  const { module, memory, wake } = message;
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
  };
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

function protocol(message: string): VMError {
  return new VMError("PROTOCOL_ERROR", message);
}
