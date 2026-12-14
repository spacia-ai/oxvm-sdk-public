import { VMError } from "../errors.js";
import {
  decodeTransformCachePayload,
  encodeTransformCacheEnvelope,
  type TransformCacheEntry,
} from "./assistance/transform-cache.js";

/**
 * Where a workspace keeps the lowered ES modules of its fast-path programs (transform-store.ts): one file per engine
 * release, SDK version and program, under the storage scope's `transform-cache/<workspace>/`, plus a same-scope
 * shared read-through tier under `transform-cache/_shared/<imageKey>/`.
 *
 * Every entry is keyed by cryptographic SHA-256(format, file, marker, exactSourceText), so another workspace on the
 * same origin and image can only reuse lowered code for byte-identical source files and can never observe stale code.
 * A file is only a speed-up: a corrupt, wrong-format or oversized one is quarantined and removed cleanly, and total
 * OPFS footprint is bounded by deterministic byte-cap LRU eviction per workspace and per shared image tier.
 */
export const TRANSFORM_CACHE_FILE_MAX_BYTES = 64 * 1024 * 1024;
/** Total OPFS byte budget per workspace tier. */
export const TRANSFORM_CACHE_WORKSPACE_MAX_BYTES = 128 * 1024 * 1024;
/** Total OPFS byte budget per shared image tier within a storage scope. */
export const TRANSFORM_CACHE_SHARED_MAX_BYTES = 192 * 1024 * 1024;
/** Maximum files a workspace keeps; exceeding count or byte budget evicts least recently written. */
export const TRANSFORM_CACHE_FILES_PER_WORKSPACE = 16;
/** Maximum files one image's shared tier keeps within a storage scope. */
export const TRANSFORM_CACHE_SHARED_FILES = 32;
const DIRECTORY = "transform-cache";
const SHARED_DIRECTORY = "_shared";
const SAFE_SHARED_KEY = /^[0-9a-f]{64}$/u;
const decoder = new TextDecoder();

export interface TransformCacheReadOptions {
  /** Image/base content SHA-256 scoping cross-workspace sharing within the same storage origin. */
  readonly sharedKey?: string;
  /** Ephemeral workspaces read only immutable image seeds and never inspect durable OPFS tiers. */
  readonly seedOnly?: boolean;
  /** Optional image pre-seeded lowered modules consulted when neither workspace nor shared tier has entries. */
  readonly readSeed?: () => Promise<Uint8Array<ArrayBuffer> | undefined>;
}

export interface TransformCacheWriteOptions {
  readonly sharedKey?: string;
  readonly workspaceMaxBytes?: number;
  readonly sharedMaxBytes?: number;
}

export async function readTransformCache(
  root: FileSystemDirectoryHandle,
  workspaceId: string,
  namespace: string,
  options: TransformCacheReadOptions = {},
): Promise<Uint8Array<ArrayBuffer> | undefined> {
  if (options.seedOnly === true) {
    return await readSeedBytes(options.readSeed);
  }
  const sharedKey = validSharedKey(options.sharedKey);
  const filename = `${namespace}.json`;
  const [localBytes, sharedBytes] = await Promise.all([
    readValidatedFile(root, [DIRECTORY, workspaceId], filename),
    sharedKey === undefined
      ? Promise.resolve<Uint8Array<ArrayBuffer> | undefined>(undefined)
      : readValidatedFile(root, [DIRECTORY, SHARED_DIRECTORY, sharedKey], filename),
  ]);
  if (localBytes !== undefined && sharedBytes !== undefined) {
    return mergeCacheBytes(sharedBytes, localBytes) ?? localBytes;
  }
  if (localBytes !== undefined) return localBytes;
  if (sharedBytes !== undefined) return sharedBytes;
  return await readSeedBytes(options.readSeed);
}

/** Replaces the workspace file whole with byte-cap LRU pruning, then updates the same-scope shared tier when `sharedKey` is provided. */
export async function writeTransformCache(
  root: FileSystemDirectoryHandle,
  workspaceId: string,
  namespace: string,
  data: Uint8Array<ArrayBuffer>,
  optionsOrSharedKey?: string | TransformCacheWriteOptions,
): Promise<void> {
  if (data.byteLength > TRANSFORM_CACHE_FILE_MAX_BYTES) {
    throw new VMError("INVALID_ARGUMENT", "Transform cache file exceeds its bound");
  }
  const opts: TransformCacheWriteOptions =
    typeof optionsOrSharedKey === "string" ? { sharedKey: optionsOrSharedKey } : (optionsOrSharedKey ?? {});
  const workspaceLimitBytes = opts.workspaceMaxBytes ?? TRANSFORM_CACHE_WORKSPACE_MAX_BYTES;
  const sharedLimitBytes = opts.sharedMaxBytes ?? TRANSFORM_CACHE_SHARED_MAX_BYTES;
  const filename = `${namespace}.json`;

  const directory = await ensureDirectory(root, [DIRECTORY, workspaceId]);
  await writeOneFile(directory, filename, data, TRANSFORM_CACHE_FILES_PER_WORKSPACE, workspaceLimitBytes);

  const sharedKey = validSharedKey(opts.sharedKey);
  if (sharedKey === undefined) return;
  // Shared-tier write is best-effort acceleration: never fail the workspace write if merging or pruning fails.
  try {
    const sharedDir = await ensureDirectory(root, [DIRECTORY, SHARED_DIRECTORY, sharedKey]);
    const existing = await readValidatedFile(root, [DIRECTORY, SHARED_DIRECTORY, sharedKey], filename);
    const merged = existing === undefined ? data : (mergeCacheBytes(existing, data) ?? data);
    if (merged.byteLength <= TRANSFORM_CACHE_FILE_MAX_BYTES) {
      await writeOneFile(sharedDir, filename, merged, TRANSFORM_CACHE_SHARED_FILES, sharedLimitBytes);
    }
  } catch {
    // Workspace-local transform cache is already persisted.
  }
}

