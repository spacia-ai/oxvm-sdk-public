import { exactKeys, integer, record } from "../decode.js";
import { VMError } from "../errors.js";
import { postCounted, type AttentionCounter } from "../host-attention.js";
import { JS_MAILBOX_BYTES, JS_PROCESS_PROTOCOL_VERSION, jsMailboxAttention, LinuxError, Writer, copyBytes, postOwnedPayload, readViewU32, readViewU64, type LinuxOperation, type LinuxResult, protocol } from "./codec.js";
import { THREAD_WAIT_OPERATION, threadAllowance } from "./operation-budget.js";
import { interruptView, isTrappableSignal, signalBuffer, takeArrivals, type SignalArrival, type SignalBuffer, type TrappableSignalNumber } from "./signals.js";

const Uint8Array = globalThis.Uint8Array;
const DataView = globalThis.DataView;
const EMPTY_BYTES = new Uint8Array(0);
const perfNow: (() => number) | undefined = typeof globalThis.performance === "object" && typeof globalThis.performance.now === "function"
  ? globalThis.performance.now.bind(globalThis.performance)
  : undefined;
const SYNC_SPIN_MS = 0.25;
const SYNC_SPIN_CHECK_MASK = 1023;
const SYNC_SPIN_FALLBACK_MAX = 262_144;

interface Pending { resolve(result: LinuxResult): void; reject(error: Error): void; readonly cleanup: () => void }
interface Queued extends Pending { readonly operation: { readonly number: number; readonly payload: Uint8Array }; sequence?: number }
const WAKE_OPERATIONS = new Set([1, 3, 48, 62, 255, 65541, 65542, 65544]);
const MAX_QUEUED_BYTES = 64 * 1024 * 1024;

export interface LinuxClientChannels {
  /** Local broker channel for signal nudges and signal-fenced async replies (native split-port mode). */
  readonly signalPort?: MessagePort;
  /** Advisory cross-origin attention notice port (native split-port mode). */
  readonly attention?: MessagePort | null;
  /** Invoked at the start of each MessagePort reply macrotask so ProcessScheduler can skip redundant bounces. */
  readonly onReplyTurn?: () => void;
}

