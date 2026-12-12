/**
 * Pure X.509 v1/v2/v3 DER & PEM parser, name/extension formatters, and host/email/IP matchers
 * for `crypto.X509Certificate`. Reuses the existing strict `DerReader` and PEM codecs.
 */
import { contextTag, DerReader, TAG } from "./node-crypto-asn1.ts";
import { pemDecode } from "./node-crypto-pem.ts";
import { invalidType, invalidValue } from "./node-util-validators.ts";

export interface RdnAttribute { readonly oid: string; readonly key: string; readonly value: string }
export interface SanEntries {
  readonly dns: readonly string[];
  readonly emails: readonly string[];
  readonly ips: readonly Uint8Array[];
  readonly formatted: string | undefined;
}
export interface InfoAccessResult {
  readonly formatted: string | undefined;
  readonly legacy: Record<string, string[]> | undefined;
}
export interface SignatureAlgInfo {
  readonly oid: string;
  readonly name: string | undefined;
  readonly digest: string | null | undefined;
  readonly pssSaltLength?: number;
}
export interface ParsedCertificate {
  readonly raw: Uint8Array;
  readonly tbsRaw: Uint8Array;
  readonly serialNumber: string;
  readonly signatureAlgorithmOid: string;
  readonly signatureAlgorithm: string | undefined;
  readonly signatureInfo: SignatureAlgInfo;
  readonly signatureBytes: Uint8Array;
  readonly issuerRaw: Uint8Array;
  readonly issuer: string;
  readonly issuerAttributes: readonly RdnAttribute[];
  readonly subjectRaw: Uint8Array;
  readonly subject: string;
  readonly subjectAttributes: readonly RdnAttribute[];
  readonly validFromDate: Date;
  readonly validToDate: Date;
  readonly validFrom: string;
  readonly validTo: string;
  readonly spkiRaw: Uint8Array;
  readonly ca: boolean;
  readonly keyUsage: readonly string[] | undefined;
  readonly san: SanEntries;
  readonly infoAccess: InfoAccessResult;
  readonly subjectKeyId: Uint8Array | undefined;
  readonly authorityKeyId: Uint8Array | undefined;
}

const ATTRIBUTE_OIDS: Readonly<Record<string, string>> = Object.freeze({
  "2.5.4.3": "CN",
  "2.5.4.4": "SN",
  "2.5.4.5": "serialNumber",
  "2.5.4.6": "C",
  "2.5.4.7": "L",
  "2.5.4.8": "ST",
  "2.5.4.9": "street",
  "2.5.4.10": "O",
  "2.5.4.11": "OU",
  "2.5.4.12": "title",
  "2.5.4.15": "businessCategory",
  "2.5.4.17": "postalCode",
  "2.5.4.42": "GN",
  "2.5.4.43": "initials",
  "2.5.4.46": "dnQualifier",
  "1.2.840.113549.1.9.1": "emailAddress",
  "0.9.2342.19200300.100.1.25": "DC",
  "0.9.2342.19200300.100.1.1": "UID",
  "1.3.6.1.4.1.311.60.2.1.1": "jurisdictionL",
  "1.3.6.1.4.1.311.60.2.1.2": "jurisdictionST",
  "1.3.6.1.4.1.311.60.2.1.3": "jurisdictionC",
});

const SIGNATURE_OIDS: Readonly<Record<string, { readonly name: string; readonly digest: string | null }>> = Object.freeze({
  "1.2.840.113549.1.1.4": { name: "md5WithRSAEncryption", digest: "md5" },
  "1.2.840.113549.1.1.5": { name: "sha1WithRSAEncryption", digest: "sha1" },
  "1.2.840.113549.1.1.11": { name: "sha256WithRSAEncryption", digest: "sha256" },
  "1.2.840.113549.1.1.12": { name: "sha384WithRSAEncryption", digest: "sha384" },
  "1.2.840.113549.1.1.13": { name: "sha512WithRSAEncryption", digest: "sha512" },
  "1.2.840.113549.1.1.14": { name: "sha224WithRSAEncryption", digest: "sha224" },
  "1.2.840.10045.4.1": { name: "ecdsa-with-SHA1", digest: "sha1" },
  "1.2.840.10045.4.3.1": { name: "ecdsa-with-SHA224", digest: "sha224" },
  "1.2.840.10045.4.3.2": { name: "ecdsa-with-SHA256", digest: "sha256" },
  "1.2.840.10045.4.3.3": { name: "ecdsa-with-SHA384", digest: "sha384" },
  "1.2.840.10045.4.3.4": { name: "ecdsa-with-SHA512", digest: "sha512" },
  "1.3.101.112": { name: "ED25519", digest: null },
  "1.3.101.113": { name: "ED448", digest: null },
});

