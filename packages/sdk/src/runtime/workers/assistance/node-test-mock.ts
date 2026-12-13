import { unavailableNodeApi } from "./node-capability.ts";

export interface MockCall {
  readonly arguments: readonly unknown[];
  readonly error: unknown;
  readonly result: unknown;
  readonly stack: Error;
  readonly target: unknown;
  readonly this: unknown;
}

export interface MockFunctionContext {
  readonly calls: readonly MockCall[];
  readonly callCount: () => number;
  readonly mockImplementation: (implementation: (...args: unknown[]) => unknown) => void;
  readonly mockImplementationOnce: (implementation: (...args: unknown[]) => unknown, onCall?: number) => void;
  readonly resetCalls: () => void;
  readonly restore: () => void;
}

export type MockedFunction = ((...args: unknown[]) => unknown) & {
  readonly mock: MockFunctionContext;
};

type Callable = (...args: unknown[]) => unknown;
function isCallable(value: unknown): value is Callable { return typeof value === "function"; }

function parseTimes(options: unknown): number {
  if (options === undefined) return Number.POSITIVE_INFINITY;
  if (typeof options !== "object" || options === null) {
    throw Object.assign(new TypeError("The \"options\" argument must be of type object"), { code: "ERR_INVALID_ARG_TYPE" });
  }
  const times: unknown = Reflect.get(options, "times");
  if (times === undefined) return Number.POSITIVE_INFINITY;
  if (typeof times !== "number" || !Number.isInteger(times) || times < 1) {
    throw Object.assign(new RangeError("The value of \"options.times\" must be a positive integer"), { code: "ERR_OUT_OF_RANGE" });
  }
  return times;
}

export interface MockTimers {
  enable(options?: unknown): void;
  reset(): void;
  tick(milliseconds?: number): void;
  runAll(): void;
  setTime(timestamp: number): void;
}

function createMockTimers(): MockTimers {
  let enabled = false;
  let now = 0;
  let nextId = 1;
  interface Scheduled {
    readonly id: number;
    readonly callback: Callable;
    readonly args: readonly unknown[];
    due: number;
    readonly interval: number | undefined;
  }
  const scheduled = new Map<number, Scheduled>();
  let origSetTimeout: PropertyDescriptor | undefined;
  let origClearTimeout: PropertyDescriptor | undefined;
  let origSetInterval: PropertyDescriptor | undefined;
  let origClearInterval: PropertyDescriptor | undefined;
  let origDateNow: PropertyDescriptor | undefined;

  function restoreGlobals(): void {
    if (!enabled) return;
    enabled = false;
    scheduled.clear();
    if (origSetTimeout !== undefined) Object.defineProperty(globalThis, "setTimeout", origSetTimeout);
    if (origClearTimeout !== undefined) Object.defineProperty(globalThis, "clearTimeout", origClearTimeout);
    if (origSetInterval !== undefined) Object.defineProperty(globalThis, "setInterval", origSetInterval);
    if (origClearInterval !== undefined) Object.defineProperty(globalThis, "clearInterval", origClearInterval);
    if (origDateNow !== undefined) Object.defineProperty(Date, "now", origDateNow);
  }

  return {
    enable(options?: unknown): void {
      if (enabled) throw new Error("MockTimers is already enabled");
      const opts = typeof options === "object" && options !== null ? options : {};
      const start: unknown = Reflect.get(opts, "now");
      now = start instanceof Date ? start.getTime() : typeof start === "number" ? start : 0;
      enabled = true;
      origSetTimeout = Object.getOwnPropertyDescriptor(globalThis, "setTimeout");
      origClearTimeout = Object.getOwnPropertyDescriptor(globalThis, "clearTimeout");
      origSetInterval = Object.getOwnPropertyDescriptor(globalThis, "setInterval");
      origClearInterval = Object.getOwnPropertyDescriptor(globalThis, "clearInterval");
      origDateNow = Object.getOwnPropertyDescriptor(Date, "now");

      const schedule = (fn: unknown, delay: unknown, args: readonly unknown[], repeating: boolean): number => {
        if (!isCallable(fn)) throw new TypeError("Timer callback must be a function");
        const ms = typeof delay === "number" && Number.isFinite(delay) && delay > 0 ? delay : 0;
        const id = nextId++;
        scheduled.set(id, { id, callback: fn, args, due: now + ms, interval: repeating ? Math.max(1, ms) : undefined });
        return id;
      };
      Object.defineProperty(globalThis, "setTimeout", { configurable: true, writable: true, value: (fn: unknown, delay?: unknown, ...args: unknown[]) => schedule(fn, delay, args, false) });
      Object.defineProperty(globalThis, "clearTimeout", { configurable: true, writable: true, value: (id: unknown) => { if (typeof id === "number") scheduled.delete(id); } });
      Object.defineProperty(globalThis, "setInterval", { configurable: true, writable: true, value: (fn: unknown, delay?: unknown, ...args: unknown[]) => schedule(fn, delay, args, true) });
      Object.defineProperty(globalThis, "clearInterval", { configurable: true, writable: true, value: (id: unknown) => { if (typeof id === "number") scheduled.delete(id); } });
      Object.defineProperty(Date, "now", { configurable: true, writable: true, value: () => now });
    },
    reset(): void { restoreGlobals(); },
    setTime(timestamp: number): void {
      if (!enabled) throw new Error("MockTimers is not enabled");
      now = timestamp;
    },
    tick(milliseconds = 1): void {
      if (!enabled) throw new Error("MockTimers is not enabled");
      const target = now + milliseconds;
      let guard = 0;
      while (guard++ < 10_000) {
        let earliest: Scheduled | undefined;
        for (const item of scheduled.values()) {
          if (item.due <= target && (earliest === undefined || item.due < earliest.due || (item.due === earliest.due && item.id < earliest.id))) {
            earliest = item;
          }
        }
        if (earliest === undefined) break;
        now = earliest.due;
        if (earliest.interval === undefined) scheduled.delete(earliest.id);
        else earliest.due = now + earliest.interval;
        Reflect.apply(earliest.callback, undefined, earliest.args);
      }
      now = target;
    },
    runAll(): void {
      if (!enabled) throw new Error("MockTimers is not enabled");
      let guard = 0;
      while (scheduled.size > 0 && guard++ < 10_000) {
        let earliest: Scheduled | undefined;
        for (const item of scheduled.values()) {
          if (earliest === undefined || item.due < earliest.due) earliest = item;
        }
        if (earliest === undefined) break;
        now = earliest.due;
        scheduled.delete(earliest.id);
        Reflect.apply(earliest.callback, undefined, earliest.args);
      }
    },
  };
}

