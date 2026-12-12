import { decodeGuestProcessWireEvent } from "../protocol/agent.js";
import type { UserspaceOperations } from "../userspace-protocol.js";
import { PROTOCOL_VERSION } from "../protocol/common.js";
import {
  decodeRuntimeProbeRequest, encodeRuntimeProbeReport, encodeRuntimeProbeTake, parseRuntimeProbeOutput,
  ANDROID_RUNTIME_PROBE_DEADLINE_MS, RUNTIME_PROBE_MAX_OUTPUT,
  decodeAccelerationBackgroundPending, encodeAccelerationBackgroundPoll,
  type RuntimeProbeEnding, type RuntimeProbeReport,
} from "../js-process/runtime-probe.js";

/** "unavailable": the probe's port broke, which says nothing about the binary. */
export interface RuntimeProbeRun { readonly stdout: Uint8Array; readonly ending: RuntimeProbeEnding | "unavailable" }
export interface RuntimeProbePorts {
  /** Rust's command operations, through the runtime instance. */
  command(bytes: Uint8Array<ArrayBuffer>): Uint8Array;
  /** Runs `path` in Linux; rejects when the process cannot start. */
  run(requestId: string, path: string, signal: AbortSignal): Promise<RuntimeProbeRun>;
  /** Services Rust's pending knowledge change even after the last guest process ended. */
  settled?(): void;
  failed?(error: unknown): void;
}
const MAX_RUNNING = 2;
// Limit the wait to two minutes, even when the probe has more time left.
const MAX_REPEAT_WAIT_MS = 120_000;

type ManagedLaunch = Pick<UserspaceOperations["spawn-managed"]["request"],
  "cpuProfile" | "rootTreeSha256" | "executable" | "environment" | "cwd" | "terminal">;
export type ProbeLaunch = Pick<ManagedLaunch, "rootTreeSha256" | "executable" | "environment" | "cwd"> & { readonly sha256: string };

/** Only a verified image read can identify the file. Keep the port and rootfs out of the wait. */
export function androidProbeLaunch(request: ManagedLaunch, sha256: string | undefined): ProbeLaunch | undefined {
  if (request.cpuProfile !== "android-arm64" || request.terminal !== undefined || sha256 === undefined) return undefined;
  const { rootTreeSha256, executable, environment, cwd } = request;
  return { rootTreeSha256, executable, environment, cwd, sha256 };
}

interface RunningProbe {
  readonly controller: AbortController;
  readonly done: Promise<void>;
  readonly repeat: { readonly launch: ProbeLaunch; readonly deadline: number; readonly release: AbortController } | undefined;
}

function sameLaunch(a: ProbeLaunch, b: ProbeLaunch): boolean {
  return a.rootTreeSha256 === b.rootTreeSha256 && a.executable === b.executable && a.sha256 === b.sha256
    && a.cwd === b.cwd && a.environment.length === b.environment.length
    && a.environment.every((value, index) => value === b.environment[index]);
}

/**
 * ADR 0026, 1.5: runs the runtime probes Rust asks for, each in Linux on a fixed script, and
 * hands Rust what they printed. It decides nothing: Rust checks the build, remembers it and asks
 * for the table to be persisted. A save or suspend ends running probes without a verdict, and
 * none start until it ends; so does a probe that could not start, which says nothing about the
 * binary (a passing process limit), and a later launch asks again.
 */
export class UserspaceRuntimeProbes {
  readonly #running = new Map<string, RunningProbe>();
  #suspended = false;
  #disposed = false;
  #background: ReturnType<typeof setInterval> | undefined;
  #backgroundDisabled = false;
  constructor(readonly ports: RuntimeProbePorts, readonly limit = MAX_RUNNING) {}