const DIGEST_OIDS: Readonly<Record<string, string>> = Object.freeze({
  "1.3.14.3.2.26": "sha1",
  "2.16.840.1.101.3.4.2.1": "sha256",
  "2.16.840.1.101.3.4.2.2": "sha384",
  "2.16.840.1.101.3.4.2.3": "sha512",
  "2.16.840.1.101.3.4.2.4": "sha224",
});

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const utf8 = new TextDecoder("utf-8", { fatal: false });
const latin1 = new TextDecoder("iso-8859-1");

function osslError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

/** Converts PEM string or DER/PEM buffer input into raw DER certificate bytes. */
export function parseX509Input(input: unknown): Uint8Array {
  let bytes: Uint8Array;
  let text: string | undefined;
  if (typeof input === "string") {
    text = input;
    bytes = new TextEncoder().encode(input);
  } else if (ArrayBuffer.isView(input)) {
    bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  } else if (input instanceof ArrayBuffer) {
    bytes = new Uint8Array(input);
  } else {
    throw invalidType("buffer", "string or an instance of Buffer, TypedArray, or DataView", input);
  }
  if (bytes.length === 0) throw osslError("ERR_OSSL_PEM_NO_START_LINE", "error:0480006C:PEM routines::no start line");
  // Raw DER certificates always start with ASN.1 SEQUENCE (0x30).
  if (text === undefined && bytes[0] === TAG.sequence) {
    try {
      const probe = new DerReader(bytes);
      probe.read(TAG.sequence);
      probe.end();
      return bytes.slice();
    } catch {
      // Fall through to PEM attempt (matching OpenSSL's PEM-fallback diagnostic).
    }
  }
  const decodedText = text ?? utf8.decode(bytes);
  const block = pemDecode(decodedText, "CERTIFICATE", "TRUSTED CERTIFICATE", "X509 CERTIFICATE");
  if (block === undefined) {
    throw osslError("ERR_OSSL_PEM_NO_START_LINE", "error:0480006C:PEM routines::no start line");
  }
  return block.body.slice();
}

function decodeAsn1String(tag: number, content: Uint8Array): string {
  if (tag === 0x1e) { // BMPString (UTF-16BE)
    let out = "";
    for (let i = 0; i + 1 < content.length; i += 2) {
      out += String.fromCharCode(((content[i] ?? 0) << 8) | (content[i + 1] ?? 0));
    }
    return out;
  }
  if (tag === 0x1c) { // UniversalString (UTF-32BE)
    let out = "";
    for (let i = 0; i + 3 < content.length; i += 4) {
      const cp = (((content[i] ?? 0) << 24) | ((content[i + 1] ?? 0) << 16) | ((content[i + 2] ?? 0) << 8) | (content[i + 3] ?? 0)) >>> 0;
      out += String.fromCodePoint(cp);
    }
    return out;
  }
  if (tag === 0x14 || tag === 0x16 || tag === 0x13) return latin1.decode(content);
  return utf8.decode(content);
}

function escapeDnValue(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const ch = value.charAt(i);
    if (ch === "," || ch === "+" || ch === '"' || ch === "\\" || ch === "<" || ch === ">" || ch === ";") {
      out += `\\${ch}`;
    } else if (i === 0 && (ch === "#" || ch === " ")) {
      out += `\\${ch}`;
    } else if (i === value.length - 1 && ch === " ") {
      out += "\\ ";
    } else {
      out += ch;
    }
  }
  return out;
}

function parseName(rawBytes: Uint8Array): { readonly formatted: string; readonly attributes: readonly RdnAttribute[] } {
  const seq = new DerReader(rawBytes).sequence();
  const lines: string[] = [];
  const attributes: RdnAttribute[] = [];
  while (!seq.atEnd) {
    const rdn = seq.set();
    const parts: string[] = [];
    while (!rdn.atEnd) {
      const atv = rdn.sequence();
      const oid = atv.oid();
      const val = atv.read();
      atv.end();
      const key = ATTRIBUTE_OIDS[oid] ?? oid;
      const decoded = decodeAsn1String(val.tag, val.content);
      attributes.push({ oid, key, value: decoded });
      parts.push(`${key}=${escapeDnValue(decoded)}`);
    }
    lines.push(parts.join("+"));
  }
  return { formatted: lines.join("\n"), attributes };
}

