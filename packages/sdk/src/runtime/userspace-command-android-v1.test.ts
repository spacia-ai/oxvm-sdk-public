import { expect, it } from "vitest";
import { Writer } from "./js-process/codec.ts";
import { decodeNativeProcessProgram, decodeUserspaceCommandRequest } from "./userspace-command-abi.ts";
import { nativeNodeCaEvidence, nativeProcessVersions } from "./workers/native-node-api/runtime-build.ts";

const executable = "/opt/package/lib/runtime.so", entry = "/workspace/ordinary.mjs";
const identity = "android-node24-v1", runtimeSHA256 = "ab".repeat(32);
const extra = "/workspace/node_modules/dependency/binding.node";
const text = (value: string) => new TextEncoder().encode(value);

interface LaunchFields {
  readonly version?: number; readonly target?: number; readonly profile?: string; readonly node?: string;
  readonly path?: string; readonly generation?: bigint; readonly basis?: number; readonly artifact?: string; readonly budget?: number;
}
function launch({ version = 21, target = 2, profile = identity, node = "24.7.1", path = executable,
  generation = 15n, basis = 1, artifact = extra, budget = basis === 2 || basis === 3 ? 8 << 20 : 128 << 20 }: LaunchFields = {}) {
  const w = new Writer().raw(text("OXCR")).u32(version).u64(1).u64(1).u32(4).u8(0).path("/workspace").u8(2)
    .u8(basis === 3 ? 2 : 0).path(basis === 3 ? artifact : entry).u32(3).u32(4)
    .u8(0).path(path).path(runtimeSHA256).path(profile).u32(2)
    .u8(0).path("/workspace/node_modules").u8(2).path("/opt/package/modules").raw(new Uint8Array(32).fill(3))
    .u8(basis).u64(generation).u32(basis === 1 ? 0 : 1);
  if (basis !== 1) w.u8(0).path(artifact).path("7a".repeat(32)).u64(11);
  w.strings([]).u32(0).u8(18).u32(1).u32(budget).u8(target);
  if (target !== 0) {
    for (const field of [`v${node}`, node, "1.51.0", "10", ""]) w.u8(field.length).u8(0).raw(text(field));
    w.blob(text("{}"));
  }
  return w.u8(0).strings([path, entry, "second"]).strings(["OPENSSL_CONF=/dev/null"]).finish();
}

it("preserves the signed v1 profile across the command and worker decoders", () => {
  const request = decodeUserspaceCommandRequest(launch());
  expect(request).toMatchObject({ generation: 1n, id: 1n, pid: 4, program: { kind: "native-node", entry, source: { kind: "file" } } });
  const worker = decodeNativeProcessProgram(structuredClone(request.program));
  expect(worker.profile).toMatchObject({ identity, runtime: "node", runtimeSHA256, executable, dependencyGeneration: 15n,
    basis: "no-addons", runtimeBuild: { target: "android-arm64", node: "24.7.1" }, artifacts: [] });
  expect(nativeProcessVersions(worker.profile)).toEqual({ node: "24.7.1", uv: "1.51.0", napi: "10" });
  expect(nativeNodeCaEvidence(worker.profile)).toBeUndefined();
});

it("carries normal in-root Node-API add-ons under their Rust admission basis", () => {
  for (const [basis, name] of [[0, "qualified"], [2, "verified"]] as const) {
    expect(decodeUserspaceCommandRequest(launch({ basis })).program).toMatchObject({ profile: { identity, basis: name,
      artifacts: [{ kind: "node-api", path: extra }] } });
  }
});

it("rejects other versions, builds, files, artifacts and budgets for signed v1", () => {
  for (const options of [{ version: 22 }, { version: 23 }, { target: 0 }, { target: 1 }, { node: "22.7.1" },
    { node: "24.7" }, { path: "/workspace/binary.so" }, { path: "/workspace" }, { path: "/pkg/../runtime.so" },
    { path: "/opt/" + "a".repeat(256) }, { generation: 0n }, { generation: 1n << 62n }, { basis: 3 },
    { basis: 2, artifact: "/opt/package/lib/addon.so" }, { basis: 2, artifact: "/tmp/other.node" }, { basis: 2, budget: 128 << 20 },
    { budget: 8 << 20 }, { profile: "android-node24-v99" }]) expect(() => decodeUserspaceCommandRequest(launch(options))).toThrow();
});

it("revalidates the signed Android build and its authority in a cloned worker request", () => {
  const program = decodeNativeProcessProgram(decodeUserspaceCommandRequest(launch()).program);
  const build = program.profile.runtimeBuild;
  for (const patch of [{ runtime: "bun" }, { runtimeBuild: null }, { runtimeBuild: { ...build, target: undefined } },
    { runtimeBuild: { ...build, node: "23.1.0", version: "v23.1.0" } }, { requiredCapabilities: 1 }, { nodeCa: {} },
    { identity: "android-node24-typo" }, { executable: "/workspace/file.so" }, { dependencyGeneration: 0n }]) {
    expect(() => decodeNativeProcessProgram({ ...program, profile: { ...program.profile, ...patch } })).toThrow();
  }
});
