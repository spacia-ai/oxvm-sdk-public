import { ANDROID_NODE_PROFILE } from "../runtime/native-profile-identity.ts";
import { ANDROID_ADDON_PROFILE, MAX_ANDROID_ADDON_CANDIDATES, isAndroidAddonSibling } from "../runtime/android-addon-candidate.js";
import { exactKeys, record, string } from "../runtime/decode.js";
import { VMError } from "../runtime/errors.js";
import { decodeSHA256 } from "../values.js";
import type { FileArtifactInput } from "./contracts.js";
import { ANDROID_CA_PROFILE } from "../runtime/android-node-ca.js";
import { androidCaRows, type AndroidCaInput } from "./android-node-ca.js";
import { verifyArtifact } from "./files.js";
import { isNativeBridgeVersion, NATIVE_BRIDGE_VERSION, type NativeBridgeVersion } from "../runtime/native-bridge-version.js";

type QualifiedAddon = { readonly name: "next"; readonly version: "16.2.12" } | { readonly name: "swc"; readonly version: "1.15.47" | "1.16.13" }
  | { readonly name: "rollup"; readonly version: "4.64.2" }
  | { readonly name: "oxidevm-node-api-conformance"; readonly version: "1" };
interface NativeImageArtifact {
  readonly path: string;
  readonly artifact: FileArtifactInput;
}
type NativeCapabilityRequirements = readonly ["promise-is-promise-v1"] | readonly ["error-is-error-v1"]
  | readonly ["promise-is-promise-v1", "error-is-error-v1"];
export type AccelerationProfileOptions = {
  readonly dependencies: string;
  readonly host: FileArtifactInput;
  /** The wire version of the supplied helper. Defaults to the current helper version. */
  readonly bridgeVersion?: NativeBridgeVersion;
  /** Complete immutable guest-image packages. Rust verifies their source and content at launch. */
  readonly codeRoots?: readonly string[];
} & ({ readonly profile: "node24-bun1-v1"; readonly addons: readonly (QualifiedAddon & NativeImageArtifact)[] }
  | { readonly profile: typeof ANDROID_NODE_PROFILE; readonly node: NativeImageArtifact }
  | { readonly profile: typeof ANDROID_CA_PROFILE; readonly node: NativeImageArtifact; readonly nodeCa: AndroidCaInput; readonly addonCandidates?: readonly NativeImageArtifact[] }
  | { readonly profile: typeof ANDROID_ADDON_PROFILE; readonly node: NativeImageArtifact; readonly addonCandidates: readonly NativeImageArtifact[] }
  | {
    /** Requires an engine built with native-parity-fixtures; this is not a compatibility claim. */
    readonly profile: "native-parity-fixture-v1";
    readonly platform: { readonly os: "linux"; readonly architecture: "x86_64"; readonly libc: "musl"; readonly cpu: "x86-64-v3" };
    readonly capability: "node-api-experimental-v1";
    readonly addons: readonly NativeImageArtifact[];
    /** Managed or captured dependency libraries; Rust validates names, canonical paths and bytes. */
    readonly libraries?: readonly (NativeImageArtifact & { readonly name: string })[];
    readonly requiredCapabilities?: NativeCapabilityRequirements;
    /** Bind runtime-specific native semantics before execution; legacy profiles retain their prior contract. */
    readonly requiredRuntime?: "node" | "bun";
  });

function artifact(value: unknown): FileArtifactInput {
  const input = record(value, "acceleration artifact"); exactKeys(input, ["path", "sha256"]);
  const path = string(input["path"], "artifact.path");
  if (path === "" || path.length > 8192 || path.includes("\0")) throw new VMError("INVALID_ARGUMENT", "Invalid acceleration artifact path");
  return { path, sha256: decodeSHA256(input["sha256"], "artifact.sha256") };
}
function guestPath(value: unknown, workspace = true): string {
  const path = string(value, "acceleration guest path"), encoder = new TextEncoder();
  if (!path.startsWith(workspace ? "/workspace/" : "/") || encoder.encode(path).length >= 4096 || Array.from(path).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
    || path.slice(1).split("/").some(part => part === "" || part === "." || part === ".." || encoder.encode(part).length > 255)) throw new VMError("INVALID_ARGUMENT", "Invalid acceleration guest path");
  return path;
}

