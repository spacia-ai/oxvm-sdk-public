import type { BootProgress } from "./contracts.js";
import { VMError } from "./runtime/errors.js";
import { sha256Hex } from "./runtime/workers/snapshot-content.js";
import { availableStorageBytes, DISK_RESERVE_BYTES } from "./runtime/workers/browser-quota.js";

export type PinnedAssetCache = "ordinary" | "reserve-workspace";

interface PinnedBytesOptions {
  readonly expectedBytes?: number;
  readonly cache?: PinnedAssetCache;
}

export interface PinnedWasmAsset {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly module?: Promise<WebAssembly.Module>;
}

function isWasmContentType(response: Response): boolean {
  return response.headers.get("content-type")?.toLowerCase().includes("application/wasm") === true;
}

function startStreamingCompile(response: Response): Promise<WebAssembly.Module> | undefined {
  if (!response.ok || !isWasmContentType(response) || typeof WebAssembly.compileStreaming !== "function") {
    return undefined;
  }
  const compiling = WebAssembly.compileStreaming(response.clone());
  // Prevent unhandled rejections if byte verification rejects before a caller awaits `module`.
  void compiling.catch(() => undefined);
  return compiling;
}

function cacheResponse(url: URL, bytes: Uint8Array<ArrayBuffer>): Response {
  const isWasm = url.pathname.endsWith(".wasm");
  return isWasm
    ? new Response(new Blob([bytes], { type: "application/wasm" }), { headers: { "Content-Type": "application/wasm" } })
    : new Response(new Blob([bytes]));
}

/** Bounded, pinned bytes. An immutable Blob URL keeps verification and execution together. */
export async function fetchPinnedBytes(url: URL, digest: string, asset: "engine" | "image" | "compiler", signal?: AbortSignal, progress?: (progress: BootProgress) => void, options: PinnedBytesOptions = {}): Promise<Uint8Array<ArrayBuffer>> {
  return (await fetchPinnedAsset(url, digest, asset, false, signal, progress, options)).bytes;
}

/** Fetches a pinned `.wasm` asset and overlaps streaming Wasm compilation with SHA-256 verification. */
export function fetchPinnedWasmAsset(url: URL, digest: string, signal?: AbortSignal, progress?: (progress: BootProgress) => void, options: PinnedBytesOptions = {}): Promise<PinnedWasmAsset> {
  return fetchPinnedAsset(url, digest, "engine", true, signal, progress, options);
}

async function fetchPinnedAsset(
  url: URL,
  digest: string,
  asset: "engine" | "image" | "compiler",
  streamCompile: boolean,
  signal?: AbortSignal,
  progress?: (progress: BootProgress) => void,
  options: PinnedBytesOptions = {},
): Promise<PinnedWasmAsset> {
  const { expectedBytes } = options;
  abortIfRequested(signal);
  const code = asset === "image" ? "PROTOCOL_ERROR" : "CORE_LOAD_FAILED";
  try {
    const cache = typeof caches === "object" ? await caches.open("oxidevm-sdk-pinned-assets-v1").catch(() => undefined) : undefined;
    const key = new URL(url); key.searchParams.set("oxidevm-sha256", digest);
    let cachedFailure: { readonly error: unknown } | undefined;
    const cached = await cache?.match(key).catch(() => undefined);
    if (cached !== undefined) {
      const compiling = streamCompile ? startStreamingCompile(cached) : undefined;
      try {
        const bytes = await readPinnedResponse(cached, digest, asset, signal, undefined, expectedBytes);
        return compiling === undefined ? { bytes } : { bytes, module: compiling };
      }
      catch (error) {
        abortIfRequested(signal);
        cachedFailure = { error };
        await cache?.delete(key).catch(() => false);
        if (error instanceof VMError && error.code === "ABORTED") throw error;
      }
    }
    const response = await fetch(url, signal === undefined ? {} : { signal }).catch((error: unknown) => {
      if (error instanceof TypeError && cachedFailure !== undefined) throw cachedFailure.error;
      throw error;
    });
    const compiling = streamCompile ? startStreamingCompile(response) : undefined;
    const bytes = await readPinnedResponse(response, digest, asset, signal, progress, expectedBytes);
    if (cache !== undefined && (options.cache !== "reserve-workspace"
      || (await availableStorageBytes() ?? Infinity) >= DISK_RESERVE_BYTES + bytes.length)) {
      await cache.put(key, cacheResponse(url, bytes)).catch(() => undefined);
    }
    return compiling === undefined ? { bytes } : { bytes, module: compiling };
  } catch (error) {
    abortIfRequested(signal);
    if (error instanceof VMError) throw error;
    throw new VMError(code, `${asset} asset could not be downloaded`);
  }
}
async function readPinnedResponse(response: Response, digest: string, asset: "engine" | "image" | "compiler", signal?: AbortSignal,
  progress?: (progress: BootProgress) => void, expectedBytes?: number): Promise<Uint8Array<ArrayBuffer>> {
  const code = asset === "image" ? "PROTOCOL_ERROR" : "CORE_LOAD_FAILED";
  if (!response.ok || response.body === null) throw new VMError(code, `${asset} asset download failed`, { status: response.status });
  const length = response.headers.get("content-length"), total = length === null ? null : Number(length);
  const maximum = expectedBytes ?? 64 * 1024 ** 2;
  if (total !== null && (!Number.isSafeInteger(total) || total < 0 || total > maximum)) throw new VMError(code, `${asset} asset size is invalid`);
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      abortIfRequested(signal);
      const next = await reader.read(); if (next.done) break;
      size += next.value.byteLength;
      if (size > maximum) { await reader.cancel(); throw new VMError(code, `${asset} asset exceeds its bound`); }
      chunks.push(next.value); if (asset !== "compiler") progress?.({ phase: "download", asset, completedBytes: size, totalBytes: total });
    }
  } finally { reader.releaseLock(); }
  if (expectedBytes !== undefined && size !== expectedBytes) throw new VMError(code, `${asset} asset byte count is incompatible with this SDK`);
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  if (await sha256Hex(bytes) !== digest) throw new VMError(code, `${asset} asset SHA-256 does not match its pinned identity`);
  abortIfRequested(signal);
  return bytes;
}
export function abortIfRequested(signal?: AbortSignal): void {
  if (signal?.aborted === true) throw new VMError("ABORTED", "operation cancelled");
}
