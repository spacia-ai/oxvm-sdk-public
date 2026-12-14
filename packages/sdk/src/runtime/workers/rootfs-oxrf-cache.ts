import { decodeSHA256, isUserspaceCpuProfile, type UserspaceCpuProfile } from "../../values.js";
import { exactKeys, integer, record, string } from "../decode.js";
import { assertImageNativeUtilities, decodeNativeUtilitySuite, type NativeUtilitySuite } from "../native-utilities.js";
import type { PreparedUserspaceRootfs } from "../protocol/storage.js";
import { MAX_ROOTFS_METADATA_BYTES, type TrustedRootfsKey, type UserspaceRootfsManifest } from "../userspace-rootfs.js";
import { read, sha256, write, type Backend } from "./rootfs-store-backend.js";

const CACHE_SCOPE = "oxrf-cache-v1" as const;
const RECEIPT_VERSION = 1;
const PACK_INDEX_MAGIC = 0x504b_5831; // "PKX1"
const MAX_RECEIPT_BYTES = 1024 * 1024;
const MAX_PACK_INDEX_BYTES = 16 * 1024 * 1024;
const MAX_HARDLINK_DEPTH = 64;
const SHA256_RE = /^[0-9a-f]{64}$/u;
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const HEX_BYTES = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, "0"));
const HEX_NIBBLE = (() => {
  const table = new Int8Array(128).fill(-1);
  for (let i = 0; i <= 9; i += 1) table[48 + i] = i;
  for (let i = 0; i < 6; i += 1) { table[65 + i] = 10 + i; table[97 + i] = 10 + i; }
  return table;
})();

export interface CachedEvidenceRef {
  readonly sha256: string;
  readonly bytes: number;
}

