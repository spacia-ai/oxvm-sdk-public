/*!
 * Portions adapted from Node.js v24.18.1 lib/tls.js (rootCertificates, getCACertificates, setDefaultCACertificates).
 * Copyright Node.js contributors. All rights reserved.
 * Copyright Joyent, Inc. and other Node contributors. All rights reserved.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to
 * deal in the Software without restriction, including without limitation the
 * rights to use, copy, modify, merge, publish, distribute, sublicense, and/or
 * sell copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
 * FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS
 * IN THE SOFTWARE.
 */
import { MAX_TRUST_ANCHORS } from "../../../wasm/net/tls-limits.ts";
import { completeCaBlocks, MAX_NODE_CA_BYTES } from "../../android-node-ca.ts";
import { sha256 } from "@noble/hashes/sha2.js";
import { Buffer } from "buffer";
import { unavailableNodeApi } from "./node-capability.ts";
import { invalidInstance, invalidType, invalidValue, named, validateString } from "./node-util-validators.ts";

type Environment = () => Readonly<Record<string, string | undefined>>;
interface ImageCertificates {
  readonly kind?: "image";
  readonly readFile: (path: string) => string | undefined;
  readonly env: Environment;
}
type CaList = "bundled" | "system" | "extra";
/** Only the process owner can supply these digests. listSHA256 covers UTF-8 JSON.stringify of the original
 * Node's ordered PEM strings, including duplicate entries and each terminal newline. */
type CaSource = { readonly kind: "empty" }
  | { readonly kind: "pem"; readonly bytes: Uint8Array; readonly fileSHA256: string; readonly listSHA256: string; readonly system?: "file-and-directory" };
export interface NodeCaEvidence {
  /** Read the complete source within maxBytes. Missing evidence is distinct from a proven empty list. */
  readonly source: (list: CaList, maxBytes: number) => CaSource | undefined;
  /** Absent unless the original launch uses bundled roots plus the startup extra file. */
  readonly defaultPolicy?: "bundled-and-extra";
  readonly defaultWithExtraSHA256?: string;
}
type RuntimeCertificates = NodeCaEvidence & { readonly kind: "runtime"; readonly env: Environment };
export type TlsCertificatePorts = ImageCertificates | RuntimeCertificates;

/** An older Android descriptor can lack certificate evidence. A main process with no extra file at
 * startup has an empty extra list. A thread can inherit native extra roots despite a different environment. */
export function processCertificatePorts(metadata: { readonly target?: "android-arm64"; readonly isMainThread?: boolean },
  image: ImageCertificates, initial: Readonly<Record<string, string>>, evidence?: NodeCaEvidence): TlsCertificatePorts {
  if (metadata.target !== "android-arm64" && evidence === undefined) return image;
  const noExtra = metadata.isMainThread === true && (initial["NODE_EXTRA_CA_CERTS"] ?? "") === "";
  return { kind: "runtime", env: image.env,
    source: (list, maxBytes) => evidence?.source(list, maxBytes) ?? (list === "extra" && noExtra ? { kind: "empty" } : undefined),
    ...(evidence?.defaultWithExtraSHA256 === undefined ? {} : { defaultWithExtraSHA256: evidence.defaultWithExtraSHA256 }),
    ...(evidence?.defaultPolicy === undefined ? {} : { defaultPolicy: evidence.defaultPolicy }) };
}

/** A list of roots cannot qualify the executable, OpenSSL configuration or trust inputs of another process. */
export function requireTlsVerifier(source: TlsCertificatePorts["kind"], api: string): void {
  if (source === "runtime") unavailableNodeApi(api, { reason: "tls-verifier-unqualified" });
}
/** Where Linux distributions keep the CA bundle OpenSSL trusts. */
const BUNDLES = ["/etc/ssl/certs/ca-certificates.crt", "/etc/ssl/cert.pem"];
const BLOCK = /-----BEGIN CERTIFICATE-----([\s\S]*?)(-----END CERTIFICATE-----|$)/gu;

