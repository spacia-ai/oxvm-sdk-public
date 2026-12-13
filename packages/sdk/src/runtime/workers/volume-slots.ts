import { VMError } from "../errors.js";

/**
 * Crash-safe replacement of a small metadata record (a module volume index or the volume registry).
 *
 * The record alternates between two files, `<name>.0` and `<name>.1`. Each copy starts with a header
 * line `OXVS1 <sequence> <length> <sha256>\n` and then holds the payload. A commit writes and
 * flushes the copy that does not hold the newest committed record, so a failed or interrupted
 * write leaves the newest committed copy untouched. A reader takes the complete copy (length and
 * SHA-256 match) with the highest sequence; an incomplete copy is an uncommitted write and is
 * ignored. OPFS has no portable atomic file rename, which is why two copies are used.
 */

const MAGIC = "OXVS1";
const HEADER = /^OXVS1 (0|[1-9][0-9]{0,15}) (0|[1-9][0-9]{0,15}) ([0-9a-f]{64})\n/u;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export interface SlottedRecord {
  readonly sequence: number;
  readonly payload: Uint8Array<ArrayBuffer>;
}

function slotName(name: string, sequence: number): string {
  return `${name}.${String(sequence % 2)}`;
}

function isNotFound(error: unknown): boolean {
  return error instanceof DOMException && error.name === "NotFoundError";
}

/** Maps a browser storage failure to the SDK's stable storage error family. */
export function storageFailure(error: unknown, message: string): VMError {
  if (error instanceof VMError) return error;
  if (error instanceof DOMException && error.name === "QuotaExceededError") {
    return new VMError("QUOTA_EXCEEDED", "Browser storage quota exceeded for module volume", { reason: "quota-exceeded" });
  }
  const reason = error instanceof DOMException ? error.name : error instanceof Error ? error.name : "storage-error";
  return new VMError("STORAGE_ERROR", message, { reason });
}

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  let out = "";
  for (const byte of digest) out += byte.toString(16).padStart(2, "0");
  return out;
}

async function readFileBytes(directory: FileSystemDirectoryHandle, name: string): Promise<Uint8Array<ArrayBuffer> | undefined> {
  try {
    const handle = await directory.getFileHandle(name);
    return new Uint8Array(await (await handle.getFile()).arrayBuffer());
  } catch (error: unknown) {
    if (isNotFound(error)) return undefined;
    throw storageFailure(error, `Failed to read module volume metadata ${name}`);
  }
}

async function decodeCopy(bytes: Uint8Array<ArrayBuffer>): Promise<SlottedRecord | undefined> {
  const newline = bytes.indexOf(0x0a);
  if (newline < 0 || newline > 128) return undefined;
  let headerText: string;
  try {
    headerText = decoder.decode(bytes.subarray(0, newline + 1));
  } catch {
    return undefined;
  }
  const match = HEADER.exec(headerText);
  if (match === null) return undefined;
  const sequence = Number(match[1]), length = Number(match[2]);
  const payload = bytes.slice(newline + 1);
  if (!Number.isSafeInteger(sequence) || payload.byteLength !== length) return undefined;
  return await sha256Hex(payload) === match[3] ? { sequence, payload } : undefined;
}

/**
 * Reads the newest complete copy of `name`. A missing record returns `legacy` bytes (sequence 0)
 * when an older single-file layout exists; copies that all fail validation are a typed
 * `STORAGE_ERROR`, never an empty record.
 */
export async function readSlottedRecord(
  directory: FileSystemDirectoryHandle,
  name: string,
  legacyName?: string,
): Promise<SlottedRecord | undefined> {
  let newest: SlottedRecord | undefined;
  let present = false;
  for (const slot of [0, 1]) {
    const bytes = await readFileBytes(directory, slotName(name, slot));
    if (bytes === undefined) continue;
    present = true;
    const copy = await decodeCopy(bytes);
    if (copy !== undefined && (newest === undefined || copy.sequence > newest.sequence)) newest = copy;
  }
  if (newest !== undefined) return newest;
  if (present) {
    throw new VMError("STORAGE_ERROR", `Every copy of module volume metadata ${name} is incomplete`, { reason: "corrupt-volume-metadata" });
  }
  if (legacyName === undefined) return undefined;
  const legacy = await readFileBytes(directory, legacyName);
  return legacy === undefined ? undefined : { sequence: 0, payload: legacy };
}

/**
 * Durably publishes `payload` as sequence `committed + 1` of `name` in the copy that does not hold
 * `committed`, and returns the new sequence. The committed copy is never opened for writing.
 */
export async function writeSlottedRecord(
  directory: FileSystemDirectoryHandle,
  name: string,
  committed: number,
  payload: Uint8Array<ArrayBuffer>,
): Promise<number> {
  const sequence = committed + 1;
  if (!Number.isSafeInteger(sequence)) throw new VMError("STORAGE_ERROR", "Module volume metadata sequence exhausted");
  const header = encoder.encode(`${MAGIC} ${String(sequence)} ${String(payload.byteLength)} ${await sha256Hex(payload)}\n`);
  const bytes = new Uint8Array(header.byteLength + payload.byteLength);
  bytes.set(header, 0);
  bytes.set(payload, header.byteLength);
  try {
    const handle = await directory.getFileHandle(slotName(name, sequence), { create: true });
    const sync = await handle.createSyncAccessHandle();
    try {
      sync.truncate(0);
      const written = sync.write(bytes, { at: 0 });
      if (written !== bytes.byteLength) {
        throw new VMError("STORAGE_ERROR", `Short write of module volume metadata ${name}`, { reason: "short-write" });
      }
      sync.flush();
    } finally {
      sync.close();
    }
  } catch (error: unknown) {
    throw storageFailure(error, `Failed to save module volume metadata ${name}`);
  }
  return sequence;
}

/** Removes an older single-file layout once a slotted copy supersedes it; best effort. */
export async function removeLegacyRecord(directory: FileSystemDirectoryHandle, legacyName: string): Promise<void> {
  try {
    await directory.removeEntry(legacyName);
  } catch {
    // A leftover legacy file is ignored by readers once a slotted copy exists.
  }
}
