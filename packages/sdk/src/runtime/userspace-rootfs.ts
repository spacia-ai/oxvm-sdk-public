import { decodeRootfsEntries, decodeRootfsRuntimes } from "./userspace-rootfs-tree.js";
import { compareWorkspacePaths, withWorkspaceMetadataTimes, type FileOwnership, type FileTimes } from "./workspace-record.js";
import { decodeFilesystemRecord, encodeFilesystemRecord, type RootfsMetadataEntry } from "./userspace-rootfs-record.js";
import {
  exactKeys,
  integer,
  protocolError,
  record,
  string,
} from "./decode.js";
import { decodeEd25519Signature, verifyEd25519 } from "./ed25519.js";
import { VMError } from "./errors.js";
import { decodeNativeUtilitySuite, type NativeUtilitySuite } from "./native-utilities.js";
import { decodeManagedImageSnapshots,type ManagedImageSnapshot,managedImageUrl } from "./managed-image.js";
import { formatCanonicalArtifactURL, rememberArtifactURL, writeCanonicalImageValue } from "./image-provenance.js";
import { decodeUserspaceRootfsPacks, type UserspaceRootfsPacks } from "./userspace-rootfs-packs.js";
import { isUserspaceCpuProfile, type UserspaceCpuProfile } from "../values.js";
export const USERSPACE_ROOTFS_SCHEMA = 9;
export const ANDROID_ARM64_ROOTFS_SCHEMA = 10;
export { ROOTFS_PACK_BYTES, decodeRootfsPackIndex } from "./userspace-rootfs-packs.js";
export type { RootfsPackIndex, RootfsPackArtifact, UserspaceRootfsPacks } from "./userspace-rootfs-packs.js";

export const MAX_ROOTFS_METADATA_BYTES = 128 * 1024 * 1024;
const ID = /^[a-z0-9][a-z0-9._-]{0,63}$/u;
const MAX_FILES = 262_144;
const MAX_BYTES = 8 * 1024 * 1024 * 1024;
const MAX_DEPTH = 64;
const BLOB_KEYS = ["sha256", "bytes", "url"] as const;
const EMPTY_PAYLOAD = new Uint8Array(0);
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const HEX_BYTES = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, "0"));
const HEX_NIBBLE = (() => {
  const table = new Int8Array(128).fill(-1);
  for (let i = 0; i <= 9; i += 1) table[48 + i] = i;
  for (let i = 0; i < 6; i += 1) { table[65 + i] = 10 + i; table[97 + i] = 10 + i; }
  return table;
})();

function isLowerSha256(value: string): boolean {
  if (value.length !== 64) return false;
  for (let i = 0; i < 64; i += 1) {
    const code = value.charCodeAt(i);
    if (!((code >= 48 && code <= 57) || (code >= 97 && code <= 102))) return false;
  }
  return true;
}

function encodeAsciiOrUtf8(text: string): Uint8Array<ArrayBuffer> {
  const len = text.length;
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0x80) return UTF8_ENCODER.encode(text);
    out[i] = code;
  }
  return out;
}

export interface UserspaceRootfsBlob {
  readonly sha256: string;
  readonly bytes: number;
  readonly url: URL;
}

export type UserspaceRootfsEvidence = UserspaceRootfsBlob;

export type UserspaceRootfsEntry = { readonly ownership?: FileOwnership; readonly times?: FileTimes } & (
  | { readonly type: "directory"; readonly path: string; readonly mode: number }
  | { readonly type: "file"; readonly path: string; readonly mode: number; readonly blob: string }
  | { readonly type: "symlink"; readonly path: string; readonly mode: number; readonly target: string }
  | { readonly type: "hardlink"; readonly path: string; readonly mode: number; readonly target: string });

export interface UserspaceRootfsManifest {
  readonly manifestUrl?: URL;
  readonly resources?: { readonly memoryMiB: number; readonly maxProcesses?: number };
  readonly schemaVersion: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10;
  readonly nativeUtilities?: NativeUtilitySuite;
  readonly packs?: UserspaceRootfsPacks;
  readonly snapshots?:readonly ManagedImageSnapshot[];
  readonly aot?: UserspaceRootfsEvidence;
  readonly kind: "linux-user-rootfs";
  readonly id: string;
  readonly version: string;
  readonly architecture: "x86_64" | "aarch64";
  readonly cpuProfile: UserspaceCpuProfile;
  readonly androidApi?: 37;
  readonly pageBytes?: 4096;
  readonly sourceDateEpoch: number;
  readonly rootTreeSha256: string;
  readonly workspaceBaseSha256?: string;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly blobs: readonly UserspaceRootfsBlob[];
  readonly entries: readonly UserspaceRootfsEntry[];
  readonly runtimes: {
    readonly muslLoader?: string;
    readonly glibcLoader?: string;
    readonly node?: string;
    readonly bun?: string;
    readonly supportingFiles: readonly string[];
  };
  readonly provenance: {
    readonly keyId: string;
    readonly signature: string;
    readonly sbom: UserspaceRootfsEvidence;
    readonly notices: UserspaceRootfsEvidence;
    readonly correspondingSources: UserspaceRootfsEvidence;
    readonly reproducibility: UserspaceRootfsEvidence;
  };
}