async function readSeedBytes(
  readSeed: (() => Promise<Uint8Array<ArrayBuffer> | undefined>) | undefined,
): Promise<Uint8Array<ArrayBuffer> | undefined> {
  if (readSeed === undefined) return undefined;
  const seeded = await readSeed().catch(() => undefined);
  if (seeded === undefined || seeded.byteLength > TRANSFORM_CACHE_FILE_MAX_BYTES) return undefined;
  return tryDecodeEntries(seeded) === undefined ? undefined : seeded;
}

/** Reads one OPFS file and quarantines (removes) it if corrupt, oversized, or carrying an obsolete format version. */
async function readValidatedFile(
  root: FileSystemDirectoryHandle,
  path: readonly string[],
  filename: string,
): Promise<Uint8Array<ArrayBuffer> | undefined> {
  let directory = root;
  try {
    for (const segment of path) directory = await directory.getDirectoryHandle(segment);
    const file = await (await directory.getFileHandle(filename)).getFile();
    if (file.size > TRANSFORM_CACHE_FILE_MAX_BYTES) {
      await removeQuietly(directory, filename);
      return undefined;
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (tryDecodeEntries(bytes) === undefined) {
      await removeQuietly(directory, filename);
      return undefined;
    }
    return bytes;
  } catch (error: unknown) {
    if (error instanceof DOMException && (error.name === "NotFoundError" || error.name === "TypeMismatchError")) {
      return undefined;
    }
    throw new VMError("STORAGE_ERROR", "Transform cache read failed", { reason: domReason(error) });
  }
}

async function removeQuietly(directory: FileSystemDirectoryHandle, filename: string): Promise<void> {
  try {
    await directory.removeEntry(filename);
  } catch {
    // Best-effort quarantine of corrupt or stale-format entries.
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
  maxFiles: number,
  maxTotalBytes: number,
): Promise<void> {
  const writable = await (await directory.getFileHandle(filename, { create: true })).createWritable({ keepExistingData: false });
  try {
    await writable.write(data);
    await writable.close();
  } catch (error: unknown) {
    await writable.abort(error);
    throw new VMError("STORAGE_ERROR", "Transform cache write failed", { reason: domReason(error) });
  }
  await pruneTransformCache(directory, filename, maxFiles, maxTotalBytes);
}

/** Merges two transform-cache payloads by cryptographic entry key; `preferred` overrides `base` on tie. */
function mergeCacheBytes(
  baseBytes: Uint8Array<ArrayBuffer>,
  preferredBytes: Uint8Array<ArrayBuffer>,
): Uint8Array<ArrayBuffer> | undefined {
  const base = tryDecodeEntries(baseBytes);
  const preferred = tryDecodeEntries(preferredBytes);
  if (preferred === undefined) return base === undefined ? undefined : baseBytes;
  if (base === undefined || base.length === 0) return preferredBytes;
  const merged = new Map<string, TransformCacheEntry>();
  for (const item of base) merged.set(item.key, item);
  for (const item of preferred) merged.set(item.key, item);
  if (merged.size === preferred.length && preferred.every(item => merged.has(item.key))) return preferredBytes;
  const encoded = encodeTransformCacheEnvelope([...merged.values()]);
  return encoded.byteLength <= TRANSFORM_CACHE_FILE_MAX_BYTES ? encoded : preferredBytes;
}

function tryDecodeEntries(bytes: Uint8Array<ArrayBuffer>): TransformCacheEntry[] | undefined {
  try {
    return decodeTransformCachePayload(JSON.parse(decoder.decode(bytes)));
  } catch {
    return undefined;
  }
}

function validSharedKey(key: string | undefined): string | undefined {
  return key !== undefined && SAFE_SHARED_KEY.test(key) ? key : undefined;
}

async function pruneTransformCache(
  directory: FileSystemDirectoryHandle,
  keepNewestName: string,
  maxFiles: number,
  maxTotalBytes: number,
): Promise<void> {
  const files: { readonly name: string; readonly written: number; readonly size: number }[] = [];
  for await (const [name, handle] of directory.entries()) {
    if (handle.kind === "file") {
      const file = await handle.getFile();
      files.push({ name, written: file.lastModified, size: file.size });
    }
  }
  // Always keep the file just written first; order all others most-recently-written first.
  files.sort((left, right) => {
    if (left.name === keepNewestName) return -1;
    if (right.name === keepNewestName) return 1;
    return right.written - left.written;
  });
  let keptCount = 0;
  let keptBytes = 0;
  for (const item of files) {
    const mustKeep = item.name === keepNewestName;
    const fits = keptCount < maxFiles && keptBytes + item.size <= maxTotalBytes;
    if (mustKeep || fits) {
      keptCount += 1;
      keptBytes += item.size;
    } else {
      await removeQuietly(directory, item.name);
    }
  }
}

function domReason(error: unknown): string {
  return error instanceof DOMException ? error.name : "unknown";
}
