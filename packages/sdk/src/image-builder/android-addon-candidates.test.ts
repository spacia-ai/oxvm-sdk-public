import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createAccelerationProfile } from "./acceleration.js";
import { NATIVE_BRIDGE_VERSION } from "../runtime/native-bridge-version.js";

it("writes bounded signed sibling candidates only in OXAP 10 and verifies each input", async () => {
  const dir = await mkdtemp(join(tmpdir(), "oxap10-"));
  try {
    const file = async (name: string) => {
      const path = join(dir, name);
      await writeFile(path, name);
      return { path, sha256: createHash("sha256").update(name).digest("hex") };
    };
    const node = { path: "/apk/lib/runtime.so", artifact: await file("runtime") };
    const candidate = { path: "/apk/lib/module.so", artifact: await file("module") };
    const options = { profile: "android-node24-v2", node, host: await file("host"),
      dependencies: "/apk/tool/node_modules", codeRoots: ["/apk/tool"], addonCandidates: [candidate] } as const;
    const encode = (input: unknown): unknown => Reflect.apply(createAccelerationProfile, undefined, [input]);
    const result = await createAccelerationProfile(options);
    expect(new TextDecoder().decode(result.bytes).split("\n")).toEqual(["OXAP\t10", "profile\tandroid-node24-v2", "platform\tandroid\tbionic\tarm64",
      `runtime\tnode\t${node.artifact.sha256}\t${node.path}`, `host\t${options.host.sha256}\t/usr/local/libexec/oxidevm-node-api-host`, `bridge\t${String(NATIVE_BRIDGE_VERSION)}`,
      "dependencies\t/apk/tool/node_modules", "code-root\t/apk/tool", `addon-candidate\t${candidate.artifact.sha256}\t${candidate.path}`, ""]);
    for (const path of [node.path, "module.so", "/apk/lib/../module.so", "/apk/lib//module.so", "/apk/other/module.so",
      "/apk/lib/sub/module.so", "/apk/lib/module.node", "/apk/lib/.so", "/apk/lib/a!/module.so", "/workspace/module.so"]) {
      await expect(encode({ ...options, addonCandidates: [{ ...candidate, path }] })).rejects.toThrow();
    }
    for (const addonCandidates of [[], [candidate, candidate], [{ ...candidate, extra: true }], Array<unknown>(1),
      Array.from({ length: 9 }, (_, i) => ({ ...candidate, path: `/apk/lib/m${String(i)}.so` })),
      [{ ...candidate, artifact: { ...candidate.artifact, sha256: "invalid" } }]]) {
      await expect(encode({ ...options, addonCandidates })).rejects.toThrow();
    }
    await expect(encode({ ...options, profile: "android-node24-v1" })).rejects.toThrow();
    await writeFile(candidate.artifact.path, "tampered");
    await expect(encode(options)).rejects.toThrow(/digest/u);
    await rm(candidate.artifact.path);
    await expect(encode(options)).rejects.toThrow();
  } finally { await rm(dir, { recursive: true, force: true }); }
});