export interface TrustedRootfsKey {
  readonly keyId: string;
  readonly publicKey: Uint8Array<ArrayBuffer>;
}

export function decodeUserspaceRootfsManifest(
  value: unknown,
  manifestUrl: URL,
): UserspaceRootfsManifest {
  const source = record(value, "Userspace rootfs manifest");
  const schemaVersion = integer(source["schemaVersion"], "schemaVersion");
  const android = schemaVersion === ANDROID_ARM64_ROOTFS_SCHEMA;
  exactKeys(source, [
    "schemaVersion", "kind", "id", "version", "architecture", "cpuProfile",
    "sourceDateEpoch", "rootTreeSha256", "fileCount", "totalBytes", "blobs",
    "entries", "runtimes", "provenance", ...(schemaVersion >= 3 ? ["workspaceBaseSha256"] : []), ...(schemaVersion >= 8 && !android ? ["packs"] : []),
    ...(android ? ["androidApi", "pageBytes"] : []),
  ], [...(schemaVersion >= 5 ? ["resources"] : []),...(schemaVersion >= 7 && !android ? ["snapshots"] : []), ...(schemaVersion >= 9 ? ["nativeUtilities"] : []), ...(schemaVersion >= 9 && !android ? ["aot"] : []), ...(android ? ["packs"] : [])]);
  if (schemaVersion !== 1 && schemaVersion !== 2 && schemaVersion !== 3 && schemaVersion !== 4 && schemaVersion !== 5 && schemaVersion !== 6 && schemaVersion !== 7 && schemaVersion !== 8 && schemaVersion !== USERSPACE_ROOTFS_SCHEMA && !android) {
    throw protocolError("unsupported Userspace rootfs schema");
  }
  if (string(source["kind"], "kind") !== "linux-user-rootfs") {
    throw protocolError("managed artifact is not a Userspace rootfs");
  }
  const architecture = android ? "aarch64" : "x86_64";
  const cpuProfile = source["cpuProfile"];
  if (source["architecture"] !== architecture || !isUserspaceCpuProfile(cpuProfile)
      || (cpuProfile === "android-arm64") !== android
      || (android && (source["androidApi"] !== 37 || source["pageBytes"] !== 4096))) {
    throw protocolError("Unsupported Userspace rootfs architecture or profile");
  }

  const blobs = decodeBlobs(source["blobs"], manifestUrl);
  const blobSet = new Set<string>();
  for (let i = 0; i < blobs.length; i += 1) {
    const blob = blobs[i];
    if (blob !== undefined) blobSet.add(blob.sha256);
  }
  const entries = decodeRootfsEntries(source["entries"], blobSet, schemaVersion >= 4, schemaVersion >= 6);
  if (android && !entries.some(entry => entry.path === "system/bin/linker64" && entry.type !== "directory")) {
    throw protocolError("An Android ARM64 rootfs requires /system/bin/linker64");
  }
  const fileCount = integer(source["fileCount"], "fileCount", 0, MAX_FILES);
  const totalBytes = integer(source["totalBytes"], "totalBytes", 0, MAX_BYTES);
  const referenced = new Set<string>();
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (entry?.type === "file") referenced.add(entry.blob);
  }
  let actualBytes = 0;
  for (let i = 0; i < blobs.length; i += 1) {
    const blob = blobs[i];
    if (blob !== undefined && referenced.has(blob.sha256)) actualBytes += blob.bytes;
  }
  if (entries.length !== fileCount || actualBytes !== totalBytes || referenced.size !== blobs.length) {
    throw protocolError("Userspace rootfs file or byte totals do not match its tree");
  }

  const runtimes = decodeRootfsRuntimes(source["runtimes"], entries);
  const provenance = decodeProvenance(source["provenance"], manifestUrl);
  const packs = schemaVersion >= 8 && (!android || source["packs"] !== undefined)
    ? decodeUserspaceRootfsPacks(source["packs"], rootfsClosure({blobs,provenance}), manifestUrl)
    : undefined;
  return {
    schemaVersion,
    ...(source["nativeUtilities"] === undefined ? {} : { nativeUtilities: decodeNativeUtilitySuite(source["nativeUtilities"]) }),
    ...(packs === undefined ? {} : { packs }),
    ...(source["snapshots"]===undefined?{}:{snapshots:decodeManagedImageSnapshots(source["snapshots"],manifestUrl)}),
    ...(source["aot"] === undefined ? {} : { aot: decodeEvidence(source["aot"], manifestUrl, "aot") }),
    ...(schemaVersion >= 5 ? { manifestUrl: new URL(manifestUrl.href) } : {}),
    ...(source["resources"] === undefined ? {} : { resources: decodeResources(source["resources"]) }),
    kind: "linux-user-rootfs",
    id: identifier(source["id"], "id"),
    version: identifier(source["version"], "version"),
    architecture,
    cpuProfile,
    ...(android ? { androidApi: 37, pageBytes: 4096 } as const : {}),
    sourceDateEpoch: integer(source["sourceDateEpoch"], "sourceDateEpoch", 0),
    rootTreeSha256: digest(source["rootTreeSha256"], "rootTreeSha256"),
    ...(schemaVersion >= 3
      ? { workspaceBaseSha256: digest(source["workspaceBaseSha256"], "workspaceBaseSha256") }
      : {}),
    fileCount,
    totalBytes,
    blobs,
    entries,
    runtimes,
    provenance,
  };
}