/** Node.js `node:test` `MockTracker`. */
export class MockTracker {
  readonly #restorers: (() => void)[] = [];
  readonly timers: MockTimers = createMockTimers();

  fn(original?: unknown, implementation?: unknown, options?: unknown): MockedFunction {
    let base: Callable = () => undefined;
    let impl: Callable | undefined;
    let rawOpts: unknown = options;
    if (isCallable(original)) {
      base = original;
      if (isCallable(implementation)) impl = implementation;
      else if (implementation !== undefined) rawOpts = implementation;
    } else if (original !== undefined) {
      rawOpts = original;
    }
    const maxTimes = parseTimes(rawOpts);
    const calls: MockCall[] = [];
    const once = new Map<number, Callable>();
    let activeImpl: Callable = impl ?? base;
    let activeRemaining = impl !== undefined ? maxTimes : Number.POSITIVE_INFINITY;
    let restored = false;

    const restore = (): void => {
      restored = true;
      activeImpl = base;
      activeRemaining = Number.POSITIVE_INFINITY;
      once.clear();
    };

    const ctx: MockFunctionContext = {
      get calls() { return calls; },
      callCount: () => calls.length,
      mockImplementation(next: Callable): void {
        if (!isCallable(next)) throw Object.assign(new TypeError("The \"implementation\" argument must be of type function"), { code: "ERR_INVALID_ARG_TYPE" });
        activeImpl = next;
        activeRemaining = Number.POSITIVE_INFINITY;
      },
      mockImplementationOnce(next: Callable, onCall?: number): void {
        if (!isCallable(next)) throw Object.assign(new TypeError("The \"implementation\" argument must be of type function"), { code: "ERR_INVALID_ARG_TYPE" });
        const slot = onCall ?? calls.length;
        once.set(slot, next);
      },
      resetCalls(): void { calls.length = 0; },
      restore,
    };

    const wrapper = function (this: unknown, ...args: unknown[]): unknown {
      const callIndex = calls.length;
      const target: unknown = new.target;
      const stack = new Error();
      let chosen: Callable = base;
      if (!restored) {
        const oneShot = once.get(callIndex);
        if (oneShot !== undefined) {
          once.delete(callIndex);
          chosen = oneShot;
        } else if (activeRemaining > 0) {
          chosen = activeImpl;
          if (Number.isFinite(activeRemaining)) activeRemaining--;
        }
      }
      try {
        const result: unknown = typeof target === "function"
          ? Reflect.construct(chosen, args, target)
          : Reflect.apply(chosen, this, args);
        calls.push({ arguments: args, error: undefined, result, stack, target, this: this });
        return result;
      } catch (error) {
        calls.push({ arguments: args, error, result: undefined, stack, target, this: this });
        throw error;
      }
    };

    const mocked: MockedFunction = Object.assign(wrapper, { mock: ctx });
    Object.defineProperty(mocked, "mock", { value: ctx, enumerable: false, configurable: true });
    Object.defineProperty(mocked, "name", { value: base.name || "mockConstructor", configurable: true });
    this.#restorers.push(restore);
    return mocked;
  }

