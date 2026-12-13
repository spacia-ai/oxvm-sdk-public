/**
 * Pure TypeScript implementation of Node 24's `crypto.X509Certificate` over the existing
 * ASN.1, PEM, KeyObject, hash, and signature verification owners.
 */
import { equalBytes } from "@noble/curves/utils.js";
import { Buffer } from "buffer/";
import { CURVES } from "./node-crypto-key-model.ts";
import type { createCryptoKeys, KeyObject } from "./node-crypto-keys.ts";
import { digestFor } from "./node-crypto-misc.ts";
import { pemEncode } from "./node-crypto-pem.ts";
import { RSA_PADDING } from "./node-crypto-sign-rsa.ts";
import {
  type CheckHostOptions, matchCertificateEmail, matchCertificateHost,
  type ParsedCertificate, parseCertificate, parseIpBytes, parseX509Input,
} from "./node-crypto-x509-parse.ts";
import { invalidInstance, invalidType, invalidValue, validateString } from "./node-util-validators.ts";

type Keys = ReturnType<typeof createCryptoKeys>;
type VerifyFn = (algorithm?: unknown, data?: unknown, key?: unknown, signature?: unknown) => boolean | undefined;

export interface CryptoX509Deps {
  readonly keys: Keys;
  readonly verify: VerifyFn;
}

function fingerprintOf(algorithm: "sha1" | "sha256" | "sha512", raw: Uint8Array): string {
  const digest = digestFor(algorithm);
  if (digest === undefined || digest.kind !== "fixed") throw new TypeError(`Missing ${algorithm} digest`);
  const hash = digest.hash(raw);
  const parts: string[] = [];
  for (const byte of hash) parts.push(byte.toString(16).toUpperCase().padStart(2, "0"));
  return parts.join(":");
}

function toLegacyDnObject(attrs: readonly { readonly key: string; readonly value: string }[]): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  Object.setPrototypeOf(out, null);
  for (const { key, value } of attrs) {
    const existing = out[key];
    if (existing === undefined) out[key] = value;
    else if (Array.isArray(existing)) existing.push(value);
    else out[key] = [existing, value];
  }
  return out;
}

function readBooleanOption(options: Record<string, unknown>, name: string, fallback: boolean): boolean {
  const val = options[name];
  if (val === undefined) return fallback;
  if (typeof val !== "boolean") throw invalidType(`options.${name}`, "boolean", val);
  return val;
}

function readSubjectOption(options: Record<string, unknown>): "default" | "always" | "never" {
  const val = options["subject"];
  if (val === undefined) return "default";
  if (val === "default" || val === "always" || val === "never") return val;
  throw invalidValue("options.subject", val);
}

function readOptionsObject(options: unknown): Record<string, unknown> {
  if (options === undefined) return {};
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw invalidType("options", "Object", options);
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(options)) out[key] = Reflect.get(options, key);
  return out;
}

function hexWithoutLeadingZero(value: bigint): string {
  const hex = value.toString(16).toUpperCase();
  return hex.length % 2 === 1 ? `0${hex}` : hex;
}

function bitLengthOf(value: bigint): number {
  return value === 0n ? 0 : value.toString(2).length;
}

export interface X509CertificateInstance {
  readonly raw: Buffer;
  readonly subject: string;
  readonly issuer: string;
  readonly subjectAltName: string | undefined;
  readonly infoAccess: string | undefined;
  readonly validFrom: string;
  readonly validTo: string;
  readonly validFromDate: Date;
  readonly validToDate: Date;
  readonly serialNumber: string;
  readonly signatureAlgorithm: string | undefined;
  readonly signatureAlgorithmOid: string;
  readonly ca: boolean;
  readonly issuerCertificate: X509CertificateInstance | undefined;
  readonly keyUsage: string[] | undefined;
  readonly fingerprint: string;
  readonly fingerprint256: string;
  readonly fingerprint512: string;
  readonly publicKey: KeyObject;
  checkHost(name: unknown, options?: unknown): string | undefined;
  checkEmail(email: unknown, options?: unknown): string | undefined;
  checkIP(ip: unknown): string | undefined;
  checkIssued(otherCert: unknown): boolean;
  checkPrivateKey(pkey: unknown): boolean;
  verify(pkey: unknown): boolean;
  toString(): string;
  toJSON(): string;
  toLegacyObject(): Record<string, unknown>;
}

