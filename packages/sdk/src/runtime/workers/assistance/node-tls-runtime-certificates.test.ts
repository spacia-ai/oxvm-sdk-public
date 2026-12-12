import { Buffer } from "node:buffer";
import { createHash, X509Certificate } from "node:crypto";
import { rootCertificates } from "node:tls";
import { expect, it } from "vitest";
import { nativeServiceFixture } from "./native-service.test-support.ts";
import { loaderOver, tree } from "./node-module.test-support.ts";
import { createNodeHttp2 } from "./node-http2.ts";
import { createTlsServers } from "./node-tls-server.ts";
import { assistedServers } from "./node-tls-server.test-support.ts";
import { createTlsCertificates, processCertificatePorts } from "./node-tls-certificates.ts";
import { createNodeTls, tlsOptions } from "./node-tls.ts";

type List = "bundled" | "system" | "extra";
const sha = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");
// These roots come from the test runner's Node. The SDK must preserve its exact PEM strings.
const bundled = rootCertificates;
const extra = bundled.map(cert => new X509Certificate(cert).toString());
// Guest files can use a third representation. Neither API can return these blocks verbatim.
const fileBlocks = bundled.map(cert => {
  const base64 = new X509Certificate(cert).raw.toString("base64");
  return `-----BEGIN CERTIFICATE-----\n${base64.match(/.{1,76}/gu)?.join("\n") ?? ""}\n-----END CERTIFICATE-----`;
});
const bytes = Buffer.from(`# input bundle\n${fileBlocks.join("\n")}\n`);
function pem(list: readonly string[], input: Uint8Array = bytes) {
  return { kind: "pem" as const, bytes: input, fileSHA256: sha(input), listSHA256: sha(JSON.stringify(list)) };
}
const empty = { kind: "empty" as const };
function sources(source: (list: List) => ReturnType<typeof pem> | typeof empty | undefined, env: Record<string, string> = {}) {
  return { kind: "runtime" as const, source, env: () => env,
    // A readable conventional CA file must never become evidence of Node's trust configuration.
    readFile: () => bundled.join("\n") };
}
const missing = { code: "FEATURE_NOT_AVAILABLE" };
function refusal(action: () => unknown): unknown {
  try { action(); } catch (error) { return error; }
  throw new Error("Expected a certificate refusal");
}

it("requires a runtime source for each CA list and a separate policy for default", () => {
  const unknown = createTlsCertificates(sources(() => undefined));
  for (const kind of ["bundled", "default", "extra", "system"]) expect(() => unknown.getCACertificates(kind), kind).toThrow(expect.objectContaining(missing));
  expect(() => unknown.rootCertificates()).toThrow(expect.objectContaining(missing));
  const onlyBundled = createTlsCertificates(sources(kind => kind === "bundled" ? pem(bundled) : undefined));
  expect(onlyBundled.rootCertificates()).toEqual(bundled);
  expect(() => onlyBundled.getCACertificates()).toThrow(expect.objectContaining(missing));
});

it("keeps the original runtime's PEMs, order, duplicates and array identities above the TLS argument limit", () => {
  expect(bytes.byteLength).toBeGreaterThan(65536);
  const observed: List[] = [];
  const env = { NODE_EXTRA_CA_CERTS: "/roots.pem" };
  const ports = processCertificatePorts({ target: "android-arm64", isMainThread: true }, { env: () => env, readFile: () => undefined }, env, {
    defaultPolicy: "bundled-and-extra",
    source: kind => {
      observed.push(kind);
      return kind === "bundled" ? pem(bundled) : kind === "extra" ? pem(extra) : empty;
    },
  });
  const lists = createTlsCertificates(ports);
  expect(observed).toEqual([]);
  expect(lists.rootCertificates()).toEqual(bundled);
  expect(lists.getCACertificates("bundled")).toBe(lists.rootCertificates());
  expect(lists.getCACertificates("extra")).toEqual(extra);
  expect(lists.getCACertificates("system")).toEqual([]);
  const defaults = lists.getCACertificates();
  expect(defaults).toEqual([...bundled, ...extra]);
  expect(defaults).toBe(lists.getCACertificates("default"));
  expect(defaults).not.toBe(lists.rootCertificates());
  for (const kind of ["bundled", "system", "extra", "default"]) expect(Object.isFrozen(lists.getCACertificates(kind))).toBe(true);
  expect(observed).toEqual(["bundled", "extra", "system"]);
});

it("reconstructs both Node representations from the same PEM file with CRLF line endings", () => {
  const input = Buffer.from(bytes.toString().replaceAll("\n", "\r\n"));
  const qualified = createTlsCertificates(sources(kind => kind === "bundled" ? pem(bundled, input) : pem(extra, input)));
  const roots = qualified.rootCertificates(), additions = qualified.getCACertificates("extra");
  expect(roots).toEqual(bundled);
  expect(additions).toEqual(extra);
  for (const [index, raw] of fileBlocks.entries()) {
    expect(roots[index]).not.toBe(raw);
    expect(additions[index]).not.toBe(`${raw}\n`);
    expect(roots[index]?.endsWith("\n")).toBe(false);
    expect(additions[index]?.endsWith("\n")).toBe(true);
  }
});

