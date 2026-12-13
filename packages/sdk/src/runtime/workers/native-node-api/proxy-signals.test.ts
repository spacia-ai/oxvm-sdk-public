import { expect, it, vi } from "vitest";
import { VMError } from "../../errors.js";
import type { LinuxOperation } from "../../js-process/codec.js";
import { attachProxySignals, proxyDispositionOperation, proxySignalExit, proxyWatchSignal } from "./proxy-signals.js";

it("encodes OXJR 65550 with SA_RESTART when catching and default when unwatching", () => {
  const caught = proxyDispositionOperation(2, "caught");
  expect(caught.number).toBe(65550);
  expect([...caught.payload]).toEqual([2, 2, 1]);
  expect(caught.decode({ value: 0n, bytes: new Uint8Array() })).toBe("default");
  expect(caught.decode({ value: 2n, bytes: new Uint8Array() })).toBe("caught");

  const restored = proxyDispositionOperation(15, "default");
  expect(restored.number).toBe(65550);
  expect([...restored.payload]).toEqual([15, 0, 0]);
});

it("watches trappable signals, refuses uncatchable signals with INVALID_ARGUMENT, and refuses non-trappable signals explicitly", () => {
  const calls: LinuxOperation<unknown>[] = [];
  const client = {
    sync<T>(op: LinuxOperation<T>): T {
      calls.push(op);
      return op.decode({ value: 0n, bytes: new Uint8Array() });
    },
  };
  for (const sig of [1, 2, 3, 10, 12, 15]) {
    proxyWatchSignal(client, sig, true);
    proxyWatchSignal(client, sig, false);
  }
  expect(calls).toHaveLength(12);
  expect([...(calls[0]?.payload ?? [])]).toEqual([1, 2, 1]);
  expect([...(calls[1]?.payload ?? [])]).toEqual([1, 0, 0]);

  // Uncatchable and synchronous fault signals fail with INVALID_ARGUMENT.
  for (const sig of [0, 4, 5, 7, 8, 9, 11, 19, 32]) {
    let thrown: unknown;
    try { proxyWatchSignal(client, sig, true); } catch (error: unknown) { thrown = error; }
    expect(thrown).toBeInstanceOf(VMError);
    expect(thrown).toMatchObject({ code: "INVALID_ARGUMENT", detail: { reason: "native-signal-refused", signal: sig } });
  }
  // Listenable standard signals outside ADR 0027 TRAPPABLE fail explicitly (never silent no-op).
  for (const sig of [13, 14, 17, 28]) {
    let thrown: unknown;
    try { proxyWatchSignal(client, sig, true); } catch (error: unknown) { thrown = error; }
    expect(thrown).toBeInstanceOf(VMError);
    expect(thrown).toMatchObject({ code: "FEATURE_NOT_AVAILABLE", detail: { reason: "native-proxy-signal-listener", signal: sig } });
  }
});

it("forwards signal exits and signal buffer arrivals cleanly", () => {
  const signaled = vi.fn();
  proxySignalExit({ signaled }, 2);
  expect(signaled).toHaveBeenCalledWith(2);
  expect(() => proxySignalExit({ signaled }, 9)).toThrow(/untrappable/u);

  const delivered: number[] = [];
  attachProxySignals({
    listenForSignals(listener) {
      listener([{ signal: 2, details: null }, { signal: 15, details: null }]);
    },
  }, signal => { delivered.push(signal); });
  expect(delivered).toEqual([2, 15]);
});
