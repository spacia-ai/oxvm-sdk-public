import { afterEach, expect, it, vi } from "vitest";
import { compileFetchedModule } from "./wasm-streaming.js";

// The smallest valid module: magic and version.
const EMPTY_MODULE = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);

afterEach(() => { vi.restoreAllMocks(); });

it("compiles an application/wasm response by streaming, which the browser's code cache can serve", async () => {
  const streaming = vi.spyOn(WebAssembly, "compileStreaming");
  const bytes = vi.spyOn(WebAssembly, "compile");
  const module = await compileFetchedModule(new Response(EMPTY_MODULE, { headers: { "content-type": "application/wasm" } }));
  expect(module).toBeInstanceOf(WebAssembly.Module);
  expect(streaming).toHaveBeenCalledTimes(1);
  expect(bytes).not.toHaveBeenCalled();
});

it.each(["application/octet-stream", "application/wasm; charset=binary"])("compiles a %s response from its bytes, as before", async type => {
  const streaming = vi.spyOn(WebAssembly, "compileStreaming");
  const module = await compileFetchedModule(new Response(EMPTY_MODULE, { headers: { "content-type": type } }));
  expect(module).toBeInstanceOf(WebAssembly.Module);
  expect(streaming).not.toHaveBeenCalled();
});
