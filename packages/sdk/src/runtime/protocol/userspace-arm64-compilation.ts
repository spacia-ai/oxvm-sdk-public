import { exactKeys, integer, record } from "../decode.js";
import { VMError } from "../errors.js";
import { finiteNonnegativeNumber } from "./decoders.js";

// Field order matches oxidevm_userspace_arm64_probe_compilation_metric.
export const ARM64_COMPILATION_FIELDS = [
  "version", "prepared", "installed", "replacements", "evictions", "evictionProbes", "abandonedPending",
  "peakPending", "pending", "resident", "retainedWasmBytes", "peakRetainedWasmBytes",
] as const;

type Count = Exclude<typeof ARM64_COMPILATION_FIELDS[number], "version">;

export const ARM64_COMPILATION_SOURCE_FIELDS = [
  "distinctRoots", "repeatPreparations", "unclassifiedPreparations",
] as const;

type SourceActivity = Readonly<Record<typeof ARM64_COMPILATION_SOURCE_FIELDS[number], number>>;

export const ARM64_COMPILATION_PROTECTION_FIELDS = ["bindings", "wasmBytes", "admissions"] as const;
type ProtectedRetention = Readonly<Record<typeof ARM64_COMPILATION_PROTECTION_FIELDS[number], number>>;

export const ARM64_SELECTION_MISS_FIELDS = [
  "unavailablePage", "belowThreshold", "pendingLimit", "noCandidate", "prepared",
] as const;
type SelectionMisses = Readonly<Record<typeof ARM64_SELECTION_MISS_FIELDS[number], number>>;

export interface Arm64CompilerTiming {
  readonly submittedUnits: number;
  readonly settledUnits: number;
  readonly compiledUnits: number;
  readonly workerMilliseconds: number;
  /** End-to-end time through reply delivery and execution-worker settlement. */
  readonly submitToSettlementMilliseconds: number;
  readonly instantiationMilliseconds: number;
}

export type Arm64CompilationProfile = Readonly<Record<Count, number>> & {
  readonly sourceActivity?: SourceActivity;
  readonly compilerTiming?: Arm64CompilerTiming;
  readonly protectedRetention?: ProtectedRetention;
} & (
  | { readonly version: 1 }
  | { readonly version: 2; readonly selectionMisses: SelectionMisses }
);

export function decodeArm64CompilationProfile(value: unknown): Arm64CompilationProfile {
  const profile = record(value, "ARM64 compilation profile");
  const version = integer(profile["version"], "ARM64 compilation profile version", 1, 2);
  const required = version === 2 ? [...ARM64_COMPILATION_FIELDS, "selectionMisses"] : ARM64_COMPILATION_FIELDS;
  exactKeys(profile, required, ["sourceActivity", "compilerTiming", "protectedRetention"]);
  const count = (name: Count) => integer(profile[name], "ARM64 compilation " + name, 0);
  const prepared = count("prepared"), installed = count("installed"), pending = count("pending");
  const replacements = count("replacements"), evictions = count("evictions"), resident = count("resident");
  const evictionProbes = count("evictionProbes"), abandonedPending = count("abandonedPending"), peakPending = count("peakPending");
  const retainedWasmBytes = count("retainedWasmBytes"), peakRetainedWasmBytes = count("peakRetainedWasmBytes");
  if (installed + pending + abandonedPending > prepared || pending > peakPending || peakPending > prepared
    || resident + replacements + evictions !== installed || evictionProbes < evictions
    || retainedWasmBytes > peakRetainedWasmBytes || (resident === 0) !== (retainedWasmBytes === 0)) {
    throw new VMError("PROTOCOL_ERROR", "ARM64 compilation counts do not reconcile");
  }
  const sourceActivity = profile["sourceActivity"] === undefined
    ? undefined : decodeSourceActivity(profile["sourceActivity"], prepared);
  const compilerTiming = profile["compilerTiming"] === undefined
    ? undefined : decodeCompilerTiming(profile["compilerTiming"]);
  const protectedRetention = profile["protectedRetention"] === undefined
    ? undefined : decodeProtectedRetention(profile["protectedRetention"], resident, retainedWasmBytes, installed);
  const common = {
    prepared, installed, replacements, evictions, evictionProbes, abandonedPending,
    peakPending, pending, resident, retainedWasmBytes, peakRetainedWasmBytes,
    ...(sourceActivity === undefined ? {} : { sourceActivity }),
    ...(compilerTiming === undefined ? {} : { compilerTiming }),
    ...(protectedRetention === undefined ? {} : { protectedRetention }),
  };
  return version === 2
    ? { ...common, version, selectionMisses: decodeSelectionMisses(profile["selectionMisses"], prepared) }
    : { ...common, version: 1 };
}