  /** The first launch has its PID already. Only a probe taken on that turn can delay a repeat.
   * A nested exec and a background poll call pump without a launch. */
  pump(launch?: ProbeLaunch): void {
    if (this.#disposed || this.#suspended) return;
    if (!this.#backgroundDisabled) this.#background ??= setInterval(() => {
      if (this.#disposed || this.#suspended) return;
      try {
        const pending = decodeAccelerationBackgroundPending(this.ports.command(encodeAccelerationBackgroundPoll(BigInt(Math.floor(performance.now())))));
        if (pending === "disabled") { this.#backgroundDisabled = true; this.#stopBackground(); }
        else if (pending) this.ports.settled?.();
      } catch (error) { this.ports.failed?.(error); }
    }, 500);
    while (this.#running.size < this.limit) {
      const request = decodeRuntimeProbeRequest(this.ports.command(encodeRuntimeProbeTake()));
      if (request === undefined) return;
      const controller = new AbortController(), requestId = request.token ?? request.sha256;
      // Two issued loader contexts can name the same binary. Do not guess which one to join.
      for (const active of this.#running.values()) active.repeat?.release.abort();
      const repeat = this.#running.size === 0 && launch?.executable === request.path && launch.sha256 === request.sha256
        ? { launch, deadline: performance.now() + ANDROID_RUNTIME_PROBE_DEADLINE_MS, release: new AbortController() }
        : undefined;
      const done = this.#probe(requestId, request.path, controller.signal).finally(() => {
        this.#running.delete(requestId);
        repeat?.release.abort();
        if (!this.#disposed) {
          try { this.ports.settled?.(); } catch (error) { this.ports.failed?.(error); }
        }
      });
      this.#running.set(requestId, { controller, done, repeat });
    }
  }

  /** Leave CPU to the sealed probe before another guest competes for it. One wait per caller,
   * outside the admission queue. Every outcome returns to Rust for fresh admission. */
  joinRepeatedLaunch(launch: ProbeLaunch | undefined, cancelled: AbortSignal): Promise<void> | undefined {
    if (launch === undefined || this.#suspended || this.#running.size !== 1) return undefined;
    const active = this.#running.values().next().value;
    if (active?.repeat === undefined || !sameLaunch(launch, active.repeat.launch)) return undefined;
    const { repeat } = active;
    const wait = Math.min(MAX_REPEAT_WAIT_MS, repeat.deadline - performance.now());
    if (wait <= 0) return undefined;
    const signal = AbortSignal.any([cancelled, active.controller.signal, repeat.release.signal]);
    if (signal.aborted) return undefined;
    return new Promise(resolve => {
      const finish = () => {
        signal.removeEventListener("abort", finish);
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, wait);
      signal.addEventListener("abort", finish);
    });
  }

  async #probe(requestId: string, path: string, signal: AbortSignal): Promise<void> {
    let report: RuntimeProbeReport = { kind: "cancelled" };
    try {
      const run = await this.ports.run(requestId, path, signal);
      if (!signal.aborted && run.ending !== "unavailable") report = parseRuntimeProbeOutput(run.stdout, run.ending);
    } catch { /* It could not start: cancelled. */ }
    if (this.#disposed) return;
    try { this.ports.command(encodeRuntimeProbeReport(requestId, report)); }
    catch { /* A restored instance no longer knows the probe; a later launch asks again. */ }
  }

  async idle(): Promise<void> {
    while (this.#running.size > 0) await Promise.all(Array.from(this.#running.values(), entry => entry.done));
  }

  async suspend(): Promise<void> {
    this.#suspended = true;
    this.#stopBackground();
    for (const entry of this.#running.values()) entry.controller.abort();
    await this.idle();
  }

  resume(): void { this.#suspended = false; this.pump(); }

  dispose(): void {
    this.#disposed = true;
    this.#suspended = true;
    this.#stopBackground();
    for (const entry of this.#running.values()) entry.controller.abort();
  }

  #stopBackground(): void {
    if (this.#background !== undefined) clearInterval(this.#background);
    this.#background = undefined;
  }
}

/** Reads a probe process's port: stdout up to the bound, each chunk acknowledged as it arrives,
 * until the process exits. The caller supplies one cancellation signal for admission and collection. */
export function collectRuntimeProbe(port: MessagePort, sessionId: number, kill: () => void, signal: AbortSignal): Promise<RuntimeProbeRun> {
  return new Promise(resolve => {
    const chunks: Uint8Array[] = [];
    let size = 0, killing = false, finished = false, reason: "overflow" | undefined;
    let stopping: ReturnType<typeof setTimeout> | undefined;
    const halt = (why: "overflow" | undefined) => {
      if (killing) return;
      killing = true; reason = why;
      try { kill(); } catch { finish("unavailable"); }
      if (!finished) stopping = setTimeout(() => { finish(reason ?? "unavailable"); }, 1_000);
    };
    const unavailable = () => {
      if (finished) return;
      if (!killing) { killing = true; try { kill(); } catch { /* The transport is already lost. */ } }
      finish("unavailable");
    };
    const onAbort = () => { halt(undefined); };
    function finish(ending: RuntimeProbeRun["ending"]): void {
      if (finished) return;
      finished = true;
      if (stopping !== undefined) clearTimeout(stopping);
      signal.removeEventListener("abort", onAbort);
      port.onmessage = null; port.onmessageerror = null; port.close();
      const stdout = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { stdout.set(chunk, offset); offset += chunk.byteLength; }
      resolve({ stdout, ending });
    }
    port.onmessage = (event: MessageEvent<unknown>) => {
      let message: ReturnType<typeof decodeGuestProcessWireEvent>;
      try { message = decodeGuestProcessWireEvent(event.data); } catch { unavailable(); return; }
      if (message.sessionId !== sessionId) { unavailable(); return; }
      if (message.type === "stdout" || message.type === "stderr") {
        try { port.postMessage({ version: PROTOCOL_VERSION, sessionId, type: "output-ack", sequence: message.sequence }); }
        catch { unavailable(); return; }
        if (message.type === "stdout" && !killing) {
          if (size + message.data.byteLength > RUNTIME_PROBE_MAX_OUTPUT) halt("overflow");
          else { chunks.push(message.data); size += message.data.byteLength; }
        }
        return;
      }
      finish(message.type === "exit" ? reason ?? message.termination : "unavailable");
    };
    port.onmessageerror = unavailable;
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}