function parseAsn1Time(reader: DerReader): Date {
  const item = reader.read();
  const str = latin1.decode(item.content);
  if (item.tag === 0x17) { // UTCTime: YYMMDDHHMMSSZ
    const match = /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?Z$/u.exec(str);
    if (match === null) throw osslError("ERR_OSSL_ASN1_INVALID_TIME_FORMAT", `Invalid UTCTime: ${str}`);
    const yy = Number(match[1]);
    const year = yy >= 50 ? 1900 + yy : 2000 + yy;
    return new Date(Date.UTC(year, Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]), Number(match[6] ?? "0")));
  }
  if (item.tag === 0x18) { // GeneralizedTime: YYYYMMDDHHMMSSZ
    const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?(?:\.\d+)?Z$/u.exec(str);
    if (match === null) throw osslError("ERR_OSSL_ASN1_INVALID_TIME_FORMAT", `Invalid GeneralizedTime: ${str}`);
    return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]), Number(match[6] ?? "0")));
  }
  throw osslError("ERR_OSSL_ASN1_WRONG_TAG", `Expected ASN.1 time tag, found 0x${item.tag.toString(16)}`);
}

/** OpenSSL `ASN1_TIME_print` format: `Mon DD HH:MM:SS YYYY GMT` (single-digit day space-padded). */
function formatOpenSslDate(date: Date): string {
  const mon = MONTHS[date.getUTCMonth()] ?? "Jan";
  const day = String(date.getUTCDate()).padStart(2, " ");
  const hh = String(date.getUTCHours()).padStart(2, "0");
  const mm = String(date.getUTCMinutes()).padStart(2, "0");
  const ss = String(date.getUTCSeconds()).padStart(2, "0");
  const yyyy = String(date.getUTCFullYear());
  return `${mon} ${day} ${hh}:${mm}:${ss} ${yyyy} GMT`;
}

function formatSerial(bytes: Uint8Array): string {
  // OpenSSL prints positive serials in uppercase hex without leading sign-pad 0x00.
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start += 1;
  let hex = "";
  for (let i = start; i < bytes.length; i += 1) {
    hex += (bytes[i] ?? 0).toString(16).toUpperCase().padStart(2, "0");
  }
  return hex;
}

function formatIpBytes(bytes: Uint8Array): string {
  if (bytes.length === 4) {
    return `${String(bytes[0])}.${String(bytes[1])}.${String(bytes[2])}.${String(bytes[3])}`;
  }
  if (bytes.length === 16) {
    const groups: string[] = [];
    for (let i = 0; i < 16; i += 2) {
      const word = ((bytes[i] ?? 0) << 8) | (bytes[i + 1] ?? 0);
      groups.push(word.toString(16).toUpperCase());
    }
    return groups.join(":");
  }
  return "<invalid>";
}

function formatGeneralName(tag: number, content: Uint8Array): { readonly label: string; readonly kind: "dns" | "email" | "ip" | "uri" | "other"; readonly text: string } {
  const num = tag & 0x1f;
  switch (num) {
    case 1: { const text = latin1.decode(content); return { label: `email:${text}`, kind: "email", text }; }
    case 2: { const text = latin1.decode(content); return { label: `DNS:${text}`, kind: "dns", text }; }
    case 6: { const text = latin1.decode(content); return { label: `URI:${text}`, kind: "uri", text }; }
    case 7: { const text = formatIpBytes(content); return { label: `IP Address:${text}`, kind: "ip", text }; }
    case 8: { const oid = new DerReader(Uint8Array.of(TAG.oid, content.length, ...content)).oid(); return { label: `Registered ID:${oid}`, kind: "other", text: oid }; }
    default: return { label: `othername:<unsupported>`, kind: "other", text: "" };
  }
}