export function rootfsClosure(manifest: Pick<UserspaceRootfsManifest, "blobs" | "provenance">): readonly UserspaceRootfsBlob[] {
  const evidence = manifest.provenance;
  const unique = new Map<string, UserspaceRootfsBlob>();
  for (const blob of [...manifest.blobs, evidence.sbom, evidence.notices, evidence.correspondingSources, evidence.reproducibility]) {
    const previous = unique.get(blob.sha256);
    if (previous !== undefined && previous.bytes !== blob.bytes) throw protocolError("rootfs blob digest has contradictory lengths");
    unique.set(blob.sha256, blob);
  }
  return [...unique.values()];
}

export async function verifyUserspaceRootfsManifest(
  manifest: UserspaceRootfsManifest,
  trusted: TrustedRootfsKey,
): Promise<void> {
  if (trusted.keyId !== manifest.provenance.keyId) {
    throw new VMError("PROTOCOL_ERROR", "Userspace rootfs signing key is not trusted", { reason: "untrusted-key", keyId: manifest.provenance.keyId });
  }
  if (trusted.publicKey.byteLength !== 32) throw protocolError("Userspace rootfs signing key is not trusted");
  const encodedEntries = manifest.entries.map(serializeCanonicalEntry);
  const [identities] = await Promise.all([
    userspaceTreeIdentityFromEncoded(manifest.entries, encodedEntries, manifest.blobs, manifest.schemaVersion),
    verifyEd25519(trusted.publicKey, manifest.provenance.signature, canonicalUserspaceRootfsBytes(manifest, encodedEntries), "Userspace rootfs"),
  ]);
  if (identities.rootTreeSha256 !== manifest.rootTreeSha256) {
    throw protocolError("Userspace rootfs tree hash is invalid");
  }
  if (manifest.schemaVersion >= 3) {
    if (identities.workspaceBaseSha256 !== manifest.workspaceBaseSha256) {
      throw protocolError("Userspace workspace base hash is invalid");
    }
  }
}

/** Whether a rootfs entry path is `/workspace` or below it, which the runtime mounts separately. */
export function isUserspaceWorkspacePath(path: string): boolean {
  return path === "workspace" || path.startsWith("workspace/");
}

function writeCanonicalTreeBlob(blob: UserspaceRootfsBlob, includeUrl: boolean, out: string[]): void {
  out.push(`{"bytes":${String(blob.bytes)},"sha256":${JSON.stringify(blob.sha256)}`);
  if (includeUrl) out.push(`,"url":${JSON.stringify(blob.url.href)}`);
  out.push("}");
}

function serializeCanonicalEntry(entry: UserspaceRootfsEntry): string {
  // Exact alphabetical key order (identical under localeCompare and code-point order):
  // blob, mode, ownership{gid,uid}, path, target, times{accessNs,modificationNs}, type
  const out: string[] = ["{"];
  let first = true;
  if (entry.type === "file") {
    out.push(`"blob":${JSON.stringify(entry.blob)}`);
    first = false;
  }
  if (!first) out.push(",");
  out.push(`"mode":${String(entry.mode)}`);
  if (entry.ownership !== undefined) {
    out.push(`,"ownership":{"gid":${String(entry.ownership.gid)},"uid":${String(entry.ownership.uid)}}`);
  }
  out.push(`,"path":${JSON.stringify(entry.path)}`);
  if (entry.type === "symlink" || entry.type === "hardlink") {
    out.push(`,"target":${JSON.stringify(entry.target)}`);
  }
  if (entry.times !== undefined) {
    out.push(`,"times":{"accessNs":${JSON.stringify(entry.times.accessNs)},"modificationNs":${JSON.stringify(entry.times.modificationNs)}}`);
  }
  out.push(`,"type":${JSON.stringify(entry.type)}}`);
  return out.join("");
}

/** Shared authoring/verification identity; the worker and builder use this single owner. */
export function userspaceTreeIdentity(entries: readonly UserspaceRootfsEntry[], blobs: readonly UserspaceRootfsBlob[], schemaVersion = 5): Promise<{ readonly rootTreeSha256: string; readonly workspaceBaseSha256: string }> {
  return userspaceTreeIdentityFromEncoded(entries, entries.map(serializeCanonicalEntry), blobs, schemaVersion);
}

