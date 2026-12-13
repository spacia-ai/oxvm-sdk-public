import { VMError } from "../errors.js";
import type { VolumeIndexEntry } from "./volume-backend.js";
import type { VolumeMutationOp } from "./volume-store.js";

/**
 * Shared binary wire codecs (`OXVM` v1 mount request, `OXVB` v1 dirty batch) and volume-path
 * identity helpers for decoupled module OPFS volumes (`SL-007`, Engine API 159).
 */

export const VOLUME_HOST_PATH_PREFIX = "/__oxvm_volume__/";
export const MAX_MODULE_VOLUMES = 16;
/** OPFS volume directory names are at most 128 characters, four of which are the `vol-` prefix. */
const MAX_VOLUME_NAME_BODY = 124;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export interface DecodedVolumeBatch {
  readonly volumeId: number;
  readonly revision: bigint;
  readonly hasMore: boolean;
  readonly ops: readonly VolumeMutationOp[];
}

export interface DecodedVolumeBatchHeader {
  readonly volumeId: number;
  readonly revision: bigint;
  readonly hasMore: boolean;
  readonly opCount: number;
}

/**
 * Deterministic, OPFS-safe and collision-free volume directory name for a canonical
 * `/workspace/...` mount path. The encoding is reversible: letters, digits and `-` stay as they
 * are, `/` becomes `.`, and every other UTF-8 byte (including `.` and `_`) becomes `_XX` in
 * upper-case hex, so two distinct mount paths never share a volume (and its backing files).
 */