export interface CryptoX509Exports {
  readonly X509Certificate: new (buffer: unknown) => X509CertificateInstance;
}

/** Creates the `crypto.X509Certificate` constructor wired to the process's crypto owners. */
export function createCryptoX509({ keys, verify }: CryptoX509Deps): CryptoX509Exports {
  let parseStateOf: (value: unknown) => ParsedCertificate;

  class X509Certificate {
    readonly #parsed: ParsedCertificate;
    #publicKey: KeyObject | undefined;
    #fp1: string | undefined;
    #fp256: string | undefined;
    #fp512: string | undefined;

    static {
      parseStateOf = (value: unknown): ParsedCertificate => {
        if (typeof value !== "object" || value === null || !(#parsed in value)) {
          throw invalidInstance("otherCert", "X509Certificate", value);
        }
        return value.#parsed;
      };
    }

    constructor(buffer: unknown) {
      const der = parseX509Input(buffer);
      this.#parsed = parseCertificate(der);
    }

    get raw(): Buffer { return Buffer.from(this.#parsed.raw); }
    get subject(): string { return this.#parsed.subject; }
    get issuer(): string { return this.#parsed.issuer; }
    get subjectAltName(): string | undefined { return this.#parsed.san.formatted; }
    get infoAccess(): string | undefined { return this.#parsed.infoAccess.formatted; }
    get validFrom(): string { return this.#parsed.validFrom; }
    get validTo(): string { return this.#parsed.validTo; }
    get validFromDate(): Date { return new Date(this.#parsed.validFromDate.getTime()); }
    get validToDate(): Date { return new Date(this.#parsed.validToDate.getTime()); }
    get serialNumber(): string { return this.#parsed.serialNumber; }
    get signatureAlgorithm(): string | undefined { return this.#parsed.signatureAlgorithm; }
    get signatureAlgorithmOid(): string { return this.#parsed.signatureAlgorithmOid; }
    get ca(): boolean { return this.#parsed.ca; }
    get issuerCertificate(): X509Certificate | undefined { return undefined; }
    get keyUsage(): string[] | undefined {
      return this.#parsed.keyUsage === undefined ? undefined : [...this.#parsed.keyUsage];
    }

    get fingerprint(): string { return this.#fp1 ??= fingerprintOf("sha1", this.#parsed.raw); }
    get fingerprint256(): string { return this.#fp256 ??= fingerprintOf("sha256", this.#parsed.raw); }
    get fingerprint512(): string { return this.#fp512 ??= fingerprintOf("sha512", this.#parsed.raw); }

    get publicKey(): KeyObject {
      return this.#publicKey ??= keys.createPublicKey({
        key: Buffer.from(this.#parsed.spkiRaw),
        format: "der",
        type: "spki",
      });
    }

    checkHost(name: unknown, options?: unknown): string | undefined {
      validateString(name, "name");
      const rawOpts = readOptionsObject(options);
      const opts: CheckHostOptions = {
        subject: readSubjectOption(rawOpts),
        wildcards: readBooleanOption(rawOpts, "wildcards", true),
        partialWildcards: readBooleanOption(rawOpts, "partialWildcards", true),
        multiLabelWildcards: readBooleanOption(rawOpts, "multiLabelWildcards", false),
        singleLabelSubdomains: readBooleanOption(rawOpts, "singleLabelSubdomains", false),
      };
      return matchCertificateHost(this.#parsed, name, opts);
    }

    checkEmail(email: unknown, options?: unknown): string | undefined {
      validateString(email, "email");
      const rawOpts = readOptionsObject(options);
      return matchCertificateEmail(this.#parsed, email, readSubjectOption(rawOpts));
    }

    checkIP(ip: unknown): string | undefined {
      validateString(ip, "ip");
      const target = parseIpBytes(ip);
      for (const entry of this.#parsed.san.ips) {
        if (entry.length === target.length && equalBytes(entry, target)) return ip;
      }
      return undefined;
    }

    checkIssued(otherCert: unknown): boolean {
      const other = parseStateOf(otherCert);
      if (this.#parsed.issuerRaw.length !== other.subjectRaw.length) return false;
      if (!equalBytes(this.#parsed.issuerRaw, other.subjectRaw)) return false;
      if (this.#parsed.authorityKeyId !== undefined && other.subjectKeyId !== undefined) {
        if (this.#parsed.authorityKeyId.length !== other.subjectKeyId.length) return false;
        if (!equalBytes(this.#parsed.authorityKeyId, other.subjectKeyId)) return false;
      }
      return true;
    }

    checkPrivateKey(pkey: unknown): boolean {
      if (!(pkey instanceof keys.KeyObject)) throw invalidInstance("pkey", "KeyObject", pkey);
      if (pkey.type !== "private") throw invalidValue("pkey", pkey);
      try {
        const derived = keys.createPublicKey(pkey);
        return derived.equals(this.publicKey);
      } catch {
        return false;
      }
    }

    verify(pkey: unknown): boolean {
      if (!(pkey instanceof keys.KeyObject)) throw invalidInstance("pkey", "KeyObject", pkey);
      if (pkey.type !== "public") throw invalidValue("pkey", pkey);
      const { signatureInfo, tbsRaw, signatureBytes } = this.#parsed;
      if (signatureInfo.digest === undefined) return false;
      try {
        const keyInput = signatureInfo.pssSaltLength !== undefined
          ? { key: pkey, padding: RSA_PADDING.pss, saltLength: signatureInfo.pssSaltLength }
          : pkey;
        return verify(signatureInfo.digest, Buffer.from(tbsRaw), keyInput, Buffer.from(signatureBytes)) === true;
      } catch {
        return false;
      }
    }

    toString(): string { return pemEncode("CERTIFICATE", this.#parsed.raw); }
    toJSON(): string { return this.toString(); }

    toLegacyObject(): Record<string, unknown> {
      const out: Record<string, unknown> = {
        subject: toLegacyDnObject(this.#parsed.subjectAttributes),
        issuer: toLegacyDnObject(this.#parsed.issuerAttributes),
        ...(this.#parsed.san.formatted !== undefined ? { subjectaltname: this.#parsed.san.formatted } : {}),
        ...(this.#parsed.infoAccess.legacy !== undefined ? { infoAccess: this.#parsed.infoAccess.legacy } : {}),
        ca: this.#parsed.ca,
        valid_from: this.#parsed.validFrom,
        valid_to: this.#parsed.validTo,
        fingerprint: this.fingerprint,
        fingerprint256: this.fingerprint256,
        fingerprint512: this.fingerprint512,
        ...(this.#parsed.keyUsage !== undefined ? { ext_key_usage: [...this.#parsed.keyUsage] } : {}),
        serialNumber: this.#parsed.serialNumber,
        raw: this.raw,
      };
      try {
        const { material } = keys.keyFromInput(this.publicKey, "public");
        if (material.kind === "rsa" || material.kind === "rsa-pss") {
          out["modulus"] = hexWithoutLeadingZero(material.n);
          out["exponent"] = `0x${material.e.toString(16)}`;
          out["bits"] = bitLengthOf(material.n);
        } else if (material.kind === "ec") {
          out["pubkey"] = Buffer.from(material.point);
          out["bits"] = CURVES[material.namedCurve].size * 8;
          out["asn1Curve"] = material.namedCurve;
          if (material.namedCurve !== "secp256k1") out["nistCurve"] = CURVES[material.namedCurve].jwk;
        }
      } catch {
        // Unsupported or non-standard SPKI omits legacy key fields.
      }
      return out;
    }
  }

  Object.defineProperty(X509Certificate.prototype, Symbol.toStringTag, { configurable: true, value: "X509Certificate" });
  return { X509Certificate };
}