it("serializes the decoded certificate even when the file has different base64 padding bits", () => {
  const root = bundled.find(cert => new X509Certificate(cert).raw.byteLength % 3 !== 0);
  if (root === undefined) throw new Error("Missing test root with padded base64");
  const x509 = new X509Certificate(root), alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const body = x509.raw.toString("base64");
  const variant = body.replace(/([A-Za-z0-9+/])(=+)$/u, (_match: string, last: string, pad: string) => alphabet.charAt(alphabet.indexOf(last) + 1) + pad);
  expect(variant).not.toBe(body);
  const input = Buffer.from(`-----BEGIN CERTIFICATE-----\n${variant.match(/.{1,76}/gu)?.join("\n") ?? ""}\n-----END CERTIFICATE-----\n`);
  const parsed = new X509Certificate(input);
  expect(parsed.raw).toEqual(x509.raw);
  const lists = createTlsCertificates(sources(kind => pem(kind === "bundled" ? [root] : [parsed.toString()], input)));
  expect(lists.rootCertificates()).toEqual([root]);
  expect(lists.getCACertificates("extra")).toEqual([parsed.toString()]);
});

it("uses the startup extra source even if the program changes its environment before the first query", () => {
  const env = { NODE_EXTRA_CA_CERTS: "/startup" };
  const cert = extra[0];
  if (cert === undefined) throw new Error("Missing Node test root");
  const pair = [cert, cert], input = Buffer.from(pair.join("\n"));
  const ports = { ...sources(kind => kind === "extra" ? pem(pair, input) : empty, env), defaultPolicy: "bundled-and-extra" as const };
  const first = createTlsCertificates(ports);
  env.NODE_EXTRA_CA_CERTS = "/changed";
  expect(first.getCACertificates("extra")).toEqual(pair);
  expect(first.getCACertificates()).toEqual(pair);
  const second = createTlsCertificates(ports);
  env.NODE_EXTRA_CA_CERTS = "";
  expect(second.getCACertificates()).toEqual([]);
  expect(second.getCACertificates("extra")).toEqual(pair);
  expect(first.getCACertificates()).toEqual(pair);
});

it("rejects changed source bytes, wrong PEM formatting, reordered or incomplete lists, and oversized input", () => {
  const valid = pem(bundled);
  for (const [invalid, reason] of [
    [{ ...valid, bytes: Buffer.concat([bytes, Buffer.from("\n")]) }, "ca-file-digest"],
    [pem(extra), "ca-list-digest"], [pem([...bundled].reverse()), "ca-list-digest"], [pem(bundled.slice(1)), "ca-list-digest"],
    [pem(bundled, Buffer.concat([Buffer.alloc(2 * 1024 * 1024, 32), bytes])), "ca-source-too-large"],
    [pem(bundled, Buffer.from("-----BEGIN CERTIFICATE-----")), "ca-source-format"],
    [pem(bundled, Buffer.concat([bytes, Buffer.from("# -----END CERTIFICATE-----\n")])), "ca-source-format"],
    [pem([], Buffer.from("# no certificate blocks\n")), "ca-source-format"],
  ] as const) {
    const lists = createTlsCertificates(sources(() => invalid));
    expect(refusal(lists.rootCertificates)).toMatchObject({ ...missing, detail: { reason, list: "bundled" } });
  }
});

it("does not use its local PEM parser to install unqualified Android trust", () => {
  const lists = createTlsCertificates(sources(() => undefined));
  const fake = "-----BEGIN CERTIFICATE-----\nMAA=\n-----END CERTIFICATE-----"; // Empty ASN.1 SEQUENCE.
  lists.setDefaultCACertificates([]);
  for (const cert of [fake, bundled[0]]) {
    expect(() => lists.setDefaultCACertificates([cert])).toThrow(expect.objectContaining(missing));
    expect(lists.getCACertificates()).toEqual([]);
  }
});

it("refuses an unqualified TLS helper even with explicit CAs or disabled verification", () => {
  const f = nativeServiceFixture();
  const tls = createNodeTls(f.native, f.context, f.retain, undefined, sources(() => undefined));
  try {
    for (const options of [{}, { ca: [] }, { ca: bundled[0] }, { rejectUnauthorized: false }]) {
      expect(() => tls.connect({ port: 443, ...options })).toThrow(expect.objectContaining(missing));
    }
    expect(f.references()).toBe(0);
  } finally { f.dispose(); }
});

