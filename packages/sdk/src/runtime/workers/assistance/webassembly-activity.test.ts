import { expect, it } from "vitest";
import { installWebAssemblyActivity } from "./webassembly-activity.js";

// Valid minimal empty WebAssembly module (`\0asm\x01\x00\x00\x00`).
const MINIMAL_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
const INVALID_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0xff, 0xff, 0xff, 0xff]);

it("holds activity references across WebAssembly.compile and instantiate until deferred release", async () => {
  const originalCompile = WebAssembly.compile;
  const originalInstantiate = WebAssembly.instantiate;
  let active = 0;
  const deferred: (() => void)[] = [];
  const restore = installWebAssemblyActivity(
    globalThis,
    () => {
      active++;
      return () => { active--; };
    },
    release => { deferred.push(release); },
  );
  try {
    expect(WebAssembly.compile.name).toBe("compile");
    expect(WebAssembly.instantiate.name).toBe("instantiate");

    const compilePromise = WebAssembly.compile(MINIMAL_WASM);
    expect(active).toBe(1);
    const compiled = await compilePromise;
    expect(compiled).toBeInstanceOf(WebAssembly.Module);
    // Still active until the deferred release runs after caller microtasks.
    expect(active).toBe(1);
    expect(deferred).toHaveLength(1);
    deferred.shift()?.();
    expect(active).toBe(0);

    const instPromise = WebAssembly.instantiate(MINIMAL_WASM);
    expect(active).toBe(1);
    const instantiated = await instPromise;
    expect(instantiated.module).toBeInstanceOf(WebAssembly.Module);
    expect(instantiated.instance).toBeInstanceOf(WebAssembly.Instance);
    expect(active).toBe(1);
    deferred.shift()?.();
    expect(active).toBe(0);

    // Rejected compilation still releases cleanly without unhandled rejections.
    const badPromise = WebAssembly.compile(INVALID_WASM);
    expect(active).toBe(1);
    await expect(badPromise).rejects.toThrow(WebAssembly.CompileError);
    expect(active).toBe(1);
    deferred.shift()?.();
    expect(active).toBe(0);
  } finally {
    restore();
  }
  expect(WebAssembly.compile).toBe(originalCompile);
  expect(WebAssembly.instantiate).toBe(originalInstantiate);
});

it("keeps a simulated drain loop from emitting beforeExit while a slow Wasm compile is in flight", async () => {
  const pending: PromiseWithResolvers<WebAssembly.Module> = Promise.withResolvers();
  const fakeWasm = {
    compile: () => pending.promise,
  };
  const fakeGlobal = { Promise, WebAssembly: fakeWasm };
  let active = 0;
  let beforeExitFired = false;
  let continuationRan = false;
  const restore = installWebAssemblyActivity(
    fakeGlobal,
    () => {
      active++;
      return () => { active--; };
    },
    release => { queueMicrotask(release); },
  );
  try {
    const job = fakeWasm.compile().then(() => { continuationRan = true; });
    expect(active).toBe(1);
    // Simulate a drain check occurring while Wasm compilation is still running.
    await new Promise(resolve => { setTimeout(resolve, 15); });
    if (active === 0) beforeExitFired = true;
    expect(beforeExitFired).toBe(false);

    pending.resolve(new WebAssembly.Module(MINIMAL_WASM));
    await job;
    await new Promise(resolve => { setTimeout(resolve, 0); });
    expect(continuationRan).toBe(true);
    expect(active).toBe(0);
  } finally {
    restore();
  }
});