export interface CachedAotRef {
  readonly url: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface VerifiedOxrfReceipt {
  readonly version: typeof RECEIPT_VERSION;
  readonly oxrfVersion: number;
  readonly manifestUrl: string;
  readonly manifestSHA256: string;
  readonly manifestBytes: number;
  readonly keyId: string;
  readonly publicKeySha256: string;
  readonly oxrfSha256: string;
  readonly oxrfBytes: number;
  readonly packsSha256?: string;
  readonly packsBytes?: number;
  readonly schemaVersion: number;
  readonly id: string;
  readonly versionId: string;
  readonly cpuProfile: UserspaceCpuProfile;
  readonly rootTreeSha256: string;
  readonly workspaceBaseSha256?: string;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly runtimes: UserspaceRootfsManifest["runtimes"];
  readonly nativeUtilities?: NativeUtilitySuite;
  readonly snapshots?: PreparedUserspaceRootfs["snapshots"];
  readonly resources?: UserspaceRootfsManifest["resources"];
  readonly aot?: CachedAotRef;
  readonly evidence: readonly [CachedEvidenceRef, CachedEvidenceRef, CachedEvidenceRef, CachedEvidenceRef];
}

export interface VerifiedOxrfCacheHit {
  readonly receipt: VerifiedOxrfReceipt;
  readonly metadata: Uint8Array<ArrayBuffer>;
  readonly prepared: PreparedUserspaceRootfs;
}

export interface OxrfCacheWriteInput {
  readonly manifestUrl: URL;
  readonly manifestSHA256: string;
  readonly manifestBytes: number;
  readonly trusted: TrustedRootfsKey;
  readonly manifest: UserspaceRootfsManifest;
  readonly metadata: Uint8Array<ArrayBuffer>;
}

/** Writes the pre-encoded OXRF binary and its cryptographically bound receipt to storage. */
export async function writeVerifiedOxrfCache(backend: Backend, input: OxrfCacheWriteInput): Promise<void> {
  const oxrfVersion = readOxrfVersion(input.metadata);
  if (oxrfVersion === undefined) return;
  const packIndex = input.manifest.packs === undefined ? undefined : encodePackIndex(input.manifest.packs.index);
  const [oxrfSha256, publicKeySha256, packsSha256] = await Promise.all([
    sha256(input.metadata),
    sha256(input.trusted.publicKey),
    packIndex === undefined ? Promise.resolve(undefined) : sha256(packIndex),
  ]);
  const provenance = input.manifest.provenance;
  const receipt: VerifiedOxrfReceipt = {
    version: RECEIPT_VERSION,
    oxrfVersion,
    manifestUrl: input.manifestUrl.href,
    manifestSHA256: input.manifestSHA256,
    manifestBytes: input.manifestBytes,
    keyId: input.trusted.keyId,
    publicKeySha256,
    oxrfSha256,
    oxrfBytes: input.metadata.byteLength,
    ...(packIndex === undefined || packsSha256 === undefined ? {} : { packsSha256, packsBytes: packIndex.byteLength }),
    schemaVersion: input.manifest.schemaVersion,
    id: input.manifest.id,
    versionId: input.manifest.version,
    cpuProfile: input.manifest.cpuProfile,
    rootTreeSha256: input.manifest.rootTreeSha256,
    ...(input.manifest.workspaceBaseSha256 === undefined ? {} : { workspaceBaseSha256: input.manifest.workspaceBaseSha256 }),
    fileCount: input.manifest.fileCount,
    totalBytes: input.manifest.totalBytes,
    runtimes: input.manifest.runtimes,
    ...(input.manifest.nativeUtilities === undefined ? {} : { nativeUtilities: input.manifest.nativeUtilities }),
    ...(input.manifest.snapshots === undefined ? {} : {
      snapshots: input.manifest.snapshots.map(listing => ({
        ...listing,
        manifest: { ...listing.manifest, url: listing.manifest.url.href },
      })),
    }),
    ...(input.manifest.resources === undefined ? {} : { resources: input.manifest.resources }),
    ...(input.manifest.aot === undefined ? {} : {
      aot: { url: input.manifest.aot.url.href, sha256: input.manifest.aot.sha256, bytes: input.manifest.aot.bytes },
    }),
    evidence: [
      { sha256: provenance.sbom.sha256, bytes: provenance.sbom.bytes },
      { sha256: provenance.notices.sha256, bytes: provenance.notices.bytes },
      { sha256: provenance.correspondingSources.sha256, bytes: provenance.correspondingSources.bytes },
      { sha256: provenance.reproducibility.sha256, bytes: provenance.reproducibility.bytes },
    ],
  };
  const encodedReceipt = UTF8_ENCODER.encode(JSON.stringify(receipt));
  // Optional warm-boot cache must never borrow or release the guest disk reserve.
  const noBorrow = (): boolean => false;
  await write(backend, CACHE_SCOPE, `${input.manifestSHA256}.oxrf`, input.metadata, noBorrow);
  if (packIndex !== undefined) {
    await write(backend, CACHE_SCOPE, `${input.manifestSHA256}.packs`, packIndex, noBorrow);
  }
  await write(backend, CACHE_SCOPE, `${input.manifestSHA256}.json`, encodedReceipt, noBorrow);
}

/**
 * Reads and synchronously verifies a cached OXRF binary against `(manifestUrl, manifestSHA256,
 * trusted.keyId, sha256(trusted.publicKey), oxrfSha256, oxrfVersion)`. Any mismatch, corruption,
 * or unsupported native utility returns `undefined` so the caller falls back to full verification.
 */
export async function readVerifiedOxrfCache(
  backend: Backend,
  manifestUrl: URL,
  manifestSHA256: string,
  trusted: TrustedRootfsKey,
  expectedManifestBytes?: number,
): Promise<VerifiedOxrfCacheHit | undefined> {
  if (!SHA256_RE.test(manifestSHA256) || trusted.publicKey.byteLength !== 32) return undefined;
  const [receiptBytes, oxrfBytes, expectedPubKeySha256] = await Promise.all([
    read(backend, CACHE_SCOPE, `${manifestSHA256}.json`, MAX_RECEIPT_BYTES),
    read(backend, CACHE_SCOPE, `${manifestSHA256}.oxrf`, MAX_ROOTFS_METADATA_BYTES),
    sha256(trusted.publicKey),
  ]);
  if (receiptBytes === undefined || oxrfBytes === undefined) return undefined;
  let receipt: VerifiedOxrfReceipt;
  try {
    receipt = decodeReceipt(JSON.parse(UTF8_DECODER.decode(receiptBytes)) as unknown);
  } catch {
    return undefined;
  }
  if (
    receipt.manifestUrl !== manifestUrl.href
    || receipt.manifestSHA256 !== manifestSHA256
    || (expectedManifestBytes !== undefined && receipt.manifestBytes !== expectedManifestBytes)
    || receipt.keyId !== trusted.keyId
    || receipt.publicKeySha256 !== expectedPubKeySha256
    || receipt.oxrfBytes !== oxrfBytes.byteLength
    || readOxrfVersion(oxrfBytes) !== receipt.oxrfVersion
  ) {
    return undefined;
  }
  if (await sha256(oxrfBytes) !== receipt.oxrfSha256) return undefined;
  try {
    assertImageNativeUtilities(receipt.nativeUtilities);
  } catch {
    return undefined;
  }
  return {
    receipt,
    metadata: oxrfBytes,
    prepared: buildPreparedFromReceipt(receipt, oxrfBytes),
  };
}

/** Reads a single-extent blob directly from a cached OPFS pack chunk using the verified pack index. */
export async function readVerifiedPackedBlob(
  backend: Backend,
  packIndexBytes: Uint8Array<ArrayBuffer>,
  blobSha256: string,
  expectedBytes: number,
): Promise<Uint8Array<ArrayBuffer> | undefined> {
  if (backend.kind !== "opfs") return undefined;
  const located = lookupPackIndex(packIndexBytes, blobSha256);
  if (located === undefined || located.bytes !== expectedBytes) return undefined;
  try {
    const packsDir = await (await backend.root.getDirectoryHandle("userspace-rootfs", { create: false })).getDirectoryHandle("packs", { create: false });
    const file = await (await packsDir.getFileHandle(located.chunkSha256)).getFile();
    if (file.size !== located.chunkBytes || located.offset + located.bytes > file.size) return undefined;
    const slice = new Uint8Array(await file.slice(located.offset, located.offset + located.bytes).arrayBuffer());
    return await sha256(slice) === blobSha256 ? slice : undefined;
  } catch {
    return undefined;
  }
}

/** Loads and verifies the cached binary pack index bound to `receipt`. */
export async function loadVerifiedPackIndex(
  backend: Backend,
  receipt: VerifiedOxrfReceipt,
): Promise<Uint8Array<ArrayBuffer> | undefined> {
  if (receipt.packsSha256 === undefined || receipt.packsBytes === undefined) return undefined;
  const bytes = await read(backend, CACHE_SCOPE, `${receipt.manifestSHA256}.packs`, MAX_PACK_INDEX_BYTES);
  if (bytes === undefined || bytes.byteLength !== receipt.packsBytes) return undefined;
  if (bytes.byteLength < 12 || new DataView(bytes.buffer, bytes.byteOffset, 12).getUint32(0, true) !== PACK_INDEX_MAGIC) return undefined;
  return await sha256(bytes) === receipt.packsSha256 ? bytes : undefined;
}

function encodePackIndex(index: NonNullable<UserspaceRootfsManifest["packs"]>["index"]): Uint8Array<ArrayBuffer> {
  const chunkIndex = new Map<string, number>();
  for (let i = 0; i < index.chunks.length; i += 1) {
    const chunk = index.chunks[i];
    if (chunk !== undefined) chunkIndex.set(chunk.sha256, i);
  }
  const singleExtent: { readonly sha256: string; readonly chunk: number; readonly offset: number; readonly bytes: number }[] = [];
  for (const blob of index.blobs) {
    if (blob.extents.length !== 1) continue;
    const ext = blob.extents[0];
    if (ext === undefined || ext.fileOffset !== 0) continue;
    const chunk = chunkIndex.get(ext.chunk);
    if (chunk === undefined) continue;
    singleExtent.push({ sha256: blob.sha256, chunk, offset: ext.offset, bytes: ext.bytes });
  }
  singleExtent.sort((a, b) => (a.sha256 < b.sha256 ? -1 : a.sha256 > b.sha256 ? 1 : 0));
  const totalBytes = 12 + index.chunks.length * 40 + singleExtent.length * 44;
  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer);
  view.setUint32(0, PACK_INDEX_MAGIC, true);
  view.setUint32(4, index.chunks.length, true);
  view.setUint32(8, singleExtent.length, true);
  let pos = 12;
  for (const chunk of index.chunks) {
    writeHex32(out, pos, chunk.sha256);
    view.setBigUint64(pos + 32, BigInt(chunk.bytes), true);
    pos += 40;
  }
  for (const entry of singleExtent) {
    writeHex32(out, pos, entry.sha256);
    view.setUint32(pos + 32, entry.chunk, true);
    view.setUint32(pos + 36, entry.offset, true);
    view.setUint32(pos + 40, entry.bytes, true);
    pos += 44;
  }
  return out;
}

