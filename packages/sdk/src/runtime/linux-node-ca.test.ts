import { createHash, X509Certificate } from "node:crypto";
import { rootCertificates } from "node:tls";
import { expect, it } from "vitest";
import { Writer } from "./js-process/codec.ts";
import { MAX_TRUST_ANCHORS } from "../wasm/net/tls-limits.ts";
import { decodeNativeProcessProgram, decodeUserspaceCommandRequest } from "./userspace-command-abi.ts";
import { createTlsCertificates, processCertificatePorts, requireTlsVerifier } from "./workers/assistance/node-tls-certificates.ts";
import { nativeNodeCaEvidence } from "./workers/native-node-api/runtime-build.ts";

const text = (s: string) => new TextEncoder().encode(s);
const hash = (s: string | Uint8Array) => createHash("sha256").update(s).digest("hex");
const list = (s: readonly string[]) => hash(JSON.stringify(s));
const executable = "/usr/local/bin/node", runtimeSHA256 = hash("runtime"), path = "/pkg/data/roots.pem";
const bundled = rootCertificates.slice(0, 2), extra = bundled.map(cert => new X509Certificate(cert).toString());
const system = rootCertificates.slice(2, 5).map(cert => new X509Certificate(cert).toString());
const source = text(extra.join("")), store = text(system.join(""));
const env = ["LD_LIBRARY_PATH=/pkg", "OPENSSL_CONF=/dev/null"], ca = "NODE_EXTRA_CA_CERTS=" + path;

function launch(mode: number, version = 25, environment = mode === 1 ? [...env, ca] : env, target = 1) {
  const w = new Writer().raw(text("OXCR")).u32(version).u64(1).u64(1).u32(2).u8(0).path("/workspace").u8(2)
    .u8(0).path("/workspace/main.js").u32(3).u32(4).u8(0).path(executable).path(runtimeSHA256).path("linux-node24-musl-ca-v1")
    .u32(1).u8(2).path("/pkg").raw(new Uint8Array(32)).u8(1).u64(9).u32(0).strings([]).u32(0).u8(19).u32(2).u32(128 << 20).u8(target);
  for (const field of ["v24.0.0", "24.0.0", "1.0", "10", ""]) w.u8(field.length).u8(0).raw(text(field));
  return w.blob(text("{}")).u8(2).path(executable).path(runtimeSHA256).path(path).path(hash(source))
    .path(hash("startup")).path(list(bundled)).path(list(extra)).path(list([...bundled, ...extra])).u8(mode).blob(source)
    .path("/pkg").path(hash("host startup")).path(hash(store)).path(list([...system, ...system])).blob(store)
    .u8(0).strings([executable, "/workspace/main.js"]).strings(environment).finish();
}

it("uses the measured Linux system file twice in order and never infers a TLS verifier", () => {
  for (const enabled of [false, true]) {
    const { program } = decodeUserspaceCommandRequest(launch(Number(enabled)));
    if (program.kind !== "native-node") throw new Error("Missing native launch");
    const forwarded = decodeNativeProcessProgram(structuredClone(program));
    const initial = enabled ? { NODE_EXTRA_CA_CERTS: path } : {};
    const ports = processCertificatePorts({ isMainThread: true },
      { readFile: () => { throw new Error("Unexpected path lookup"); }, env: () => initial }, initial, nativeNodeCaEvidence(forwarded.profile));
    const api = createTlsCertificates(ports);
    expect(api.rootCertificates()).toEqual(bundled);
    expect(api.getCACertificates("extra")).toEqual(enabled ? extra : []);
    expect(api.getCACertificates("system")).toEqual([...system, ...system]);
    expect(api.getCACertificates()).toEqual(enabled ? [...bundled, ...extra] : bundled);
    expect(() => requireTlsVerifier(ports.kind, "tls.connect")).toThrow();
  }
});
it("rejects Linux CA authority transplants and unmeasured inputs", () => {
  for (const bytes of [launch(0, 23), launch(1, 24), launch(1, 21), launch(2), launch(1, 25, env), launch(0, 25, [...env, ca]),
    launch(0, 25, env, 2), launch(1, 25, [...env, ca, ca]), launch(1, 25, [...env, ca + "2"]), launch(0, 25, [...env, "SSL_CERT_DIR=/tmp"]),
    launch(0, 25, [...env, "LD_LIBRARY_PATH=/pkg"]), launch(0, 25, ["LD_LIBRARY_PATH=/tmp", "OPENSSL_CONF=/dev/null"])]) {
    expect(() => decodeUserspaceCommandRequest(bytes)).toThrow();
  }
  const { program } = decodeUserspaceCommandRequest(launch(0));
  if (program.kind !== "native-node") throw new Error("Missing native launch");
  const p = program.profile;
  for (const patch of [{ roots: [] }, { identity: "android-node24-v3" }, { runtimeBuild: null }, { runtimeSHA256: hash("another binary") },
    { nodeCa: { ...p.nodeCa, systemBytes: store.subarray(1) } }, { nodeCa: { ...p.nodeCa, system: "empty" } },
    { nodeCa: { ...p.nodeCa, libraryDirectory: "/tmp" } }, { nodeCa: { ...p.nodeCa, path: "/workspace/roots.pem" } }]) {
    expect(() => decodeNativeProcessProgram({ ...program, profile: { ...p, ...patch } })).toThrow();
  }
});

it("bounds the complete ordered system list after both OpenSSL lookups", () => {
  const perLookup = Array<string>(Math.floor(MAX_TRUST_ANCHORS / 2) + 1).fill(system.at(0) ?? "");
  const bytes = text(perLookup.join(""));
  const api = createTlsCertificates({
    kind: "runtime", env: () => ({}), defaultPolicy: "bundled-and-extra", defaultWithExtraSHA256: list([]),
    source: () => ({ kind: "pem", system: "file-and-directory", bytes, fileSHA256: hash(bytes), listSHA256: list([...perLookup, ...perLookup]) }),
  });
  expect(() => api.getCACertificates("system")).toThrow();
});
