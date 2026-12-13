import { Buffer } from "buffer/";
import { describe, expect, it } from "vitest";
import controls from "./node-crypto-x509.controls.json" with { type: "json" };
import { createCryptoKeys } from "./node-crypto-keys.ts";
import { createCryptoSign } from "./node-crypto-sign.ts";
import { createCryptoX509 } from "./node-crypto-x509.ts";

const ports = {
  retain: () => () => undefined,
  dispatch: (fn: () => void) => { queueMicrotask(fn); },
};

function setup() {
  const keys = createCryptoKeys();
  const sign = createCryptoSign(ports, keys);
  const { X509Certificate } = createCryptoX509({ keys, verify: sign.verify });
  return { keys, X509Certificate };
}

describe("crypto.X509Certificate", () => {
  it("matches Node 24 golden outputs on RSA CA, ECDSA P-256 leaf, and Ed25519 certs", () => {
    const { keys, X509Certificate } = setup();
    const ca = new X509Certificate(controls.ca.pem);
    const leaf = new X509Certificate(controls.leaf.pem);
    const ed = new X509Certificate(controls.ed.pem);

    for (const [cert, expected] of [
      [ca, controls.ca.fields],
      [leaf, controls.leaf.fields],
      [ed, controls.ed.fields],
    ] as const) {
      expect(cert.subject).toBe(expected.subject);
      expect(cert.issuer).toBe(expected.issuer);
      expect(cert.serialNumber).toBe(expected.serialNumber);
      expect(cert.validFrom).toBe(expected.validFrom);
      expect(cert.validTo).toBe(expected.validTo);
      expect(cert.validFromDate.toISOString()).toBe(expected.validFromDate);
      expect(cert.validToDate.toISOString()).toBe(expected.validToDate);
      expect(cert.fingerprint).toBe(expected.fingerprint);
      expect(cert.fingerprint256).toBe(expected.fingerprint256);
      expect(cert.fingerprint512).toBe(expected.fingerprint512);
      expect(cert.ca).toBe(expected.ca);
      expect(cert.keyUsage ?? null).toEqual(expected.keyUsage);
      expect(cert.subjectAltName ?? null).toBe(expected.subjectAltName);
      expect(cert.infoAccess ?? null).toBe(expected.infoAccess);
      expect(cert.signatureAlgorithm).toBe(expected.signatureAlgorithm);
      expect(cert.signatureAlgorithmOid).toBe(expected.signatureAlgorithmOid);
      expect(cert.issuerCertificate).toBeUndefined();
      expect(cert.toString()).toBe(expected.toString);
      expect(cert.toJSON()).toBe(expected.toString);

      // Raw DER round-trip matches PEM parse byte-for-byte.
      const fromDer = new X509Certificate(cert.raw);
      expect(fromDer.fingerprint256).toBe(expected.fingerprint256);
      expect(Buffer.isBuffer(fromDer.raw)).toBe(true);

      // Legacy object fields match Node 24.
      const legacy = cert.toLegacyObject();
      expect(legacy["subject"]).toEqual(expected.legacy.subject);
      expect(legacy["issuer"]).toEqual(expected.legacy.issuer);
      expect(legacy["subjectaltname"] ?? null).toBe(expected.legacy.subjectaltname);
      expect(legacy["infoAccess"] ?? null).toEqual(expected.legacy.infoAccess);
      expect(legacy["ca"]).toBe(expected.legacy.ca);
      expect(legacy["bits"]).toBe("bits" in expected.legacy ? expected.legacy.bits : undefined);
      expect(legacy["valid_from"]).toBe(expected.legacy.valid_from);
      expect(legacy["valid_to"]).toBe(expected.legacy.valid_to);
      expect(legacy["fingerprint"]).toBe(expected.legacy.fingerprint);
      expect(legacy["fingerprint256"]).toBe(expected.legacy.fingerprint256);
      expect(legacy["fingerprint512"]).toBe(expected.legacy.fingerprint512);
      expect(legacy["ext_key_usage"] ?? null).toEqual(expected.legacy.ext_key_usage);
      expect(legacy["serialNumber"]).toBe(expected.legacy.serialNumber);
      expect(legacy["asn1Curve"] ?? null).toBe(expected.legacy.asn1Curve);
      expect(legacy["nistCurve"] ?? null).toBe(expected.legacy.nistCurve);
      expect(legacy["modulus"] ?? null).toBe(expected.legacy.modulus);
      expect(legacy["exponent"] ?? null).toBe(expected.legacy.exponent);
    }

    // Hostname, email, IP, issuer, private-key, and signature checks match Node 24.
    const c = controls.leaf.checks;
    expect(leaf.checkHost("api.example.com")).toBe(c.hostExact);
    expect(leaf.checkHost("API.EXAMPLE.COM")).toBe(c.hostCase);
    expect(leaf.checkHost("foo.sub.example.com")).toBe(c.hostWildcard);
    expect(leaf.checkHost("a.b.sub.example.com") ?? null).toBe(c.hostWildcardDeep);
    expect(leaf.checkHost("foo.sub.example.com", { wildcards: false }) ?? null).toBe(c.hostWildcardDisabled);
    expect(leaf.checkHost("foo.sub.example.com", { partialWildcards: false })).toBe(c.hostPartialDisabled);
    expect(leaf.checkHost("a.b.sub.example.com", { multiLabelWildcards: true }) ?? null).toBe(c.hostMultiLabel);
    expect(leaf.checkHost("other.example.com") ?? null).toBe(c.hostMiss);
    expect(leaf.checkHost("api.example.com", { subject: "never" })).toBe(c.hostSubjectIgnore);
    expect(leaf.checkEmail("admin@example.com")).toBe(c.emailSan);
    expect(leaf.checkEmail("nobody@example.com") ?? null).toBe(c.emailMiss);
    expect(leaf.checkEmail("ops@example.com") ?? null).toBe(c.emailCn);
    expect(leaf.checkEmail("ops@example.com", { subject: "always" })).toBe("ops@example.com");
    expect(leaf.checkIP("127.0.0.1")).toBe(c.ip4Hit);
    expect(leaf.checkIP("10.0.0.1") ?? null).toBe(c.ip4Miss);
    expect(leaf.checkIP("2001:db8::1")).toBe(c.ip6Hit);
    expect(leaf.checkIP("2001:0db8:0000:0000:0000:0000:0000:0001")).toBe(c.ip6Full);
    expect(leaf.checkIP("::1") ?? null).toBe(c.ip6Miss);

    expect(leaf.checkIssued(ca)).toBe(c.issuedByCa);
    expect(leaf.checkIssued(leaf)).toBe(c.issuedBySelf);
    expect(ca.checkIssued(ca)).toBe(true);
    expect(leaf.verify(ca.publicKey)).toBe(c.verifyByCa);
    expect(leaf.verify(leaf.publicKey)).toBe(c.verifyByLeaf);
    expect(ca.verify(ca.publicKey)).toBe(true);
    expect(leaf.checkPrivateKey(keys.createPrivateKey(controls.leaf.keyPem))).toBe(c.privateKeyMatch);
    expect(leaf.checkPrivateKey(keys.createPrivateKey(controls.ca.keyPem))).toBe(c.privateKeyMismatch);

    expect(ed.verify(ed.publicKey)).toBe(controls.ed.checks.verifySelf);
    expect(ed.verify(ca.publicKey)).toBe(controls.ed.checks.verifyWrong);
    expect(ed.checkPrivateKey(keys.createPrivateKey(controls.ed.keyPem))).toBe(controls.ed.checks.privateKeyMatch);
    expect(ed.checkHost("ed25519.local")).toBe(controls.ed.checks.hostHit);
  });

  it("enforces Node 24 argument and error types on invalid inputs", () => {
    const { keys, X509Certificate } = setup();
    const leaf = new X509Certificate(controls.leaf.pem);
    const leafPriv = keys.createPrivateKey(controls.leaf.keyPem);

    expect(() => new X509Certificate(123)).toThrow(expect.objectContaining({ name: "TypeError", code: "ERR_INVALID_ARG_TYPE" }));
    expect(() => new X509Certificate(Buffer.from([1, 2, 3]))).toThrow(expect.objectContaining({ code: "ERR_OSSL_PEM_NO_START_LINE" }));
    expect(() => leaf.verify("bad")).toThrow(expect.objectContaining({ name: "TypeError", code: "ERR_INVALID_ARG_TYPE" }));
    expect(() => leaf.verify(leafPriv)).toThrow(expect.objectContaining({ name: "TypeError", code: "ERR_INVALID_ARG_VALUE" }));
    expect(() => leaf.checkPrivateKey("bad")).toThrow(expect.objectContaining({ name: "TypeError", code: "ERR_INVALID_ARG_TYPE" }));
    expect(() => leaf.checkPrivateKey(leaf.publicKey)).toThrow(expect.objectContaining({ name: "TypeError", code: "ERR_INVALID_ARG_VALUE" }));
    expect(() => leaf.checkIssued({})).toThrow(expect.objectContaining({ name: "TypeError", code: "ERR_INVALID_ARG_TYPE" }));
    expect(() => leaf.checkHost(123)).toThrow(expect.objectContaining({ name: "TypeError", code: "ERR_INVALID_ARG_TYPE" }));
    expect(() => leaf.checkEmail(123)).toThrow(expect.objectContaining({ name: "TypeError", code: "ERR_INVALID_ARG_TYPE" }));
    expect(() => leaf.checkIP(123)).toThrow(expect.objectContaining({ name: "TypeError", code: "ERR_INVALID_ARG_TYPE" }));
    expect(() => leaf.checkIP("not-an-ip")).toThrow(expect.objectContaining({ name: "TypeError", code: "ERR_INVALID_ARG_VALUE" }));
  });
});