function lookupPackIndex(
  index: Uint8Array,
  blobSha256: string,
): { readonly chunkSha256: string; readonly chunkBytes: number; readonly offset: number; readonly bytes: number } | undefined {
  if (index.byteLength < 12) return undefined;
  const view = new DataView(index.buffer, index.byteOffset, index.byteLength);
  if (view.getUint32(0, true) !== PACK_INDEX_MAGIC) return undefined;
  const chunkCount = view.getUint32(4, true);
  const blobCount = view.getUint32(8, true);
  const blobsStart = 12 + chunkCount * 40;
  if (blobsStart + blobCount * 44 !== index.byteLength) return undefined;
  const target = new Uint8Array(32);
  writeHex32(target, 0, blobSha256);
  let lo = 0;
  let hi = blobCount - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const base = blobsStart + mid * 44;
    let cmp = 0;
    for (let i = 0; i < 32; i += 1) {
      const diff = (index[base + i] ?? 0) - (target[i] ?? 0);
      if (diff !== 0) { cmp = diff; break; }
    }
    if (cmp === 0) {
      const chunkIdx = view.getUint32(base + 32, true);
      if (chunkIdx >= chunkCount) return undefined;
      const chunkBase = 12 + chunkIdx * 40;
      let chunkSha256 = "";
      for (let i = 0; i < 32; i += 1) chunkSha256 += HEX_BYTES[index[chunkBase + i] ?? 0] ?? "00";
      return {
        chunkSha256,
        chunkBytes: Number(view.getBigUint64(chunkBase + 32, true)),
        offset: view.getUint32(base + 36, true),
        bytes: view.getUint32(base + 40, true),
      };
    }
    if (cmp < 0) lo = mid + 1;
    else hi = mid - 1;
  }
  return undefined;
}

