import { sign } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { defineImage, imagePublicKeyBytes } from "../image.js";
import type { ImageRef } from "../image.js";
import { decodeSHA256, type SHA256 } from "../values.js";
import {
  canonicalAotCatalogBytes,
  decodeAotCatalog,
  verifyAotCatalog,
} from "../runtime/aot-catalog.js";
import {
  CORE_API_VERSION,
  JIT_API_VERSION,
  JIT_CONTEXT_VERSION,
  USERSPACE_API_VERSION,
} from "../runtime/core-abi/versions.js";
import { decodeAotIndex } from "../runtime/core-abi/aot-index.js";
import {
  exactKeys,
  record,
  string,
} from "../runtime/decode.js";
import { VMError } from "../runtime/errors.js";
import {
  decodeUserspaceRootfsManifest,
  type UserspaceRootfsManifest,
} from "../runtime/userspace-rootfs.js";
import { imageManifestURL } from "./build-lock.js";
import { inspectImageFiles, readImageBundle } from "./bundle.js";
import { artifactRelativePath, decodeBundleJSON, readBundleFile } from "./bundle-files.js";
import { hash } from "./files.js";
import { loadSigningKey } from "./keys.js";
import { abortIfRequested } from "./tools.js";

type SigningKey = Awaited<ReturnType<typeof loadSigningKey>>;

const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const ARM64_MAPPED_ABI_VERSION = 31;
const ARM64_MAPPED_CONTEXT_BYTES = 2_114_704;

export interface UserspaceAotCatalogArtifact {
  readonly url: "./aot/catalog.json";
  readonly bytes: number;
  readonly sha256: SHA256;
}

export interface StageUserspaceAotSidecarOptions {
  readonly bundleDir: string;
  readonly manifestBaseUrl: URL;
  readonly rootTreeSha256: string;
  readonly architecture: "x86_64" | "aarch64";
  readonly cpuProfile: UserspaceRootfsManifest["cpuProfile"];
  readonly provenance: UserspaceRootfsManifest["provenance"];
  readonly sidecarDir: string;
  readonly coreRuntimeKey: string;
  readonly signing: SigningKey;
  readonly command: string;
  readonly environment?: readonly { readonly name: string; readonly value: string }[];
  readonly signal?: AbortSignal;
}

export interface AttachUserspaceAotSidecarOptions {
  readonly bundleDir: string;
  readonly sidecarDir: string;
  readonly signingKeyFile: string;
  readonly coreRuntimeKey: string;
  readonly command?: string;
  readonly environment?: readonly { readonly name: string; readonly value: string }[];
  readonly publicBaseUrl?: string | URL;
  readonly signal?: AbortSignal;
}

export interface AttachedUserspaceAotSidecarResult {
  readonly image: ImageRef<"userspace">;
  readonly manifestSHA256: SHA256;
  readonly catalog: UserspaceAotCatalogArtifact;
  readonly packCount: number;
  readonly totalPackBytes: number;
}

function decodeSha256Text(value: unknown, label: string): string {
  const text = string(value, label);
  if (!SHA256_PATTERN.test(text)) {
    throw new VMError("INVALID_ARGUMENT", `${label} must be lowercase SHA-256`);
  }
  return text;
}

async function readOptionalPackScores(sidecarDir: string): Promise<ReadonlyMap<string, number>> {
  const scores = new Map<string, number>();
  let tsv: string;
  try {
    tsv = await readFile(join(sidecarDir, "packs.tsv"), "utf8");
  } catch {
    return scores;
  }
  for (const line of tsv.split(/\r?\n/u)) {
    if (line.trim() === "") continue;
    const cols = line.split("\t");
    const sha = cols[0];
    const weight = cols[6];
    if (sha !== undefined && SHA256_PATTERN.test(sha) && weight !== undefined) {
      const parsed = Number(weight);
      if (Number.isFinite(parsed) && parsed >= 0) scores.set(sha, parsed);
    }
  }
  return scores;
}

function readUleb128(bytes: Uint8Array, start: number): { readonly value: number; readonly next: number } {
  let result = 0;
  let shift = 0;
  let offset = start;
  while (offset < bytes.byteLength && shift < 35) {
    const byte = bytes[offset];
    if (byte === undefined) break;
    offset += 1;
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value: result >>> 0, next: offset };
    shift += 7;
  }
  throw new VMError("PROTOCOL_ERROR", "malformed Wasm LEB128 length in AOT pack");
}

