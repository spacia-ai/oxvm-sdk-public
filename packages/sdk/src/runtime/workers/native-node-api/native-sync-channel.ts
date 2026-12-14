import { exactKeys, integer, record } from "../../decode.js";
import { JS_MAILBOX_BYTES, JS_PROCESS_PROTOCOL_VERSION, postOwnedPayload, protocol } from "../../js-process/codec.js";
import { isTrappableSignal } from "../../js-process/signals.js";
import { writeWorkerMailbox } from "../../js-process/worker-mailbox.js";
import type { TaskSignals } from "../js-process/task-signals.js";

/**
 * The isolated native broker's per-process synchronous reply and signal receiver (ADR 0023 / ADR 0027).
 *
 * Shared memory (`mailbox` and `TaskSignals`) stays exclusively on the execution origin. The process worker posts
 * Linux requests and receives normal asynchronous replies directly on its own `servicePort` to the Userspace worker
 * (zero broker hop), while synchronous replies, proxy `signal-notice` frames, and signal-fenced asynchronous replies
 * (`relayed-reply`) arrive FIFO on the broker-only `syncPort` so `TaskSignals.deliver()` strictly happens-before any
 * interrupted completion reaches the worker.
 */
export interface NativeSyncChannel {
  /** Shared mailbox kept strictly on the execution origin for synchronous replies. */
  readonly mailbox: SharedArrayBuffer;
  /** Worker's end of the local signal / signal-fenced-reply channel. */
  readonly signalPort: MessagePort;
  /** Connects the Userspace worker's broker-only sync/signal port. Once. */
  attach(syncPort: MessagePort, signals: TaskSignals | undefined): void;
  /** Wakes a worker waiting in its mailbox and closes broker-owned ports. */
  close(): void;
}

export function createNativeSyncChannel(fail: (error: unknown) => void): NativeSyncChannel {
  const mailbox = new SharedArrayBuffer(JS_MAILBOX_BYTES);
  const header = new Int32Array(mailbox, 0, 4);
  // Word 3: 0 = attention notices active (fail-safe zero default), 1 = guest idle (suppress notices).
  const body = new Uint8Array(mailbox, 16);
  const signalChannel = new MessageChannel();
  let upstream: MessagePort | undefined;
  let closed = false;

  const decodeReply = (input: Readonly<Record<string, unknown>>, expectedType: "reply" | "relayed-reply") => {
    exactKeys(input, ["version", "type", "sequence", "errno", "value", "payload"]);
    const sequence = integer(input["sequence"], "Linux reply sequence", 1, 0x7fff_ffff);
    const errno = integer(input["errno"], "Linux reply errno", 0, 4095);
    const value = input["value"], payload = input["payload"];
    if (
      input["version"] !== JS_PROCESS_PROTOCOL_VERSION
      || input["type"] !== expectedType
      || typeof value !== "bigint"
      || !(payload instanceof Uint8Array)
      || payload.byteLength > JS_MAILBOX_BYTES - 64
    ) {
      protocol("Malformed native sync reply");
    }
    return { sequence, errno, value, payload };
  };

  return {
    mailbox,
    signalPort: signalChannel.port2,
    attach(syncPort, signals) {
      if (upstream !== undefined) protocol("Native sync port is already attached");
      upstream = syncPort;
      syncPort.onmessage = (event: MessageEvent<unknown>) => {
        if (closed) return;
        try {
          const input = record(event.data, "native sync message");
          const type = input["type"];
          if (type === "signal-notice") {
            if (signals === undefined) protocol("Unexpected native signal notice");
            exactKeys(input, ["version", "type", "signal", "interrupt", "code", "sender", "uid", "value"]);
            const signal = input["signal"], interrupt = input["interrupt"], value = input["value"];
            if (
              input["version"] !== JS_PROCESS_PROTOCOL_VERSION
              || !isTrappableSignal(signal)
              || typeof interrupt !== "boolean"
              || typeof value !== "bigint"
              || value < 0n
              || value > 0xffff_ffff_ffff_ffffn
            ) {
              protocol("Malformed native signal notice");
            }
            const details = {
              code: integer(input["code"], "signal code", -0x8000_0000, 0x7fff_ffff),
              sender: integer(input["sender"], "signal sender", 0, 0x7fff_ffff),
              uid: integer(input["uid"], "signal uid", 0, 0xffff_ffff),
              value,
            };
            signals.deliver({ signal, interrupt, details });
            signalChannel.port1.postMessage({ version: JS_PROCESS_PROTOCOL_VERSION, type: "signal" });
            return;
          }
          if (type === "attention") {
            exactKeys(input, ["version", "type", "active"]);
            if (input["version"] !== JS_PROCESS_PROTOCOL_VERSION || typeof input["active"] !== "boolean") {
              protocol("Malformed native attention notice");
            }
            Atomics.store(header, 3, input["active"] ? 0 : 1);
            return;
          }
          if (type === "reply") {
            const reply = decodeReply(input, "reply");
            writeWorkerMailbox(header, body, reply.sequence, reply.errno, reply.value, reply.payload);
            return;
          }
          if (type === "relayed-reply") {
            const reply = decodeReply(input, "relayed-reply");
            postOwnedPayload(
              signalChannel.port1,
              { version: JS_PROCESS_PROTOCOL_VERSION, type: "reply", sequence: reply.sequence, errno: reply.errno, value: reply.value, payload: reply.payload },
              reply.payload,
            );
            return;
          }
          protocol("Unknown native sync channel message");
        } catch (error) {
          fail(error);
        }
      };
      syncPort.onmessageerror = fail;
      syncPort.start();
    },
    close() {
      if (closed) return;
      closed = true;
      // Chromium can retain a terminated worker until its synchronous wait wakes.
      Atomics.notify(header, 0);
      signalChannel.port1.close();
      upstream?.close();
    },
  };
}
