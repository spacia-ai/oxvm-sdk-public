/// <reference lib="webworker" />

// Translates Tier-1 regions off the guest's execution thread. This worker runs a second
// instance of the shared Userspace engine on the guest's memory. The guest's instance queues
// regions inside the engine; this instance writes each region's module, the browser compiles
// it here, and the compiled module is posted to the execution worker, which installs it between
// guest transactions. The instance never calls a host import and never reads guest memory.

import { postCounted } from "../host-attention.js";
import { decodeJitModuleExit, JIT_CONTEXT_LENGTH } from "../core-abi.js";
import { JIT_DISPATCH_TABLE_INITIAL_ENTRIES, MAX_LINKED_JIT_MEMBERS } from "../jit-cache.js";
import {
  JIT_TRANSLATOR_PROTOCOL_VERSION,
  type JitTranslatorAttach,
  type JitTranslatedMember,
  type JitTranslatorFailurePhase,
  type JitTranslatorResponse,
  decodeJitTranslatorAttach,
} from "./control/jit-translator-protocol.js";
import { warmArm64ModuleEntries } from "./arm64-wasm-warm.js";
import { initializeFurtherSharedInstance } from "./userspace-shared-engine.js";
import { wasmModuleContentKey } from "./userspace-vcpu-protocol.js";

/** How long one engine call waits for a region; the loop never returns to the event loop. */
const WAIT_MILLISECONDS = 20;

interface TranslatorEngine {
  /** Emits up to `maximumMembers` queued regions; the number of finished members. */
  readonly runBatch: (waitMilliseconds: number, maximumMembers: number) => number;
  readonly linkedPointer: () => number;
  readonly linkedLength: () => number;
  readonly idAt: (index: number) => bigint;
  readonly pointerAt: (index: number) => number;
  readonly lengthAt: (index: number) => number;
  readonly artifactKeyAt: (index: number) => bigint;
  readonly artifactLengthAt: (index: number) => number;
  readonly publish: () => number;
}

self.addEventListener("message", (event: MessageEvent<unknown>) => {
  // A message that is no attachment names no counter to report through: the worker's error
  // event tells the execution worker.
  const attach = decodeJitTranslatorAttach(event.data);
  const post = (response: JitTranslatorResponse): void => {
    postCounted(attach.ready, () => { self.postMessage(response); });
  };
  let phase: JitTranslatorFailurePhase = "instantiate";
  try {
    const instance = instantiateEngine(attach);
    // From here engine code runs on the guest's memory: a failure may leave it unsound.
    phase = "engine";
    translate(attach, bindEngine(instance, attach.memory), post);
  } catch (error) {
    // The counted post ends the guest's slice, so the execution worker hears of it at once.
    post({
      version: JIT_TRANSLATOR_PROTOCOL_VERSION, type: "failed", phase,
      errorName: error instanceof Error ? error.name.slice(0, 64) : "non-Error",
      reason: error instanceof Error ? error.message : "non-Error JIT translator failure",
    });
    self.close();
  }
}, { once: true });

function translate(attach: JitTranslatorAttach, engine: TranslatorEngine, post: (response: JitTranslatorResponse) => void): never {
  post({ version: JIT_TRANSLATOR_PROTOCOL_VERSION, type: "started" });
  for (;;) {
    const count = engine.runBatch(WAIT_MILLISECONDS, MAX_LINKED_JIT_MEMBERS);
    if (count === 0) continue;
    if (count > MAX_LINKED_JIT_MEMBERS) throw new Error("the engine finished more members than asked for");
    const members: JitTranslatedMember[] = [];
    const failed: bigint[] = [];
    let own: Uint8Array<ArrayBuffer> | undefined;
    for (let index = 0; index < count; index += 1) {
      const id = BigInt.asUintN(64, engine.idAt(index));
      const length = engine.lengthAt(index);
      if (length === 0) {
        failed.push(id);
        continue;
      }
      const pointer = engine.pointerAt(index);
      const moduleLength = engine.artifactLengthAt(index);
      const prefixLength = moduleLength > 0 && moduleLength <= length ? moduleLength : length;
      const contentKey = wasmModuleContentKey(
        new Uint8Array(attach.memory.buffer, pointer >>> 0, prefixLength),
      );
      members.push({
        id,
        artifact: { cacheKey: BigInt.asUintN(64, engine.artifactKeyAt(index)), moduleLength },
        contentKey,
      });
      own ??= copyOut(attach.memory, pointer, length);
    }
    const linkedLength = engine.linkedLength();
    // A compile needs bytes the engine cannot change, and shared memory is not accepted.
    const bytes = linkedLength === 0 ? own : copyOut(attach.memory, engine.linkedPointer(), linkedLength);
    if (linkedLength === 0 && members.length > 1) throw new Error("the engine finished unlinked members together");
    if (bytes === undefined) {
      if (engine.publish() !== 0) throw new Error("the engine refused to publish its translations");
      for (const id of failed) {
        post({
          version: JIT_TRANSLATOR_PROTOCOL_VERSION, type: "untranslated", id, artifact: null,
          errorName: "EmissionError", reason: "the engine emitted no module",
        });
      }
      continue;
    }
    const started = performance.now();
    let compiled: { readonly module: WebAssembly.Module; readonly compileMilliseconds: number } | undefined;
    let compileError: unknown;
    try {
      const module = new WebAssembly.Module(bytes);
      if (attach.warmEntries) warmModuleEntries(module, members.length);
      compiled = { module, compileMilliseconds: performance.now() - started };
    } catch (error) {
      compileError = error;
    }
    // Publish engine results only after compilation and warm-up complete so the guest thread's
    // `has_ready_results()` check does not exit the interpreter while this worker is still compiling.
    if (engine.publish() !== 0) throw new Error("the engine refused to publish its translations");
    for (const id of failed) {
      post({
        version: JIT_TRANSLATOR_PROTOCOL_VERSION, type: "untranslated", id, artifact: null,
        errorName: "EmissionError", reason: "the engine emitted no module",
      });
    }
    if (compiled !== undefined) {
      post({
        version: JIT_TRANSLATOR_PROTOCOL_VERSION, type: "translated", members,
        module: compiled.module,
        linkedBytes: linkedLength === 0 ? null : linkedLength,
        compileMilliseconds: compiled.compileMilliseconds,
      });
    } else {
      // The browser refused the module: every member of it is reported.
      const errorName = compileError instanceof Error ? compileError.name.slice(0, 64) : "non-Error";
      const reason = compileError instanceof Error ? compileError.message : "non-Error JIT translator failure";
      for (const member of members) {
        post({
          version: JIT_TRANSLATOR_PROTOCOL_VERSION, type: "untranslated", id: member.id, artifact: member.artifact,
          errorName, reason,
        });
      }
    }
  }
}