function writeHex32(target: Uint8Array, offset: number, hex: string): void {
  for (let i = 0; i < 32; i += 1) {
    const hi = HEX_NIBBLE[hex.charCodeAt(i * 2)] ?? 0;
    const lo = HEX_NIBBLE[hex.charCodeAt(i * 2 + 1)] ?? 0;
    target[offset + i] = (hi << 4) | lo;
  }
}

/** Resolves a regular file's `(sha256, bytes)` directly from a verified OXRF binary without JSON parsing. */
export function findOxrfFileIdentity(
  oxrf: Uint8Array,
  requestedPath: string,
): { readonly sha256: string; readonly bytes: number } | undefined {
  const version = readOxrfVersion(oxrf);
  if (version === undefined) return undefined;
  const headerBytes = headerSizeForVersion(version);
  if (headerBytes === undefined) return undefined;
  const view = new DataView(oxrf.buffer, oxrf.byteOffset, oxrf.byteLength);
  const count = view.getUint32(8, true);
  let target = requestedPath.startsWith("/") ? requestedPath : `/${requestedPath}`;
  for (let depth = 0; depth < MAX_HARDLINK_DEPTH; depth += 1) {
    const targetBytes = UTF8_ENCODER.encode(target);
    const found = scanOxrfEntry(oxrf, view, count, headerBytes, version, targetBytes);
    if (found === undefined) return undefined;
    if (found.tag === 3 && found.payload.byteLength === 40) {
      const payloadView = new DataView(found.payload.buffer, found.payload.byteOffset, 40);
      const bytes = Number(payloadView.getBigUint64(0, true));
      let digest = "";
      for (let i = 8; i < 40; i += 1) digest += HEX_BYTES[found.payload[i] ?? 0] ?? "00";
      return { sha256: digest, bytes };
    }
    if (found.tag === 4) {
      target = UTF8_DECODER.decode(found.payload);
      continue;
    }
    return undefined;
  }
  return undefined;
}