async function userspaceTreeIdentityFromEncoded(
  entries: readonly UserspaceRootfsEntry[],
  allEntries: readonly string[],
  blobs: readonly UserspaceRootfsBlob[],
  schemaVersion: number,
): Promise<{ readonly rootTreeSha256: string; readonly workspaceBaseSha256: string }> {
  const includeUrl = schemaVersion === 1;
  const wsEntries: string[] = [];
  const referenced = new Set<string>();
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const encoded = allEntries[i];
    if (entry === undefined || encoded === undefined) continue;
    if (isUserspaceWorkspacePath(entry.path)) {
      wsEntries.push(encoded);
      if (entry.type === "file") referenced.add(entry.blob);
    }
  }
  const allParts: string[] = ['{"blobs":['];
  const wsParts: string[] = ['{"blobs":['];
  let firstAllBlob = true;
  let firstWsBlob = true;
  for (const blob of blobs) {
    if (!firstAllBlob) allParts.push(",");
    firstAllBlob = false;
    writeCanonicalTreeBlob(blob, includeUrl, allParts);
    if (referenced.has(blob.sha256)) {
      if (!firstWsBlob) wsParts.push(",");
      firstWsBlob = false;
      writeCanonicalTreeBlob(blob, false, wsParts);
    }
  }
  allParts.push('],"entries":[', allEntries.join(","), "]}");
  wsParts.push('],"entries":[', wsEntries.join(","), "]}");
  const [rootTreeSha256, workspaceBaseSha256] = await Promise.all([
    sha256(UTF8_ENCODER.encode(allParts.join(""))),
    sha256(UTF8_ENCODER.encode(wsParts.join(""))),
  ]);
  return { rootTreeSha256, workspaceBaseSha256 };
}

export function encodeUserspaceRootfsMetadata(
  manifest: UserspaceRootfsManifest,
): Uint8Array<ArrayBuffer> {
  const blobSizes = new Map<string, number>();
  for (let i = 0; i < manifest.blobs.length; i += 1) {
    const blob = manifest.blobs[i];
    if (blob !== undefined) blobSizes.set(blob.sha256, blob.bytes);
  }
  const expectOwned = manifest.schemaVersion >= 4;
  const expectTimed = manifest.schemaVersion >= 6;
  const entries: RootfsMetadataEntry[] = new Array<RootfsMetadataEntry>(manifest.entries.length);
  for (let i = 0; i < manifest.entries.length; i += 1) {
    const entry = manifest.entries[i];
    if (entry === undefined) continue;
    if ((entry.ownership !== undefined) !== expectOwned) throw protocolError("Rootfs ownership requires schema 4 or newer");
    if ((entry.times !== undefined) !== expectTimed) throw protocolError("Rootfs timestamps require schema 6 or newer");
    const pathText = `/${entry.path}`;
    const path = encodeAsciiOrUtf8(pathText);
    if (entry.type === "directory") {
      entries[i] = { path, pathText, mode: entry.mode, tag: 0, payload: EMPTY_PAYLOAD,
        ...(entry.ownership === undefined ? {} : { ownership: entry.ownership }),
        ...(entry.times === undefined ? {} : { times: entry.times }) };
    } else if (entry.type === "symlink") {
      entries[i] = { path, pathText, mode: entry.mode, tag: 2, payload: encodeAsciiOrUtf8(entry.target),
        ...(entry.ownership === undefined ? {} : { ownership: entry.ownership }),
        ...(entry.times === undefined ? {} : { times: entry.times }) };
    } else if (entry.type === "hardlink") {
      entries[i] = { path, pathText, mode: entry.mode, tag: 4, payload: encodeAsciiOrUtf8(`/${entry.target}`),
        ...(entry.ownership === undefined ? {} : { ownership: entry.ownership }),
        ...(entry.times === undefined ? {} : { times: entry.times }) };
    } else {
      const size = blobSizes.get(entry.blob);
      if (size === undefined) throw protocolError("rootfs file references an unknown blob");
      const payload = new Uint8Array(40);
      const lo = size >>> 0;
      const hi = Math.floor(size / 0x1_0000_0000) >>> 0;
      payload[0] = lo & 0xff;
      payload[1] = (lo >>> 8) & 0xff;
      payload[2] = (lo >>> 16) & 0xff;
      payload[3] = (lo >>> 24) & 0xff;
      payload[4] = hi & 0xff;
      payload[5] = (hi >>> 8) & 0xff;
      payload[6] = (hi >>> 16) & 0xff;
      payload[7] = (hi >>> 24) & 0xff;
      writeHexDigestInto(entry.blob, payload, 8);
      entries[i] = { path, pathText, mode: entry.mode, tag: 3, payload,
        ...(entry.ownership === undefined ? {} : { ownership: entry.ownership }),
        ...(entry.times === undefined ? {} : { times: entry.times }) };
    }
  }
  return encodeFilesystemRecord(entries, "rootfs");
}

