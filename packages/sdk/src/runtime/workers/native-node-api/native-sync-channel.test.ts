import { expect, it, vi } from "vitest";
import { JS_MAILBOX_BYTES, JS_PROCESS_PROTOCOL_VERSION } from "../../js-process/codec.js";
import { TaskSignals } from "../js-process/task-signals.js";
import { createNativeSyncChannel } from "./native-sync-channel.js";

it("writes synchronous replies into the execution-origin mailbox and forwards signal-notice ahead of relayed-reply", async () => {
  const failures: unknown[] = [];
  const channel = createNativeSyncChannel(error => { failures.push(error); });
  const sync = new MessageChannel(), signals = new TaskSignals();
  const signalMessages: unknown[] = [];
  channel.signalPort.onmessage = (event: MessageEvent<unknown>) => { signalMessages.push(event.data); };
  channel.signalPort.start();
  try {
    channel.attach(sync.port1, signals);
    sync.port2.postMessage({ version: JS_PROCESS_PROTOCOL_VERSION, type: "reply", sequence: 3, errno: 0, value: 9n, payload: Uint8Array.of(1, 2, 3) });
    const header = new Int32Array(channel.mailbox, 0, 4);
    await vi.waitFor(() => expect(Atomics.load(header, 0)).toBe(1));
    expect(Atomics.load(header, 1)).toBe(15);
    expect(Atomics.load(header, 2)).toBe(3);
    expect(new DataView(channel.mailbox, 16).getBigUint64(4, true)).toBe(9n);
    expect(Array.from(new Uint8Array(channel.mailbox, 28, 3))).toEqual([1, 2, 3]);

    sync.port2.postMessage({ version: JS_PROCESS_PROTOCOL_VERSION, type: "signal-notice", signal: 2, interrupt: true, code: 0, sender: 4, uid: 1000, value: 0n });
    sync.port2.postMessage({ version: JS_PROCESS_PROTOCOL_VERSION, type: "relayed-reply", sequence: 4, errno: 4, value: 0n, payload: new Uint8Array() });
    await vi.waitFor(() => expect(signalMessages).toEqual([
      { version: JS_PROCESS_PROTOCOL_VERSION, type: "signal" },
      { version: JS_PROCESS_PROTOCOL_VERSION, type: "reply", sequence: 4, errno: 4, value: 0n, payload: new Uint8Array() },
    ]));
    expect(Atomics.load(new Int32Array(signals.buffer), 0)).toBe(1 << 1);
    expect(Atomics.load(new Int32Array(signals.buffer), 2)).toBe(2);
    expect(failures).toEqual([]);
  } finally {
    channel.close();
    channel.signalPort.close();
    sync.port2.close();
  }
});

it.each([
  ["unknown type", { version: JS_PROCESS_PROTOCOL_VERSION, type: "bogus" }],
  ["stale version", { version: JS_PROCESS_PROTOCOL_VERSION - 1, type: "reply", sequence: 1, errno: 0, value: 0n, payload: new Uint8Array() }],
  ["oversized payload", { version: JS_PROCESS_PROTOCOL_VERSION, type: "reply", sequence: 1, errno: 0, value: 0n, payload: new Uint8Array(JS_MAILBOX_BYTES) }],
  ["signal-notice without TaskSignals", { version: JS_PROCESS_PROTOCOL_VERSION, type: "signal-notice", signal: 2, interrupt: false, code: 0, sender: 1, uid: 1000, value: 0n }],
  ["untrappable signal", { version: JS_PROCESS_PROTOCOL_VERSION, type: "signal-notice", signal: 9, interrupt: false, code: 0, sender: 1, uid: 1000, value: 0n }],
])("fails closed on malformed sync channel frame (%s)", async (label, frame) => {
  const failures: unknown[] = [];
  const channel = createNativeSyncChannel(error => { failures.push(error); });
  const sync = new MessageChannel();
  try {
    channel.attach(sync.port1, label === "signal-notice without TaskSignals" ? undefined : new TaskSignals());
    sync.port2.postMessage(frame);
    await vi.waitFor(() => expect(failures).toHaveLength(1));
  } finally {
    channel.close();
    channel.signalPort.close();
    sync.port2.close();
  }
});
