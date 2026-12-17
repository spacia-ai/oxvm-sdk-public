import { type JitTranslatorTransport, JitTranslatorClient } from "./jit-translator-client.js";
import {
  JIT_TRANSLATOR_PROTOCOL_VERSION,
  type JitTranslatorAttach,
  type JitTranslatorResponse,
  decodeJitTranslatorAttach,
} from "./jit-translator-protocol.js";
import { initializeFurtherSharedInstance } from "../userspace-shared-engine.js";
import { wasmModuleContentKey } from "../userspace-vcpu-protocol.js";

/**
 * A translator that runs on the test's thread: `pump` does what the worker's loop does, for
 * the regions queued so far, and delivers the responses as the worker's messages. With
 * `refuseCompiles` it reports every module as refused by the browser.
 */
export class InlineTranslator implements JitTranslatorTransport {
  readonly #listeners = new Map<string, Set<(event: Event) => void>>();
  readonly ready = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  #attach: JitTranslatorAttach | undefined;
  #instance: WebAssembly.Instance | undefined;
  refuseCompiles = false;
  terminated = false;
  translated = 0;
  /** Modules that held more than one translation. */
  linkedBatches = 0;

  postMessage(message: unknown): void {
    this.#attach = decodeJitTranslatorAttach(message);
  }

  /** Sets the second engine instance up and reports it, as the worker does after `attach`. */
  start(): void {
    const attach = this.#attach;
    if (attach === undefined) throw new Error("the translator was not attached");
    const namespaces: Record<string, Record<string, WebAssembly.ImportValue>> = { env: { memory: attach.memory } };
    for (const entry of WebAssembly.Module.imports(attach.module)) {
      if (entry.kind === "function") (namespaces[entry.module] ??= {})[entry.name] = () => { throw new Error("host import called"); };
    }
    this.#instance = new WebAssembly.Instance(attach.module, namespaces);
    initializeFurtherSharedInstance(this.#instance, attach.memory);
    this.#deliver({ version: JIT_TRANSLATOR_PROTOCOL_VERSION, type: "started" });
  }

  /** Translates every queued region, in batches of at most `maximumMembers`, and delivers
   * the results. */
  pump(maximumMembers = 256): void {
    const attach = this.#attach;
    const instance = this.#instance;
    if (attach === undefined || instance === undefined || this.terminated) return;
    for (;;) {
      const count = this.#number(instance, "oxidevm_jit_emission_run_batch", 0, maximumMembers);
      if (count === 0) return;
      const members: { id: bigint; artifact: { cacheKey: bigint; moduleLength: number }; contentKey: string }[] = [];
      const failed: bigint[] = [];
      let own: Uint8Array<ArrayBuffer> | undefined;
      for (let index = 0; index < count; index += 1) {
        const id = BigInt.asUintN(64, this.#wide(instance, "oxidevm_jit_emission_finished_id_at", index));
        const length = this.#number(instance, "oxidevm_jit_emission_finished_len_at", index);
        if (length === 0) { failed.push(id); continue; }
        const pointer = this.#number(instance, "oxidevm_jit_emission_finished_ptr_at", index);
        const moduleLength = this.#number(instance, "oxidevm_jit_emission_finished_artifact_len_at", index);
        const prefixLength = moduleLength > 0 && moduleLength <= length ? moduleLength : length;
        const contentKey = wasmModuleContentKey(
          new Uint8Array(attach.memory.buffer, pointer >>> 0, prefixLength),
        );
        members.push({
          id,
          artifact: {
            cacheKey: BigInt.asUintN(64, this.#wide(instance, "oxidevm_jit_emission_finished_artifact_key_at", index)),
            moduleLength,
          },
          contentKey,
        });
        own ??= this.#copy(attach.memory, pointer, length);
      }
      const linkedLength = this.#number(instance, "oxidevm_jit_emission_finished_linked_len");
      const bytes = linkedLength === 0 ? own : this.#copy(attach.memory, this.#number(instance, "oxidevm_jit_emission_finished_linked_ptr"), linkedLength);
      if (this.#number(instance, "oxidevm_jit_emission_publish") !== 0) throw new Error("publish failed");
      for (const id of failed) {
        this.#deliver({ version: JIT_TRANSLATOR_PROTOCOL_VERSION, type: "untranslated", id, artifact: null, errorName: "EmissionError", reason: "no module" });
      }
      if (bytes === undefined) continue;
      if (this.refuseCompiles) {
        for (const member of members) {
          this.#deliver({ version: JIT_TRANSLATOR_PROTOCOL_VERSION, type: "untranslated", id: member.id, artifact: member.artifact, errorName: "CompileError", reason: "refused by the test" });
        }
        continue;
      }
      this.translated += members.length;
      if (members.length > 1) this.linkedBatches += 1;
      this.#deliver({
        version: JIT_TRANSLATOR_PROTOCOL_VERSION, type: "translated", members, module: new WebAssembly.Module(bytes),
        linkedBytes: linkedLength === 0 ? null : linkedLength, compileMilliseconds: 0,
      });
    }
  }

  #copy(memory: WebAssembly.Memory, pointer: number, length: number): Uint8Array<ArrayBuffer> {
    const bytes = new Uint8Array(length);
    bytes.set(new Uint8Array(memory.buffer, pointer >>> 0, length));
    return bytes;
  }

  /** The worker could not create its engine instance and says so, as its catch block does. */
  failToInstantiate(): void {
    this.#deliver({ version: JIT_TRANSLATOR_PROTOCOL_VERSION, type: "failed", phase: "instantiate", errorName: "RangeError", reason: "refused by the test" });
  }

  /** The worker died: its `error` event reaches the client. */
  crash(): void {
    for (const listener of this.#listeners.get("error") ?? []) listener(new Event("error"));
  }

  terminate(): void {
    this.terminated = true;
  }

  addEventListener(type: string, listener: (event: Event) => void): void {
    let listeners = this.#listeners.get(type);
    if (listeners === undefined) this.#listeners.set(type, listeners = new Set());
    listeners.add(listener);
  }

  removeEventListener(type: string, listener: (event: Event) => void): void {
    this.#listeners.get(type)?.delete(listener);
  }

  #deliver(response: JitTranslatorResponse): void {
    Atomics.add(this.ready, 0, 1);
    for (const listener of this.#listeners.get("message") ?? []) listener(new MessageEvent("message", { data: response }));
  }

  #number(instance: WebAssembly.Instance, name: string, ...values: number[]): number {
    const result = callExport(instance, name, values);
    if (typeof result !== "number") throw new Error(`${name} returned no number`);
    return result;
  }

  #wide(instance: WebAssembly.Instance, name: string, ...values: number[]): bigint {
    const result = callExport(instance, name, values);
    if (typeof result !== "bigint") throw new Error(`${name} returned no bigint`);
    return result;
  }
}

function callExport(instance: WebAssembly.Instance, name: string, values: readonly number[]): unknown {
  const value = instance.exports[name];
  if (typeof value !== "function") throw new Error(`engine export ${name} is missing`);
  return Reflect.apply(value, undefined, values);
}

/** A client over an inline translator, for `instantiateRuntime`'s translator parameter. */
export function inlineTranslatorClient(): { readonly translator: InlineTranslator; readonly client: () => JitTranslatorClient } {
  const translator = new InlineTranslator();
  return {
    translator,
    client: () => new JitTranslatorClient({ createTransport: () => translator, sharedCounter: () => translator.ready, warmEntries: false }),
  };
}