function capabilityRequirements(value: unknown): NativeCapabilityRequirements | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) {
    if (value.length === 1 && value[0] === "promise-is-promise-v1") return ["promise-is-promise-v1"];
    if (value.length === 1 && value[0] === "error-is-error-v1") return ["error-is-error-v1"];
    if (value.length === 2 && value[0] === "promise-is-promise-v1" && value[1] === "error-is-error-v1") return ["promise-is-promise-v1", "error-is-error-v1"];
  }
  throw new VMError("INVALID_ARGUMENT", "Invalid native capability requirements");
}

function runtimeRequirement(value: unknown): "node" | "bun" | undefined {
  if (value === undefined || value === "node" || value === "bun") return value;
  throw new VMError("INVALID_ARGUMENT", "Invalid native runtime requirement");
}

async function androidCandidateRows(input: unknown, executable: string, caFile?: string): Promise<string[]> {
  if (!Array.isArray(input) || input.length === 0 || input.length > MAX_ANDROID_ADDON_CANDIDATES) {
    throw new VMError("INVALID_ARGUMENT", "Expected one to eight Android add-on candidates");
  }
  const paths = new Set<string>(), rows: string[] = [];
  for (const value of input) {
    const candidate = record(value, "Android add-on candidate");
    exactKeys(candidate, ["path", "artifact"]);
    const path = guestPath(candidate["path"], false), file = artifact(candidate["artifact"]);
    if (!isAndroidAddonSibling(path, executable) || path === caFile || paths.has(path)) throw new VMError("INVALID_ARGUMENT", "Expected a distinct .so beside the Android runtime");
    paths.add(path);
    await verifyArtifact(file, process.cwd());
    rows.push(`addon-candidate\t${file.sha256}\t${path}`);
  }
  return rows;
}

/** Both Android descriptors use the same common fields, including the helper version. */
function androidBaseFields(supplied: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  if (!Object.hasOwn(supplied, "profile") || !Object.hasOwn(supplied, supplied["profile"] === ANDROID_CA_PROFILE ? "nodeCa" : "addonCandidates")) throw new VMError("INVALID_ARGUMENT", "Missing signed Android profile fields");
  const common = { ...supplied };
  common["profile"] = ANDROID_NODE_PROFILE;
  delete common["addonCandidates"];
  if (supplied["profile"] === ANDROID_CA_PROFILE) delete common["nodeCa"];
  return common;
}

function encodeProfile(lines: readonly string[]): { readonly path: "/usr/local/share/oxidevm/acceleration.profile"; readonly bytes: Uint8Array } {
  const bytes = new TextEncoder().encode(lines.join("\n") + "\n");
  if (bytes.length > 65536) throw new VMError("QUOTA_EXCEEDED", "Acceleration profile exceeds its byte bound");
  return { path: "/usr/local/share/oxidevm/acceleration.profile", bytes };
}

/** Generate image metadata. Rust authenticates bytes and captured generations independently at launch.
 * Since ADR 0026 an image needs no `node24-bun1-v1` profile: the engine admits a launch in any
 * project folder from its own dependency roots and vouches for add-ons itself. That profile keeps
 * working for images built for older engines, and its frozen name and version list goes when no
 * supported image ships one. Qualification-fixture profiles are unaffected. */
