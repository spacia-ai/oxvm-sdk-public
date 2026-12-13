import { createHash, X509Certificate } from "node:crypto";
import { rootCertificates } from "node:tls";
import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { checkNodeCaEnvironment } from "./node-ca-wire.ts";
import { Writer } from "./js-process/codec.ts";
import { decodeNativeProcessProgram, decodeUserspaceCommandRequest } from "./userspace-command-abi.ts";
import { createTlsCertificates, processCertificatePorts } from "./workers/assistance/node-tls-certificates.ts";
import { nativeNodeCaEvidence } from "./workers/native-node-api/runtime-build.ts";

const text = (s: string) => new TextEncoder().encode(s);
const hash = (s: string | Uint8Array) => createHash("sha256").update(s).digest("hex");
const executable = "/pkg/lib/runtime.so", runtimeSHA256 = hash("runtime"), path = "/pkg/lib/data/roots.pem";
const bundled = rootCertificates.slice(0, 3), extra = bundled.map(cert => new X509Certificate(cert).toString());
const source = text(extra.join("\n")), bundledSHA256 = hash(JSON.stringify(bundled)), extraSHA256 = hash(JSON.stringify(extra));
const defaultWithExtraSHA256 = hash(JSON.stringify([...bundled, ...extra]));
function launch(mode: number, version = 23, env = mode === 1 ? [`NODE_EXTRA_CA_CERTS=${path}`] : []) {
  const w = new Writer().raw(text("OXCR")).u32(version).u64(1).u64(1).u32(2).u8(0).path("/workspace").u8(2)
    .u8(0).path("/workspace/main.js").u32(3).u32(4).u8(0).path(executable).path(runtimeSHA256).path("android-node24-v3")
    .u32(0).u8(1).u64(9).u32(0).strings([]).u32(0).u8(18).u32(0).u32(128 << 20).u8(2);
  for (const field of ["v24.0.0", "24.0.0", "1.0", "10", ""]) w.u8(field.length).u8(0).raw(text(field));
  return w.blob(text("{}")).u8(1).path(executable).path(runtimeSHA256).path(path).path(hash(source))
    .path(hash("startup")).path(bundledSHA256).path(extraSHA256).path(defaultWithExtraSHA256).u8(mode).blob(source)
    .u8(0).strings([executable, "/workspace/main.js"]).strings(env).finish();
}
it("takes the CA snapshot and exact list evidence from the original Android launch into Node", () => {
  for (const enabled of [false, true]) {
    const { program } = decodeUserspaceCommandRequest(launch(Number(enabled)));
    if (program.kind !== "native-node") throw new Error("Missing native launch");
    const forwarded = decodeNativeProcessProgram(structuredClone(program));
    const env = enabled ? { NODE_EXTRA_CA_CERTS: path } : {};
    const api = createTlsCertificates(processCertificatePorts({ target: "android-arm64", isMainThread: true },
      { readFile: () => { throw new Error("Unexpected path lookup"); }, env: () => env }, env, nativeNodeCaEvidence(forwarded.profile)));
    expect(api.rootCertificates()).toEqual(bundled);
    expect(api.getCACertificates("extra")).toEqual(enabled ? extra : []);
    expect(api.getCACertificates("system")).toEqual([]);
    expect(api.getCACertificates()).toEqual(enabled ? [...bundled, ...extra] : bundled);
  }
});
it("refuses incompatible versions, startup selections, duplicate environment and a transplanted CA record", () => {
  for (const bytes of [launch(1, 21), launch(1, 22), launch(2), launch(1, 23, []), launch(0, 23, [`NODE_EXTRA_CA_CERTS=${path}`]),
    launch(1, 23, ["NODE_EXTRA_CA_CERTS=/tmp/other"]), launch(1, 23, Array<string>(2).fill(`NODE_EXTRA_CA_CERTS=${path}`)), launch(1).subarray(0, 100)]) {
    expect(() => decodeUserspaceCommandRequest(bytes)).toThrow();
  }
  const { program } = decodeUserspaceCommandRequest(launch(1));
  if (program.kind !== "native-node") throw new Error("Missing native launch");
  const p = program.profile;
  for (const patch of [{ identity: "android-node24-v2" }, { runtimeSHA256: hash("another binary") }, { executable: "/pkg/lib/other.so" },
    { nodeCa: { ...p.nodeCa, bytes: source.subarray(1) } }, { nodeCa: { ...p.nodeCa, system: "any" } },
    { nodeCa: { ...p.nodeCa, startupSHA256: "unknown" } }, { nodeCa: { ...p.nodeCa, path: "/workspace/roots.pem" } }, { nodeCa: undefined }]) {
    expect(() => decodeNativeProcessProgram({ ...program, profile: { ...p, ...patch } })).toThrow();
  }
});
it("rejects a CA file that also names an admitted native add-on", () => {
  const { program } = decodeUserspaceCommandRequest(launch(0));
  if (program.kind !== "native-node" || program.profile.nodeCa === undefined) throw new Error("Missing CA evidence");
  const file = "/pkg/lib/alias.so";
  expect(() => decodeNativeProcessProgram({ ...program, profile: { ...program.profile, basis: "verified", sharedBufferBudget: 8 << 20,
    artifacts: [{ kind: "node-api", path: file, inode: 5n, sha256: hash(source) }], nodeCa: { ...program.profile.nodeCa, path: file } } })).toThrow();
});
it("keeps module command records on their own version and rejects Android-only envelopes", () => {
  const module = (version: number) => new Writer().raw(text("OXCR")).u32(version).u64(1).u64(1).u32(2).u8(0).path("/workspace")
    .u8(4).u32(1).path("sample").path("/usr/local/bin/sample").u8(0).strings(["sample"]).strings([]).finish();
  expect(decodeUserspaceCommandRequest(module(21)).program.kind).toBe("module-command");
  for (const version of [20, 22, 23, 24, 25]) expect(() => decodeUserspaceCommandRequest(module(version))).toThrow();
});