/** The DER certificates of a PEM text, as base64 without line breaks. A block without its end line is an error. */
function certificates(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(BLOCK)) {
    if (match[2] === "") throw Object.assign(new Error("error:04800066:PEM routines::bad end line"), { code: "ERR_OSSL_PEM_BAD_END_LINE" });
    const body = (match[1] ?? "").replace(/\s+/gu, "");
    // A certificate is a DER SEQUENCE; anything else between the lines is not one.
    if (/^[A-Za-z0-9+/]+={0,2}$/u.test(body) && body.length % 4 === 0 && Buffer.from(body.slice(0, 4), "base64")[0] === 0x30) found.push(body);
  }
  return found;
}
function pem(body: string, trailingNewline: boolean, columns: 64 | 72 = 64): string {
  return `-----BEGIN CERTIFICATE-----\n${body.match(columns === 72 ? /.{1,72}/gu : /.{1,64}/gu)?.join("\n") ?? ""}\n-----END CERTIFICATE-----${trailingNewline ? "\n" : ""}`;
}
function distinct(bodies: readonly string[]): string[] { return [...new Set(bodies)]; }

function digest(bytes: Uint8Array): string { return Buffer.from(sha256(bytes)).toString("hex"); }

/** Reconstruct only the representation the original Node vouched for. The PEM reader supplies candidate
 * strings. The independent list digest establishes their exact content and order. */
function runtimeList(ports: RuntimeCertificates, list: CaList, api: string): readonly string[] {
  const refuse = (reason: "ca-source-missing" | "ca-source-unreadable" | "ca-source-too-large" | "ca-file-digest" | "ca-source-format" | "ca-list-digest"): never =>
    unavailableNodeApi(api, { reason, list });
  let source: CaSource | undefined;
  try { source = ports.source(list, MAX_NODE_CA_BYTES); } catch { return refuse("ca-source-unreadable"); }
  if (source?.kind === "empty") return Object.freeze([]);
  if (source?.kind !== "pem") return refuse("ca-source-missing");
  const input = source.bytes;
  if (input.byteLength > MAX_NODE_CA_BYTES) return refuse("ca-source-too-large");
  const bytes = new Uint8Array(input);
  if (digest(bytes) !== source.fileSHA256) return refuse("ca-file-digest");
  let bodies: string[];
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    bodies = certificates(text);
    if (!completeCaBlocks(text, bodies.length)) return refuse("ca-source-format");
  }
  catch { return refuse("ca-source-format"); }
  const bundled = list === "bundled";
  const pems = bodies.map(body => pem(Buffer.from(body, "base64").toString("base64"), !bundled, bundled ? 72 : 64));
  // OpenSSL reads the same immutable file via its default filename and the sole directory entry.
  if (source.system === "file-and-directory") {
    if (list !== "system") return refuse("ca-source-format");
    if (pems.length * 2 > MAX_TRUST_ANCHORS) return refuse("ca-source-too-large");
    pems.push(...pems);
  }
  if (digest(Buffer.from(JSON.stringify(pems))) !== source.listSHA256) return refuse("ca-list-digest");
  return Object.freeze(pems);
}

/** Per-process certificate lists. A managed image supplies files. A qualified runtime supplies a separate
 * source for each list. Both serve frozen arrays and keep the installed default separate. */