function verifyAotPackBytes(
  packBytes: Uint8Array,
  expected: { readonly sourceSha256: string; readonly memberCount: number; readonly isa: "x86_64" | "aarch64" },
): void {
  if (
    packBytes.byteLength < 8
    || packBytes[0] !== 0x00 || packBytes[1] !== 0x61 || packBytes[2] !== 0x73 || packBytes[3] !== 0x6d
    || packBytes[4] !== 0x01 || packBytes[5] !== 0x00 || packBytes[6] !== 0x00 || packBytes[7] !== 0x00
  ) {
    throw new VMError("PROTOCOL_ERROR", "AOT pack is not a valid WebAssembly binary");
  }
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const aotPackSections: Uint8Array[] = [];
  let arm64AbiSection: Uint8Array | undefined;
  let offset = 8;
  while (offset < packBytes.byteLength) {
    const sectionId = packBytes[offset];
    if (sectionId === undefined) break;
    offset += 1;
    const size = readUleb128(packBytes, offset);
    offset = size.next;
    const sectionEnd = offset + size.value;
    if (sectionEnd > packBytes.byteLength) {
      throw new VMError("PROTOCOL_ERROR", "AOT pack Wasm section is truncated");
    }
    if (sectionId === 0) {
      const nameLen = readUleb128(packBytes, offset);
      const nameEnd = nameLen.next + nameLen.value;
      if (nameEnd > sectionEnd) {
        throw new VMError("PROTOCOL_ERROR", "AOT pack custom section name is truncated");
      }
      const name = decoder.decode(packBytes.subarray(nameLen.next, nameEnd));
      const payload = packBytes.subarray(nameEnd, sectionEnd);
      if (name === "oxidevm.aot-pack") {
        aotPackSections.push(payload);
      } else if (name === "oxidevm.aarch64.mapped") {
        if (arm64AbiSection !== undefined) throw new VMError("PROTOCOL_ERROR", "duplicate oxidevm.aarch64.mapped section");
        arm64AbiSection = payload;
      }
    }
    offset = sectionEnd;
  }
  if (aotPackSections.length !== expected.memberCount) {
    throw new VMError("PROTOCOL_ERROR", "AOT pack oxidevm.aot-pack section count disagrees with memberCount");
  }
  let previousOffset = -1n;
  for (const aotPackSection of aotPackSections) {
    if (aotPackSection.byteLength !== 48) {
      throw new VMError("PROTOCOL_ERROR", "AOT pack oxidevm.aot-pack custom section must be 48 bytes");
    }
    const view = new DataView(aotPackSection.buffer, aotPackSection.byteOffset, aotPackSection.byteLength);
    const version = view.getUint32(0, true);
    const memberOffset = view.getBigUint64(36, true);
    const instructions = view.getUint16(44, true);
    const capabilityRevision = aotPackSection[46] ?? 255;
    const reserved = aotPackSection[47] ?? 255;
    let actualSource = "";
    for (let i = 0; i < 32; i += 1) {
      actualSource += (aotPackSection[4 + i] ?? 0).toString(16).padStart(2, "0");
    }
    if (
      (version !== 1 && version !== 2)
      || (version === 1 && capabilityRevision !== 0)
      || (version === 2 && capabilityRevision !== 0 && capabilityRevision !== 1)
      || reserved !== 0
      || memberOffset <= previousOffset
      || (expected.isa === "aarch64" && (memberOffset & 3n) !== 0n)
      || instructions === 0
      || instructions > 128
      || actualSource !== expected.sourceSha256
    ) {
      throw new VMError("PROTOCOL_ERROR", "AOT pack custom metadata disagrees with index.oxai");
    }
    previousOffset = memberOffset;
  }
  if (expected.isa === "aarch64") {
    if (arm64AbiSection === undefined || arm64AbiSection.byteLength !== 8) {
      throw new VMError("PROTOCOL_ERROR", "ARM64 AOT pack is missing oxidevm.aarch64.mapped custom section");
    }
    const abiView = new DataView(arm64AbiSection.buffer, arm64AbiSection.byteOffset, arm64AbiSection.byteLength);
    if (
      abiView.getUint32(0, true) !== ARM64_MAPPED_ABI_VERSION
      || abiView.getUint32(4, true) !== ARM64_MAPPED_CONTEXT_BYTES
    ) {
      throw new VMError("PROTOCOL_ERROR", "ARM64 AOT pack mapped ABI version does not match runtime");
    }
  }
}

function relativeProvenanceUrl(
  base: URL,
  artifact: { readonly url: URL; readonly bytes: number; readonly sha256: string },
): { readonly url: string; readonly bytes: number; readonly sha256: string } {
  const relative = artifactRelativePath(base, artifact.url);
  return { url: `../${relative}`, bytes: artifact.bytes, sha256: artifact.sha256 };
}

/**
 * Validates a trained Userspace multi-ISA AOT sidecar directory (`index.oxai`, `<sha256>.wasm`
 * packs, and optional `packs.tsv` priority weights), copies verified artifacts into
 * `<bundleDir>/aot/`, signs `aot/catalog.json` with Ed25519, and returns the manifest `aot` entry.
 */
