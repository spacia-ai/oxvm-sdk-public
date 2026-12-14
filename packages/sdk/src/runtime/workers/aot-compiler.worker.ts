/// <reference lib="webworker" />

import { serializeUnknownError } from "../errors.js";
import {
  AOT_COMPILER_PROTOCOL_VERSION,
  type AotCompilerRequest,
  type AotCompilerResponse,
  decodeAotCompilerRequest,
} from "./control/aot-compiler-protocol.js";
import { AotPackPrewarmer, validateAotPackModule } from "./control/aot-pack.js";
import { WasmCodeCache, type WasmCodeCacheScope } from "./control/wasm-code-cache.js";

let cachedScopeKey: string | undefined;
let codeCache: WasmCodeCache | undefined;
const prewarmer = new AotPackPrewarmer();

function resolveCodeCache(scope: WasmCodeCacheScope | null): WasmCodeCache | undefined {
  if (scope === null) return undefined;
  const key = `${scope.engineReleaseId}:${String(scope.jitApiVersion)}:${scope.cpuKey}`;
  if (cachedScopeKey !== key || codeCache === undefined) {
    cachedScopeKey = key;
    codeCache = new WasmCodeCache({ scope });
  }
  return codeCache;
}

self.addEventListener("message", (event: MessageEvent<unknown>) => {
  void compile(event.data);
});

async function compile(value: unknown): Promise<void> {
  let request: AotCompilerRequest;
  try {
    request = decodeAotCompilerRequest(value);
  } catch (error) {
    self.postMessage({
      version: AOT_COMPILER_PROTOCOL_VERSION,
      type: "protocol-failure",
      error: serializeUnknownError(error),
    });
    self.close();
    return;
  }
  try {
    const response = await compilePack(request);
    self.postMessage(response);
  } catch (error) {
    const response: AotCompilerResponse = {
      version: AOT_COMPILER_PROTOCOL_VERSION,
      type: "failed",
      id: request.id,
      runtimeEpoch: request.runtimeEpoch,
      catalogGeneration: request.catalogGeneration,
      sha256: request.sha256,
      reason: error instanceof Error ? error.message : "non-Error AOT compiler failure",
    };
    self.postMessage(response);
  }
}

async function compilePack(request: AotCompilerRequest): Promise<AotCompilerResponse> {
  const cache = resolveCodeCache(request.cacheScope);
  let fetchMilliseconds = 0;
  let hashMilliseconds = 0;
  const loadVerifiedBytes = async (): Promise<Uint8Array<ArrayBuffer>> => {
    const fetchStarted = performance.now();
    const response = await fetch(request.url, { cache: "force-cache" });
    if (!response.ok) throw new Error(`AOT pack fetch failed with status ${String(response.status)}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    fetchMilliseconds = performance.now() - fetchStarted;
    if (bytes.byteLength !== request.byteLength) {
      throw new Error("AOT pack length does not match its catalog");
    }
    const hashStarted = performance.now();
    const digestBytes = await crypto.subtle.digest("SHA-256", bytes);
    hashMilliseconds = performance.now() - hashStarted;
    const digest = [...new Uint8Array(digestBytes)]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
    if (digest !== request.sha256) throw new Error("AOT pack digest does not match its catalog");
    return bytes;
  };

  let module: WebAssembly.Module;
  let compileMilliseconds: number;
  if (cache !== undefined) {
    const compiled = await cache.compileOrLoad(request.sha256, request.byteLength, loadVerifiedBytes);
    module = compiled.module;
    compileMilliseconds = compiled.compileMilliseconds;
  } else {
    const bytes = await loadVerifiedBytes();
    const compileStarted = performance.now();
    module = await WebAssembly.compile(bytes);
    compileMilliseconds = performance.now() - compileStarted;
  }
  validateAotPackModule(module, request);
  const prewarmStarted = performance.now();
  prewarmer.prewarm(module, request);
  compileMilliseconds += performance.now() - prewarmStarted;
  return {
    version: AOT_COMPILER_PROTOCOL_VERSION,
    type: "compiled",
    id: request.id,
    runtimeEpoch: request.runtimeEpoch,
    catalogGeneration: request.catalogGeneration,
    sha256: request.sha256,
    module,
    fetchMilliseconds,
    hashMilliseconds,
    compileMilliseconds,
  };
}