export function decodeUserspaceRootfsMetadataFile(
  record: Uint8Array,
  requestedPath: string,
): { readonly bytes: number; readonly sha256: string } {
  const entries = new Map(decodeFilesystemRecord(record, "rootfs").map(entry => [entry.pathText, entry]));
  return rootfsMetadataFile(entries, requestedPath);
}

type RootfsFileIdentity = { readonly bytes: number; readonly sha256: string };

function rootfsMetadataFile(
  entries: ReadonlyMap<string, RootfsMetadataEntry>,
  requestedPath: string,
): RootfsFileIdentity {
  let entry = entries.get(requestedPath);
  for (let depth = 0; depth < MAX_DEPTH && entry?.tag === 4; depth += 1) {
    entry = entries.get(UTF8_DECODER.decode(entry.payload));
  }
  if (entry?.tag !== 3) throw protocolError("managed executable is absent from Userspace rootfs metadata");
  const bytes = new DataView(entry.payload.buffer, entry.payload.byteOffset, entry.payload.byteLength)
    .getBigUint64(0, true);
  if (bytes > BigInt(MAX_BYTES)) throw protocolError("managed executable is too large");
  return { bytes: Number(bytes), sha256: hex(entry.payload.subarray(8)) };
}

export async function materializeUserspaceRootfsMetadata(
  record: Uint8Array,
  files: ReadonlyMap<string, Uint8Array>,
): Promise<Uint8Array<ArrayBuffer>> {
  return materializeRootfsEntries(decodeFilesystemRecord(record, "rootfs"), files);
}

async function materializeRootfsEntries(
  metadata: readonly RootfsMetadataEntry[],
  files: ReadonlyMap<string, Uint8Array>,
): Promise<Uint8Array<ArrayBuffer>> {
  const entries = await Promise.all(metadata.map(async (entry): Promise<RootfsMetadataEntry> => {
    const bytes = files.get(entry.pathText);
    if (bytes === undefined) return entry;
    if (entry.tag !== 3) throw protocolError("supporting file does not reference managed file metadata");
    const expectedBytes = new DataView(entry.payload.buffer, entry.payload.byteOffset, entry.payload.byteLength)
      .getBigUint64(0, true);
    if (expectedBytes !== BigInt(bytes.byteLength)) {
      throw protocolError("supporting file length does not match rootfs metadata");
    }
    if (await sha256(bytes.slice()) !== hex(entry.payload.subarray(8))) {
      throw protocolError("supporting file digest does not match rootfs metadata");
    }
    return { ...entry, tag: 1, payload: bytes.slice() };
  }));
  for (const path of files.keys()) {
    if (!entries.some((entry) => entry.pathText === path && entry.tag === 1)) {
      throw protocolError("supporting file is absent from Userspace rootfs metadata");
    }
  }
  return encodeFilesystemRecord(entries, "rootfs");
}

/** The workspace mount; the runtime creates it and a recorded entry sets its mode, owner and times. */
const WORKSPACE_ROOT = "/workspace";

/**
 * Validates that replaying `snapshot` and/or `delta` onto `rootfs` satisfies every path,
 * host-identity, and hardlink-ordering invariant without re-encoding or copying file payloads.
 */
export function validateUserspaceWorkspaceReplay(
  rootfs: Uint8Array,
  snapshot: Uint8Array | undefined,
  delta: Uint8Array | undefined,
): void {
  const workspacePaths = new Map<string, { readonly path: Uint8Array; readonly tag: number; readonly target?: string }>();
  if (snapshot !== undefined) {
    const workspaceEntries = decodeFilesystemRecord(snapshot, "snapshot");
    const available = new Set<string>();
    for (const entry of workspaceEntries) {
      if (!(entry.pathText === WORKSPACE_ROOT && entry.tag === 0) && (!entry.pathText.startsWith("/workspace/") || entry.pathText === "/workspace/")) {
        throw protocolError("workspace overlay contains a path outside /workspace");
      }
      if (entry.tag === 3 && entry.payload.byteLength !== 40) {
        throw protocolError("workspace overlay host file identity is incomplete");
      }
      let target: string | undefined;
      if (entry.tag === 4) {
        target = UTF8_DECODER.decode(entry.payload);
        if (!available.has(target)) {
          throw protocolError("workspace overlay hardlink target must precede the link");
        }
      }
      available.add(entry.pathText);
      if (delta !== undefined) {
        workspacePaths.set(entry.pathText, target === undefined ? { path: entry.path, tag: entry.tag } : { path: entry.path, tag: entry.tag, target });
      }
    }
  }
  if (delta === undefined) return;
  if (snapshot === undefined) {
    for (const entry of decodeFilesystemRecord(rootfs, "rootfs")) {
      if (entry.pathText !== WORKSPACE_ROOT && !entry.pathText.startsWith("/workspace/")) continue;
      const target = entry.tag === 4 ? UTF8_DECODER.decode(entry.payload) : undefined;
      workspacePaths.set(entry.pathText, target === undefined ? { path: entry.path, tag: entry.tag } : { path: entry.path, tag: entry.tag, target });
    }
  }
  for (const entry of decodeFilesystemRecord(delta, "delta")) {
    if (entry.tag === 5) {
      for (const path of workspacePaths.keys()) {
        if (path === entry.pathText || path.startsWith(`${entry.pathText}/`)) workspacePaths.delete(path);
      }
    } else {
      const target = entry.tag === 4 ? UTF8_DECODER.decode(entry.payload) : undefined;
      workspacePaths.set(entry.pathText, target === undefined ? { path: entry.path, tag: entry.tag } : { path: entry.path, tag: entry.tag, target });
    }
  }
  const ordered = [...workspacePaths.entries()].sort(([, left], [, right]) => compareWorkspacePaths(left.path, right.path));
  const available = new Set<string>();
  for (const [pathText, entry] of ordered) {
    if (entry.tag === 4 && (entry.target === undefined || !available.has(entry.target))) {
      throw protocolError("workspace delta hardlink target must precede the link");
    }
    available.add(pathText);
  }
}