function readOxrfVersion(bytes: Uint8Array): number | undefined {
  if (bytes.byteLength < 12) return undefined;
  if (bytes[0] !== 0x4f || bytes[1] !== 0x58 || bytes[2] !== 0x52 || bytes[3] !== 0x46) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint16(6, true) !== 0) return undefined;
  const version = view.getUint16(4, true);
  return version >= 4 && version <= 10 ? version : undefined;
}

function headerSizeForVersion(version: number): number | undefined {
  if (version === 8) return 36;
  if (version >= 9) return 24;
  if (version === 6 || version === 7) return 20;
  if (version === 4 || version === 5) return 12;
  return undefined;
}

function scanOxrfEntry(
  oxrf: Uint8Array,
  view: DataView,
  count: number,
  headerBytes: number,
  version: number,
  targetBytes: Uint8Array,
): { readonly tag: number; readonly payload: Uint8Array } | undefined {
  const rich = version >= 9;
  const targetLen = targetBytes.byteLength;
  let offset = 12;
  for (let i = 0; i < count; i += 1) {
    if (offset + headerBytes > oxrf.byteLength) return undefined;
    const tag = view.getUint8(offset);
    const pathLen = view.getUint32(offset + 4, true);
    const payloadLen = view.getUint32(offset + 8, true);
    const metaLen = rich ? view.getUint32(offset + 20, true) : 0;
    const pathStart = offset + headerBytes;
    const payloadStart = pathStart + pathLen;
    const end = payloadStart + payloadLen + metaLen;
    if (end > oxrf.byteLength) return undefined;
    if (pathLen === targetLen && matchesSlice(oxrf, pathStart, targetBytes)) {
      return { tag, payload: oxrf.subarray(payloadStart, payloadStart + payloadLen) };
    }
    offset = end;
  }
  return undefined;
}

function matchesSlice(haystack: Uint8Array, start: number, needle: Uint8Array): boolean {
  for (let i = 0; i < needle.byteLength; i += 1) {
    if (haystack[start + i] !== needle[i]) return false;
  }
  return true;
}