it("requires a native context before exposing or installing Android trust material", () => {
  const f = assistedServers(), ports = sources(() => undefined);
  const tls = createNodeTls(f.native, f.context, f.retain, undefined, ports);
  const servers = createTlsServers({ children: f.native, certificateSource: ports.kind, net: f.net, tls, context: f.context, retain: f.retain });
  const http2 = createNodeHttp2(f.native, f.context, f.retain, undefined, undefined, ports.kind);
  try {
    const ca = bundled[0], server = servers.createServer();
    expect([tls.SecureContext.name, tls.SecureContext.length, tls.createSecureContext.name, tls.createSecureContext.length]).toEqual(["SecureContext", 4, "createSecureContext", 1]);
    for (const [api, action] of [
      ["tls.SecureContext", () => { Reflect.construct(tls.SecureContext, []); }],
      ["tls.SecureContext", () => tls.SecureContext()],
      ["tls.createSecureContext", () => tls.createSecureContext({ ca })],
      ["tls.createServer", () => servers.createServer({ ca })],
      ["tls.Server.setSecureContext", () => server.setSecureContext({ ca })],
      ["tls.Server.addContext", () => server.addContext("localhost", { ca })],
      ["http2.createSecureServer", () => http2.createSecureServer({ ca })],
    ] as const) {
      expect(refusal(action), api).toMatchObject({ ...missing, detail: { api, reason: "tls-context-unqualified" } });
    }
    expect(f.references()).toBe(0);
  } finally { f.dispose(); }
});

it("refuses a CA bundle that cannot fit the guest TLS helper without truncating it", () => {
  const single = extra[0];
  if (single === undefined) throw new Error("Missing Node test root");
  const limit = single.padEnd(65536, "\n");
  expect(tlsOptions({ ca: limit }).ca).toBe(limit);
  for (const ca of [`${limit}\n`, bundled]) {
    expect(refusal(() => tlsOptions({ ca }))).toMatchObject({ ...missing, detail: { reason: "ca-argument-too-large" } });
  }
});

it("never inherits a Linux trust store for the Android target or guesses a worker's extra roots", () => {
  const image = { readFile: () => bundled.join("\n"), env: () => ({}) };
  const make = (main: boolean, env: Record<string, string>) => createTlsCertificates(
    processCertificatePorts({ target: "android-arm64", isMainThread: main }, image, env));
  expect(make(true, {}).getCACertificates("extra")).toEqual([]);
  const partial = { source: (list: List) => list === "bundled" ? pem(bundled) : undefined };
  const main = createTlsCertificates(processCertificatePorts({ target: "android-arm64", isMainThread: true }, image, {}, partial));
  expect(main.getCACertificates("extra")).toEqual([]);
  expect(() => make(true, {}).getCACertificates()).toThrow(expect.objectContaining(missing));
  expect(() => make(true, { NODE_EXTRA_CA_CERTS: "/launch" }).getCACertificates("extra")).toThrow(expect.objectContaining(missing));
  expect(() => make(false, {}).getCACertificates("extra")).toThrow(expect.objectContaining(missing));
});

it("checks the verifier before TLS server and encrypted HTTP/2 operations", () => {
  const f = assistedServers(), certificates = sources(() => undefined);
  const children = { spawnService: (): never => { throw new Error("Reached an unqualified TLS helper"); } };
  const servers = createTlsServers({ children, certificateSource: certificates.kind, net: f.net, tls: f.tls, context: f.context, retain: f.retain });
  const http2 = createNodeHttp2(children, f.context, f.retain, undefined, undefined, certificates.kind);
  try {
    expect(() => servers.createServer().listen(0)).toThrow(expect.objectContaining(missing));
    expect(() => http2.connect("https://localhost")).toThrow(expect.objectContaining(missing));
    const secure = http2.createSecureServer();
    expect(() => secure.listen(0, () => undefined)).toThrow(expect.objectContaining(missing));
    expect(secure.listenerCount("listening")).toBe(0);
    expect(() => http2.connect("http://localhost")).toThrow("Reached an unqualified TLS helper");
    expect(f.references()).toBe(0);
  } finally { f.dispose(); }
});

it("refuses an unreadable source and leaves the default uncached after a missing extra source", () => {
  let readable = false;
  const lists = createTlsCertificates({ ...sources(kind => {
    if (kind === "extra" && !readable) throw new Error("EACCES");
    return kind === "bundled" ? pem(bundled) : empty;
  }, { NODE_EXTRA_CA_CERTS: "/startup" }), defaultPolicy: "bundled-and-extra" as const });
  expect(() => lists.getCACertificates()).toThrow(expect.objectContaining(missing));
  readable = true;
  expect(lists.getCACertificates()).toEqual(bundled);
});

it("exposes the same qualified root list through CommonJS and ESM without querying extra roots", async () => {
  const f = nativeServiceFixture(), read: List[] = [];
  const tls = createNodeTls(f.native, f.context, f.retain, undefined, sources(kind => {
    read.push(kind); return kind === "bundled" ? pem(bundled) : undefined;
  }));
  try {
    const { loader } = await loaderOver(tree({ files: {} }), { builtins: { tls } });
    expect(loader.require("tls")).toBe(tls);
    expect(loader.require("node:tls")).toBe(tls);
    expect(read).toEqual([]);
    const namespace = await loader.import("node:tls");
    expect(namespace["rootCertificates"]).toBe(tls.getCACertificates("bundled"));
    expect(read).toEqual(["bundled"]);
  } finally { f.dispose(); }
});