export async function stageUserspaceAotSidecar(
  options: StageUserspaceAotSidecarOptions,
): Promise<UserspaceAotCatalogArtifact> {
  abortIfRequested(options.signal);
  const coreRuntimeKey = decodeSha256Text(options.coreRuntimeKey, "AOT coreRuntimeKey");
  const sidecarDir = resolve(options.sidecarDir);
  const expectedIsa = options.architecture === "aarch64" ? "aarch64" : "x86_64";
  const indexBytes = new Uint8Array(await readFile(join(sidecarDir, "index.oxai")));
  const indexSha256 = hash(indexBytes);
  const decodedIndex = decodeAotIndex(indexBytes, { includeSpans: false });
  if (decodedIndex.executionMode !== "userspace" || decodedIndex.isa !== expectedIsa) {
    throw new VMError(
      "PROTOCOL_ERROR",
      `trained AOT index (${decodedIndex.executionMode}/${decodedIndex.isa}) does not match Userspace ${expectedIsa}`,
    );
  }
  const scores = await readOptionalPackScores(sidecarDir);
  const outAotDir = join(options.bundleDir, "aot");
  await mkdir(outAotDir, { recursive: true });
  await writeFile(join(outAotDir, "index.oxai"), indexBytes);

  const catalogPacks = [];
  for (const indexPack of decodedIndex.packs) {
    abortIfRequested(options.signal);
    const sourceSha256 = decodedIndex.sources[indexPack.sourceIndex];
    if (sourceSha256 === undefined) {
      throw new VMError("PROTOCOL_ERROR", `trained AOT pack ${indexPack.sha256} references unknown source`);
    }
    const packFile = `${indexPack.sha256}.wasm`;
    const packBytes = new Uint8Array(await readFile(join(sidecarDir, packFile)));
    if (packBytes.byteLength !== indexPack.byteLength || hash(packBytes) !== indexPack.sha256) {
      throw new VMError("PROTOCOL_ERROR", `trained AOT pack ${packFile} failed SHA-256 verification`);
    }
    verifyAotPackBytes(packBytes, {
      sourceSha256,
      memberCount: indexPack.memberCount,
      isa: decodedIndex.isa,
    });
    await writeFile(join(outAotDir, packFile), packBytes);
    catalogPacks.push({
      url: `./${packFile}`,
      bytes: packBytes.byteLength,
      sha256: indexPack.sha256,
      phase: indexPack.phase,
      sourceSha256,
      memberCount: indexPack.memberCount,
      score: scores.get(indexPack.sha256) ?? 1,
    });
  }

  const environment = [...(options.environment ?? [])].sort((a, b) => a.name.localeCompare(b.name));
  const workloadDigest = hash(new TextEncoder().encode(JSON.stringify({
    command: options.command,
    environment,
    rootTreeSha256: options.rootTreeSha256,
    indexSha256,
  })));
  const unsignedCatalog = {
    schemaVersion: 3,
    kind: "oxidevm-aot-catalog",
    runtime: "userspace",
    machineSha256: options.rootTreeSha256,
    command: options.command,
    environment,
    workloadSha256: workloadDigest,
    trainingSha256: [
      indexSha256,
      indexSha256,
      indexSha256,
      indexSha256,
      indexSha256,
    ],
    compatibility: {
      coreRuntimeKey,
      coreApi: CORE_API_VERSION,
      jitApi: JIT_API_VERSION,
      jitContext: JIT_CONTEXT_VERSION,
      ripMap: 2,
      irMap: 5,
      cpuProfile: options.cpuProfile === "android-arm64" ? "android-arm64" : "x86-64-v3",
      mode: expectedIsa === "aarch64" ? "aarch64" : "long",
      cpl: 3,
      codeAttributes: 1,
      capabilityRevision: 1,
      userspaceApi: USERSPACE_API_VERSION,
      flatWindowMode: decodedIndex.flatWindowMode,
      smpCoherent: decodedIndex.smpCoherent,
      sharedMemory: decodedIndex.sharedMemory,
      wasmOptimized: decodedIndex.wasmOptimized,
    },
    index: {
      url: "./index.oxai",
      bytes: indexBytes.byteLength,
      sha256: indexSha256,
    },
    packs: catalogPacks,
    provenance: {
      sbom: relativeProvenanceUrl(options.manifestBaseUrl, options.provenance.sbom),
      notices: relativeProvenanceUrl(options.manifestBaseUrl, options.provenance.notices),
      correspondingSources: relativeProvenanceUrl(options.manifestBaseUrl, options.provenance.correspondingSources),
      reproducibility: relativeProvenanceUrl(options.manifestBaseUrl, options.provenance.reproducibility),
    },
    signing: {
      keyId: options.signing.trust.keyId,
      signature: "",
    },
  };
  const catalogUrl = new URL("./aot/catalog.json", options.manifestBaseUrl);
  const decodedUnsigned = decodeAotCatalog(unsignedCatalog, catalogUrl);
  const signature = sign(null, canonicalAotCatalogBytes(decodedUnsigned), options.signing.key).toString("base64url");
  const signedCatalog = {
    ...unsignedCatalog,
    signing: { keyId: options.signing.trust.keyId, signature },
  };
  const decodedSigned = decodeAotCatalog(signedCatalog, catalogUrl);
  await verifyAotCatalog(decodedSigned, {
    keyId: options.signing.trust.keyId,
    publicKey: imagePublicKeyBytes(options.signing.trust),
  });
  const catalogBytes = new TextEncoder().encode(`${JSON.stringify(signedCatalog, null, 2)}\n`);
  await writeFile(join(outAotDir, "catalog.json"), catalogBytes);
  return {
    url: "./aot/catalog.json",
    bytes: catalogBytes.byteLength,
    sha256: decodeSHA256(hash(catalogBytes), "AOT catalog"),
  };
}

