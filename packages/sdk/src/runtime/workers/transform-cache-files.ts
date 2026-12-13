import { VMError } from "../errors.js";
import { decodeTransformCacheEntries, type TransformCacheEntry } from "./assistance/transform-cache.js";

/**
 * Where a workspace keeps the lowered ES modules of its fast-path programs (transform-store.ts): one file per engine
 * release, SDK version and program, under the storage scope's `transform-cache/<workspace>/`, plus a same-scope
 * shared read-through tier under `transform-cache/_shared/<imageKey>/`.
 *
 * Every entry is keyed by cryptographic SHA-256(format, file, marker, exactSourceText), so another workspace on the
 * same origin and image can only reuse lowered code for byte-identical source files and can never observe stale code.
 * A file is only a speed-up: a missing, unreadable or oversized one reads as none, and clearing the scope's local
 * data removes both workspace and shared tiers.
 */
export const TRANSFORM_CACHE_FILE_MAX_BYTES = 64 * 1024 * 1024;
/** The files a workspace keeps; writing one more removes the least recently written. */
export const TRANSFORM_CACHE_FILES_PER_WORKSPACE = 16;
/** The files one image's shared tier keeps within a storage scope. */
export const TRANSFORM_CACHE_SHARED_FILES = 32;
const DIRECTORY = "transform-cache";
const SHARED_DIRECTORY = "_shared";
const SAFE_SHARED_KEY = /^[0-9a-f]{64}$/u;
const encoder = new TextEncoder(), decoder = new TextDecoder();

export interface TransformCacheReadOptions {
  /** Image/base content SHA-256 scoping cross-workspace sharing within the same storage origin. */
  readonly sharedKey?: string;
  /** Optional image pre-seeded lowered modules consulted when neither workspace nor shared tier has entries. */
  readonly readSeed?: () => Promise<Uint8Array<ArrayBuffer> | undefined>;
}

export async function readTransformCache(
  root: FileSystemDirectoryHandle,
  workspaceId: string,
  namespace: string,
  options: TransformCacheReadOptions = {},
): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const sharedKey = validSharedKey(options.sharedKey);
  const [localBytes, sharedBytes] = await Promise.all([
    readOneFile(root, [DIRECTORY, workspaceId], `${namespace}.json`),
    sharedKey === undefined
      ? Promise.resolve<Uint8Array<ArrayBuffer> | undefined>(undefined)
      : readOneFile(root, [DIRECTORY, SHARED_DIRECTORY, sharedKey], `${namespace}.json`),
  ]);
  if (localBytes !== undefined && sharedBytes !== undefined) {
    return mergeCacheBytes(sharedBytes, localBytes) ?? localBytes;
  }
  if (localBytes !== undefined) return localBytes;
  if (sharedBytes !== undefined) return sharedBytes;
  if (options.readSeed !== undefined) {
    const seeded = await options.readSeed().catch(() => undefined);
    if (seeded !== undefined && seeded.byteLength <= TRANSFORM_CACHE_FILE_MAX_BYTES) return seeded;
  }
  return undefined;
}

/** Replaces the workspace file whole, then updates the same-scope shared tier when `sharedKey` is provided. */
export async function writeTransformCache(
  root: FileSystemDirectoryHandle,
  workspaceId: string,
  namespace: string,
  data: Uint8Array<ArrayBuffer>,
  sharedKeyInput?: string,
): Promise<void> {
  if (data.byteLength > TRANSFORM_CACHE_FILE_MAX_BYTES) throw new VMError("INVALID_ARGUMENT", "Transform cache file exceeds its bound");
  const directory = await ensureDirectory(root, [DIRECTORY, workspaceId]);
  await writeOneFile(directory, `${namespace}.json`, data, TRANSFORM_CACHE_FILES_PER_WORKSPACE);

  const sharedKey = validSharedKey(sharedKeyInput);
  if (sharedKey === undefined) return;
  // Shared-tier write is best-effort acceleration: never fail the workspace write if merging or pruning fails.
  try {
    const sharedDir = await ensureDirectory(root, [DIRECTORY, SHARED_DIRECTORY, sharedKey]);
    const existing = await readOneFile(root, [DIRECTORY, SHARED_DIRECTORY, sharedKey], `${namespace}.json`);
    const merged = existing === undefined ? data : (mergeCacheBytes(existing, data) ?? data);
    if (merged.byteLength <= TRANSFORM_CACHE_FILE_MAX_BYTES) {
      await writeOneFile(sharedDir, `${namespace}.json`, merged, TRANSFORM_CACHE_SHARED_FILES);
    }
  } catch {
    // Workspace-local transform cache is already persisted.
  }
}

