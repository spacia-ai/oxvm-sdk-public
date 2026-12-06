import { VMError } from "../../errors.js";
import { assertStatus, callNumber, type Core } from "./core.js";
import type { JitBlock } from "./core.js";
import { type JitDegradation, recordJitFailure } from "./jit-health.js";
import {
  installCompiledJitModule,
  installLinkedJitMember,
  instantiateLinkedJitModule,
  type LinkedJitInstance,
  type PreparedJitModule,
} from "./jit-module-install.js";
import type { JitTranslation, JitTranslatorClient } from "./jit-translator-client.js";
import type { JitTranslatedArtifact } from "./jit-translator-protocol.js";

/** The core's `JitSettleOutcome` wire values. */
const SETTLE_COMPILED = 0;
const SETTLE_FAILED = 1;
const SETTLE_ABANDONED = 2;
/** `oxidevm_jit_emission_settle`: the engine discarded the result and cached nothing. */
const SETTLE_DISCARDED = 0x100;
/** `oxidevm_jit_emission_settle`: a translator keeps the engine's exchange; nothing changed. */
const SETTLE_BUSY = 0x101;
/** Compiled modules held for sites the guest has not come back to; the oldest leave first. */
const MAXIMUM_HELD_MODULES = 4_096;

/** One compiled module of the translator: one translation, or several linked together. */
interface TranslatedBatch {
  readonly module: WebAssembly.Module;
  readonly compileMilliseconds: number;
  readonly members: number;
  /** The linked module's length, or null for one translation's own module. */
  readonly linkedBytes: number | null;
  readonly number: number;
  /** The linked module's instance, made when its first member is installed. */
  linked?: LinkedJitInstance & { readonly instantiationMilliseconds: number };
}

/** A translation the translator compiled, until the guest's next visit to its site installs
 * it with `installTranslatedJitModule`. */
export interface TranslatedJitModule {
  readonly batch: TranslatedBatch;
  readonly memberIndex: number;
}

/** One translation waiting to be settled in the core. */
interface UnsettledTranslation {
  readonly id: bigint;
  readonly artifact: JitTranslatedArtifact | null;
  /** The compiled module, or why there is none. */
  readonly outcome: TranslatedJitModule | { readonly errorName: string; readonly reason: string };
}

/** Batch numbers of the translator start here, apart from the compiler's own batches. */
const FIRST_TRANSLATED_BATCH = 0x4000_0000;

/** Installs a translated module as the block of `prepared`'s artifact. A linked module is
 * instantiated once, for its first member. */
export function installTranslatedJitModule(loaded: Core, prepared: PreparedJitModule, held: TranslatedJitModule): JitBlock {
  const { batch } = held;
  if (batch.linkedBytes === null) {
    return installCompiledJitModule(loaded, prepared, batch.module, batch.compileMilliseconds);
  }
  batch.linked ??= instantiateLinkedJitModule(loaded, batch.module, batch.members, batch.linkedBytes);
  return installLinkedJitMember(
    loaded,
    prepared,
    batch.linked,
    { kind: "linked", batch: batch.number, memberIndex: held.memberIndex, members: batch.members },
    {
      compileMilliseconds: batch.compileMilliseconds / batch.members,
      instantiationMilliseconds: batch.linked.instantiationMilliseconds / batch.members,
    },
  );
}

/**
 * Tier-1 regions translated off the guest's thread for one engine memory. While a translator
 * runs, the core queues each hot region for it instead of emitting a Compile transaction, and
 * the guest interprets the region's blocks. Between transactions this settles every finished
 * translation in the core, which caches it when its code is unchanged, and keeps the compiled
 * module. The next visit to the site is an ordinary Compile transaction whose module is already
 * compiled: `take` hands it over and the JIT runtime installs it. The core owns which regions
 * are pending; this owns the translator, the compiled modules and the enable switch.
 */
export class JitTranslatedInstall {
  readonly #client: JitTranslatorClient | undefined;
  readonly #modules = new Map<string, TranslatedJitModule>();
  /** Translations received and not settled yet, oldest first. */
  #unsettled: UnsettledTranslation[] = [];
  /** The core that queues regions for the translator now. */
  #enabledFor: Core | undefined;
  #batches = 0;

  constructor(client?: JitTranslatorClient) {
    this.#client = client;
  }

  /** Starts the translator on the engine's shared memory; without one, nothing changes. */
  start(module: WebAssembly.Module, memory: WebAssembly.Memory): void {
    this.#client?.start(module, memory);
  }

  /** Whether translations wait to be settled, or the core's switch lags the translator. */
  hasWork(): boolean {
    const client = this.#client;
    if (client === undefined) return false;
    return client.hasResults()
      || this.#unsettled.length !== 0
      || client.state === "failed"
      || client.state === "running" && this.#enabledFor === undefined
      || client.state === "unavailable" && this.#enabledFor !== undefined;
  }

  /** Whether the guest's slice should end so a finished translation is settled, or the
   * translator's failure is heard. */
  shouldYield(): boolean {
    const client = this.#client;
    if (client === undefined) return false;
    return client.state === "failed" || this.#enabledFor !== undefined && client.resultReady();
  }

