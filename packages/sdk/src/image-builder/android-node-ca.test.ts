import { createHash, X509Certificate } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rootCertificates } from "node:tls";
import { expect, it } from "vitest";
import { createAccelerationProfile } from "./acceleration.ts";

const digest = (s: string) => createHash("sha256").update(s).digest("hex");
it("authors the Android CA claims only for the pinned file and the original ordered PEM lists", async () => {
  const temp = await mkdtemp(join(tmpdir(), "oxvm-ca-"));
  try {
    const bundled = rootCertificates.slice(0, 2), extra = bundled.map(s => new X509Certificate(s).toString());
    const input = extra.join("\n"), file = { path: join(temp, "roots.pem"), sha256: digest(input) };
    await writeFile(file.path, input);
    const binary = { path: join(temp, "node"), sha256: digest("binary") }; await writeFile(binary.path, "binary");
    const ca = { path: "/pkg/lib/assets/roots.pem", artifact: file, startupSHA256: digest("startup"), bundledSHA256: digest(JSON.stringify(bundled)),
      extraSHA256: digest(JSON.stringify(extra)), defaultWithExtraSHA256: digest(JSON.stringify([...bundled, ...extra])),
      system: "empty", defaultPolicy: "bundled-and-extra" } as const;
    const inputProfile = { profile: "android-node24-v3", node: { path: "/pkg/lib/node.so", artifact: binary }, host: binary,
      dependencies: "/workspace/node_modules", nodeCa: ca } as const;
    const rejects = (options: unknown) => expect(Reflect.apply(createAccelerationProfile, undefined, [options])).rejects.toThrow();
    const text = new TextDecoder().decode((await createAccelerationProfile(inputProfile)).bytes);
    expect(text.split("\n")).toEqual(expect.arrayContaining(["OXAP\t11", "profile\tandroid-node24-v3",
      `node-ca-file\t${ca.path}\t${file.sha256}`, `node-ca-lists\t${ca.bundledSHA256}\t${ca.extraSHA256}\t${ca.defaultWithExtraSHA256}`,
      `node-ca-startup\t${ca.startupSHA256}`, "node-ca-policy\tempty-system\tbundled-and-extra"]));
    for (const patch of [{ path: "/tmp/roots.pem" }, { path: "/pkg/lib/../roots.pem" }, { path: inputProfile.node.path },
      { startupSHA256: undefined }, { path: "/pkg/lib/roots!archive" }, { system: "any" }, { defaultPolicy: "openssl" }, { bundledSHA256: ca.extraSHA256 }, { defaultWithExtraSHA256: ca.bundledSHA256 }]) {
      await rejects({ ...inputProfile, nodeCa: { ...ca, ...patch } });
    }
    await rejects({ ...inputProfile, profile: "android-node24-v1" });
    const alias = "/pkg/lib/data.so";
    await rejects({ ...inputProfile, nodeCa: { ...ca, path: alias }, addonCandidates: [{ path: alias, artifact: file }] });
    for (const suffix of ["# -----BEGIN CERTIFICATE-----\n", "# -----END CERTIFICATE-----\n"]) {
      const bad = input + suffix;
      await writeFile(file.path, bad);
      await rejects({ ...inputProfile, nodeCa: { ...ca, artifact: { ...file, sha256: digest(bad) } } });
    }
    await writeFile(file.path, input + "\n");
    await rejects(inputProfile);
  } finally { await rm(temp, { recursive: true, force: true }); }
});