  method(object: unknown, methodName: unknown, implementation?: unknown, options?: unknown): MockedFunction {
    if ((typeof object !== "object" || object === null) && typeof object !== "function") {
      throw Object.assign(new TypeError("The \"object\" argument must be of type object"), { code: "ERR_INVALID_ARG_TYPE" });
    }
    if (typeof methodName !== "string" && typeof methodName !== "symbol") {
      throw Object.assign(new TypeError("The \"methodName\" argument must be a string or symbol"), { code: "ERR_INVALID_ARG_TYPE" });
    }
    const opts = typeof implementation === "object" && implementation !== null ? implementation : options;
    const isGetter = typeof opts === "object" && opts !== null && Reflect.get(opts, "getter") === true;
    const isSetter = typeof opts === "object" && opts !== null && Reflect.get(opts, "setter") === true;
    const ownDesc = Object.getOwnPropertyDescriptor(object, methodName);
    const existingGetter: unknown = ownDesc === undefined ? undefined : Reflect.get(ownDesc, "get");
    const existingSetter: unknown = ownDesc === undefined ? undefined : Reflect.get(ownDesc, "set");
    const current: unknown = isGetter ? existingGetter : isSetter ? existingSetter : Reflect.get(object, methodName);
    if (!isCallable(current) && !isGetter && !isSetter) {
      throw Object.assign(new TypeError(`The property "${String(methodName)}" is not a function`), { code: "ERR_INVALID_ARG_VALUE" });
    }
    const fnImpl = isCallable(implementation) ? implementation : undefined;
    const mocked = this.fn(isCallable(current) ? current : () => undefined, fnImpl, opts);
    const restoreProperty = (): void => {
      if (ownDesc !== undefined) Object.defineProperty(object, methodName, ownDesc);
      else Reflect.deleteProperty(object, methodName);
    };
    const origRestore = (): void => { mocked.mock.restore(); };
    Object.defineProperty(mocked.mock, "restore", {
      value: (): void => { origRestore(); restoreProperty(); },
      configurable: true,
    });
    if (isGetter) {
      const desc: PropertyDescriptor = { configurable: true, enumerable: ownDesc?.enumerable ?? true, get: mocked };
      if (isCallable(existingSetter)) desc.set = function (this: unknown, value: unknown): void { Reflect.apply(existingSetter, this, [value]); };
      Object.defineProperty(object, methodName, desc);
    } else if (isSetter) {
      const desc: PropertyDescriptor = { configurable: true, enumerable: ownDesc?.enumerable ?? true, set: mocked };
      if (isCallable(existingGetter)) desc.get = function (this: unknown): unknown { return Reflect.apply(existingGetter, this, []); };
      Object.defineProperty(object, methodName, desc);
    } else {
      Object.defineProperty(object, methodName, { configurable: true, enumerable: ownDesc?.enumerable ?? true, writable: true, value: mocked });
    }
    this.#restorers.push(restoreProperty);
    return mocked;
  }

  getter(object: unknown, methodName: unknown, implementation?: unknown, options?: unknown): MockedFunction {
    const baseOpts = typeof options === "object" && options !== null ? options : {};
    return this.method(object, methodName, implementation, { ...baseOpts, getter: true });
  }

  setter(object: unknown, methodName: unknown, implementation?: unknown, options?: unknown): MockedFunction {
    const baseOpts = typeof options === "object" && options !== null ? options : {};
    return this.method(object, methodName, implementation, { ...baseOpts, setter: true });
  }

  property(object: unknown, propertyName: unknown, value?: unknown): { restore(): void } {
    if ((typeof object !== "object" || object === null) && typeof object !== "function") {
      throw Object.assign(new TypeError("The \"object\" argument must be of type object"), { code: "ERR_INVALID_ARG_TYPE" });
    }
    if (typeof propertyName !== "string" && typeof propertyName !== "symbol") {
      throw Object.assign(new TypeError("The \"propertyName\" argument must be a string or symbol"), { code: "ERR_INVALID_ARG_TYPE" });
    }
    const ownDesc = Object.getOwnPropertyDescriptor(object, propertyName);
    Object.defineProperty(object, propertyName, { configurable: true, enumerable: ownDesc?.enumerable ?? true, writable: true, value });
    const restore = (): void => {
      if (ownDesc !== undefined) Object.defineProperty(object, propertyName, ownDesc);
      else Reflect.deleteProperty(object, propertyName);
    };
    this.#restorers.push(restore);
    return { restore };
  }

  module(): never {
    return unavailableNodeApi("test.mock.module");
  }

  reset(): void { this.restoreAll(); }

  restoreAll(): void {
    this.timers.reset();
    for (let index = this.#restorers.length - 1; index >= 0; index--) {
      this.#restorers[index]?.();
    }
    this.#restorers.length = 0;
  }
}