export function mergeUserspaceWorkspaceSnapshot(
  rootfs: Uint8Array,
  workspace: Uint8Array,
): Uint8Array<ArrayBuffer> {
  const rootEntries = decodeFilesystemRecord(rootfs, "rootfs");
  const workspaceEntries = decodeFilesystemRecord(workspace, "snapshot");
  const available = new Set<string>();
  for (const entry of workspaceEntries) {
    if (!(entry.pathText === "/workspace" && entry.tag === 0) && (!entry.pathText.startsWith("/workspace/") || entry.pathText === "/workspace/")) {
      throw protocolError("workspace overlay contains a path outside /workspace");
    }
    if (entry.tag === 3 && entry.payload.byteLength !== 40) {
      throw protocolError("workspace overlay host file identity is incomplete");
    }
    if (entry.tag === 4) {
      const target = UTF8_DECODER.decode(entry.payload);
      if (!available.has(target)) {
        throw protocolError("workspace overlay hardlink target must precede the link");
      }
    }
    available.add(entry.pathText);
  }
  // The runtime installs a recorded /workspace over the directory it mounts there, taking its
  // mode, owner and times. Without that entry /workspace stays world-writable and unowned, so the
  // snapshot's root wins, and the image's stands in for a snapshot that has none.
  const root = mergeRootClaims(rootEntries.find(({ pathText }) => pathText === WORKSPACE_ROOT),
    workspaceEntries.find(({ pathText }) => pathText === WORKSPACE_ROOT));
  return encodeFilesystemRecord([
    ...rootEntries.filter(({ pathText }) => pathText !== WORKSPACE_ROOT && !pathText.startsWith("/workspace/")),
    ...(root === undefined ? [] : [root]),
    ...workspaceEntries.filter(({ pathText }) => pathText !== WORKSPACE_ROOT),
  ], "rootfs");
}

function mergeRootClaims(base: RootfsMetadataEntry | undefined, incoming: RootfsMetadataEntry | undefined): RootfsMetadataEntry | undefined {
  if (incoming === undefined) return base;
  if (base === undefined) return incoming;
  const ownership = incoming.ownership ?? base.ownership;
  const metadata = incoming.metadata ?? (base.metadata === undefined ? undefined
    : incoming.times === undefined ? base.metadata : withWorkspaceMetadataTimes(base.metadata, incoming.times));
  const times = metadata === undefined ? incoming.times ?? base.times : undefined;
  return { tag: incoming.tag, mode: incoming.mode, path: incoming.path, pathText: incoming.pathText, payload: incoming.payload,
    ...(ownership === undefined ? {} : { ownership }), ...(metadata === undefined ? {} : { metadata }), ...(times === undefined ? {} : { times }) };
}

export function mergeUserspaceWorkspaceDelta(
  rootfs: Uint8Array,
  delta: Uint8Array,
): Uint8Array<ArrayBuffer> {
  const entries = new Map(decodeFilesystemRecord(rootfs, "rootfs").map((entry) => [entry.pathText, entry]));
  for (const entry of decodeFilesystemRecord(delta, "delta")) {
    if (entry.tag === 5) {
      for (const path of entries.keys()) {
        if (path === entry.pathText || path.startsWith(`${entry.pathText}/`)) entries.delete(path);
      }
    } else {
      entries.set(entry.pathText, entry.pathText === WORKSPACE_ROOT ? mergeRootClaims(entries.get(entry.pathText), entry) ?? entry : entry);
    }
  }
  // A delta's /workspace entry replaced the image's above; either way the root keeps its record.
  const ordered = [...entries.values()].sort((left, right) => compareWorkspacePaths(left.path, right.path));
  const available = new Set<string>();
  for (const entry of ordered) {
    if (entry.tag === 4) {
      const target = UTF8_DECODER.decode(entry.payload);
      if (!available.has(target)) throw protocolError("workspace delta hardlink target must precede the link");
    }
    available.add(entry.pathText);
  }
  return encodeFilesystemRecord(ordered, "rootfs");
}