function buildPreparedFromReceipt(
  receipt: VerifiedOxrfReceipt,
  metadata: Uint8Array<ArrayBuffer>,
): PreparedUserspaceRootfs {
  return {
    ...(receipt.schemaVersion < 5 ? {} : {
      identity: {
        id: receipt.id,
        version: receipt.versionId,
        mode: "userspace" as const,
        manifestSHA256: decodeSHA256(receipt.manifestSHA256, "cached OXRF manifest digest"),
        cpuProfile: receipt.cpuProfile,
        keyId: receipt.keyId,
        signatureVerified: true as const,
      },
    }),
    ...(receipt.snapshots === undefined ? {} : { snapshots: receipt.snapshots }),
    id: receipt.id,
    version: receipt.versionId,
    cpuProfile: receipt.cpuProfile,
    rootTreeSha256: receipt.rootTreeSha256,
    ...(receipt.workspaceBaseSha256 === undefined ? {} : { workspaceBaseSha256: receipt.workspaceBaseSha256 }),
    fileCount: receipt.fileCount,
    totalBytes: receipt.totalBytes,
    metadata,
    runtimes: receipt.runtimes,
    ...(receipt.nativeUtilities === undefined ? {} : { nativeUtilities: receipt.nativeUtilities }),
  };
}

function decodeReceipt(value: unknown): VerifiedOxrfReceipt {
  const raw = record(value, "OXRF cache receipt");
  exactKeys(
    raw,
    [
      "version", "oxrfVersion", "manifestUrl", "manifestSHA256", "manifestBytes",
      "keyId", "publicKeySha256", "oxrfSha256", "oxrfBytes", "schemaVersion",
      "id", "versionId", "cpuProfile", "rootTreeSha256", "fileCount", "totalBytes",
      "runtimes", "evidence",
    ],
    ["workspaceBaseSha256", "nativeUtilities", "snapshots", "resources", "packsSha256", "packsBytes", "aot"],
  );
  if (integer(raw["version"], "receipt version") !== RECEIPT_VERSION) throw new Error("version");
  const cpuProfile = raw["cpuProfile"];
  if (!isUserspaceCpuProfile(cpuProfile)) throw new Error("cpuProfile");
  const manifestSHA256 = sha256String(raw["manifestSHA256"]);
  const publicKeySha256 = sha256String(raw["publicKeySha256"]);
  const oxrfSha256 = sha256String(raw["oxrfSha256"]);
  const rootTreeSha256 = sha256String(raw["rootTreeSha256"]);
  const workspaceBaseSha256 = raw["workspaceBaseSha256"] === undefined ? undefined : sha256String(raw["workspaceBaseSha256"]);
  const evRaw = raw["evidence"];
  if (!Array.isArray(evRaw) || evRaw.length !== 4) throw new Error("evidence");
  const evidence = [
    decodeEvidenceRef(evRaw[0]),
    decodeEvidenceRef(evRaw[1]),
    decodeEvidenceRef(evRaw[2]),
    decodeEvidenceRef(evRaw[3]),
  ] as const;
  return {
    version: RECEIPT_VERSION,
    oxrfVersion: integer(raw["oxrfVersion"], "oxrfVersion", 4, 10),
    manifestUrl: string(raw["manifestUrl"], "manifestUrl"),
    manifestSHA256,
    manifestBytes: integer(raw["manifestBytes"], "manifestBytes", 1, MAX_ROOTFS_METADATA_BYTES),
    keyId: string(raw["keyId"], "keyId"),
    publicKeySha256,
    oxrfSha256,
    oxrfBytes: integer(raw["oxrfBytes"], "oxrfBytes", 12, MAX_ROOTFS_METADATA_BYTES),
    ...(raw["packsSha256"] === undefined ? {} : { packsSha256: sha256String(raw["packsSha256"]) }),
    ...(raw["packsBytes"] === undefined ? {} : { packsBytes: integer(raw["packsBytes"], "packsBytes", 12, MAX_PACK_INDEX_BYTES) }),
    schemaVersion: integer(raw["schemaVersion"], "schemaVersion", 1, 10),
    id: string(raw["id"], "id"),
    versionId: string(raw["versionId"], "versionId"),
    cpuProfile,
    rootTreeSha256,
    ...(workspaceBaseSha256 === undefined ? {} : { workspaceBaseSha256 }),
    fileCount: integer(raw["fileCount"], "fileCount", 0, 262_144),
    totalBytes: integer(raw["totalBytes"], "totalBytes", 0),
    runtimes: decodeCachedRuntimes(raw["runtimes"]),
    ...(raw["nativeUtilities"] === undefined ? {} : { nativeUtilities: decodeNativeUtilitySuite(raw["nativeUtilities"]) }),
    ...(raw["snapshots"] === undefined ? {} : { snapshots: decodeCachedSnapshots(raw["snapshots"]) }),
    ...(raw["resources"] === undefined ? {} : { resources: decodeCachedResources(raw["resources"]) }),
    ...(raw["aot"] === undefined ? {} : { aot: decodeCachedAotRef(raw["aot"]) }),
    evidence,
  };
}

