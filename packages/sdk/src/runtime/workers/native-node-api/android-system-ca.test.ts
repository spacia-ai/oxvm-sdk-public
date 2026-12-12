import { createHash, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { rootCertificates } from "node:tls";
import { expect, it } from "vitest";
import { LinuxError } from "../../js-process/codec.js";
import { decodeUserspaceCommandRequest } from "../../userspace-command-abi.js";
import { createTlsCertificates, processCertificatePorts } from "../assistance/node-tls-certificates.js";
import { processCaEvidence, systemCaStartup } from "./android-system-ca.js";

const startup = "b89e54416c78d1b91d36a5016f03ced4ead12f54a25e926745caca0c70b53277";
const corrected = "7a9959c5d86797240d5d12cba0cb55f6065d9b06b524a1b8e5707870caedc37b";
const hash = (v: string | Uint8Array) => createHash("sha256").update(v).digest("hex");
const expected = "7aa10058306c44bf5e022deb0f2362eab49eedcab30eecd83f4c14e442d6a49d";
const bytes = new TextEncoder().encode(new X509Certificate(rootCertificates[0] ?? "").toString());
const ca = {
  executable: "/pkg/libnode.so", runtimeSHA256: "c7d271d59e1b74acacf6cb2738eb07ca7152eeea664cacbcaaed06719424b9f2",
  startupSHA256: startup, path: "/pkg/ca.pem", fileSHA256: hash(bytes), bytes, extraAtStartup: false,
  bundledSHA256: hash(JSON.stringify(rootCertificates.slice(0, 1))), extraSHA256: hash("extra"),
  defaultWithExtraSHA256: hash("default"), system: "empty", defaultPolicy: "bundled-and-extra",
} as const;
const profile = { identity: "android-node24-v3", nodeCa: ca } as const;
const missing = () => { throw new LinuxError(2); };
type Profile = Parameters<typeof processCaEvidence>[0];
type Inspect = Parameters<typeof processCaEvidence>[2]["lstat"];

function expectRefusal(api: ReturnType<typeof certificates>) {
  try { api.getCACertificates("system"); }
  catch (error) {
    expect(error).toMatchObject({ code: "FEATURE_NOT_AVAILABLE", detail: {
      reason: "ca-source-missing", list: "system", api: "tls.getCACertificates",
    } });
    return;
  }
  throw new Error("Unqualified system CA lookup succeeded");
}

function certificates(input: Profile, flag: unknown, output: string[], inspect: Inspect = missing, thread = false) {
  const evidence = processCaEvidence(input, flag, {
    lstat: inspect, writeAll(fd, data) { output.push(String(fd) + ":" + hash(data)); },
  }, thread);
  return createTlsCertificates(processCertificatePorts({ target: "android-arm64", isMainThread: !thread },
    { env: () => ({}), readFile: () => undefined }, {}, evidence));
}

it.each([startup, corrected])("writes the exact bytes on the first system call across threads of %s", pin => {
  const p = { ...profile, nodeCa: { ...ca, startupSHA256: pin } };
  const flag = new SharedArrayBuffer(4), output: string[] = [];
  const main = certificates(p, flag, output), worker = certificates(p, structuredClone(flag), output, missing, true);
  expect(main.rootCertificates()).toHaveLength(1);
  expect(main.getCACertificates()).toHaveLength(1);
  expect(worker.getCACertificates("extra")).toEqual([]);
  expect(output).toEqual([]);
  const first = worker.getCACertificates("system");
  expect(output).toEqual(["2:" + expected]);
  expect(first).toEqual([]); expect(Object.isFrozen(first)).toBe(true);
  expect(worker.getCACertificates("system")).toBe(first);
  expect(main.getCACertificates("system")).toEqual([]);
  expect(output).toHaveLength(1);
  certificates(p, new SharedArrayBuffer(4), output).getCACertificates("system");
  expect(output).toEqual(["2:" + expected, "2:" + expected]);
});

it("refuses an unmeasured startup or an unconfirmed system path without emitting a warning", () => {
  const output: string[] = [];
  for (const change of [{ startupSHA256: hash("unknown") }, { runtimeSHA256: hash("other") }]) {
    const p = { ...profile, nodeCa: { ...ca, ...change } };
    expect(systemCaStartup(p)).toBeNull();
    const api = certificates(p, null, output);
    expectRefusal(api);
    expect(api.getCACertificates("bundled")).toHaveLength(1);
  }
  const api = certificates(profile, new SharedArrayBuffer(4), output, () => { throw new LinuxError(13); });
  expectRefusal(api);
  expect(output).toEqual([]);
});

it("refuses a populated system tree for all threads even if the path later disappears", () => {
  const state = new SharedArrayBuffer(4), output: string[] = [];
  const paths: unknown[] = [];
  const main = certificates(profile, state, output, path => {
    paths.push(path);
    return { device: 1n, inode: 1n, links: 1n, mode: 0o40755, uid: 0, gid: 0, size: 0n, accessedNs: 0n, modifiedNs: 0n, changedNs: 0n };
  });
  expectRefusal(main);
  const thread = certificates(profile, state, output, missing, true);
  expectRefusal(thread);
  expect(paths).toEqual(["/data/data"]);
  expect(output).toEqual([]);
});

it("does not accept a completed lookup at the start of a new process", () => {
  const state = new SharedArrayBuffer(4), output: string[] = [];
  certificates(profile, state, output).getCACertificates("system");
  expect(() => certificates(profile, state, output)).toThrow(expect.objectContaining({ code: "PROTOCOL_ERROR" }));
  expect(certificates(profile, state, output, missing, true).getCACertificates("system")).toEqual([]);
  expect(output).toEqual(["2:" + expected]);
});

it("rejects invalid process state and accepts a closed stderr without a second write", () => {
  for (const state of [null, undefined, new ArrayBuffer(4), new SharedArrayBuffer(8), new SharedArrayBuffer(4, { maxByteLength: 8 })]) {
    expect(() => certificates(profile, state, [])).toThrow();
  }
  const flag = new SharedArrayBuffer(4); Atomics.store(new Int32Array(flag), 0, 42);
  expect(() => certificates(profile, flag, [])).toThrow();
  expect(() => certificates({ identity: "android-node24-v1" }, flag, [])).toThrow();
  let writes = 0;
  const state = new SharedArrayBuffer(4);
  const evidence = processCaEvidence(profile, state, { lstat: missing, writeAll() { writes++; throw new LinuxError(9); } });
  const lookup = () => evidence?.source("system", 0);
  expect(lookup()).toEqual({ kind: "empty" }); expect(lookup()).toEqual({ kind: "empty" }); expect(writes).toBe(1);
});

const directory = process.env["OXIDEVM_NODE_CA_RECORDS"];
it.skipIf(directory === undefined)("uses the real signed Android command in each startup mode", () => {
  if (directory === undefined) throw new Error("Missing signed CA records");
  for (const mode of ["default", "extra"]) {
    const { program } = decodeUserspaceCommandRequest(readFileSync(directory + "/" + mode + ".oxcr"));
    if (program.kind !== "native-node") throw new Error("Expected native Node");
    const output: string[] = [], api = certificates(program.profile, new SharedArrayBuffer(4), output);
    expect(api.getCACertificates("bundled")).toHaveLength(118);
    expect(output).toEqual([]);
    expect(api.getCACertificates("system")).toEqual([]);
    expect(api.getCACertificates("extra")).toHaveLength(mode === "default" ? 0 : 118);
    expect(output).toEqual(["2:" + expected]);
  }
});