function decodeSelectionMisses(value: unknown, prepared: number): SelectionMisses {
  const fields = record(value, "ARM64 selection misses");
  exactKeys(fields, ARM64_SELECTION_MISS_FIELDS);
  const count = (name: keyof SelectionMisses, max?: number) =>
    integer(fields[name], "ARM64 selection " + name, 0, max);
  return {
    unavailablePage: count("unavailablePage"), belowThreshold: count("belowThreshold"),
    pendingLimit: count("pendingLimit"), noCandidate: count("noCandidate"), prepared: count("prepared", prepared),
  };
}

function decodeProtectedRetention(value: unknown, resident: number, retained: number, installed: number): ProtectedRetention {
  const fields = record(value, "ARM64 protected retention");
  exactKeys(fields, ARM64_COMPILATION_PROTECTION_FIELDS);
  const bindings = integer(fields["bindings"], "ARM64 protected bindings", 0, resident);
  const wasmBytes = integer(fields["wasmBytes"], "ARM64 protected Wasm bytes", 0, retained);
  const admissions = integer(fields["admissions"], "ARM64 protection admissions", bindings, installed);
  if ((bindings === 0) !== (wasmBytes === 0)) {
    throw new VMError("PROTOCOL_ERROR", "ARM64 protected retention counts do not reconcile");
  }
  return { bindings, wasmBytes, admissions };
}

function decodeCompilerTiming(value: unknown): Arm64CompilerTiming {
  const timing = record(value, "ARM64 compiler timing");
  exactKeys(timing, ["submittedUnits", "settledUnits", "compiledUnits", "workerMilliseconds",
    "submitToSettlementMilliseconds", "instantiationMilliseconds"]);
  const submittedUnits = integer(timing["submittedUnits"], "ARM64 submitted compiler units", 0);
  const settledUnits = integer(timing["settledUnits"], "ARM64 settled compiler units", 0, submittedUnits);
  const compiledUnits = integer(timing["compiledUnits"], "ARM64 successful compiler units", 0, settledUnits);
  return {
    submittedUnits, settledUnits, compiledUnits,
    workerMilliseconds: finiteNonnegativeNumber(timing["workerMilliseconds"], "ARM64 compiler worker time"),
    submitToSettlementMilliseconds: finiteNonnegativeNumber(timing["submitToSettlementMilliseconds"], "ARM64 compiler round-trip time"),
    instantiationMilliseconds: finiteNonnegativeNumber(timing["instantiationMilliseconds"], "ARM64 JIT instantiation time"),
  };
}

function decodeSourceActivity(value: unknown, prepared: number): SourceActivity {
  const recordFields = record(value, "ARM64 source preparation counts");
  exactKeys(recordFields, ARM64_COMPILATION_SOURCE_FIELDS);
  const distinctRoots = integer(recordFields["distinctRoots"], "ARM64 distinct roots", 0, 131_072);
  const repeatPreparations = integer(recordFields["repeatPreparations"], "ARM64 repeat preparations", 0);
  const unclassifiedPreparations = integer(recordFields["unclassifiedPreparations"], "ARM64 unclassified preparations", 0);
  if (distinctRoots + repeatPreparations + unclassifiedPreparations !== prepared) {
    throw new VMError("PROTOCOL_ERROR", "ARM64 source preparation counts do not reconcile");
  }
  return { distinctRoots, repeatPreparations, unclassifiedPreparations };
}