it("inherits the native extra list in a thread and checks the explicit startup file for each new process", () => {
  const { program } = decodeUserspaceCommandRequest(launch(1));
  if (program.kind !== "native-node" || program.profile.nodeCa === undefined) throw new Error("Missing CA evidence");
  const ca = program.profile.nodeCa;
  expect(() => checkNodeCaEnvironment(ca, [], true)).not.toThrow();
  for (const env of [["NODE_EXTRA_CA_CERTS="], ["NODE_EXTRA_CA_CERTS=/tmp/other"], Array<string>(2).fill(`NODE_EXTRA_CA_CERTS=${path}`)]) {
    expect(() => checkNodeCaEnvironment(ca, env, true)).toThrow();
  }
  expect(() => checkNodeCaEnvironment(ca, [], false)).toThrow();
  const api = createTlsCertificates(processCertificatePorts({ target: "android-arm64", isMainThread: false },
    { readFile: () => undefined, env: () => ({}) }, {}, nativeNodeCaEvidence(program.profile)));
  expect(api.getCACertificates("extra")).toEqual(extra);
  expect(api.getCACertificates()).toEqual(bundled);
});

const records = process.env["OXIDEVM_NODE_CA_RECORDS"];
it.skipIf(records === undefined)("decodes the two original-source Rust records and recomputes all PEM list hashes", () => {
  if (records === undefined) throw new Error("Missing Rust record directory");
  for (const mode of ["default", "extra"]) {
    const { program, environment } = decodeUserspaceCommandRequest(readFileSync(`${records}/${mode}.oxcr`));
    if (program.kind !== "native-node" || program.profile.nodeCa === undefined) throw new Error("Missing Rust CA evidence");
    const ca = program.profile.nodeCa;
    checkNodeCaEnvironment(ca, environment, false);
    const env: Record<string, string> = mode === "extra" ? { NODE_EXTRA_CA_CERTS: ca.path } : {};
    const api = createTlsCertificates(processCertificatePorts({ target: "android-arm64", isMainThread: true },
      { readFile: () => { throw new Error("Unexpected file lookup"); }, env: () => env }, env, nativeNodeCaEvidence(program.profile)));
    const empty = hash("[]");
    for (const [kind, expected] of [["bundled", ca.bundledSHA256], ["extra", mode === "extra" ? ca.extraSHA256 : empty],
      ["system", empty], ["default", mode === "extra" ? ca.defaultWithExtraSHA256 : ca.bundledSHA256]] as const) {
      expect(hash(JSON.stringify(api.getCACertificates(kind)))).toBe(expected);
    }
    expect(api.rootCertificates()).toBe(api.getCACertificates("bundled"));
  }
});