/** A worker owns transport promises. Rust owns all pending Linux operations. */
export class LinuxClient {
  readonly #header: Int32Array;
  readonly #body: Uint8Array;
  readonly #bodyView: DataView;
  readonly #attention: AttentionCounter;
  readonly #signalPort: MessagePort | undefined;
  readonly #attentionPort: MessagePort | null;
  readonly #pending = new Map<number, Pending>();
  readonly #cancellations = new Set<number>();
  /** The thread waits this process sent in its life: each raises every in-flight limit below for good (`threadAllowance`). */
  #threadWaits = 0;
  readonly #queue: Queued[] = [];
  #queuedBytes = 0;
  #cancelling = false;
  #sequence = 0;
  #closed = false;
  /** JS process protocol 5: the driver's signal buffer, absent for a native process (engine ADR 0027). */
  readonly #signals: SignalBuffer | undefined;
  #onSignals: ((arrivals: readonly SignalArrival[]) => void) | undefined;
  #onReplyTurn: (() => void) | undefined;
  constructor(readonly port: MessagePort, mailbox: SharedArrayBuffer, signals?: SharedArrayBuffer, channels?: LinuxClientChannels) {
    if (mailbox.byteLength !== JS_MAILBOX_BYTES) protocol("Invalid Linux mailbox size");
    this.#header = new Int32Array(mailbox, 0, 4); this.#body = new Uint8Array(mailbox, 16); this.#bodyView = new DataView(mailbox, 16); this.#attention = jsMailboxAttention(mailbox);
    this.#signals = signals === undefined ? undefined : signalBuffer(signals);
    this.#signalPort = channels?.signalPort;
    this.#attentionPort = channels?.attention ?? null;
    this.#onReplyTurn = channels?.onReplyTurn;
    const attach = (target: MessagePort): void => {
      target.onmessage = event => { try { this.#receive(event.data); } catch (error) { this.dispose(error instanceof Error ? error : new VMError("PROTOCOL_ERROR", "Linux reply failed")); } };
      target.onmessageerror = () => this.dispose(new VMError("PROTOCOL_ERROR", "Linux reply could not be decoded"));
      target.start();
    };
    attach(port);
    if (this.#signalPort !== undefined) attach(this.#signalPort);
  }
  /** Registers a hook notified at the start of each MessagePort reply turn. */
  setReplyTurnHook(hook: (() => void) | undefined): void { this.#onReplyTurn = hook; }
  #next(): number { if (this.#closed) throw new VMError("ABORTED", "JS process transport is closed"); const sequence = integer(this.#sequence + 1, "Linux request sequence", 1, 0x7fff_ffff); this.#sequence = sequence; return sequence; }
  #post(send: () => void): void {
    if (this.#attentionPort !== null) {
      // Queue the request before waking the advisory notice worker; skip when the driver reports an idle guest.
      send();
      if (Atomics.load(this.#header, 3) === 0) {
        this.#attentionPort.postMessage(null);
      }
      return;
    }
    postCounted(this.#attention, send);
  }
  /** An owned request has a fresh wire buffer the transport may consume. */
  sync<T>(operation: LinuxOperation<T>, ownership: "borrowed" | "owned" = "borrowed"): T {
    const sequence = this.#next(); Atomics.store(this.#header, 0, 0);
    const message = { version: JS_PROCESS_PROTOCOL_VERSION, type: "request", sequence, sync: true, operation: operation.number, payload: operation.payload };
    this.#post(() => {
      if (ownership === "owned") postOwnedPayload(this.port, message, message.payload);
      else this.port.postMessage(message);
    });
    // Bounded userspace spin (up to 250 µs) avoids kernel futex sleep/wake on fast VFS syscalls while
    // falling into Atomics.wait(header, 0, 2) immediately afterward so blocking syscalls burn zero CPU.
    // Three states: 0 = pending/spinning, 2 = sleeping in Atomics.wait, 1 = reply ready.
    let state = Atomics.load(this.#header, 0);
    if (state !== 1) {
      const deadline = perfNow === undefined ? 0 : perfNow() + SYNC_SPIN_MS;
      for (let spin = 0; state === 0; spin++) {
        state = Atomics.load(this.#header, 0);
        if (state !== 0) break;
        if ((spin & SYNC_SPIN_CHECK_MASK) === SYNC_SPIN_CHECK_MASK) {
          if (perfNow === undefined ? spin >= SYNC_SPIN_FALLBACK_MAX : perfNow() >= deadline) break;
        }
      }
      while (state !== 1) {
        if (state === 0) {
          state = Atomics.compareExchange(this.#header, 0, 0, 2);
          if (state === 0) {
            Atomics.wait(this.#header, 0, 2);
            state = Atomics.load(this.#header, 0);
          }
        } else {
          Atomics.wait(this.#header, 0, state);
          state = Atomics.load(this.#header, 0);
        }
      }
    }
    if (Atomics.load(this.#header, 2) !== sequence) protocol("Linux mailbox sequence mismatch");
    const length = integer(Atomics.load(this.#header, 1), "Linux mailbox length", 12, this.#body.byteLength);
    const errno = readViewU32(this.#bodyView, 0);
    if (errno !== 0) throw new LinuxError(errno);
    const value = readViewU64(this.#bodyView, 4);
    const bytes = length === 12 ? EMPTY_BYTES : copyBytes(this.#body, 12, length);
    return operation.decode({ value, bytes });
  }
  async call<T>(operation: LinuxOperation<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted === true) throw signal.reason instanceof Error ? signal.reason : new VMError("ABORTED", "Linux operation was aborted before admission");
    if (this.#closed) throw new VMError("ABORTED", "JS process transport is closed");
    if (this.#queue.length >= 512 || this.#queuedBytes + operation.payload.byteLength > MAX_QUEUED_BYTES) throw new VMError("QUOTA_EXCEEDED", "JS process transport queue is full");
    const result = await new Promise<LinuxResult>((resolve, reject) => {
      const cancel = () => {
        if (entry.sequence === undefined) {
          const index = this.#queue.indexOf(entry); if (index < 0) return;
          this.#queue.splice(index, 1); this.#queuedBytes -= entry.operation.payload.byteLength; entry.cleanup();
          reject(signal?.reason instanceof Error ? signal.reason : new VMError("ABORTED", "Linux operation was aborted before admission"));
        } else { this.#cancellations.add(entry.sequence); this.#drainCancellation(); }
      };
      const entry: Queued = { resolve, reject, operation: { number: operation.number, payload: copyBytes(operation.payload) }, cleanup: () => signal?.removeEventListener("abort", cancel) };
      this.#queue.push(entry); this.#queuedBytes += entry.operation.payload.byteLength;
      signal?.addEventListener("abort", cancel, { once: true });
      this.#flush();
    });
    return operation.decode(result);
  }
  #flush(): void {
    while (!this.#closed) {
      const index = this.#queue.findIndex(entry => {
        const inFlight = this.#pending.size - threadAllowance(this.#threadWaits + (entry.operation.number === THREAD_WAIT_OPERATION ? 1 : 0));
        return inFlight < 32 || inFlight < (entry.operation.number === 65539 ? 35 : 34) && (entry.operation.number === 65539 || WAKE_OPERATIONS.has(entry.operation.number));
      });
      if (index < 0) return;
      const entry = this.#queue.splice(index, 1)[0]; if (entry === undefined) protocol("Missing queued Linux request");
      this.#queuedBytes -= entry.operation.payload.byteLength;
      const sequence = this.#next(); entry.sequence = sequence; this.#pending.set(sequence, entry);
      if (entry.operation.number === THREAD_WAIT_OPERATION) this.#threadWaits++;
      const message = { version: JS_PROCESS_PROTOCOL_VERSION, type: "request", sequence, sync: false, operation: entry.operation.number, payload: entry.operation.payload };
      try { this.#post(() => { postOwnedPayload(this.port, message, entry.operation.payload); }); }
      catch (error) { this.dispose(error instanceof Error ? error : new VMError("PROTOCOL_ERROR", "Linux request delivery failed")); }
    }
  }
  #drainCancellation(): void {
    if (this.#closed || this.#cancelling || this.#pending.size - threadAllowance(this.#threadWaits) >= 35) return;
    const sequence = this.#cancellations.values().next().value;
    if (sequence === undefined) return;
    this.#cancellations.delete(sequence); this.#cancelling = true;
    const target = new Writer().u64(sequence).finish();
    const finished = () => { this.#cancelling = false; this.#drainCancellation(); };
    // One control request at a time preserves reserved capacity for shared-signal aborts.
    void this.call({ number: 65539, payload: target, decode: () => undefined }).then(finished, (error: unknown) => {
      this.dispose(error instanceof Error ? error : new VMError("PROTOCOL_ERROR", "Linux cancellation failed")); finished();
    });
  }
  /** The interrupt word at byte 8 of the signal buffer, in Pyodide's interrupt-buffer format: the driver stores an interrupting signal there while it reads 0. */
  get interruptWord(): Int32Array<SharedArrayBuffer> {
    if (this.#signals === undefined) protocol("This JS process has no signal buffer");
    return interruptView(this.#signals.buffer);
  }
  /** Calls `listener` with the arrivals Rust caught for this process, each exactly once (`takeArrivals` order): those
   * already pending at once, then after each of the driver's nudges. One listener serves the process. */
  listenForSignals(listener: (arrivals: readonly SignalArrival[]) => void): void {
    if (this.#signals === undefined || this.#onSignals !== undefined) protocol("JS process signals have one listener");
    this.#onSignals = listener; this.#takeSignals();
  }
  /** Ends this process killed by `signal`: the driver asks Rust (command operation 7), and no exit follows. */
  signaled(signal: TrappableSignalNumber): void {
    if (!isTrappableSignal(signal)) protocol("A JS process can end only by a trappable signal");
    if (this.#closed) throw new VMError("ABORTED", "JS process transport is closed");
    this.#post(() => { this.port.postMessage({ version: JS_PROCESS_PROTOCOL_VERSION, type: "signaled", signal }); });
  }
  #takeSignals(): void {
    const listener = this.#onSignals, buffer = this.#signals;
    if (listener === undefined || buffer === undefined) return;
    const arrivals = takeArrivals(buffer);
    if (arrivals.length > 0) listener(arrivals);
  }
  #receive(input: unknown): void {
    const message = record(input, "Linux reply");
    if (message["type"] === "signal") {
      exactKeys(message, ["version", "type"]);
      if (message["version"] !== JS_PROCESS_PROTOCOL_VERSION || this.#signals === undefined) protocol("Unexpected JS process signal nudge");
      this.#takeSignals(); return;
    }
    const reply = message; exactKeys(reply, ["version", "type", "sequence", "errno", "value", "payload"]);
    if (reply["version"] !== JS_PROCESS_PROTOCOL_VERSION || reply["type"] !== "reply" || typeof reply["value"] !== "bigint" || !(reply["payload"] instanceof Uint8Array) || reply["payload"].byteLength > this.#body.byteLength) protocol("Malformed Linux reply");
    const sequence = integer(reply["sequence"], "Linux reply sequence", 1), errno = integer(reply["errno"], "Linux errno", 0, 4095);
    const pending = this.#pending.get(sequence); if (pending === undefined) protocol("Unexpected Linux completion");
    this.#pending.delete(sequence); this.#cancellations.delete(sequence); pending.cleanup();
    this.#onReplyTurn?.();
    if (errno !== 0) pending.reject(new LinuxError(errno));
    else pending.resolve({ value: reply["value"], bytes: reply["payload"] });
    this.#drainCancellation();
    this.#flush();
  }
  dispose(error: Error = new VMError("ABORTED", "JS process transport closed")): void { if (this.#closed) return; this.#closed = true; for (const pending of [...this.#pending.values(), ...this.#queue]) { pending.cleanup(); pending.reject(error); } this.#pending.clear(); this.#queue.length = 0; this.#queuedBytes = 0; this.#cancellations.clear(); this.port.close(); this.#signalPort?.close(); this.#attentionPort?.close(); }
}