export function createTlsCertificates(ports: TlsCertificatePorts): {
  rootCertificates: () => readonly string[];
  getCACertificates: (type?: unknown) => readonly string[];
  setDefaultCACertificates: (certs: unknown) => void;
  /** The list a program installed, or `undefined` while the image's own trust is in force. */
  userCertificates: () => readonly string[] | undefined;
} {
  let bundled: readonly string[] | undefined, system: readonly string[] | undefined, extra: readonly string[] | undefined, fallback: readonly string[] | undefined, user: readonly string[] | undefined;
  const read = (image: ImageCertificates, path: string): string | undefined => { try { return image.readFile(path); } catch { return undefined; } };
  const imageBundle = (image: ImageCertificates): string[] => {
    for (const path of BUNDLES) { const text = read(image, path); if (text !== undefined) return distinct(certificates(text)); }
    return [];
  };
  const get = "tls.getCACertificates";
  const bundledList = (api: string): readonly string[] => bundled ??= ports.kind === "runtime" ? runtimeList(ports, "bundled", api)
    : Object.freeze(imageBundle(ports).map(body => pem(body, false)));
  const systemList = (): readonly string[] => system ??= ports.kind === "runtime" ? runtimeList(ports, "system", get)
    : Object.freeze(imageBundle(ports).map(body => pem(body, true)));
  const extraList = (): readonly string[] => {
    if (extra !== undefined) return extra;
    if (ports.kind === "runtime") return extra = runtimeList(ports, "extra", get);
    const path = ports.env()["NODE_EXTRA_CA_CERTS"], text = path === undefined || path === "" ? undefined : read(ports, path);
    let bodies: string[];
    try { bodies = text === undefined ? [] : distinct(certificates(text)); } catch { bodies = []; }
    return extra = Object.freeze(bodies.map(body => pem(body, true)));
  };
  const defaultList = (): readonly string[] => {
    if (user !== undefined) return user;
    if (fallback !== undefined) return fallback;
    if (ports.kind === "runtime" && ports.defaultPolicy !== "bundled-and-extra") unavailableNodeApi(get, { reason: "ca-default-policy-unqualified" });
    const roots = bundledList(get), additions = (ports.env()["NODE_EXTRA_CA_CERTS"] ?? "") === "" ? [] : extraList();
    const list = [...roots, ...additions];
    if (ports.kind === "runtime" && additions.length > 0 && ports.defaultWithExtraSHA256 !== undefined && digest(Buffer.from(JSON.stringify(list))) !== ports.defaultWithExtraSHA256) {
      unavailableNodeApi(get, { reason: "ca-list-digest", list: "default" });
    }
    return fallback = Object.freeze(list);
  };
  const getCACertificates = named(function (...args: unknown[]): readonly string[] {
    const type = args[0] === undefined ? "default" : args[0];
    validateString(type, "type");
    if (type === "default") return defaultList();
    if (type === "bundled") return bundledList(get);
    if (type === "system") return systemList();
    if (type === "extra") return extraList();
    throw invalidValue("type", type);
  }, "getCACertificates");
  const setDefaultCACertificates = named(function (certs: unknown): void {
    if (!Array.isArray(certs)) throw invalidInstance("certs", "Array", certs);
    const items: unknown[] = certs, texts: string[] = [];
    for (const [index, item] of items.entries()) {
      if (typeof item !== "string" && !ArrayBuffer.isView(item)) throw invalidType(`certs[${String(index)}]`, "string or an instance of ArrayBufferView", item);
      if (ports.kind !== "runtime") texts.push(typeof item === "string" ? item : Buffer.from(new Uint8Array(item.buffer, item.byteOffset, item.byteLength)).toString("latin1"));
    }
    // A DER SEQUENCE header alone cannot establish that OpenSSL accepts an X.509 certificate.
    if (ports.kind === "runtime" && items.length > 0) unavailableNodeApi("tls.setDefaultCACertificates", { reason: "ca-install-unqualified" });
    const bodies = distinct(texts.flatMap(certificates));
    if (items.length > 0 && bodies.length === 0) throw Object.assign(new Error("No valid certificates found in the provided array"), { code: "ERR_CRYPTO_OPERATION_FAILED" });
    user = Object.freeze(bodies.map(body => pem(body, true)));
  }, "setDefaultCACertificates");
  return { rootCertificates: () => bundledList("tls.rootCertificates"), getCACertificates, setDefaultCACertificates, userCertificates: () => user };
}
