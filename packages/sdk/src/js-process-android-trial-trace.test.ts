import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { decodeJSProcessTrace } from "./js-process-diagnostics.js";
import { Writer } from "./runtime/js-process/codec.js";

const apk = "/immutable/package", node = apk + "/runtime.so", addon = apk + "/binding.so";
const runtimeSHA256 = "ab".repeat(32), sha256 = "cd".repeat(32);
type Options = { version?: number; tag?: number; basis?: number; subject?: number; entry?: string; profile?: string; executable?: string; runtimeDigest?: string; digest?: string };

function row(o: Options = {}): Uint8Array {
  const version = o.version ?? 22, tag = o.tag ?? 1, basis = o.basis ?? 3;
  const w = new Writer().raw(new TextEncoder().encode("OXJT")).u32(version).u64(0n).u64(0n).u32(0).u32(1).u32(0).u32(0)
    .u64(8n).u32(4).u32(4).u64(11n).u8(o.subject ?? 0).u8(1).u64(2n).u64(1n).u64(7n).u8(basis)
    .u32(1).path(o.entry ?? addon).path(o.profile ?? "android-node24-v2").u8(0).u32(0).path("").path("");
  if (version >= 22 && basis === 3) {
    w.u8(tag);
    if (tag === 1) w.path(o.executable ?? node).path(o.runtimeDigest ?? runtimeSHA256).path(o.digest ?? sha256);
  }
  return w.finish();
}

it.each([22, 23, 24])("reads the signed Android trial outside JS roots in OXJT %s", version => {
  for (const profile of ["android-node24-v2", "android-node24-v3"]) {
    expect(decodeJSProcessTrace(row({ version, profile })).placements[0]).toMatchObject({
      subject: "node", placement: "browser", basis: "trial", profile, entry: addon, codeRoots: [],
      trialArtifact: { path: addon, executable: node, runtimeSHA256, sha256 },
    });
  }
});

it("reads older Android trials without attributing a digest that the engine did not record", () => {
  for (const version of [20, 21]) {
    expect(decodeJSProcessTrace(row({ version })).placements[0]).toMatchObject({ basis: "trial", entry: addon, trialArtifact: null });
    expect(() => decodeJSProcessTrace(row({ version, basis: 2 }))).toThrow();
    expect(() => decodeJSProcessTrace(row({ version, entry: apk + "/outside.mjs" }))).toThrow();
  }
});

it("rejects malformed or unrelated trial evidence and keeps normal script roots closed", () => {
  for (const options of [
    { tag: 0 }, { tag: 2 }, { basis: 0 }, { basis: 1 }, { basis: 2 }, { subject: 1 },
    { profile: "android-node24-v1" }, { profile: "node24-bun1-v1" }, { executable: addon },
    { executable: "/different/runtime.so" }, { entry: apk + "/nested/module.so" }, { entry: apk + "/.so" },
    { entry: apk + "/../escape.so" }, { entry: "/workspace/binding.so" }, { entry: apk + "/app.mjs" },
    { digest: "garbage" }, { runtimeDigest: "A".repeat(64) },
  ]) expect(() => decodeJSProcessTrace(row(options))).toThrow();
  expect(() => decodeJSProcessTrace(row().subarray(0, -1))).toThrow();
});

const actual = process.env["OXIDEVM_AARCH64_TRIAL_TRACE"];
it.skipIf(actual === undefined)("reads the trace produced by Rust with the original APK libraries", () => {
  if (actual === undefined) throw new Error("Missing Rust trial trace");
  const trace = decodeJSProcessTrace(readFileSync(actual));
  const placement = trace.placements.find(p => p.entry === "/data/local/tmp/oxidevm-site-maker/libsm_rolldown.so");
  expect(placement).toMatchObject({
    subject: "node", placement: "browser", basis: "trial",
    trialArtifact: { executable: "/data/local/tmp/oxidevm-site-maker/libsm_node.so",
      runtimeSHA256: "c7d271d59e1b74acacf6cb2738eb07ca7152eeea664cacbcaaed06719424b9f2",
      sha256: "a35d3b7f4ae10ae71703626c5b844b7cd82926b6022890c7491e9c156ef7f897" },
  });
});

const historical = process.env["OXIDEVM_AARCH64_HISTORICAL_TRIAL_TRACE"];
it.skipIf(historical === undefined)("reads the original engine's APK trial as a historical observation", () => {
  if (historical === undefined) throw new Error("Missing historical Rust trace");
  const trace = decodeJSProcessTrace(readFileSync(historical));
  const row = trace.placements.find(p => p.entry === "/data/local/tmp/oxidevm-site-maker/libsm_rolldown.so");
  expect(row).toMatchObject({ subject: "node", placement: "browser", basis: "trial", trialArtifact: null });
});
