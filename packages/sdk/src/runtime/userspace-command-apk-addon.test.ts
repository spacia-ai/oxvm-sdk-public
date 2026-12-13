import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { Writer } from "./js-process/codec.js";
import { NATIVE_BRIDGE_VERSION } from "./native-bridge-version.js";
import { decodeNativeProcessProgram, decodeUserspaceCommandRequest } from "./userspace-command-abi.js";

const node = "/apk/libs/node.so", addon = "/apk/libs/module.so", entry = "/workspace/main.cjs";
function launch({ version = 22, identity = "android-node24-v2", target = 2, probe = true, basis,
  path = addon, executable = node, bridge = 18 }: { version?: number; identity?: string; target?: number; probe?: boolean; basis?: number; path?: string; executable?: string; bridge?: number } = {}): Uint8Array {
  const w = new Writer().raw(new TextEncoder().encode("OXCR")).u32(version).u64(1n).u64(2n).u32(3).u8(0).path("/workspace")
    .u8(2).u8(probe ? 2 : 0).path(probe ? path : entry).u32(3).u32(4).u8(0).path(executable).path("a".repeat(64)).path(identity)
    .u32(0).u8(basis ?? (probe ? 3 : 2)).u64(1n).u32(1).u8(0).path(path).path("b".repeat(64)).u64(33n).strings([]).u32(0).u8(bridge).u32(2).u32(8 << 20).u8(target);
  for (const field of ["v24.22.3", "24.22.3", "1.51.0", "10", ""]) {
    const bytes = new TextEncoder().encode(field);
    w.raw(Uint8Array.of(bytes.length, 0)).raw(bytes);
  }
  return w.path("{}").u8(0).strings([node, entry]).strings([]).finish();
}

it("carries an exact APK sibling in a sealed trial or a verified Android launch", () => {
  for (const probe of [true, false]) for (const bridge of new Set([18, NATIVE_BRIDGE_VERSION])) {
    const program = decodeUserspaceCommandRequest(launch({ probe, bridge })).program;
    expect(decodeNativeProcessProgram(program)).toMatchObject({ entry: probe ? addon : entry, source: { kind: probe ? "probe" : "file" },
      hostMode: { kind: "bridge", bridgeVersion: bridge },
      profile: { basis: probe ? "trial" : "verified", artifacts: [{ kind: "node-api", path: addon, sha256: "b".repeat(64), inode: 33n }] } });
  }
  for (const options of [{ version: 21 }, { identity: "android-node24-v1" }, { identity: "node24-bun1-v1" }, { target: 1 },
    { probe: false, basis: 0 }, { path: node }, { path: "/other/module.so" }, { path: "/apk/libs/../libs/module.so" },
    { path: "/apk/libs/sub/module.so" }, { path: "/apk/libs/module.node" }, { path: "/apk/libs/.so" },
    { path: "/workspace/module.so", executable: "/workspace/node.so" }]) expect(() => decodeUserspaceCommandRequest(launch(options))).toThrow();

  const program = decodeUserspaceCommandRequest(launch({ probe: false })).program;
  if (program.kind !== "native-node") throw new Error("Missing native launch");
  const row = program.profile.artifacts[0];
  for (const change of [{ sharedBufferBudget: 128 << 20 }, { runtimeBuild: null },
    { runtimeBuild: { ...program.profile.runtimeBuild, version: "v22.1.0", node: "22.1.0" } }]) {
    expect(() => decodeNativeProcessProgram({ ...program, profile: { ...program.profile, ...change } })).toThrow();
  }
  for (const artifacts of [[], [{ ...row, sha256: "invalid" }], [{ ...row, inode: 0n }], [row, row],
    Array.from({ length: 9 }, (_, i) => ({ ...row, path: `/apk/libs/m${String(i)}.so` }))]) {
    expect(() => decodeNativeProcessProgram({ ...program, profile: { ...program.profile, artifacts } })).toThrow();
  }
});

const original = process.env["OXIDEVM_AARCH64_TRIAL_RECORD"];
it.skipIf(original === undefined)("decodes the sealed launch emitted by Rust for the supplied Android ELF", async () => {
  if (original === undefined) throw new Error("Missing trial record");
  const { program } = decodeUserspaceCommandRequest(await readFile(original));
  if (program.kind !== "native-node") throw new Error("Missing native launch");
  expect(decodeNativeProcessProgram(program)).toMatchObject({ entry: process.env["OXIDEVM_AARCH64_ADDON_PATH"],
    source: { kind: "probe" }, profile: { identity: "android-node24-v2", basis: "trial", runtimeBuild: { target: "android-arm64" } } });
  expect(program.profile.artifacts).toHaveLength(1);
  expect(program.profile.artifacts[0]?.path).toBe(program.entry);
});