function parseSignatureAlgorithm(reader: DerReader): SignatureAlgInfo {
  const oid = reader.oid();
  if (oid === "1.2.840.113549.1.1.10") { // rsassaPss
    let digest = "sha1";
    let saltLength = 20;
    if (!reader.atEnd) {
      const params = reader.sequence();
      const hashWrap = params.optionalExplicit(0);
      if (hashWrap !== undefined) {
        const hashSeq = hashWrap.sequence();
        digest = DIGEST_OIDS[hashSeq.oid()] ?? digest;
      }
      params.optionalExplicit(1); // maskGenAlgorithm
      const saltWrap = params.optionalExplicit(2);
      if (saltWrap !== undefined) saltLength = saltWrap.smallInteger();
      params.optionalExplicit(3); // trailerField
    }
    return { oid, name: "rsassaPss", digest, pssSaltLength: saltLength };
  }
  const known = SIGNATURE_OIDS[oid];
  return { oid, name: known?.name, digest: known?.digest };
}

function parseExtensions(extSeq: DerReader): {
  readonly ca: boolean;
  readonly keyUsage: readonly string[] | undefined;
  readonly san: SanEntries;
  readonly infoAccess: InfoAccessResult;
  readonly subjectKeyId: Uint8Array | undefined;
  readonly authorityKeyId: Uint8Array | undefined;
} {
  let ca = false;
  let keyUsage: string[] | undefined;
  const dns: string[] = [];
  const emails: string[] = [];
  const ips: Uint8Array[] = [];
  const sanLabels: string[] = [];
  const aiaLines: string[] = [];
  let legacyAia: Record<string, string[]> | undefined;
  let subjectKeyId: Uint8Array | undefined;
  let authorityKeyId: Uint8Array | undefined;

  while (!extSeq.atEnd) {
    const ext = extSeq.sequence();
    const oid = ext.oid();
    if (ext.peekTag() === 0x01) ext.read(0x01); // optional critical BOOLEAN
    const valueBytes = ext.octetString();
    ext.end();

    if (oid === "2.5.29.19") { // BasicConstraints
      const bc = new DerReader(valueBytes).sequence();
      if (bc.peekTag() === 0x01) {
        const boolVal = bc.read(0x01);
        ca = (boolVal.content[0] ?? 0) !== 0;
      }
    } else if (oid === "2.5.29.37") { // ExtendedKeyUsage
      const eku = new DerReader(valueBytes).sequence();
      keyUsage = [];
      while (!eku.atEnd) keyUsage.push(eku.oid());
    } else if (oid === "2.5.29.17") { // SubjectAltName
      const names = new DerReader(valueBytes).sequence();
      while (!names.atEnd) {
        const gn = names.read();
        const parsed = formatGeneralName(gn.tag, gn.content);
        sanLabels.push(parsed.label);
        if (parsed.kind === "dns") dns.push(parsed.text);
        else if (parsed.kind === "email") emails.push(parsed.text);
        else if (parsed.kind === "ip" && (gn.content.length === 4 || gn.content.length === 16)) ips.push(gn.content.slice());
      }
    } else if (oid === "1.3.6.1.5.5.7.1.1") { // AuthorityInfoAccess
      const seq = new DerReader(valueBytes).sequence();
      while (!seq.atEnd) {
        const desc = seq.sequence();
        const methodOid = desc.oid();
        const loc = desc.read();
        desc.end();
        const methodName = methodOid === "1.3.6.1.5.5.7.48.1" ? "OCSP"
          : methodOid === "1.3.6.1.5.5.7.48.2" ? "CA Issuers" : methodOid;
        const formattedLoc = formatGeneralName(loc.tag, loc.content);
        aiaLines.push(`${methodName} - ${formattedLoc.label}`);
        const colon = formattedLoc.label.indexOf(":");
        if (colon > 0) {
          const mapKey = `${methodName} - ${formattedLoc.label.slice(0, colon)}`;
          const mapVal = formattedLoc.label.slice(colon + 1);
          legacyAia ??= (() => { const map: Record<string, string[]> = {}; Object.setPrototypeOf(map, null); return map; })();
          const list = legacyAia[mapKey] ?? [];
          list.push(mapVal);
          legacyAia[mapKey] = list;
        }
      }
    } else if (oid === "2.5.29.14") { // SubjectKeyIdentifier
      subjectKeyId = new DerReader(valueBytes).octetString().slice();
    } else if (oid === "2.5.29.35") { // AuthorityKeyIdentifier
      const aki = new DerReader(valueBytes).sequence();
      if (aki.peekTag() === contextTag(0, false)) {
        authorityKeyId = aki.read(contextTag(0, false)).content.slice();
      }
    }
  }

  return {
    ca,
    keyUsage: keyUsage !== undefined && keyUsage.length > 0 ? keyUsage : undefined,
    san: { dns, emails, ips, formatted: sanLabels.length > 0 ? sanLabels.join(", ") : undefined },
    infoAccess: { formatted: aiaLines.length > 0 ? aiaLines.join("\n") : undefined, legacy: legacyAia },
    subjectKeyId,
    authorityKeyId,
  };
}