/**
 * Attaches a trained multi-ISA AOT sidecar directory to an existing signed Userspace image bundle,
 * updating `manifest.json`, `image.lock.json`, and `<id>.image.ts`, then verifying the full closure.
 */
export async function attachUserspaceAotSidecar(
  options: AttachUserspaceAotSidecarOptions,
): Promise<AttachedUserspaceAotSidecarResult> {
  abortIfRequested(options.signal);
  const bundleDir = resolve(options.bundleDir);
  const signing = await loadSigningKey(resolve(options.signingKeyFile));
  const read = await readImageBundle(bundleDir, signing.trust, options.signal);
  if (!("entries" in read.manifest)) {
    throw new VMError("INVALID_ARGUMENT", "attachUserspaceAotSidecar requires a Userspace image bundle");
  }
  const lockBytes = await readBundleFile(bundleDir, "image.lock.json", 1024 ** 2, options.signal);
  const lock = record(decodeBundleJSON(lockBytes), "image lock");
  exactKeys(
    lock,
    ["schemaVersion", "mode", "id", "version", "manifestUrl", "manifestSHA256", "trust", "distribution", "smokeTest", "sourceIdentity"],
    ["sourceDateEpoch", "buildInputs"],
  );
  const catalog = await stageUserspaceAotSidecar({
    bundleDir,
    manifestBaseUrl: read.base,
    rootTreeSha256: read.manifest.rootTreeSha256,
    architecture: read.manifest.architecture,
    cpuProfile: read.manifest.cpuProfile,
    provenance: read.manifest.provenance,
    sidecarDir: options.sidecarDir,
    coreRuntimeKey: options.coreRuntimeKey,
    signing,
    command: options.command ?? `${read.manifest.id}-aot-training`,
    ...(options.environment === undefined ? {} : { environment: options.environment }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });

  const rawManifest = record(read.manifestValue, "Userspace rootfs manifest");
  const updatedManifestValue = { ...rawManifest, aot: catalog };
  // Re-decode to prove the updated manifest strictly satisfies the rootfs schema.
  decodeUserspaceRootfsManifest(updatedManifestValue, read.base);
  const updatedManifestBytes = `${JSON.stringify(updatedManifestValue)}\n`;
  const digest = decodeSHA256(hash(updatedManifestBytes), "updated manifest");
  const manifestUrl = options.publicBaseUrl !== undefined
    ? imageManifestURL(read.manifest.id, digest, options.publicBaseUrl)
    : string(lock["manifestUrl"], "manifestUrl").replace(read.image.manifestSHA256, digest);
  const image = defineImage({
    mode: "userspace",
    manifestUrl,
    manifestSHA256: digest,
    trust: signing.trust,
  });

  await writeFile(join(bundleDir, "manifest.json"), updatedManifestBytes);
  await writeFile(
    join(bundleDir, "image.lock.json"),
    `${JSON.stringify({ ...lock, manifestUrl, manifestSHA256: digest }, null, 2)}\n`,
  );
  await writeFile(
    join(bundleDir, `${read.manifest.id}.image.ts`),
    `import { defineImage } from "@oxvm/sdk";\nexport default defineImage(${JSON.stringify({
      mode: image.mode,
      manifestUrl: image.manifestUrl,
      manifestSHA256: image.manifestSHA256,
      trust: image.trust,
    }, null, 2)});\n`,
  );

  const inspected = await inspectImageFiles(bundleDir, {
    trust: signing.trust,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  const aotPacks = inspected.files.filter((entry) => entry.relative.startsWith("aot/") && entry.relative.endsWith(".wasm"));
  return {
    image,
    manifestSHA256: digest,
    catalog,
    packCount: aotPacks.length,
    totalPackBytes: aotPacks.reduce((sum, entry) => sum + entry.bytes, 0),
  };
}
