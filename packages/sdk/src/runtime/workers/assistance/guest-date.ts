/** Use the guest's realtime clock when application code asks for the current date. */
export function installGuestDate(realtime: () => bigint): () => void {
  const native = globalThis.Date;
  const originalGlobal = Object.getOwnPropertyDescriptor(globalThis, "Date");
  const originalNow = Object.getOwnPropertyDescriptor(native, "now");
  const originalConstructor = Object.getOwnPropertyDescriptor(native.prototype, "constructor");
  const toString: unknown = Reflect.get(native.prototype, "toString");
  if (originalGlobal === undefined || originalNow === undefined || originalConstructor === undefined || typeof toString !== "function") {
    throw new TypeError("The worker has no intrinsic Date");
  }

  const now = (): number => Number(realtime() / 1_000_000n);
  const date = new Proxy(native, {
    apply(): string {
      const text: unknown = Reflect.apply(toString, new native(now()), []);
      if (typeof text !== "string") throw new TypeError("Date did not return a string");
      return text;
    },
    construct(target, args: unknown[], newTarget): object {
      const instance: unknown = Reflect.construct(target, args.length === 0 ? [now()] : args, newTarget);
      if (typeof instance !== "object" || instance === null) throw new TypeError("Date did not construct an object");
      return instance;
    },
  });

  Object.defineProperty(native, "now", { ...originalNow, value: now });
  Object.defineProperty(native.prototype, "constructor", { ...originalConstructor, value: date });
  Object.defineProperty(globalThis, "Date", { ...originalGlobal, value: date });
  return () => {
    Object.defineProperty(globalThis, "Date", originalGlobal);
    Object.defineProperty(native.prototype, "constructor", originalConstructor);
    Object.defineProperty(native, "now", originalNow);
  };
}
