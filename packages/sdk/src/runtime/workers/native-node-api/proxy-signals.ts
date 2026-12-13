import { VMError } from "../../errors.js";
import { operation, protocol, Writer, type LinuxOperation } from "../../js-process/codec.js";
import { isTrappableSignal, type SignalDisposition, type TrappableSignalNumber } from "../../js-process/signals.js";
import type { LinuxClient } from "../../js-process/transport.js";
import { listenableSignal } from "../../process-signals.js";

const DISPOSITIONS: readonly SignalDisposition[] = ["default", "ignore", "caught"];
/** OXJR 65550 bit 0: restart pending blocking syscalls when Node handles a signal (SA_RESTART). */
const RESTART = 0b01;

/** OXJR 65550 for proxy-backed `NativeNode`: catches with SA_RESTART so pending reads keep waiting. */
export function proxyDispositionOperation(
  signal: TrappableSignalNumber,
  disposition: SignalDisposition,
): LinuxOperation<SignalDisposition> {
  return operation(
    65550,
    new Writer().u8(signal).u8(DISPOSITIONS.indexOf(disposition)).u8(disposition === "caught" ? RESTART : 0),
    result => {
      if (result.bytes.byteLength !== 0) protocol("Invalid signal disposition result");
      return DISPOSITIONS[Number(result.value)] ?? protocol("Invalid previous signal disposition");
    },
  );
}

/** Installs or removes a host-caught disposition for a proxy-backed `NativeNode` signal listener. */
export function proxyWatchSignal(client: Pick<LinuxClient, "sync">, signal: number, watching: boolean): void {
  if (listenableSignal(signal) === null) {
    throw new VMError("INVALID_ARGUMENT", `Signal ${String(signal)} cannot be listened to`, {
      reason: "native-signal-refused",
      signal,
    });
  }
  if (!isTrappableSignal(signal)) {
    throw new VMError(
      "FEATURE_NOT_AVAILABLE",
      `Proxy native Node delivers SIGHUP, SIGINT, SIGQUIT, SIGUSR1, SIGUSR2 and SIGTERM; signal ${String(signal)} is unavailable`,
      { reason: "native-proxy-signal-listener", signal },
    );
  }
  client.sync(proxyDispositionOperation(signal, watching ? "caught" : "default"));
}

/** Ends a proxy-backed `NativeNode` process killed by `signal` via command operation 7. */
export function proxySignalExit(client: Pick<LinuxClient, "signaled">, signal: number): void {
  if (!isTrappableSignal(signal)) protocol(`Proxy native Node cannot end by untrappable signal ${String(signal)}`);
  client.signaled(signal);
}

/** Connects the broker's shared signal buffer to `NativeProcessIO.receiveSignal`. */
export function attachProxySignals(
  client: Pick<LinuxClient, "listenForSignals">,
  deliver: (signal: number) => void,
): void {
  client.listenForSignals(arrivals => {
    for (const arrival of arrivals) deliver(arrival.signal);
  });
}