export async function createAccelerationProfile(options: AccelerationProfileOptions): Promise<{ readonly path: "/usr/local/share/oxidevm/acceleration.profile"; readonly bytes: Uint8Array }> {
  const supplied = record(options, "acceleration profile"), signedCandidates = supplied["profile"] === ANDROID_ADDON_PROFILE;
  const withCa = supplied["profile"] === ANDROID_CA_PROFILE;
  const input = signedCandidates || withCa ? androidBaseFields(supplied) : supplied, fixture = input["profile"] === "native-parity-fixture-v1";
  const android = input["profile"] === ANDROID_NODE_PROFILE;
  exactKeys(input, ["profile", "dependencies", "host", android ? "node" : "addons", ...(fixture ? ["platform", "capability"] : [])], ["bridgeVersion", "codeRoots", ...(fixture ? ["libraries", "requiredCapabilities", "requiredRuntime"] : [])]);
  const bridgeVersion = input["bridgeVersion"] === undefined ? NATIVE_BRIDGE_VERSION : input["bridgeVersion"];
  if (!isNativeBridgeVersion(bridgeVersion)) throw new VMError("INVALID_ARGUMENT", "Unsupported native helper bridge version");
  const declaredRoots = input["codeRoots"] === undefined ? [] : input["codeRoots"];
  if (!Array.isArray(declaredRoots) || declaredRoots.length > 64) throw new VMError("INVALID_ARGUMENT", "Invalid image code roots");
  const codeRoots = Array.from(declaredRoots, (value: unknown) => guestPath(value, false));
  if (fixture && codeRoots.length > 0 || codeRoots.some((path, index) => path === "/workspace" || path.startsWith("/workspace/") || path === input["dependencies"] || codeRoots.some((other, otherIndex) => index !== otherIndex && (path === other || path.startsWith(other + "/"))))) throw new VMError("INVALID_ARGUMENT", "Overlapping or unsupported image code roots");
  const required = capabilityRequirements(input["requiredCapabilities"]);
  const requiredRuntime = runtimeRequirement(input["requiredRuntime"]);
  if (!fixture && !android && input["profile"] !== "node24-bun1-v1") throw new VMError("FEATURE_NOT_AVAILABLE", "Unsupported acceleration profile");
  if (fixture) {
    const platform = record(input["platform"], "native artifact platform"); exactKeys(platform, ["os", "architecture", "libc", "cpu"]);
    if (platform["os"] !== "linux" || platform["architecture"] !== "x86_64" || platform["libc"] !== "musl" || platform["cpu"] !== "x86-64-v3" || input["capability"] !== "node-api-experimental-v1") throw new VMError("FEATURE_NOT_AVAILABLE", "Unsupported native qualification capability");
  }
  const dependencies = guestPath(input["dependencies"], !android), host = artifact(input["host"]);
  if (!dependencies.endsWith("/node_modules")) throw new VMError("INVALID_ARGUMENT", "Acceleration dependency path must end in node_modules");
  const imageRows = [`host\t${host.sha256}\t/usr/local/libexec/oxidevm-node-api-host`, ...(bridgeVersion === 15 ? [] : [`bridge\t${String(bridgeVersion)}`]),
    `dependencies\t${dependencies}`, ...codeRoots.map(path => `code-root\t${path}`)];
  if (android) {
    const node = record(input["node"], "Android Node image"); exactKeys(node, ["path", "artifact"]);
    const path = guestPath(node["path"], false), file = artifact(node["artifact"]);
    if (path === "/workspace" || path.startsWith("/workspace/")) throw new VMError("INVALID_ARGUMENT", "Android Node must come from the guest image");
    await verifyArtifact(host, process.cwd());
    await verifyArtifact(file, process.cwd());
    const ca = withCa ? await androidCaRows(supplied["nodeCa"], path) : undefined;
    const rows = signedCandidates || ca !== undefined && supplied["addonCandidates"] !== undefined ? await androidCandidateRows(supplied["addonCandidates"], path, ca?.path) : [];
    if (ca !== undefined) return encodeProfile(["OXAP\t11", `profile\t${ANDROID_CA_PROFILE}`, "platform\tandroid\tbionic\tarm64", `runtime\tnode\t${file.sha256}\t${path}`, ...imageRows, ...rows, ...ca.rows]);
    return encodeProfile([signedCandidates ? "OXAP\t10" : "OXAP\t9", `profile\t${signedCandidates ? ANDROID_ADDON_PROFILE : ANDROID_NODE_PROFILE}`,
      "platform\tandroid\tbionic\tarm64", `runtime\tnode\t${file.sha256}\t${path}`, ...imageRows, ...rows]);
  }
  const requested = input["addons"];
  if (!Array.isArray(requested) || requested.length > 8) throw new VMError("INVALID_ARGUMENT", "Acceleration supports at most eight native addons");
  const paths = new Set<string>();
  const addons = requested.map((value: unknown) => {
    const addon = record(value, "acceleration addon"); exactKeys(addon, fixture ? ["path", "artifact"] : ["name", "version", "path", "artifact"]);
    const path = guestPath(addon["path"]), file = artifact(addon["artifact"]);
    let declaration = `artifact\tnode-api\t${file.sha256}\t${path}`;
    if (!fixture) {
      const name = addon["name"], version = addon["version"];
      if (!((name === "next" && version === "16.2.12") || (name === "swc" && (version === "1.15.47" || version === "1.16.13")) || (name === "rollup" && version === "4.64.2") || (name === "oxidevm-node-api-conformance" && version === "1"))) throw new VMError("FEATURE_NOT_AVAILABLE", "Unsupported native addon version");
      declaration = `addon\t${name}\t${version}\t${path}`;
    }
    if (!path.startsWith(dependencies + "/") || !path.endsWith(".node")) throw new VMError("INVALID_ARGUMENT", "Native addon path must be inside its dependency generation");
    if (paths.has(path)) throw new VMError("INVALID_ARGUMENT", "Native addon path is duplicate"); paths.add(path);
    return { path, artifact: file, declaration };
  });
  const declared = input["libraries"] === undefined ? [] : input["libraries"], names = new Set<string>();
  if (!Array.isArray(declared) || declared.length > 32) throw new VMError("INVALID_ARGUMENT", "Acceleration supports at most 32 shared libraries");
  const libraries = declared.map((value: unknown) => {
    const library = record(value, "native shared library"); exactKeys(library, ["name", "path", "artifact"]);
    const name = string(library["name"], "library.name"), path = guestPath(library["path"], false), file = artifact(library["artifact"]);
    if (name === "" || name === "." || name === ".." || name.includes("/") || new TextEncoder().encode(name).length > 255 || Array.from(name).some(character => character.charCodeAt(0) < 33 || character.charCodeAt(0) === 127)) throw new VMError("INVALID_ARGUMENT", "Invalid shared-library name");
    if (!["/lib/", "/usr/lib/", "/usr/local/lib/"].some(directory => path === directory + name) && !(name === "libc.musl-x86_64.so.1" && path === "/lib/ld-musl-x86_64.so.1")
      && !(path.startsWith(dependencies + "/") && path.endsWith("/" + name))) throw new VMError("FEATURE_NOT_AVAILABLE", "Shared library must use a managed path or its captured dependency root");
    if (paths.has(path) || names.has(name)) throw new VMError("INVALID_ARGUMENT", "Duplicate shared-library identity"); paths.add(path); names.add(name);
    return { artifact: file, vendored: path.startsWith(dependencies + "/"), declaration: `library\t${name}\t${file.sha256}\t${path}` };
  });
  for (const file of [host, ...addons.map(addon => addon.artifact), ...libraries.map(library => library.artifact)]) await verifyArtifact(file, process.cwd());
  const version = requiredRuntime !== undefined ? 7 : required === undefined ? libraries.some(library => library.vendored) ? 4 : input["libraries"] === undefined ? 2 : 3 : required.length === 1 && required[0] === "promise-is-promise-v1" ? 5 : 6;
  const header = fixture ? [`OXAP\t${String(version)}`, "profile\tnative-parity-fixture-v1", "platform\tlinux-x86_64\tmusl\tx86-64-v3", "capability\tnode-api-experimental-v1", ...(requiredRuntime === undefined ? [] : [`requires-runtime\t${requiredRuntime}`]), ...(required === undefined ? [] : [`requires\t${required.join("\t")}`])] : ["OXAP\t1", "profile\tnode24-bun1-v1"];
  if (codeRoots.length > 0) header[0] = "OXAP\t8";
  return encodeProfile([...header, ...imageRows, ...addons.map(addon => addon.declaration), ...libraries.map(library => library.declaration)]);
}