async function readOneFile(root: FileSystemDirectoryHandle, path: readonly string[], filename: string): Promise<Uint8Array<ArrayBuffer> | undefined> {
  try {
    let directory = root;
    for (const segment of path) directory = await directory.getDirectoryHandle(segment);
    const file = await (await directory.getFileHandle(filename)).getFile();
    if (file.size > TRANSFORM_CACHE_FILE_MAX_BYTES) return undefined;
    return new Uint8Array(await file.arrayBuffer());
  } catch (error: unknown) {
    if (error instanceof DOMException && (error.name === "NotFoundError" || error.name === "TypeMismatchError")) return undefined;
    throw new VMError("STORAGE_ERROR", "Transform cache read failed", { reason: domReason(error) });
  }
}

async function ensureDirectory(root: FileSystemDirectoryHandle, path: readonly string[]): Promise<FileSystemDirectoryHandle> {
  let directory = root;
  for (const segment of path) directory = await directory.getDirectoryHandle(segment, { create: true });
  return directory;
}

async function writeOneFile(
  directory: FileSystemDirectoryHandle,
  filename: string,
  data: Uint8Array<ArrayBuffer>,
  limit: number,
): Promise<void> {
  const writable = await (await directory.getFileHandle(filename, { create: true })).createWritable({ keepExistingData: false });
  try { await writable.write(data); await writable.close(); }
  catch (error: unknown) { await writable.abort(error); throw new VMError("STORAGE_ERROR", "Transform cache write failed", { reason: domReason(error) }); }
  await pruneTransformCache(directory, limit);
}

/** Merges two JSON transform-cache arrays by cryptographic entry key; `preferred` overrides `base` on tie. */
function mergeCacheBytes(baseBytes: Uint8Array<ArrayBuffer>, preferredBytes: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> | undefined {
  const base = tryDecodeEntries(baseBytes);
  const preferred = tryDecodeEntries(preferredBytes);
  if (preferred === undefined) return base === undefined ? undefined : baseBytes;
  if (base === undefined || base.length === 0) return preferredBytes;
  const merged = new Map<string, TransformCacheEntry>();
  for (const item of base) merged.set(item.key, item);
  for (const item of preferred) merged.set(item.key, item);
  if (merged.size === preferred.length && preferred.every(item => merged.has(item.key))) return preferredBytes;
  const encoded = encoder.encode(JSON.stringify([...merged.values()]));
  return encoded.byteLength <= TRANSFORM_CACHE_FILE_MAX_BYTES ? encoded : preferredBytes;
}

function tryDecodeEntries(bytes: Uint8Array<ArrayBuffer>): TransformCacheEntry[] | undefined {
  try {
    return decodeTransformCacheEntries(JSON.parse(decoder.decode(bytes)));
  } catch {
    return undefined;
  }
}

function validSharedKey(key: string | undefined): string | undefined {
  return key !== undefined && SAFE_SHARED_KEY.test(key) ? key : undefined;
}

async function pruneTransformCache(directory: FileSystemDirectoryHandle, limit: number): Promise<void> {
  const files: { readonly name: string; readonly written: number }[] = [];
  for await (const [name, handle] of directory.entries()) {
    if (handle.kind === "file") files.push({ name, written: (await handle.getFile()).lastModified });
  }
  files.sort((left, right) => right.written - left.written);
  for (const stale of files.slice(limit)) await directory.removeEntry(stale.name);
}

function domReason(error: unknown): string {
  return error instanceof DOMException ? error.name : "unknown";
}