function decodeCachedAotRef(value: unknown): CachedAotRef {
  const item = record(value, "aot");
  exactKeys(item, ["url", "sha256", "bytes"]);
  return {
    url: string(item["url"], "aot url"),
    sha256: sha256String(item["sha256"]),
    bytes: integer(item["bytes"], "aot bytes", 1),
  };
}

function sha256String(value: unknown): string {
  const s = string(value, "sha256");
  if (!SHA256_RE.test(s)) throw new Error("sha256");
  return s;
}

function decodeEvidenceRef(value: unknown): CachedEvidenceRef {
  const item = record(value, "evidence");
  exactKeys(item, ["sha256", "bytes"]);
  return { sha256: sha256String(item["sha256"]), bytes: integer(item["bytes"], "evidence bytes", 1) };
}

function decodeCachedRuntimes(value: unknown): UserspaceRootfsManifest["runtimes"] {
  const rt = record(value, "runtimes");
  exactKeys(rt, ["supportingFiles"], ["muslLoader", "glibcLoader", "node", "bun"]);
  const supporting = rt["supportingFiles"];
  if (!Array.isArray(supporting)) throw new Error("supportingFiles");
  return {
    ...(rt["muslLoader"] === undefined ? {} : { muslLoader: string(rt["muslLoader"], "muslLoader") }),
    ...(rt["glibcLoader"] === undefined ? {} : { glibcLoader: string(rt["glibcLoader"], "glibcLoader") }),
    ...(rt["node"] === undefined ? {} : { node: string(rt["node"], "node") }),
    ...(rt["bun"] === undefined ? {} : { bun: string(rt["bun"], "bun") }),
    supportingFiles: supporting.map((entry, idx) => string(entry, `supportingFiles[${idx}]`)),
  };
}

function decodeCachedResources(value: unknown): NonNullable<UserspaceRootfsManifest["resources"]> {
  const res = record(value, "resources");
  exactKeys(res, ["memoryMiB"], ["maxProcesses"]);
  return {
    memoryMiB: integer(res["memoryMiB"], "memoryMiB", 64, 3072),
    ...(res["maxProcesses"] === undefined ? {} : { maxProcesses: integer(res["maxProcesses"], "maxProcesses", 1, 64) }),
  };
}

function decodeCachedSnapshots(value: unknown): NonNullable<PreparedUserspaceRootfs["snapshots"]> {
  if (!Array.isArray(value)) throw new Error("snapshots");
  return value.map((entry, index) => {
    const item = record(entry, `snapshots[${index}]`);
    exactKeys(item, ["name", "manifest", "bytes"]);
    const manifest = record(item["manifest"], `snapshots[${index}].manifest`);
    exactKeys(manifest, ["url", "sha256", "bytes"]);
    return {
      name: string(item["name"], "snapshot name"),
      bytes: integer(item["bytes"], "snapshot total bytes", 0),
      manifest: {
        url: string(manifest["url"], "snapshot url"),
        sha256: sha256String(manifest["sha256"]),
        bytes: integer(manifest["bytes"], "snapshot bytes", 1),
      },
    };
  });
}
