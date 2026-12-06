import { VMError } from "../errors.js";

/**
 * Where a workspace keeps the lowered ES modules of its fast-path programs (transform-store.ts): one file per engine
 * release, SDK version and program, under the storage scope's `transform-cache/<workspace>/`. A file is only a speed-up:
 * a missing, unreadable or oversized one reads as none, and clearing the scope's local data removes them all.
 */
export const TRANSFORM_CACHE_FILE_MAX_BYTES = 64 * 1024 * 1024;
/** The files a workspace keeps; writing one more removes the least recently written. */
export const TRANSFORM_CACHE_FILES_PER_WORKSPACE = 16;
const DIRECTORY = "transform-cache";

export async function readTransformCache(root: FileSystemDirectoryHandle, workspaceId: string, namespace: string): Promise<Uint8Array<ArrayBuffer> | undefined> {
  try {
    const directory = await (await root.getDirectoryHandle(DIRECTORY)).getDirectoryHandle(workspaceId);
    const file = await (await directory.getFileHandle(`${namespace}.json`)).getFile();
    if (file.size > TRANSFORM_CACHE_FILE_MAX_BYTES) return undefined;
    return new Uint8Array(await file.arrayBuffer());
  } catch (error: unknown) {
    if (error instanceof DOMException && (error.name === "NotFoundError" || error.name === "TypeMismatchError")) return undefined;
    throw new VMError("STORAGE_ERROR", "Transform cache read failed", { reason: domReason(error) });
  }
}

/** Replaces the file whole (a writable stream publishes on close), then keeps the workspace's newest files only. */
export async function writeTransformCache(root: FileSystemDirectoryHandle, workspaceId: string, namespace: string, data: Uint8Array<ArrayBuffer>): Promise<void> {
  if (data.byteLength > TRANSFORM_CACHE_FILE_MAX_BYTES) throw new VMError("INVALID_ARGUMENT", "Transform cache file exceeds its bound");
  const directory = await (await root.getDirectoryHandle(DIRECTORY, { create: true })).getDirectoryHandle(workspaceId, { create: true });
  const writable = await (await directory.getFileHandle(`${namespace}.json`, { create: true })).createWritable({ keepExistingData: false });
  try { await writable.write(data); await writable.close(); }
  catch (error: unknown) { await writable.abort(error); throw new VMError("STORAGE_ERROR", "Transform cache write failed", { reason: domReason(error) }); }
  await pruneTransformCache(directory);
}

async function pruneTransformCache(directory: FileSystemDirectoryHandle): Promise<void> {
  const files: { readonly name: string; readonly written: number }[] = [];
  for await (const [name, handle] of directory.entries()) {
    if (handle instanceof FileSystemFileHandle) files.push({ name, written: (await handle.getFile()).lastModified });
  }
  files.sort((left, right) => right.written - left.written);
  for (const stale of files.slice(TRANSFORM_CACHE_FILES_PER_WORKSPACE)) await directory.removeEntry(stale.name);
}

function domReason(error: unknown): string {
  return error instanceof DOMException ? error.name : "unknown";
}