/** Parses DER bytes into a validated X.509 certificate structure. */
export function parseCertificate(der: Uint8Array): ParsedCertificate {
  const outer = new DerReader(der);
  const certSeq = outer.sequence();
  outer.end();

  const tbsItem = certSeq.read(TAG.sequence);
  const sigAlgSeq = certSeq.sequence();
  const signatureInfo = parseSignatureAlgorithm(sigAlgSeq);
  const signatureBytes = certSeq.bitString().slice();
  certSeq.end();

  const tbs = new DerReader(tbsItem.content);
  tbs.optionalExplicit(0); // version
  const serialNumber = formatSerial(tbs.integerBytes());
  tbs.read(TAG.sequence); // signature algorithm inside TBS
  const issuerItem = tbs.read(TAG.sequence);
  const validity = tbs.sequence();
  const validFromDate = parseAsn1Time(validity);
  const validToDate = parseAsn1Time(validity);
  validity.end();
  const subjectItem = tbs.read(TAG.sequence);
  const spkiItem = tbs.read(TAG.sequence);
  tbs.optional(contextTag(1, false)); // issuerUniqueID
  tbs.optional(contextTag(2, false)); // subjectUniqueID
  const extWrapper = tbs.optionalExplicit(3);
  const extensions = extWrapper !== undefined
    ? parseExtensions(extWrapper.sequence())
    : {
        ca: false,
        keyUsage: undefined,
        san: { dns: [], emails: [], ips: [], formatted: undefined },
        infoAccess: { formatted: undefined, legacy: undefined },
        subjectKeyId: undefined,
        authorityKeyId: undefined,
      };
  tbs.end();

  const issuer = parseName(issuerItem.raw);
  const subject = parseName(subjectItem.raw);

  return {
    raw: der,
    tbsRaw: tbsItem.raw.slice(),
    serialNumber,
    signatureAlgorithmOid: signatureInfo.oid,
    signatureAlgorithm: signatureInfo.name,
    signatureInfo,
    signatureBytes,
    issuerRaw: issuerItem.raw.slice(),
    issuer: issuer.formatted,
    issuerAttributes: issuer.attributes,
    subjectRaw: subjectItem.raw.slice(),
    subject: subject.formatted,
    subjectAttributes: subject.attributes,
    validFromDate,
    validToDate,
    validFrom: formatOpenSslDate(validFromDate),
    validTo: formatOpenSslDate(validToDate),
    spkiRaw: spkiItem.raw.slice(),
    ...extensions,
  };
}

export interface CheckHostOptions {
  readonly subject: "default" | "always" | "never";
  readonly wildcards: boolean;
  readonly partialWildcards: boolean;
  readonly multiLabelWildcards: boolean;
  readonly singleLabelSubdomains: boolean;
}

function matchDnsPattern(pattern: string, hostname: string, opts: CheckHostOptions): boolean {
  const pat = pattern.toLowerCase();
  const host = hostname.toLowerCase();
  if (pat === host) return true;
  if (!opts.wildcards || !pat.includes("*")) return false;
  const patLabels = pat.split(".");
  const hostLabels = host.split(".");
  if (patLabels.length < 2) return false;
  // Wildcard only permitted in leftmost label.
  if (patLabels.slice(1).some(label => label.includes("*"))) return false;
  const first = patLabels[0] ?? "";
  if (first !== "*" && !opts.partialWildcards) return false;
  if (first.indexOf("*") !== first.lastIndexOf("*")) return false;
  const tailLen = patLabels.length - 1;
  if (hostLabels.length < patLabels.length) return false;
  if (!opts.multiLabelWildcards && hostLabels.length !== patLabels.length) return false;
  for (let i = 1; i <= tailLen; i += 1) {
    if (patLabels[patLabels.length - i] !== hostLabels[hostLabels.length - i]) return false;
  }
  const matchedHead = hostLabels.slice(0, hostLabels.length - tailLen).join(".");
  if (first === "*") return matchedHead.length > 0;
  const star = first.indexOf("*");
  const prefix = first.slice(0, star);
  const suffix = first.slice(star + 1);
  return matchedHead.length >= prefix.length + suffix.length && matchedHead.startsWith(prefix) && matchedHead.endsWith(suffix);
}

