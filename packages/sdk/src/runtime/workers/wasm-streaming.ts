/**
 * Compiles a fetched WebAssembly module so the browser can keep its compiled code.
 *
 * Chrome's Wasm code cache serves only streaming compiles of a response it can cache: compiling the bytes of
 * `arrayBuffer()` compiles the whole module again on every page load. For the 31 MB Userspace engine that is part of
 * every start, and on a phone its functions then also run unoptimized until they warm up again (2026-12-04). A
 * response that cannot stream, because its type is not exactly `application/wasm`, is compiled from its bytes as before.
 */
export async function compileFetchedModule(response: Response): Promise<WebAssembly.Module> {
  // Streaming accepts exactly this type: a parameter such as `; charset=binary` makes it throw.
  const type = response.headers.get("content-type")?.trim().toLowerCase();
  if (type === "application/wasm" && typeof WebAssembly.compileStreaming === "function") return WebAssembly.compileStreaming(response);
  return WebAssembly.compile(await response.arrayBuffer());
}
