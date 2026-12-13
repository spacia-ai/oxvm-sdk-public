const WRAPPED_METHODS = [
  "compile",
  "instantiate",
  "compileStreaming",
  "instantiateStreaming",
] as const;

interface SavedDescriptor {
  readonly key: string;
  readonly descriptor: PropertyDescriptor;
}

export interface WebAssemblyActivityTarget {
  readonly Promise: PromiseConstructor;
  readonly WebAssembly?: unknown;
}

/**
 * Keeps a fast-path Node process's event loop alive across asynchronous
 * `WebAssembly.compile` / `instantiate` / `*Streaming` calls, matching real
 * Node.js where V8's background Wasm compilation holds an active foreground
 * platform task so `beforeExit` cannot fire mid-compile.
 */
export function installWebAssemblyActivity(
  target: WebAssemblyActivityTarget,
  retain: () => () => void,
  deferRelease: (release: () => void) => void,
): () => void {
  const wasm: unknown = Reflect.get(target, "WebAssembly");
  if (typeof wasm !== "object" || wasm === null) return () => {};
  const NativePromise = target.Promise;
  const saved: SavedDescriptor[] = [];
  for (const key of WRAPPED_METHODS) {
    const descriptor = Object.getOwnPropertyDescriptor(wasm, key);
    if (descriptor === undefined || descriptor.configurable !== true) continue;
    const original: unknown = descriptor.value;
    if (typeof original !== "function") continue;
    const wrapped = function (this: unknown, ...args: unknown[]): unknown {
      const release = retain();
      let released = false;
      const finish = (): void => {
        if (released) return;
        released = true;
        deferRelease(release);
      };
      let result: unknown;
      try {
        result = Reflect.apply(original, this, args);
      } catch (error) {
        released = true;
        release();
        throw error;
      }
      if (result instanceof NativePromise) {
        void result.then(finish, finish);
      } else {
        released = true;
        release();
      }
      return result;
    };
    Object.defineProperty(wrapped, "name", { value: key, configurable: true });
    Object.defineProperty(wrapped, "length", { value: original.length, configurable: true });
    Object.defineProperty(wasm, key, {
      value: wrapped,
      writable: descriptor.writable ?? true,
      enumerable: descriptor.enumerable ?? true,
      configurable: true,
    });
    saved.push({ key, descriptor });
  }
  return () => {
    for (let index = saved.length - 1; index >= 0; index--) {
      const entry = saved[index];
      if (entry !== undefined) Object.defineProperty(wasm, entry.key, entry.descriptor);
    }
  };
}
