import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createAccelerationProfile } from "./acceleration.js";

it("binds the signed Android Node and helper to distinct image artifacts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "oxidevm-android-profile-"));
  try {
    const imageArtifact = async (name: string) => {
      const path = join(directory, name);
      await writeFile(path, name);
      return { path, sha256: createHash("sha256").update(name).digest("hex") };
    };
    const host = await imageArtifact("host"), artifact = await imageArtifact("node");
    const node = { path: "/apk/libs/runtime.so", artifact };
    const options = { profile: "android-node24-v1", dependencies: "/apk/tool/node_modules", codeRoots: ["/apk/tool"], node, host } as const;
    const text = new TextDecoder().decode((await createAccelerationProfile(options)).bytes);
    expect(text.split("\n")).toEqual(["OXAP\t9", "profile\tandroid-node24-v1", "platform\tandroid\tbionic\tarm64",
      `runtime\tnode\t${artifact.sha256}\t/apk/libs/runtime.so`, `host\t${host.sha256}\t/usr/local/libexec/oxidevm-node-api-host`,
      "bridge\t19", "dependencies\t/apk/tool/node_modules", "code-root\t/apk/tool", ""]);
    for (const bridgeVersion of [15, 16, 17, 18, 19] as const) {
      const rebuilt = await createAccelerationProfile({ ...options, bridgeVersion });
      expect(new TextDecoder().decode(rebuilt.bytes)).toBe(text.replace("bridge\t19\n", bridgeVersion === 15 ? "" : `bridge\t${bridgeVersion}\n`));
    }
    for (const bridgeVersion of [14, 20, "18", null]) {
      await expect(Reflect.apply(createAccelerationProfile, undefined, [{ ...options, bridgeVersion }])).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    }
    for (const path of ["/workspace/runtime", "/apk/../runtime", "runtime"]) {
      await expect(createAccelerationProfile({ ...options, node: { path, artifact } })).rejects.toThrow();
    }
    await writeFile(artifact.path, "changed");
    await expect(createAccelerationProfile(options)).rejects.toThrow();
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it("versions image code roots without changing legacy profiles", async () => {
  const directory = await mkdtemp(join(tmpdir(), "oxidevm-code-roots-"));
  try {
    const path = join(directory, "host");
    await writeFile(path, "host");
    const options = { profile: "node24-bun1-v1", dependencies: "/workspace/node_modules", host: { path, sha256: createHash("sha256").update("host").digest("hex") }, addons: [] } as const;
    const legacy = await createAccelerationProfile(options);
    expect(new TextDecoder().decode(legacy.bytes)).toMatch(/^OXAP\t1\n/u);
    const result = await createAccelerationProfile({ ...options, codeRoots: ["/usr/lib/node_modules/npm", "/usr/local/lib/pnpm"] });
    expect(new TextDecoder().decode(result.bytes)).toMatch(/^OXAP\t8\n/u);
    expect(new TextDecoder().decode(result.bytes)).toContain("code-root\t/usr/lib/node_modules/npm\n");
    for (const codeRoots of [["/"], ["/usr/../tmp"], ["/usr/lib/npm", "/usr/lib/npm"], ["/usr/lib/npm", "/usr/lib/npm/nested"], ["/workspace/node_modules"], ["/workspace"]]) {
      await expect(createAccelerationProfile({ ...options, codeRoots })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    }
    const sparse: unknown[] = []; sparse.length = 1;
    for (const codeRoots of [null, sparse]) {
      const result: unknown = Reflect.apply(createAccelerationProfile, undefined, [{ ...options, codeRoots }]);
      await expect(result).rejects.toBeInstanceOf(Error);
    }
  } finally { await rm(directory, { recursive: true }); }
});
