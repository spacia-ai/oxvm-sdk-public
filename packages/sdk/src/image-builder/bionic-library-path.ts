import { createHash } from "node:crypto";
import { posix } from "node:path";
import { decodeTrustedImageKey, type TrustedImageKey } from "../image.js";
import { VMError } from "../runtime/errors.js";
import type { UserspaceRootfsEntry } from "../runtime/userspace-rootfs.js";
import { readImageBundle } from "./bundle.js";
import { hash } from "./files.js";

const path = "/usr/local/share/oxidevm/bionic-library-path.profile";
const invalid = (message: string) => new VMError("INVALID_ARGUMENT", message);

function u32(n: number) { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; }
function u64(n: number) { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; }

/** Match the Rust SignedPackage directory walk. Hash every path and the signed file contents.
 * Reject hardlinks until the author can bind their inode metadata to the served VFS view. */
export function signedDirectoryDigest(entries: readonly UserspaceRootfsEntry[], sizes: ReadonlyMap<string, number>, directory: string): string {
  const members = new Map<string, UserspaceRootfsEntry>(), children = new Map<string, string[]>();
  for (const entry of entries) {
    const name = `/${entry.path}`;
    if (name !== directory && !name.startsWith(`${directory}/`)) continue;
    if (members.size >= 100_000 || members.has(name) || (entry.mode & 0o6000) !== 0 || entry.type === "hardlink") throw invalid("Unsupported signed directory entry");
    if (entry.type === "symlink" && posix.dirname(name) === directory) throw invalid("A direct library candidate must have immutable file contents");
    members.set(name, entry);
    const parent = posix.dirname(name), siblings = children.get(parent) ?? [];
    siblings.push(name);
    children.set(parent, siblings);
  }
  if (members.get(directory)?.type !== "directory") throw invalid("Missing signed library directory");
  const digest = createHash("sha256"), pending = [directory];
  let visited = 0;
  while (pending.length > 0) {
    const name = pending.pop();
    if (name === undefined) break;
    const entry = members.get(name);
    if (entry === undefined || name.slice(directory.length).split("/").length > 129) throw invalid("Invalid signed directory tree");
    visited++;
    digest.update(Buffer.from([entry.ownership === undefined ? 0 : 1]));
    if (entry.ownership !== undefined) digest.update(u32(entry.ownership.uid)).update(u32(entry.ownership.gid));
    const full = Buffer.from(name);
    digest.update(u64(full.length)).update(full);
    switch (entry.type) {
      case "directory": {
        digest.update(u32(0o040000 | entry.mode)).update(Buffer.from([0]));
        const names = children.get(name) ?? [];
        names.sort((a, b) => Buffer.compare(Buffer.from(b), Buffer.from(a)));
        for (const child of names) pending.push(child);
        break;
      }
      case "file": {
        const bytes = sizes.get(entry.blob);
        if (bytes === undefined) throw invalid("Missing signed file digest");
        digest.update(u32(0o100000 | entry.mode)).update(Buffer.from([1])).update(u64(bytes)).update(Buffer.from(entry.blob, "hex"));
        break;
      }
      case "symlink": {
        const dest = Buffer.from(entry.target);
        digest.update(u32(0o120000 | entry.mode)).update(Buffer.from([2])).update(u64(dest.length)).update(dest);
        break;
      }
      case "hardlink": throw invalid("Unsupported signed hardlink");
    }
  }
  if (visited !== members.size) throw invalid("Incomplete signed directory tree");
  return digest.digest("hex");
}

export interface BionicLibraryPathProfileOptions {
  readonly bundleDirectory: string;
  /** Use an independent trust anchor for the signed source image. */
  readonly trust: TrustedImageKey;
  /** Exact Android acceleration.profile bytes to install in the destination image. */
  readonly accelerationProfile: Uint8Array;
}

/** Write the returned root-owned file into the destination image before signing that image. */
export async function createBionicLibraryPathProfile(options: BionicLibraryPathProfileOptions) {
  const trust = decodeTrustedImageKey(options.trust);
  if (!(options.accelerationProfile instanceof Uint8Array) || options.accelerationProfile.byteLength > 65536) throw invalid("Expected an image trust anchor and an Android acceleration profile");
  const profile = Buffer.from(options.accelerationProfile);
  const lines = new TextDecoder("utf-8", { fatal: true }).decode(profile).split("\n");
  const runtime = lines.filter(line => line.startsWith("runtime\t")).map(line => line.split("\t"));
  const [kind, type, sha, executable] = runtime[0] ?? [];
  if (!(lines[0] === "OXAP\t10" && lines.includes("profile\tandroid-node24-v2") || lines[0] === "OXAP\t11" && lines.includes("profile\tandroid-node24-v3"))
    || !lines.includes("platform\tandroid\tbionic\tarm64") || lines.at(-1) !== "" || runtime.length !== 1 || runtime[0]?.length !== 4
    || kind !== "runtime" || type !== "node" || sha === undefined || !/^[0-9a-f]{64}$/u.test(sha) || executable === undefined
    || !executable.startsWith("/") || executable.startsWith("/workspace/") || !/^[!-~]+$/u.test(executable) || /[!$:\\]/u.test(executable)
    || executable.length >= 4096 || executable.slice(1).split("/").some(part => part.length === 0 || part.length > 255 || part === "." || part === "..")) throw invalid("Invalid Android Node runtime row");
  const directory = posix.dirname(executable);
  if (directory === "/") throw invalid("Expected a signed package directory");
  const { manifest } = await readImageBundle(options.bundleDirectory, trust);
  if (!("entries" in manifest) || manifest.architecture !== "aarch64" || manifest.cpuProfile !== "android-arm64") throw invalid("Expected a signed Android arm64 image");
  const node = manifest.entries.find(entry => entry.path === executable.slice(1));
  if (node?.type !== "file" || node.blob !== sha) throw invalid("Node does not match the signed image");
  const tree = signedDirectoryDigest(manifest.entries, new Map(manifest.blobs.map(blob => [blob.sha256, blob.bytes])), directory);
  return { path, mode: 0o444, ownership: { uid: 0, gid: 0 }, bytes: new TextEncoder().encode(`OXLD\t1\nprofile\t${hash(profile)}\ndirectory\t${tree}\t${directory}\n`) } as const;
}