function writeHexDigestInto(value: string, target: Uint8Array, offset: number): void {
  for (let index = 0; index < 32; index += 1) {
    const hi = HEX_NIBBLE[value.charCodeAt(index * 2)] ?? 0;
    const lo = HEX_NIBBLE[value.charCodeAt(index * 2 + 1)] ?? 0;
    target[offset + index] = (hi << 4) | lo;
  }
}

function hex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) out += HEX_BYTES[bytes[i] ?? 0] ?? "00";
  return out;
}

export function canonicalUserspaceRootfsBytes(
  manifest: UserspaceRootfsManifest,
  preencodedEntries?: readonly string[],
): Uint8Array<ArrayBuffer> {
  if (manifest.schemaVersion >= 5) {
    const { manifestUrl, aot: _aot, ...signed } = manifest;
    void _aot;
    const base = manifestUrl === undefined ? undefined : new URL(".", manifestUrl);
    const root: Record<string, unknown> = {
      ...signed,
      provenance: { ...manifest.provenance, signature: "" },
    };
    const keys = Object.keys(root).sort((left, right) => left < right ? -1 : left > right ? 1 : 0);
    const parts: string[] = ["{"];
    let first = true;
    for (const key of keys) {
      const entry = root[key];
      if (entry === undefined) continue;
      if (!first) parts.push(",");
      first = false;
      parts.push(JSON.stringify(key), ":");
      if (key === "blobs") {
        parts.push("[");
        for (let i = 0; i < manifest.blobs.length; i += 1) {
          const blob = manifest.blobs[i];
          if (blob === undefined) continue;
          if (i !== 0) parts.push(",");
          parts.push(`{"bytes":${String(blob.bytes)},"sha256":${JSON.stringify(blob.sha256)},"url":${JSON.stringify(formatCanonicalArtifactURL(blob.url, base))}}`);
        }
        parts.push("]");
      } else if (key === "entries") {
        parts.push("[");
        if (preencodedEntries !== undefined) {
          parts.push(preencodedEntries.join(","));
        } else {
          for (let i = 0; i < manifest.entries.length; i += 1) {
            const item = manifest.entries[i];
            if (item === undefined) continue;
            if (i !== 0) parts.push(",");
            parts.push(serializeCanonicalEntry(item));
          }
        }
        parts.push("]");
      } else if (key === "packs" && manifest.packs !== undefined) {
        writeCanonicalPacks(manifest.packs, parts, base);
      } else {
        writeCanonicalImageValue(entry, parts, base);
      }
    }
    parts.push("}");
    return UTF8_ENCODER.encode(parts.join(""));
  }
  return canonicalBytes(
    { ...manifest, provenance: { ...manifest.provenance, signature: "" } },
    manifest.schemaVersion === 1 ? blobRecord : portableBlobRecord,
  );
}

function writeCanonicalPacks(
  packs: UserspaceRootfsPacks,
  parts: string[],
  base: URL | undefined,
): void {
  parts.push('{"artifacts":[');
  for (let i = 0; i < packs.artifacts.length; i += 1) {
    const artifact = packs.artifacts[i];
    if (artifact === undefined) continue;
    if (i !== 0) parts.push(",");
    parts.push(
      `{"encodedBytes":${String(artifact.encodedBytes)},"encodedSha256":${JSON.stringify(artifact.encodedSha256)},"encoding":${JSON.stringify(artifact.encoding)},"sha256":${JSON.stringify(artifact.sha256)},"url":${JSON.stringify(formatCanonicalArtifactURL(artifact.url, base))}}`,
    );
  }
  parts.push('],"index":{"blobs":[');
  const { blobs, chunks, version } = packs.index;
  for (let i = 0; i < blobs.length; i += 1) {
    const blob = blobs[i];
    if (blob === undefined) continue;
    if (i !== 0) parts.push(",");
    parts.push('{"extents":[');
    for (let j = 0; j < blob.extents.length; j += 1) {
      const extent = blob.extents[j];
      if (extent === undefined) continue;
      if (j !== 0) parts.push(",");
      parts.push(
        `{"bytes":${String(extent.bytes)},"chunk":${JSON.stringify(extent.chunk)},"fileOffset":${String(extent.fileOffset)},"offset":${String(extent.offset)}}`,
      );
    }
    parts.push(`],"sha256":${JSON.stringify(blob.sha256)}}`);
  }
  parts.push('],"chunks":[');
  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i];
    if (chunk === undefined) continue;
    if (i !== 0) parts.push(",");
    parts.push(`{"bytes":${String(chunk.bytes)},"sha256":${JSON.stringify(chunk.sha256)}}`);
  }
  parts.push(`],"version":${String(version)}}}`);
}

