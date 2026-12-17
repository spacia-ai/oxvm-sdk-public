import { exactKeys, integer, record, string } from "../../decode.js";
import { VMError } from "../../errors.js";
import { isAttentionCounter, type AttentionCounter } from "../../host-attention.js";
import { MAX_LINKED_JIT_MEMBERS } from "../../jit-cache.js";

/**
 * The JIT translator worker's protocol. The worker runs a second instance of the shared
 * Userspace engine on the guest's memory: the engine hands it queued Tier-1 regions, it writes
 * and compiles their modules, and it posts each compiled module here. Nothing but `attach`
 * goes to the worker; regions reach it through the engine's own exchange in shared memory.
 */
export const JIT_TRANSLATOR_PROTOCOL_VERSION = 2;

/** Bound on the error name a failed translation carries. */
const MAX_ERROR_NAME = 64;
/** `oxidevm_jit_emission_finished_artifact_len` never exceeds a module's length. */
const MAX_ARTIFACT_LENGTH = 0xffff_ffff;
const MAX_CONTENT_KEY_LENGTH = 128;
const MAX_U64 = 0xffff_ffff_ffff_ffffn;

/** The one message the execution worker sends. `ready` is bumped before each response. */
export interface JitTranslatorAttach {
  readonly version: typeof JIT_TRANSLATOR_PROTOCOL_VERSION;
  readonly type: "attach";
  readonly module: WebAssembly.Module;
  readonly memory: WebAssembly.Memory;
  readonly ready: AttentionCounter;
  readonly warmEntries: boolean;
}

/** The compiled artifact a translation names in the engine (`oxidevm_jit_compile_settled`). */
export interface JitTranslatedArtifact {
  readonly cacheKey: bigint;
  readonly moduleLength: number;
}

/** Where a translator failed. Before `engine` no engine code has run in the worker, so the
 * guest's memory is as the guest left it; from `engine` on it may not be. */
export type JitTranslatorFailurePhase = "instantiate" | "engine";

/** One translation of a compiled module. */
export interface JitTranslatedMember {
  /** The id the guest's instance settles the translation with. */
  readonly id: bigint;
  readonly artifact: JitTranslatedArtifact;
  /** Content fingerprint of this member's executable Wasm prefix for cross-vCPU sharing. */
  readonly contentKey: string;
}

export type JitTranslatorResponse =
  /** The engine instance is set up and takes regions. */
  | { readonly version: typeof JIT_TRANSLATOR_PROTOCOL_VERSION; readonly type: "started" }
  /** The worker stops: it posts nothing after this. */
  | {
      readonly version: typeof JIT_TRANSLATOR_PROTOCOL_VERSION;
      readonly type: "failed";
      readonly phase: JitTranslatorFailurePhase;
      readonly errorName: string;
      readonly reason: string;
    }
  | {
      readonly version: typeof JIT_TRANSLATOR_PROTOCOL_VERSION;
      readonly type: "translated";
      /** The translations `module` holds. More than one: member `i` is entry `i` of the
       * module's member tables. */
      readonly members: readonly JitTranslatedMember[];
      readonly module: WebAssembly.Module;
      /** The linked module's length in bytes, or null for one member's own module. */
      readonly linkedBytes: number | null;
      readonly compileMilliseconds: number;
    }
  | {
      readonly version: typeof JIT_TRANSLATOR_PROTOCOL_VERSION;
      readonly type: "untranslated";
      readonly id: bigint;
      /** Absent when the engine emitted no module; present when the browser refused it. */
      readonly artifact: JitTranslatedArtifact | null;
      readonly errorName: string;
      readonly reason: string;
    };

export function decodeJitTranslatorAttach(value: unknown): JitTranslatorAttach {
  const message = record(value, "JIT translator request");
  exactKeys(message, ["version", "type", "module", "memory", "ready", "warmEntries"]);
  if (message["version"] !== JIT_TRANSLATOR_PROTOCOL_VERSION || message["type"] !== "attach") {
    throw protocol("JIT translator request version or type is invalid");
  }
  const { module, memory, ready, warmEntries } = message;
  if (!(module instanceof WebAssembly.Module)) throw protocol("JIT translator engine module is invalid");
  if (!(memory instanceof WebAssembly.Memory) || !(memory.buffer instanceof SharedArrayBuffer)) {
    throw protocol("JIT translator memory is not shared");
  }
  if (!isAttentionCounter(ready)) throw protocol("JIT translator ready counter is invalid");
  if (typeof warmEntries !== "boolean") throw protocol("JIT translator warm-up flag is invalid");
  return { version: JIT_TRANSLATOR_PROTOCOL_VERSION, type: "attach", module, memory, ready, warmEntries };
}

