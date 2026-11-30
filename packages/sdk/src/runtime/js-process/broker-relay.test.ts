import { expect, it, vi } from "vitest";
import { createBrokerRelay } from "./broker-relay.js";
import { JS_PROCESS_PROTOCOL_VERSION, Writer } from "./codec.js";

it("relays three more pending requests for each worker thread the process waits for", async () => {
  for (const threads of [0, 2]) {
    const failures: unknown[] = [], relay = createBrokerRelay({ fail: error => { failures.push(error); } }), upstream = new MessageChannel();
    let forwarded = 0; upstream.port2.onmessage = () => { forwarded++; }; upstream.port2.start();
    let replies = 0; relay.port.onmessage = () => { replies++; };
    relay.attach(upstream.port1, null); relay.port.start();
    const send = (sequence: number, operation: number) => { relay.port.postMessage({ version: JS_PROCESS_PROTOCOL_VERSION, type: "request", sequence, sync: false, operation, payload: new Writer().u64(0).u64(1).finish() }); };
    try {
      const limit = 38 + 3 * threads;
      for (let sequence = 1; sequence <= limit; sequence++) send(sequence, sequence <= threads ? 65543 : 0);
      await vi.waitFor(() => expect(forwarded).toBe(limit));
      // The threads end. The worker may not have read those replies yet, so the limit stays at its peak.
      for (let sequence = 1; sequence <= threads; sequence++) upstream.port2.postMessage({ version: JS_PROCESS_PROTOCOL_VERSION, type: "reply", sequence, errno: 0, value: 0n, payload: new Uint8Array() });
      await vi.waitFor(() => expect(replies).toBe(threads));
      for (let sequence = limit + 1; sequence <= limit + threads; sequence++) send(sequence, 0);
      await vi.waitFor(() => expect(forwarded).toBe(limit + threads));
      expect(failures).toEqual([]);
      send(limit + threads + 1, 0);
      await vi.waitFor(() => expect(failures).toHaveLength(1));
      expect(forwarded).toBe(limit + threads);
    } finally { relay.close(); upstream.port2.close(); }
  }
});