export function volumeNameForMountPath(mountPath: string): string {
  if (!mountPath.startsWith("/workspace/") || mountPath.endsWith("/") || mountPath.includes("\0")) {
    throw new VMError("INVALID_ARGUMENT", `Invalid module volume mount path: ${mountPath}`);
  }
  const rel = mountPath.slice("/workspace/".length);
  const segments = rel.split("/");
  if (segments.some(seg => seg.length === 0 || seg === "." || seg === "..")) {
    throw new VMError("INVALID_ARGUMENT", `Invalid module volume mount path: ${mountPath}`);
  }
  let safe = "";
  for (const byte of encoder.encode(rel)) {
    const char = String.fromCharCode(byte);
    safe += /^[A-Za-z0-9-]$/u.test(char)
      ? char
      : char === "/" ? "." : `_${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  if (safe.length > MAX_VOLUME_NAME_BODY) {
    throw new VMError("INVALID_ARGUMENT", `Module volume mount path exceeds name bound: ${mountPath}`);
  }
  return `vol-${safe}`;
}

/** Parses `/__oxvm_volume__/<volumeId>/<relPath>` into `{ volumeId, relPath }`. */
export function parseVolumeHostPath(hostPath: string): { readonly volumeId: number; readonly relPath: string } | undefined {
  if (!hostPath.startsWith(VOLUME_HOST_PATH_PREFIX)) return undefined;
  const rest = hostPath.slice(VOLUME_HOST_PATH_PREFIX.length);
  const slash = rest.indexOf("/");
  if (slash <= 0 || slash === rest.length - 1) {
    throw new VMError("PROTOCOL_ERROR", `Malformed volume host path: ${hostPath}`);
  }
  const idText = rest.slice(0, slash);
  if (!/^[1-9][0-9]*$/u.test(idText)) {
    throw new VMError("PROTOCOL_ERROR", `Malformed volume id in host path: ${hostPath}`);
  }
  const volumeId = Number(idText);
  if (!Number.isSafeInteger(volumeId) || volumeId < 1 || volumeId > MAX_MODULE_VOLUMES) {
    throw new VMError("PROTOCOL_ERROR", `Out-of-range volume id in host path: ${hostPath}`);
  }
  return { volumeId, relPath: rest.slice(slash + 1) };
}

function hexToSha256Bytes(hex: string): Uint8Array {
  if (!/^[0-9a-f]{64}$/u.test(hex)) {
    throw new VMError("PROTOCOL_ERROR", "Invalid module volume image SHA-256 digest");
  }
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function sha256BytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, "0");
  }
  return out;
}

/** Encodes `OXVM` v1 mount metadata for `oxidevm_userspace_volume_mount`. */
export function encodeVolumeMount(
  volumeId: number,
  mountPath: string,
  entries: readonly VolumeIndexEntry[],
): Uint8Array<ArrayBuffer> {
  if (!Number.isSafeInteger(volumeId) || volumeId < 1 || volumeId > MAX_MODULE_VOLUMES) {
    throw new VMError("INVALID_ARGUMENT", "Invalid module volume id");
  }
  const mountBytes = encoder.encode(mountPath);
  const encodedEntries = entries.map(entry => {
    const kind = entry.kind === "directory" ? 0 : entry.kind === "file" ? 1 : entry.kind === "symlink" ? 2 : 4;
    const pathBytes = encoder.encode(entry.path);
    const targetBytes = entry.kind === "symlink"
      ? encoder.encode(entry.target ?? "")
      : entry.kind === "image-ref"
        ? encoder.encode(entry.imagePath ?? "")
        : new Uint8Array(0);
    const shaBytes = entry.kind === "image-ref" ? hexToSha256Bytes(entry.imageSha256 ?? "") : undefined;
    return {
      kind,
      mode: entry.mode,
      uid: entry.uid,
      gid: entry.gid,
      size: BigInt(entry.size),
      atimeNs: BigInt(entry.atimeNs),
      mtimeNs: BigInt(entry.mtimeNs),
      ctimeNs: BigInt(entry.ctimeNs),
      pathBytes,
      targetBytes,
      shaBytes,
    };
  });
  let total = 20 + mountBytes.byteLength;
  for (const entry of encodedEntries) {
    total += 56 + entry.pathBytes.byteLength + entry.targetBytes.byteLength + (entry.shaBytes?.byteLength ?? 0);
  }
  const out = new Uint8Array(new ArrayBuffer(total));
  const view = new DataView(out.buffer);
  out.set(encoder.encode("OXVM"), 0);
  view.setUint32(4, 1, true);
  view.setUint32(8, volumeId, true);
  view.setUint32(12, encodedEntries.length, true);
  view.setUint32(16, mountBytes.byteLength, true);
  out.set(mountBytes, 20);
  let offset = 20 + mountBytes.byteLength;
  for (const entry of encodedEntries) {
    out[offset] = entry.kind;
    view.setUint32(offset + 4, entry.mode, true);
    view.setUint32(offset + 8, entry.uid, true);
    view.setUint32(offset + 12, entry.gid, true);
    view.setBigUint64(offset + 16, entry.size, true);
    view.setBigInt64(offset + 24, entry.atimeNs, true);
    view.setBigInt64(offset + 32, entry.mtimeNs, true);
    view.setBigInt64(offset + 40, entry.ctimeNs, true);
    view.setUint32(offset + 48, entry.pathBytes.byteLength, true);
    view.setUint32(offset + 52, entry.targetBytes.byteLength, true);
    offset += 56;
    out.set(entry.pathBytes, offset);
    offset += entry.pathBytes.byteLength;
    out.set(entry.targetBytes, offset);
    offset += entry.targetBytes.byteLength;
    if (entry.shaBytes !== undefined) {
      out.set(entry.shaBytes, offset);
      offset += entry.shaBytes.byteLength;
    }
  }
  return out;
}

/** Reads only the 32-byte `OXVB` v1 header (used in `userspace.worker` before zero-copy transfer). */
export function decodeVolumeBatchHeader(bytes: Uint8Array): DecodedVolumeBatchHeader {
  if (bytes.byteLength < 32 || decoder.decode(bytes.subarray(0, 4)) !== "OXVB") {
    throw new VMError("PROTOCOL_ERROR", "Malformed module volume dirty batch header");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint32(4, true);
  const volumeId = view.getUint32(8, true);
  const flags = view.getUint32(12, true);
  const opCount = view.getUint32(16, true);
  const reserved = view.getUint32(20, true);
  const revision = view.getBigUint64(24, true);
  if (version !== 1 || volumeId < 1 || volumeId > MAX_MODULE_VOLUMES || flags > 1 || reserved !== 0) {
    throw new VMError("PROTOCOL_ERROR", "Unsupported or malformed module volume dirty batch");
  }
  return { volumeId, revision, hasMore: (flags & 1) !== 0, opCount };
}

/** Fully decodes an `OXVB` v1 dirty batch into `VolumeMutationOp[]` (used in `storage.worker`). */
export function decodeVolumeDirtyBatch(bytes: Uint8Array): DecodedVolumeBatch {
  const header = decodeVolumeBatchHeader(bytes);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 32;
  const need = (len: number): void => {
    if (offset + len > bytes.byteLength) {
      throw new VMError("PROTOCOL_ERROR", "Truncated module volume dirty batch");
    }
  };
  const readUtf8 = (len: number): string => {
    need(len);
    const text = decoder.decode(bytes.subarray(offset, offset + len));
    offset += len;
    return text;
  };
  const ops: VolumeMutationOp[] = [];
  for (let i = 0; i < header.opCount; i += 1) {
    need(4);
    const tag = view.getUint8(offset);
    if (bytes[offset + 1] !== 0 || bytes[offset + 2] !== 0 || bytes[offset + 3] !== 0) {
      throw new VMError("PROTOCOL_ERROR", "Non-zero reserved bytes in volume op");
    }
    offset += 4;
    switch (tag) {
      case 1:
      case 2: {
        need(24);
        const mode = view.getUint32(offset, true);
        const uid = view.getUint32(offset + 4, true);
        const gid = view.getUint32(offset + 8, true);
        const nowNs = view.getBigInt64(offset + 12, true);
        const pathLen = view.getUint32(offset + 20, true);
        offset += 24;
        const path = readUtf8(pathLen);
        ops.push(tag === 1
          ? { kind: "mkdir", path, mode, uid, gid, nowNs }
          : { kind: "create-file", path, mode, uid, gid, nowNs });
        break;
      }
      case 3: {
        need(16);
        const writeOffset = Number(view.getBigUint64(offset, true));
        const pathLen = view.getUint32(offset + 8, true);
        const dataLen = view.getUint32(offset + 12, true);
        offset += 16;
        const path = readUtf8(pathLen);
        need(dataLen);
        const data = bytes.subarray(offset, offset + dataLen);
        offset += dataLen;
        ops.push({ kind: "write", path, offset: writeOffset, bytes: data });
        break;
      }
      case 4: {
        need(20);
        const length = Number(view.getBigUint64(offset, true));
        const nowNs = view.getBigInt64(offset + 8, true);
        const pathLen = view.getUint32(offset + 16, true);
        offset += 20;
        const path = readUtf8(pathLen);
        ops.push({ kind: "truncate", path, length, nowNs });
        break;
      }
      case 5: {
        need(16);
        const nowNs = view.getBigInt64(offset, true);
        const fromLen = view.getUint32(offset + 8, true);
        const toLen = view.getUint32(offset + 12, true);
        offset += 16;
        const from = readUtf8(fromLen);
        const to = readUtf8(toLen);
        ops.push({ kind: "rename", from, to, nowNs });
        break;
      }
      case 6: {
        need(4);
        const pathLen = view.getUint32(offset, true);
        offset += 4;
        ops.push({ kind: "unlink", path: readUtf8(pathLen) });
        break;
      }
      case 7: {
        need(16);
        const mode = view.getUint32(offset, true);
        const nowNs = view.getBigInt64(offset + 4, true);
        const pathLen = view.getUint32(offset + 12, true);
        offset += 16;
        ops.push({ kind: "chmod", path: readUtf8(pathLen), mode, nowNs });
        break;
      }
      case 8: {
        need(28);
        const atimeNs = view.getBigInt64(offset, true);
        const mtimeNs = view.getBigInt64(offset + 8, true);
        const ctimeNs = view.getBigInt64(offset + 16, true);
        const pathLen = view.getUint32(offset + 24, true);
        offset += 28;
        ops.push({ kind: "utimes", path: readUtf8(pathLen), atimeNs, mtimeNs, ctimeNs });
        break;
      }
      case 9: {
        need(28);
        const mode = view.getUint32(offset, true);
        const uid = view.getUint32(offset + 4, true);
        const gid = view.getUint32(offset + 8, true);
        const nowNs = view.getBigInt64(offset + 12, true);
        const pathLen = view.getUint32(offset + 20, true);
        const targetLen = view.getUint32(offset + 24, true);
        offset += 28;
        const path = readUtf8(pathLen);
        const target = readUtf8(targetLen);
        ops.push({ kind: "symlink", path, target, mode, uid, gid, nowNs });
        break;
      }
      case 10: {
        need(84);
        const mode = view.getUint32(offset, true);
        const uid = view.getUint32(offset + 4, true);
        const gid = view.getUint32(offset + 8, true);
        const size = Number(view.getBigUint64(offset + 12, true));
        const atimeNs = view.getBigInt64(offset + 20, true);
        const mtimeNs = view.getBigInt64(offset + 28, true);
        const ctimeNs = view.getBigInt64(offset + 36, true);
        const pathLen = view.getUint32(offset + 44, true);
        const imagePathLen = view.getUint32(offset + 48, true);
        const imageSha256 = sha256BytesToHex(bytes.subarray(offset + 52, offset + 84));
        offset += 84;
        const path = readUtf8(pathLen);
        const imagePath = readUtf8(imagePathLen);
        ops.push({ kind: "seed-image-ref", path, mode, uid, gid, size, atimeNs, mtimeNs, ctimeNs, imagePath, imageSha256 });
        break;
      }
      default:
        throw new VMError("PROTOCOL_ERROR", `Unknown module volume op tag: ${String(tag)}`);
    }
  }
  if (offset !== bytes.byteLength) {
    throw new VMError("PROTOCOL_ERROR", "Trailing bytes in module volume dirty batch");
  }
  return { volumeId: header.volumeId, revision: header.revision, hasMore: header.hasMore, ops };
}
