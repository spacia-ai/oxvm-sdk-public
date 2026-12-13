export type AbortListenerRegistrar = (signal: unknown, listener: unknown) => Disposable;

function invalidArgType(name: string, expected: string): TypeError {
  return Object.assign(new TypeError(`The "${name}" argument must be ${expected}`), { code: "ERR_INVALID_ARG_TYPE" });
}

function isResourceObject(value: unknown): value is object {
  return (typeof value === "object" && value !== null) || typeof value === "function";
}

function fallbackAddAbortListener(signal: AbortSignal, listener: () => void): Disposable {
  signal.addEventListener("abort", listener, { once: true });
  return { [Symbol.dispose]: () => { signal.removeEventListener("abort", listener); } };
}

/**
 * Node.js `util.aborted(signal, resource)`.
 * Resolves to `undefined` once `signal` aborts while keeping only a weak
 * reference to `resource` so collecting `resource` removes the abort listener.
 */
export function createUtilAborted(addAbortListener?: AbortListenerRegistrar): (signal: unknown, resource: unknown) => Promise<void> {
  const registry = typeof FinalizationRegistry === "function"
    ? new FinalizationRegistry<() => void>(cleanup => { cleanup(); })
    : undefined;

  return function aborted(signal: unknown, resource: unknown): Promise<void> {
    if (!(signal instanceof AbortSignal)) {
      return Promise.reject(invalidArgType("signal", "an instance of AbortSignal"));
    }
    if (!isResourceObject(resource)) {
      return Promise.reject(invalidArgType("resource", "of type object"));
    }
    if (signal.aborted) return Promise.resolve(undefined);

    const weakResource = typeof WeakRef === "function" ? new WeakRef(resource) : undefined;
    return new Promise<void>(resolve => {
      let settled = false;
      const token = {};
      let subscription: Disposable | undefined;
      const dispose = (): void => {
        if (subscription === undefined) return;
        const active = subscription;
        subscription = undefined;
        active[Symbol.dispose]();
      };
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        registry?.unregister(token);
        dispose();
        // If WeakRef exists and resource was already collected before delivery, skip resolving.
        if (weakResource !== undefined && weakResource.deref() === undefined) return;
        resolve(undefined);
      };
      subscription = addAbortListener !== undefined
        ? addAbortListener(signal, onAbort)
        : fallbackAddAbortListener(signal, onAbort);
      registry?.register(resource, () => {
        if (settled) return;
        settled = true;
        dispose();
      }, token);
    });
  };
}