  /**
   * Settles every finished translation and keeps the core's switch in step with the
   * translator. Call between transactions only. A module the browser refused to compile
   * settles as failed and degrades the JIT; that state change is returned.
   */
  settle(loaded: Core): JitDegradation | undefined {
    const client = this.#client;
    if (client === undefined) return undefined;
    if (client.state === "failed") {
      // Engine code died in the translator's instance, perhaps inside the exchange or the
      // allocator it shares with the guest's instance: nothing in this memory runs again.
      throw new VMError("VM_FAULT", "the JIT translator failed in engine code", {
        reason: "jit-translator-failed",
        errorName: client.failure?.errorName ?? "unknown",
        cause: client.failure?.reason ?? "the translator worker died",
      });
    }
    let degradation: JitDegradation | undefined;
    for (const result of client.take()) this.#receive(result);
    // Another core's memory has another translator; its results cannot arrive here.
    if (this.#enabledFor !== loaded) this.#unsettled = [];
    while (this.#unsettled.length !== 0) {
      const [next] = this.#unsettled;
      if (next === undefined) break;
      const settled = this.#settleTranslation(loaded, next);
      // The translator keeps the engine's exchange: the rest is settled at the next call.
      if (settled === "busy") break;
      this.#unsettled.shift();
      degradation ??= settled;
    }
    const wanted = client.state === "running" && loaded.jitHealth.state === "active";
    if (wanted && this.#enabledFor === undefined) {
      assertStatus(callNumber(loaded, "oxidevm_jit_emission_enable", [1]));
      this.#enabledFor = loaded;
    } else if (!wanted && this.#enabledFor === loaded) {
      // The core forgets its pending regions and translates them itself from here on.
      assertStatus(callNumber(loaded, "oxidevm_jit_emission_enable", [0]));
      this.#enabledFor = undefined;
    }
    return degradation;
  }

  /** The compiled module of `artifactKey`, once: the caller installs it. */
  take(artifactKey: string): TranslatedJitModule | undefined {
    const held = this.#modules.get(artifactKey);
    if (held !== undefined) this.#modules.delete(artifactKey);
    return held;
  }

  /** The machine or its JIT state is being replaced: held modules name translations of the
   * old state. The core dropped its pending regions with that state. */
  invalidate(): void {
    this.#modules.clear();
  }

  #receive(result: JitTranslation): void {
    if (result.kind === "untranslated") {
      this.#unsettled.push({ id: result.id, artifact: result.artifact, outcome: { errorName: result.errorName, reason: result.reason } });
      return;
    }
    const batch: TranslatedBatch = {
      module: result.module,
      compileMilliseconds: result.compileMilliseconds,
      members: result.members.length,
      linkedBytes: result.linkedBytes,
      number: FIRST_TRANSLATED_BATCH + this.#batches,
    };
    this.#batches += 1;
    for (const [memberIndex, member] of result.members.entries()) {
      this.#unsettled.push({ id: member.id, artifact: member.artifact, outcome: { batch, memberIndex } });
    }
  }

  dispose(): void {
    this.#modules.clear();
    this.#unsettled = [];
    this.#enabledFor = undefined;
    this.#client?.dispose();
  }

  #settleTranslation(loaded: Core, translation: UnsettledTranslation): JitDegradation | "busy" | undefined {
    const status = callNumber(loaded, "oxidevm_jit_emission_settle", [translation.id]);
    if (status === SETTLE_BUSY) return "busy";
    // The code changed, the runtime was cleared, or the engine emitted nothing.
    if (status === SETTLE_DISCARDED) return undefined;
    assertStatus(status);
    const { artifact, outcome } = translation;
    if (artifact === null) {
      throw new VMError("VM_FAULT", "the engine cached a translation that has no module");
    }
    const settle = (result: number): void => {
      assertStatus(callNumber(loaded, "oxidevm_jit_compile_settled", [
        artifact.cacheKey, artifact.moduleLength, result,
      ]));
    };
    if (loaded.jitHealth.state !== "active") {
      settle(SETTLE_ABANDONED);
      return undefined;
    }
    if (!("batch" in outcome)) {
      settle(SETTLE_FAILED);
      return recordJitFailure(loaded.jitHealth, {
        phase: "background-compile",
        generation: loaded.runtimeEpoch,
        cacheKey: artifact.cacheKey,
        error: { name: outcome.errorName, message: outcome.reason },
      });
    }
    this.#hold(`${artifact.cacheKey.toString(16)}:${String(artifact.moduleLength)}`, outcome);
    settle(SETTLE_COMPILED);
    return undefined;
  }

  #hold(artifactKey: string, module: TranslatedJitModule): void {
    this.#modules.delete(artifactKey);
    this.#modules.set(artifactKey, module);
    if (this.#modules.size <= MAXIMUM_HELD_MODULES) return;
    // A site the guest never returns to: its next Compile transaction compiles as before.
    const [oldest] = this.#modules.keys();
    if (oldest !== undefined) this.#modules.delete(oldest);
  }
}