function copyOut(memory: WebAssembly.Memory, pointer: number, length: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(length);
  bytes.set(new Uint8Array(memory.buffer, pointer >>> 0, length));
  return bytes;
}

function instantiateEngine({ module, memory }: JitTranslatorAttach): WebAssembly.Instance {
  const namespaces: Record<string, Record<string, WebAssembly.ImportValue>> = { env: { memory } };
  for (const entry of WebAssembly.Module.imports(module)) {
    if (entry.kind === "function") (namespaces[entry.module] ??= {})[entry.name] = refuseHostImport;
  }
  return new WebAssembly.Instance(module, namespaces);
}

function bindEngine(instance: WebAssembly.Instance, memory: WebAssembly.Memory): TranslatorEngine {
  initializeFurtherSharedInstance(instance, memory);
  const numeric = (name: string) => (...values: number[]): number => {
    const result = callExport(instance, name, values);
    if (typeof result !== "number") throw new Error(`engine export ${name} returned no number`);
    return result;
  };
  const wide = (name: string) => (...values: number[]): bigint => {
    const result = callExport(instance, name, values);
    if (typeof result !== "bigint") throw new Error(`engine export ${name} returned no bigint`);
    return result;
  };
  return {
    runBatch: numeric("oxidevm_jit_emission_run_batch"),
    linkedPointer: numeric("oxidevm_jit_emission_finished_linked_ptr"),
    linkedLength: numeric("oxidevm_jit_emission_finished_linked_len"),
    idAt: wide("oxidevm_jit_emission_finished_id_at"),
    pointerAt: numeric("oxidevm_jit_emission_finished_ptr_at"),
    lengthAt: numeric("oxidevm_jit_emission_finished_len_at"),
    artifactKeyAt: wide("oxidevm_jit_emission_finished_artifact_key_at"),
    artifactLengthAt: numeric("oxidevm_jit_emission_finished_artifact_len_at"),
    publish: numeric("oxidevm_jit_emission_publish"),
  };
}

function callExport(instance: WebAssembly.Instance, name: string, values: readonly number[]): unknown {
  const value = instance.exports[name];
  if (typeof value !== "function") throw new Error(`engine export ${name} is missing`);
  return Reflect.apply(value, undefined, values);
}

function refuseHostImport(): never {
  throw new Error("the JIT translator instance called a host import");
}

let scratch: WebAssembly.ModuleImports | undefined;

/** Runs each entry of the module with a zero budget, so the browser compiles them before
 * the guest enters them. A module that cannot be warmed is still handed over. */
function warmModuleEntries(module: WebAssembly.Module, members: number): void {
  try {
    const moduleImports = WebAssembly.Module.imports(module);
    if (moduleImports.some(entry => entry.module === "env")) {
      warmArm64ModuleEntries(module, moduleImports);
      return;
    }
    if (scratch === undefined) {
      const pages = Math.ceil(JIT_CONTEXT_LENGTH / 65_536);
      const table = new WebAssembly.Table({ element: "anyfunc", initial: JIT_DISPATCH_TABLE_INITIAL_ENTRIES });
      scratch = {
        memory: new WebAssembly.Memory({ initial: pages, maximum: 65_536, shared: true }),
        dispatch_table: table,
        record_dispatch_table: table,
      };
    }
    const functions = moduleImports.filter(entry => entry.kind === "function");
    const imports = Object.fromEntries(functions.map(entry => [entry.name, warmupImport]));
    const instance = new WebAssembly.Instance(module, { oxidevm: { ...imports, ...scratch } });
    const table = instance.exports["member_table"];
    const entries = table instanceof WebAssembly.Table
      ? Array.from({ length: Math.min(members, table.length) }, (_, index): unknown => table.get(index))
      : [instance.exports["trace"]];
    for (const entry of entries) {
      // A zero budget stops the translated entry before it executes a guest instruction.
      if (typeof entry === "function") decodeJitModuleExit(Reflect.apply(entry, undefined, [0, 0n, 0]));
    }
  } catch {
    // Warm-up only moves compile time; its failure changes nothing the guest can see.
  }
}

function warmupImport(): never {
  throw new Error("JIT warm-up reached an engine helper");
}
