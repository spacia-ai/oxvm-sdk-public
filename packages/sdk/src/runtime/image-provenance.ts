import { isTrustworthyURL } from "../trustworthy-url.js";
import { exactKeys, integer, protocolError, record, string } from "./decode.js";
import { decodeEd25519Signature, verifyEd25519 } from "./ed25519.js";

export interface ImageEvidenceArtifact { readonly url: URL; readonly bytes: number; readonly sha256: string }
export interface ImageProvenance {
  readonly keyId: string; readonly signature: string;
  readonly sbom: ImageEvidenceArtifact; readonly notices: ImageEvidenceArtifact;
  readonly correspondingSources: ImageEvidenceArtifact; readonly reproducibility: ImageEvidenceArtifact;
}
export interface ImageTrust { readonly keyId: string; readonly publicKey: Uint8Array }
const artifactLocations = new WeakMap<URL, { readonly literal: string; readonly resolved: string }>();

/** Preserve signed URL syntax separately from its host-specific fetch resolution. */
export function rememberArtifactURL(url: URL, literal: string): URL {
  artifactLocations.set(url, { literal, resolved: url.href }); return url;
}

export function decodeImageProvenance(value: unknown, base: URL): ImageProvenance {
  const input = record(value, "image provenance");
  exactKeys(input, ["keyId", "signature", "sbom", "notices", "correspondingSources", "reproducibility"]);
  const keyId = string(input["keyId"], "image key ID");
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u.test(keyId)) throw protocolError("invalid image key ID");
  const signature = string(input["signature"], "image signature"); decodeEd25519Signature(signature, "image");
  const artifact = (value: unknown): ImageEvidenceArtifact => {
    const source = record(value, "image evidence"); exactKeys(source, ["url", "bytes", "sha256"]);
    const literal = string(source["url"], "evidence URL");
    const url = rememberArtifactURL(new URL(literal, base), literal);
    if (!isTrustworthyURL(url) || url.username !== "" || url.password !== "" || url.hash !== "") throw protocolError("untrustworthy image evidence URL");
    const sha256 = string(source["sha256"], "evidence SHA256");
    if (!/^[0-9a-f]{64}$/u.test(sha256)) throw protocolError("invalid evidence digest");
    return { url, bytes: integer(source["bytes"], "evidence size", 1, 8 * 1024 ** 3), sha256 };
  };
  return { keyId, signature, sbom: artifact(input["sbom"]), notices: artifact(input["notices"]), correspondingSources: artifact(input["correspondingSources"]), reproducibility: artifact(input["reproducibility"]) };
}

const UTF8_ENCODER = new TextEncoder();

function compareCodePoints(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Formats a decoded artifact URL back into its signed canonical string form. */
export function formatCanonicalArtifactURL(url: URL, base?: URL): string {
  const location = artifactLocations.get(url);
  if (location !== undefined) {
    if (url.href !== location.resolved) throw protocolError("artifact URL changed after manifest decoding");
    return location.literal;
  }
  if (base !== undefined && url.origin === base.origin && url.pathname.startsWith(base.pathname)) {
    return `./${url.pathname.slice(base.pathname.length)}${url.search}`;
  }
  return base === undefined ? `${url.pathname}${url.search}` : url.href;
}

/** Appends a canonical JSON representation of `value` into `parts`. */
export function writeCanonicalImageValue(value: unknown, parts: string[], base?: URL): void {
  if (value instanceof URL) { parts.push(JSON.stringify(formatCanonicalArtifactURL(value, base))); return; }
  if (typeof value === "string") { parts.push(JSON.stringify(value)); return; }
  if (typeof value === "number") { parts.push(Number.isFinite(value) ? String(value) : "null"); return; }
  if (typeof value === "boolean") { parts.push(value ? "true" : "false"); return; }
  if (value === null || typeof value !== "object") { parts.push("null"); return; }
  if (Array.isArray(value)) {
    parts.push("[");
    for (let i = 0; i < value.length; i += 1) {
      if (i !== 0) parts.push(",");
      const item: unknown = value[i];
      if (item === undefined || typeof item === "function" || typeof item === "symbol") parts.push("null");
      else writeCanonicalImageValue(item, parts, base);
    }
    parts.push("]");
    return;
  }
  const keys = Object.keys(value).sort(compareCodePoints);
  parts.push("{");
  let first = true;
  for (const key of keys) {
    const entry: unknown = Reflect.get(value, key);
    if (entry === undefined || typeof entry === "function" || typeof entry === "symbol") continue;
    if (!first) parts.push(",");
    first = false;
    parts.push(JSON.stringify(key), ":");
    writeCanonicalImageValue(entry, parts, base);
  }
  parts.push("}");
}

/** Canonical whole-image identity: sorted object keys and portable artifact serving paths. */
export function canonicalImageBytes(value: unknown, manifestUrl?: URL): Uint8Array<ArrayBuffer> {
  const base = manifestUrl === undefined ? undefined : new URL(".", manifestUrl);
  const parts: string[] = [];
  writeCanonicalImageValue(value, parts, base);
  return UTF8_ENCODER.encode(parts.join(""));
}

export async function verifyImageProvenance(provenance: ImageProvenance | undefined, bytes: Uint8Array<ArrayBuffer>, trusted: ImageTrust): Promise<void> {
  if (provenance === undefined || provenance.keyId !== trusted.keyId) throw protocolError("image does not have trusted whole-image provenance");
  await verifyEd25519(trusted.publicKey.slice(), provenance.signature, bytes, "image");
}