export function decodeJitTranslatorResponse(value: unknown): JitTranslatorResponse {
  const message = record(value, "JIT translator response");
  if (message["version"] !== JIT_TRANSLATOR_PROTOCOL_VERSION) {
    throw protocol("JIT translator response version is invalid");
  }
  const type = string(message["type"], "JIT translator response type");
  if (type === "started") {
    exactKeys(message, ["version", "type"]);
    return { version: JIT_TRANSLATOR_PROTOCOL_VERSION, type };
  }
  if (type === "failed") {
    exactKeys(message, ["version", "type", "phase", "errorName", "reason"]);
    const phase = message["phase"];
    if (phase !== "instantiate" && phase !== "engine") throw protocol("JIT translator failure phase is invalid");
    const errorName = string(message["errorName"], "JIT translator failure name");
    if (errorName.length > MAX_ERROR_NAME) throw protocol("JIT translator failure name is too long");
    return {
      version: JIT_TRANSLATOR_PROTOCOL_VERSION, type, phase, errorName,
      reason: string(message["reason"], "JIT translator failure"),
    };
  }
  if (type === "translated") {
    exactKeys(message, ["version", "type", "members", "module", "linkedBytes", "compileMilliseconds"]);
    const listed = message["members"];
    if (!Array.isArray(listed) || listed.length === 0 || listed.length > MAX_LINKED_JIT_MEMBERS) {
      throw protocol("JIT translator members are invalid");
    }
    const members = new Array<JitTranslatedMember>(listed.length);
    for (let index = 0; index < listed.length; index += 1) {
      const fields = record(listed[index], "JIT translator member");
      exactKeys(fields, ["id", "artifact", "contentKey"]);
      const contentKey = string(fields["contentKey"], "JIT translator member content key");
      if (contentKey.length === 0 || contentKey.length > MAX_CONTENT_KEY_LENGTH) {
        throw protocol("JIT translator member content key is invalid");
      }
      members[index] = {
        id: u64(fields["id"], "JIT translator result id"),
        artifact: artifact(fields["artifact"]),
        contentKey,
      };
    }
    const linkedBytes = message["linkedBytes"] === null
      ? null
      : integer(message["linkedBytes"], "JIT translator linked length", 8, MAX_ARTIFACT_LENGTH);
    if ((linkedBytes === null) !== (members.length === 1)) {
      throw protocol("JIT translator members do not match their module");
    }
    const module = message["module"];
    if (!(module instanceof WebAssembly.Module)) throw protocol("JIT translator module is invalid");
    const compileMilliseconds = message["compileMilliseconds"];
    if (typeof compileMilliseconds !== "number" || !Number.isFinite(compileMilliseconds) || compileMilliseconds < 0) {
      throw protocol("JIT translator compile time is invalid");
    }
    return { version: JIT_TRANSLATOR_PROTOCOL_VERSION, type, members, module, linkedBytes, compileMilliseconds };
  }
  if (type !== "untranslated") throw protocol("JIT translator response type is invalid");
  const id = u64(message["id"], "JIT translator result id");
  exactKeys(message, ["version", "type", "id", "artifact", "errorName", "reason"]);
  const errorName = string(message["errorName"], "JIT translator failure name");
  if (errorName.length > MAX_ERROR_NAME) throw protocol("JIT translator failure name is too long");
  return {
    version: JIT_TRANSLATOR_PROTOCOL_VERSION, type, id,
    artifact: message["artifact"] === null ? null : artifact(message["artifact"]),
    errorName,
    reason: string(message["reason"], "JIT translator failure"),
  };
}

function exactTwoKeys(
  value: Readonly<Record<string, unknown>>,
  first: string,
  second: string,
): void {
  if (!Object.hasOwn(value, first)) throw protocol(`missing protocol field ${first}`);
  if (!Object.hasOwn(value, second)) throw protocol(`missing protocol field ${second}`);
  for (const key in value) {
    if (Object.hasOwn(value, key) && key !== first && key !== second) {
      throw protocol(`unexpected protocol field ${key}`);
    }
  }
}

function artifact(value: unknown): JitTranslatedArtifact {
  const fields = record(value, "JIT translator artifact");
  exactTwoKeys(fields, "cacheKey", "moduleLength");
  return {
    cacheKey: u64(fields["cacheKey"], "JIT translator artifact key"),
    moduleLength: integer(fields["moduleLength"], "JIT translator artifact length", 1, MAX_ARTIFACT_LENGTH),
  };
}

function u64(value: unknown, label: string): bigint {
  if (typeof value !== "bigint" || value < 0n || value > MAX_U64) throw protocol(`${label} is invalid`);
  return value;
}

function protocol(message: string): VMError {
  return new VMError("PROTOCOL_ERROR", message);
}
