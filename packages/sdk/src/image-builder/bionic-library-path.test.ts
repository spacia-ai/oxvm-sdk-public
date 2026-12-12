import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { readImageTrust } from "./keys.js";
import { createBionicLibraryPathProfile, signedDirectoryDigest } from "./bionic-library-path.js";

const content = createHash("sha256").update("bytes").digest("hex");
const entries = [
  { path: "pkg", type: "directory", mode: 0o755, ownership: { uid: 1000, gid: 1000 } },
  { path: "pkg/lib.so", type: "file", mode: 0o644, blob: content },
  { path: "pkg/sub/link", type: "symlink", mode: 0o777, target: "../lib.so" },
  { path: "pkg/sub", type: "directory", mode: 0o755 },
] as const;
it("covers every signed name, file, mode, owner and symlink target in byte order", () => {
  const size = new Map([[content, 5]]);
  const digest = signedDirectoryDigest(entries, size, "/pkg");
  expect(signedDirectoryDigest([...entries].reverse(), size, "/pkg")).toBe(digest);
  for (const changed of [
    entries.slice(0, 2), [...entries, { ...entries[1], path: "pkg/unused" }],
    [entries[0], { ...entries[1], mode: 0o600 }, entries[2], entries[3]],
    [entries[0], entries[1], { ...entries[2], target: "elsewhere" }, entries[3]],
    [{ ...entries[0], ownership: { uid: 0, gid: 0 } }, ...entries.slice(1)],
  ]) expect(signedDirectoryDigest(changed, size, "/pkg")).not.toBe(digest);
  expect(() => signedDirectoryDigest([...entries, { ...entries[2], path: "pkg/alias.so", target: "/workspace/other.so" }], size, "/pkg")).toThrow();
  expect(() => signedDirectoryDigest(entries, new Map(), "/pkg")).toThrow();
  expect(() => signedDirectoryDigest(entries, size, "/pkg/link")).toThrow();
});

const fixture = process.env["OXIDEVM_BIONIC_SIGNED_FIXTURE"];
it.skipIf(fixture === undefined || fixture === "")("authors the exact full signed APK directory and refuses the wrong trust or executable", async () => {
  const root = fixture ?? "";
  const bundleDirectory = join(root, "bundle"), trust = await readImageTrust(join(root, "local-worker-test.public.json"));
  const accelerationProfile = await readFile(join(root, "../android-v2-bridge19.profile"));
  const options = { bundleDirectory, trust, accelerationProfile };
  const result = await createBionicLibraryPathProfile(options);
  const digest = createHash("sha256").update(accelerationProfile).digest("hex");
  expect(result.path).toBe("/usr/local/share/oxidevm/bionic-library-path.profile");
  expect(result.mode).toBe(0o444);
  expect(new TextDecoder().decode(result.bytes)).toBe(`OXLD\t1\nprofile\t${digest}\ndirectory\t762078658e64df4c3b7f5d327ac3dfce43847e4c7771f94a1edf16c1abca4e92\t/data/local/tmp/oxidevm-site-maker\n`);
  await expect(createBionicLibraryPathProfile({ ...options, trust: { ...trust, keyId: "other" } })).rejects.toThrow();
  await expect(createBionicLibraryPathProfile({ ...options, accelerationProfile: Buffer.from(accelerationProfile.toString().replace("libsm_node.so", "different.so")) })).rejects.toThrow();
});
