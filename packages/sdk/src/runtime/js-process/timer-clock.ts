import { clockOperations } from "./clock-random.js";
import { JS_SLEEP_UNTIL, Writer, operation, protocol, type LinuxOperation } from "./codec.js";
import type { LinuxClient } from "./transport.js";

/** An optional engine service. The engine owns the guest clock and deadline. */
export const JS_TIMER_SERVICES_VERSION = 1;

export function decodeTimerServicesVersion(value: unknown): typeof JS_TIMER_SERVICES_VERSION | undefined {
  if (value !== undefined && value !== JS_TIMER_SERVICES_VERSION) protocol("Invalid timer service version");
  return value;
}

export interface GuestTimerClock {
  readonly realtime: () => bigint;
  monotonic(): bigint;
  sleepUntil(deadline: bigint, signal: AbortSignal): Promise<bigint>;
}

function sleepUntil(deadline: bigint): LinuxOperation<bigint> {
  return operation(JS_SLEEP_UNTIL, new Writer().u64(deadline), ({ value, bytes }) => {
    if (value < deadline || bytes.byteLength !== 0) protocol("Invalid guest timer reply");
    return value;
  });
}

export function guestTimerClock(client: Pick<LinuxClient, "sync" | "call">): GuestTimerClock {
  return {
    realtime: () => client.sync(clockOperations.now("realtime")),
    monotonic: () => client.sync(clockOperations.now("monotonic")),
    sleepUntil: (deadline, signal) => client.call(sleepUntil(deadline), signal),
  };
}