/** Matches a hostname against SAN DNS entries and optionally subject CN per OpenSSL rules. */
export function matchCertificateHost(cert: ParsedCertificate, hostname: string, opts: CheckHostOptions): string | undefined {
  const normalized = hostname.endsWith(".") ? hostname.slice(0, -1) : hostname;
  if (normalized.length === 0) return undefined;
  for (const dns of cert.san.dns) {
    if (matchDnsPattern(dns, normalized, opts)) return dns;
  }
  const useSubject = opts.subject === "always" || (opts.subject === "default" && cert.san.dns.length === 0 && cert.san.ips.length === 0);
  if (useSubject) {
    for (const attr of cert.subjectAttributes) {
      if (attr.oid === "2.5.4.3" && matchDnsPattern(attr.value, normalized, opts)) return attr.value;
    }
  }
  return undefined;
}

/** Matches an email address against SAN rfc822Name entries and optionally subject emailAddress. */
export function matchCertificateEmail(cert: ParsedCertificate, email: string, subjectMode: "default" | "always" | "never"): string | undefined {
  const lower = email.toLowerCase();
  for (const entry of cert.san.emails) {
    if (entry.toLowerCase() === lower) return entry;
  }
  const useSubject = subjectMode === "always" || (subjectMode === "default" && cert.san.emails.length === 0);
  if (useSubject) {
    for (const attr of cert.subjectAttributes) {
      if (attr.oid === "1.2.840.113549.1.9.1" && attr.value.toLowerCase() === lower) return attr.value;
    }
  }
  return undefined;
}

function parseIpv4(ip: string): Uint8Array | undefined {
  const parts = ip.split(".");
  if (parts.length !== 4) return undefined;
  const out = new Uint8Array(4);
  for (let i = 0; i < 4; i += 1) {
    const part = parts[i] ?? "";
    if (!/^\d{1,3}$/u.test(part) || (part.length > 1 && part.startsWith("0"))) return undefined;
    const num = Number(part);
    if (num < 0 || num > 255) return undefined;
    out[i] = num;
  }
  return out;
}

function parseIpv6(ip: string): Uint8Array | undefined {
  if (!ip.includes(":")) return undefined;
  const halves = ip.split("::");
  if (halves.length > 2) return undefined;
  const parsePart = (text: string): number[] | undefined => {
    if (text === "") return [];
    const tokens = text.split(":");
    const words: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i] ?? "";
      if (i === tokens.length - 1 && token.includes(".")) {
        const v4 = parseIpv4(token);
        if (v4 === undefined) return undefined;
        words.push(((v4[0] ?? 0) << 8) | (v4[1] ?? 0), ((v4[2] ?? 0) << 8) | (v4[3] ?? 0));
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/u.test(token)) return undefined;
        words.push(Number.parseInt(token, 16));
      }
    }
    return words;
  };
  const left = parsePart(halves[0] ?? "");
  const right = halves.length === 2 ? parsePart(halves[1] ?? "") : [];
  if (left === undefined || right === undefined) return undefined;
  if (halves.length === 1 && left.length !== 8) return undefined;
  if (halves.length === 2 && left.length + right.length >= 8) return undefined;
  const zeros = 8 - left.length - right.length;
  const full = [...left, ...new Array<number>(zeros).fill(0), ...right];
  const out = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    const w = full[i] ?? 0;
    out[i * 2] = (w >> 8) & 0xff;
    out[i * 2 + 1] = w & 0xff;
  }
  return out;
}

/** Parses an IPv4 or IPv6 literal into 4 or 16 bytes, throwing ERR_INVALID_ARG_VALUE if malformed. */
export function parseIpBytes(ip: string): Uint8Array {
  const parsed = parseIpv4(ip) ?? parseIpv6(ip);
  if (parsed === undefined) throw invalidValue("ip", ip, "Invalid IP");
  return parsed;
}