function decodeResources(value: unknown): { readonly memoryMiB: number; readonly maxProcesses?: number } {
  const source = record(value, "rootfs resources"); exactKeys(source, ["memoryMiB"], ["maxProcesses"]);
  return { memoryMiB: integer(source["memoryMiB"], "memoryMiB", 64, 3072),
    ...(source["maxProcesses"] === undefined ? {} : { maxProcesses: integer(source["maxProcesses"], "maxProcesses", 1, 64) }) };
}

function decodeBlobs(value: unknown, manifestUrl: URL): UserspaceRootfsBlob[] {
  if (!Array.isArray(value) || value.length > MAX_FILES) throw protocolError("rootfs blobs must be a bounded array");
  let previous = "";
  const result: UserspaceRootfsBlob[] = new Array<UserspaceRootfsBlob>(value.length);
  for (let index = 0; index < value.length; index += 1) {
    const blob = record(value[index], `blobs[${index}]`);
    exactKeys(blob, BLOB_KEYS);
    const sha256 = digest(blob["sha256"], `blobs[${index}].sha256`);
    if (sha256 <= previous) throw protocolError("rootfs blobs must be unique and sorted by digest");
    previous = sha256;
    const rawUrl = string(blob["url"], `blobs[${index}].url`);
    result[index] = {
      sha256,
      bytes: integer(blob["bytes"], `blobs[${index}].bytes`, 0, MAX_BYTES),
      url: rememberArtifactURL(managedImageUrl(rawUrl, manifestUrl), rawUrl),
    };
  }
  return result;
}

function decodeProvenance(value: unknown, manifestUrl: URL): UserspaceRootfsManifest["provenance"] {
  const provenance = record(value, "provenance");
  exactKeys(provenance, [
    "keyId", "signature", "sbom", "notices", "correspondingSources", "reproducibility",
  ]);
  const signature = string(provenance["signature"], "provenance.signature");
  decodeEd25519Signature(signature, "Userspace rootfs");
  return {
    keyId: identifier(provenance["keyId"], "provenance.keyId"),
    signature,
    sbom: decodeEvidence(provenance["sbom"], manifestUrl, "provenance.sbom"),
    notices: decodeEvidence(provenance["notices"], manifestUrl, "provenance.notices"),
    correspondingSources: decodeEvidence(provenance["correspondingSources"], manifestUrl, "provenance.correspondingSources"),
    reproducibility: decodeEvidence(provenance["reproducibility"], manifestUrl, "provenance.reproducibility"),
  };
}

function decodeEvidence(value: unknown, manifestUrl: URL, label: string): UserspaceRootfsEvidence {
  const evidence = record(value, label);
  exactKeys(evidence, ["url", "bytes", "sha256"]);
  return {
    url: rememberArtifactURL(managedImageUrl(string(evidence["url"], `${label}.url`), manifestUrl), string(evidence["url"], `${label}.url`)),
    bytes: integer(evidence["bytes"], `${label}.bytes`, 1, MAX_BYTES),
    sha256: digest(evidence["sha256"], `${label}.sha256`),
  };
}

function identifier(value: unknown, label: string): string {
  const result = string(value, label);
  if (!ID.test(result)) throw protocolError(`${label} is not a valid identifier`);
  return result;
}

function digest(value: unknown, label: string): string {
  const result = string(value, label);
  if (!isLowerSha256(result)) throw protocolError(`${label} must be lowercase SHA-256`);
  return result;
}

function blobRecord(blob: UserspaceRootfsBlob): { readonly bytes: number; readonly sha256: string; readonly url: string } {
  return { bytes: blob.bytes, sha256: blob.sha256, url: blob.url.href };
}

function portableBlobRecord(blob: UserspaceRootfsBlob): { readonly bytes: number; readonly sha256: string; readonly url: string } {
  return {
    bytes: blob.bytes,
    sha256: blob.sha256,
    url: `${blob.url.pathname}${blob.url.search}`,
  };
}

function canonicalBytes(value: unknown, mapBlob?: (blob: UserspaceRootfsBlob) => unknown): Uint8Array<ArrayBuffer> {
  return UTF8_ENCODER.encode(JSON.stringify(canonical(value, mapBlob)));
}

function canonical(value: unknown, mapBlob?: (blob: UserspaceRootfsBlob) => unknown): unknown {
  if (value instanceof URL) return value.href;
  if (Array.isArray(value)) return value.map((item) => canonical(item, mapBlob));
  if (typeof value !== "object" || value === null) return value;
  if (mapBlob !== undefined && isRootfsBlob(value)) return mapBlob(value);
  return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, canonical(item, mapBlob)]));
}

function isRootfsBlob(value: object): value is UserspaceRootfsBlob {
  return "url" in value && value.url instanceof URL
    && "bytes" in value && typeof value.bytes === "number"
    && "sha256" in value && typeof value.sha256 === "string";
}

async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}
