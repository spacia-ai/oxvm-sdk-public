import { exactKeys, integer, record, string } from "./decode.ts";
import { TYPESCRIPT } from "./command-interceptor-identity.ts";
import { ESBUILD } from "./esbuild-identity.ts";
import { Reader, Writer, protocol, decodeJSIdentity, type JSProcessIdentity } from "./js-process/codec.ts";
import { isTrappableSignal, type TrappableSignalNumber } from "./js-process/signals.ts";
import { ANDROID_NODE_PROFILE, LINUX_CA_PROFILE, isNativeProfileIdentity, type NativeProfileIdentity } from "./native-profile-identity.ts";
import { isNativeBridgeVersion, type NativeBridgeVersion } from "./native-bridge-version.ts";
import { isModuleCommandName, moduleCommandPath } from "./module-command-names.ts";
import { ANDROID_ADDON_PROFILE, MAX_ANDROID_ADDON_CANDIDATES, isAndroidAddonSibling } from "./android-addon-candidate.ts";
import { ANDROID_CA_PROFILE, MAX_NODE_CA_BYTES } from "./android-node-ca.ts";
import { checkNodeCaEnvironment, decodeNodeCa, readNodeCa, readNodeCaBody, type NativeNodeCa } from "./node-ca-wire.ts";

export const NATIVE_EVAL_MAX_UNITS = 256 * 1024;
export const NATIVE_EVAL_ENTRY = "[worker eval]";
export const NATIVE_CLI_EVAL_ENTRY = "[eval]";
export const NATIVE_TEST_ENTRY = "[test]";
/** `probe`: a sealed trial load of the add-on at the entry path; no application code runs (ADR 0026). */
export type NativeProcessSource = { readonly kind: "file" } | { readonly kind: "eval"; readonly code: string } | { readonly kind: "probe" } | { readonly kind: "test" };

/** Eval source is a JavaScript string, whose unpaired UTF-16 units must survive transport. */
export function encodeNativeEvalSource(value: unknown): Uint8Array {
  if (typeof value !== "string") throw Object.assign(new TypeError("options.eval requires a string worker source"), { code: "ERR_INVALID_ARG_VALUE" });
  if (value.length > NATIVE_EVAL_MAX_UNITS) throw new RangeError("Worker eval source exceeds its code-unit limit");
  const bytes = new Uint8Array(value.length * 2), view = new DataView(bytes.buffer);
  for (let index = 0; index < value.length; index++) view.setUint16(index * 2, value.charCodeAt(index), true);
  return bytes;
}

export function decodeNativeEvalSource(bytes: Uint8Array): string {
  if (bytes.length % 2 !== 0 || bytes.length > NATIVE_EVAL_MAX_UNITS * 2) protocol("Invalid worker eval source length");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let source = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    const length = Math.min(8192, bytes.length - offset) / 2;
    source += String.fromCharCode(...Array.from({ length }, (_, index) => view.getUint16(offset + index * 2, true)));
  }
  return source;
}

function decodeNativeSource(input: unknown): NativeProcessSource {
  const source = record(input, "native program source");
  if (source["kind"] === "file") { exactKeys(source, ["kind"]); return { kind: "file" }; }
  if (source["kind"] === "probe") { exactKeys(source, ["kind"]); return { kind: "probe" }; }
  if (source["kind"] === "test") { exactKeys(source, ["kind"]); return { kind: "test" }; }
  if (source["kind"] !== "eval") protocol("Unknown native program source");
  exactKeys(source, ["kind", "code"]);
  const code = string(source["code"], "native eval source");
  if (code.length > NATIVE_EVAL_MAX_UNITS) protocol("Native eval source exceeds its code-unit limit");
  return { kind: "eval", code };
}

/** A frozen dependency root Rust captured: project `node_modules` or package store entries. */
export type NativeProcessRoot = { readonly kind: "dependencies" | "store"; readonly path: string }
  | { readonly kind: "image"; readonly path: string; readonly sha256: string };
/** A runtime binary in no catalog row: the build its own probe reported, which the process
 * presents as `process.version`, `process.versions` and `process.config` (ADR 0026, 1.5). */
export interface NativeRuntimeBuild {
  /** Omitted by the Linux x64 build format. */
  readonly target?: "android-arm64";
  readonly version: string; readonly node: string; readonly uv: string; readonly napi: string;
  /** Bun's own version; empty for Node. */
  readonly bun: string;
  /** `process.config` as the binary printed it: JSON text of an object. */
  readonly config: string;
}
export interface NativeProcessProfile {
  readonly runtime: "node" | "bun";
  /** A catalog path, or with a probed build any path that resolves to a file named `node` or `bun`. */
  readonly executable: string;
  readonly runtimeSHA256: string;
  readonly identity: NativeProfileIdentity;
  readonly nodeCa?: NativeNodeCa;
  /** In Node's lookup order from the entry, then the working directory and links (ADR 0026). */
  readonly roots: readonly NativeProcessRoot[];
  /** Why Rust vouched for the launch: qualified add-ons, no add-on in any root, a remembered
   * trial load, or the launch is itself a trial load of its one add-on (ADR 0026). */
  readonly basis: "qualified" | "no-addons" | "verified" | "trial";
  readonly dependencyGeneration: bigint;
  readonly artifacts: readonly ({ readonly path: string; readonly sha256: string; readonly inode: bigint } & ({ readonly kind: "node-api" } | { readonly kind: "shared-library"; readonly soname: string }))[];
  readonly moduleSearchPaths: readonly string[];
  readonly requiredCapabilities: 0 | 1 | 2 | 3;
  /** The Node-API operation set the host speaks, which this process must be served (ADR 0026). */
  readonly operationSet: number;
  /** The bytes this launch may share with native code at once, from its admission basis (OXCR 21). */
  readonly sharedBufferBudget: number;
  /** Null for the catalog builds, whose data the SDK carries itself. */
  readonly runtimeBuild: NativeRuntimeBuild | null;
}

/** How an accelerated `native-node` launch connects to Linux (OXCR 26). */
export type NativeHostMode =
  | { readonly kind: "bridge"; readonly input: number; readonly output: number; readonly bridgeVersion: NativeBridgeVersion }
  | { readonly kind: "proxy" };

export interface NativeThreadIdentity { readonly tid: number; readonly parent: bigint; readonly stdio: readonly [number, number, number] }
export type NativeProcessContext = { readonly kind: "main" } | ({ readonly kind: "thread" } & NativeThreadIdentity) | { readonly kind: "fork"; readonly parent: bigint };

function canonicalPath(value: string): boolean {
  return value.startsWith("/") && value.split("/").slice(1).every(part => part !== "" && part !== "." && part !== ".." && !Array.from(part).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127));
}
function workspacePath(value: string): boolean { return value.startsWith("/workspace/") && canonicalPath(value); }
export const NATIVE_MAX_ROOTS = 64;
export const NATIVE_MAX_ARTIFACTS = 256;
/** The most bytes a launch may share with native code at once: the native bridge's own limit (OXCR 21 carries a budget up to it). */
export const NATIVE_MAX_SHARED_BYTES = 128 * 1024 * 1024;
/** Whether `path` lies in one of the roots Rust froze for this launch. */
export function insideRoot(path: string, roots: readonly NativeProcessRoot[]): boolean {
  return roots.some(root => path === root.path || path.startsWith(root.path + "/"));
}
export function decodeNativeRoots(input: unknown): readonly NativeProcessRoot[] {
  if (!Array.isArray(input) || input.length > NATIVE_MAX_ROOTS) protocol("Invalid native dependency roots");
  const roots = input.map((value: unknown): NativeProcessRoot => {
    const root = record(value, "native dependency root"); exactKeys(root, ["kind", "path", ...(root["kind"] === "image" ? ["sha256"] : [])]);
    const kind = root["kind"], path = string(root["path"], "native dependency root path"), parts = path.split("/");
    if (kind === "image") {
      const sha256 = string(root["sha256"], "image code identity");
      if (!canonicalPath(path) || path === "/" || path === "/workspace" || path.startsWith("/workspace/") || new TextEncoder().encode(path).byteLength >= 4096 || !/^[a-f0-9]{64}$/u.test(sha256)) protocol("Invalid image code root");
      return { kind, path, sha256 };
    }
    if (kind !== "dependencies" && kind !== "store" || !canonicalPath(path) || new TextEncoder().encode(path).byteLength >= 4096
      || parts.indexOf("node_modules") !== parts.length - 1 || !path.startsWith(kind === "dependencies" ? "/workspace/" : "/home/")) protocol("Invalid native dependency root");
    return { kind, path };
  });
  if (roots.some((root, index) => roots.some((other, otherIndex) => index !== otherIndex && (root.path === other.path || root.path.startsWith(other.path + "/"))))) protocol("Overlapping native dependency roots");
  return roots;
}

export function readNativeRoots(r: Reader): readonly NativeProcessRoot[] {
  const roots = Array.from({ length: integer(r.u32(), "native root count", 0, NATIVE_MAX_ROOTS) }, () => {
    const kind = r.u8(); if (kind > 2) protocol("Unknown native root kind");
    const path = r.text(4095);
    if (kind === 2) return { kind: "image", path, sha256: Array.from(r.raw(32), byte => byte.toString(16).padStart(2, "0")).join("") };
    return { kind: kind === 0 ? "dependencies" : "store", path };
  });
  return decodeNativeRoots(roots);
}

/** Whether each of descriptors 0 to 2 is a terminal, as the launched module command sees them. */
export interface ModuleCommandTerminals { readonly stdin: boolean; readonly stdout: boolean; readonly stderr: boolean }
/** ADR 0027: the engine stub at a registered `/usr/local/bin/<name>` runs registration `registration`'s module. */
export interface ModuleCommandProgram { readonly kind: "module-command"; readonly registration: number; readonly name: string; readonly path: string; readonly terminals: ModuleCommandTerminals }
export interface UserspaceCommandHostRequest extends JSProcessIdentity {
  readonly kind: "command";
  readonly pid: number;
  readonly tty: boolean; readonly cwd: string;
  /** A module command's argv is the caller's whole argv, argv[0] included; other programs' omit the launcher. */
  readonly args: readonly string[]; readonly environment: readonly string[];
  readonly program: { readonly kind: "typescript"; readonly entry: string; readonly executable: "/usr/bin/node" | "/usr/local/bin/bun" } | { readonly kind: "worker"; readonly token: bigint } | { readonly kind: "esbuild"; readonly executable: string; readonly version: "0.25.12" } | { readonly kind: "native-node"; readonly entry: string; readonly source: NativeProcessSource; readonly hostMode: NativeHostMode; readonly profile: NativeProcessProfile; readonly context: NativeProcessContext } | ModuleCommandProgram;
}

/** OXCR 19 tag 4: u32 registration, blob name, blob path, u8 terminals (bit n: descriptor n is a terminal). */
function readModuleCommand(r: Reader): ModuleCommandProgram {
  const registration = r.u32(), name = r.text(64), path = r.text(4095), bits = r.u8();
  if (registration === 0 || !isModuleCommandName(name) || path !== moduleCommandPath(name) || bits > 0b111) protocol("Unregistered module command launch");
  return { kind: "module-command", registration, name, path, terminals: { stdin: (bits & 1) !== 0, stdout: (bits & 2) !== 0, stderr: (bits & 4) !== 0 } };
}

export function decodeUserspaceCommandRequest(bytes: Uint8Array): UserspaceCommandHostRequest {
  const r = new Reader(bytes);
  const magic = new TextDecoder().decode(r.raw(4)), version = r.u32();
  if (bytes.byteLength > 2 * 1024 * 1024 + NATIVE_EVAL_MAX_UNITS * 2 + 16384 + (version === 25 || version === 26 ? 2 * MAX_NODE_CA_BYTES : version === 23 ? MAX_NODE_CA_BYTES : 0)) protocol("JS launch record exceeds its limit");
  if (magic !== "OXCR" || version !== 21 && version !== 22 && version !== 23 && version !== 25 && version !== 26) protocol("JS launch record version mismatch");
  const { generation, id } = decodeJSIdentity(r.u64(), r.u64());
  const pid = r.u32(), tty = r.u8(), cwd = r.text(4095), tag = r.u8();
  if (version > 21 && tag !== 2) protocol("JS launch record version mismatch");
  let program: UserspaceCommandHostRequest["program"];
  if (tag === 0) {
    const entry = r.text(4095), executable = r.text(4095);
    if (!TYPESCRIPT.entries.some(allowed => allowed === entry) || (executable !== "/usr/bin/node" && executable !== "/usr/local/bin/bun")) protocol("Unqualified TypeScript process");
    program = { kind: "typescript", entry, executable };
  } else if (tag === 1) {
    const token = r.u64(); if (token === 0n || token > 0xffff_ffffn) protocol("Invalid JS worker token"); program = { kind: "worker", token };
  } else if (tag === 2) {
    const sourceTag = r.u8(); if (sourceTag > 3) protocol("Unknown native entry kind");
    const rawEntry = sourceTag === 1 ? NATIVE_EVAL_ENTRY : sourceTag === 3 ? NATIVE_TEST_ENTRY : r.text(4095);
    const source = sourceTag === 0 ? { kind: "file" } : sourceTag === 2 ? { kind: "probe" } : sourceTag === 3 ? { kind: "test" } : { kind: "eval", code: decodeNativeEvalSource(r.blob(NATIVE_EVAL_MAX_UNITS * 2)) };
    const bridgeFds = version === 26 ? null : { input: r.u32(), output: r.u32() };
    const runtime = r.u8(), executable = r.text(4095), runtimeSHA256 = r.text(64), identity = r.text(255);
    if (version !== 26 && ((version === 22) !== (identity === ANDROID_ADDON_PROFILE) || (version === 23) !== (identity === ANDROID_CA_PROFILE) || (version === 25) !== (identity === LINUX_CA_PROFILE))) protocol("JS launch record version mismatch");
    const roots = readNativeRoots(r);
    const basisCode = r.u8(); if (basisCode > 3) protocol("Unknown native admission basis");
    const basis = basisCode === 0 ? "qualified" : basisCode === 1 ? "no-addons" : basisCode === 2 ? "verified" : "trial", dependencyGeneration = r.u64();
    const count = integer(r.u32(), "native artifact count", 0, NATIVE_MAX_ARTIFACTS);
    const artifacts = Array.from({ length: count }, () => {
      const tag = r.u8(); if (tag > 1) protocol("Unsupported native artifact kind");
      const kind = tag === 0 ? { kind: "node-api" } : { kind: "shared-library", soname: r.text(255) };
      return { ...kind, path: r.text(4095), sha256: r.text(64), inode: r.u64() };
    });
    const moduleSearchPaths = r.strings();
    const requiredCapabilities = r.u32();
    const hostMode: unknown = bridgeFds === null ? { kind: "proxy" } : { kind: "bridge", input: bridgeFds.input, output: bridgeFds.output, bridgeVersion: r.u8() };
    const operationSet = r.u32(), sharedBufferBudget = r.u32(), buildTag = r.u8();
    if (buildTag > 2) protocol("Unknown native runtime build tag");
    const runtimeBuild = buildTag === 0 ? null : readRuntimeBuild(r, buildTag);
    let ca: { readonly nodeCa?: NativeNodeCa } = {};
    if (version === 23 || version === 25) {
      ca = { nodeCa: readNodeCa(r, version === 25) };
    } else if (version === 26) {
      const caKind = r.u8();
      if (caKind === 1) ca = { nodeCa: readNodeCaBody(r, false) };
      else if (caKind === 2) ca = { nodeCa: readNodeCaBody(r, true) };
      else if (caKind !== 0) protocol("Invalid proxy node CA tag");
      if ((caKind === 1) !== (identity === ANDROID_CA_PROFILE) || (caKind === 2) !== (identity === LINUX_CA_PROFILE)) protocol("JS launch record version mismatch");
    }
    if (runtime > 1) protocol("Unqualified native runtime");
    const tag = r.u8();
    if (tag > 2) protocol("Invalid native environment tag");
    const context = tag === 0 ? { kind: "main" } : tag === 2 ? { kind: "fork", parent: r.u64() } : { kind: "thread", tid: r.u32(), parent: r.u64(), stdio: [r.u32(), r.u32(), r.u32()] };
    const entry = sourceTag === 1 ? (context.kind === "main" ? NATIVE_CLI_EVAL_ENTRY : NATIVE_EVAL_ENTRY) : rawEntry;
    program = decodeNativeProcessProgram({ kind: "native-node", entry, source, hostMode, profile: { runtime: runtime === 0 ? "node" : "bun", executable, runtimeSHA256, identity, roots, basis, dependencyGeneration, artifacts, moduleSearchPaths, requiredCapabilities, operationSet, sharedBufferBudget, runtimeBuild, ...ca }, context });
  } else if (tag === 3) {
    const executable = r.text(4095), version = r.text(64);
    if (!executable.startsWith("/") || executable.includes("\0") || executable.split("/").slice(1).some(part => part === "" || part === "." || part === "..")
      || Array.from(executable).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127) || version !== ESBUILD.version) protocol("Unqualified esbuild compiler");
    program = { kind: "esbuild", executable, version };
  } else if (tag === 4) {
    program = readModuleCommand(r);
    // Rust reads the process's terminal flag from descriptor 1 of the same descriptor table.
    if (program.terminals.stdout !== (tty === 1)) protocol("Module command terminals contradict the launch");
  } else protocol("Unknown JS process program");
  const args = r.strings(), environment = r.strings(); r.end();
  if (program.kind === "native-node" && program.profile.nodeCa !== undefined) checkNodeCaEnvironment(program.profile.nodeCa, environment, program.context.kind === "thread");
  if (program.kind === "esbuild" && (args[1] !== `--service=${ESBUILD.version}` || args.length !== 2 && (args.length !== 3 || args[2] !== "--ping"))) protocol("Invalid esbuild service invocation");
  if (generation === 0n || id === 0n || pid === 0 || tty > 1 || !cwd.startsWith("/") || cwd.includes("\0") || [...args, ...environment].some(value => value.includes("\0"))) protocol("Invalid JS launch identity or metadata");
  return { kind: "command", generation, id, pid, tty: tty === 1, cwd, program, args, environment };
}
export function encodeCommandIo(request: { readonly generation: bigint; readonly id: bigint }, operation: 0 | 4 | 6): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(21), view = new DataView(bytes.buffer);
  view.setUint32(0, 1, true); bytes[4] = operation; view.setBigUint64(5, request.generation, true); view.setBigUint64(13, request.id, true); return bytes;
}

/** Command operation 6 (ADR 0027): the next host-caught signal notice of a running JS process, or no notice. */
export function encodeCommandNoticeRequest(): Uint8Array<ArrayBuffer> { return encodeCommandIo({ generation: 0n, id: 0n }, 6); }

/**
 * A signal Rust caught for a JS process's worker instead of its default action, with the flags it was caught with and
 * the siginfo it arrived with: `code` is si_code, `sender` and `uid` are si_pid and si_uid (zero unless the signal came
 * from kill, sigqueue or a child), and `value` is si_value (zero unless it was queued or a timer's).
 */
export interface CommandSignalNotice extends JSProcessIdentity {
  readonly pid: number; readonly signal: TrappableSignalNumber; readonly restart: boolean; readonly interrupt: boolean;
  readonly code: number; readonly sender: number; readonly uid: number; readonly value: bigint;
}

/**
 * OXCS 2, operation 6's answer: "OXCS", u32 2, u64 generation, u64 id, u32 pid, u8 signal, u8 flags (bit 0 restart,
 * bit 1 interrupt), i32 si_code, u32 si_pid, u32 si_uid, u64 si_value, 50 bytes, or an empty record. OXCS 1 is refused.
 */
export function decodeCommandNotice(bytes: Uint8Array): CommandSignalNotice | null {
  if (bytes.byteLength === 0) return null;
  const r = new Reader(bytes);
  if (new TextDecoder().decode(r.raw(4)) !== "OXCS" || r.u32() !== 2) protocol("Signal notice version mismatch");
  const { generation, id } = decodeJSIdentity(r.u64(), r.u64()), pid = integer(r.u32(), "signal notice pid", 1, 0x7fff_ffff), signal = r.u8(), flags = r.u8();
  const code = r.u32() | 0, sender = r.u32(), uid = r.u32(), value = r.u64(); r.end();
  if (!isTrappableSignal(signal) || flags > 0b11 || sender > 0x7fff_ffff) protocol("Invalid signal notice");
  return { generation, id, pid, signal, restart: (flags & 1) !== 0, interrupt: (flags & 2) !== 0, code, sender, uid, value };
}

/** Command operation 7 (ADR 0027): the worker's process ends killed by a trappable signal; Rust answers an empty record. */
export function encodeCommandSignalExit(request: JSProcessIdentity, signal: number): Uint8Array<ArrayBuffer> {
  if (!isTrappableSignal(signal)) protocol("A JS process can end only by a trappable signal");
  return new Writer().u32(1).u8(7).u64(request.generation).u64(request.id).u8(signal).finish();
}
export function encodeCommandExit(request: { readonly generation: bigint; readonly id: bigint }, code: number): Uint8Array<ArrayBuffer> {
  return new Writer().raw(new TextEncoder().encode("OXCC")).u32(1).u64(request.generation).u64(request.id).u8(code).finish();
}


const MAX_BUILD_FIELD = 64, MAX_BUILD_CONFIG = 64 * 1024;
function printable(value: string, limit: number): boolean { return value.length <= limit && /^[\x20-\x7e]*$/u.test(value); }
/** Rust's layout: five u16-prefixed fields, then the u32-prefixed configuration. */
function readRuntimeBuild(r: Reader, tag: number): NativeRuntimeBuild {
  const field = (): string => { const bytes = r.raw(r.u16()); return new TextDecoder().decode(bytes); };
  const version = field(), node = field(), uv = field(), napi = field(), bun = field(), length = r.u32();
  if (length > MAX_BUILD_CONFIG) protocol("Native runtime configuration exceeds its limit");
  let config: string;
  try { config = new TextDecoder("utf-8", { fatal: true }).decode(r.raw(length)); } catch { return protocol("Invalid native runtime configuration"); }
  return { version, node, uv, napi, bun, config, ...(tag === 2 ? { target: "android-arm64" } : {}) };
}
function decodeRuntimeBuild(input: unknown, runtime: unknown): NativeRuntimeBuild | null {
  if (input === null) return null;
  const build = record(input, "native runtime build"); exactKeys(build, ["version", "node", "uv", "napi", "bun", "config"], ["target"]);
  const target = build["target"];
  if (target !== undefined && (target !== "android-arm64" || runtime !== "node")) protocol("Invalid native runtime target");
  const [version, node, uv, napi, bun] = (["version", "node", "uv", "napi", "bun"] as const).map(key => string(build[key], "native runtime build field"));
  const config = string(build["config"], "native runtime configuration");
  if (version === undefined || node === undefined || uv === undefined || napi === undefined || bun === undefined
    || ![version, node, uv, napi, bun].every(value => printable(value, MAX_BUILD_FIELD)) || new TextEncoder().encode(config).byteLength > MAX_BUILD_CONFIG
    || version !== `v${node}` || (runtime === "bun") !== (bun !== "")) protocol("Invalid native runtime build");
  let parsed: unknown;
  try { parsed = JSON.parse(config); } catch { return protocol("Invalid native runtime configuration"); }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) protocol("Invalid native runtime configuration");
  return { version, node, uv, napi, bun, config, ...(target === "android-arm64" ? { target } : {}) };
}

function decodeNativeHostMode(input: unknown): NativeHostMode {
  const mode = record(input, "native host mode");
  if (mode["kind"] === "proxy") {
    exactKeys(mode, ["kind"]);
    return { kind: "proxy" };
  }
  if (mode["kind"] !== "bridge") protocol("Unknown native host mode");
  exactKeys(mode, ["kind", "input", "output", "bridgeVersion"]);
  const fdInput = integer(mode["input"], "native input", 3, 0x7fff_ffff);
  const output = integer(mode["output"], "native output", 3, 0x7fff_ffff);
  const bridgeVersion = mode["bridgeVersion"];
  if (!isNativeBridgeVersion(bridgeVersion)) protocol("Unknown native bridge version of the host helper");
  if (fdInput === output) protocol("Aliased native bridge descriptors");
  return { kind: "bridge", input: fdInput, output, bridgeVersion };
}

export function decodeNativeProcessProgram(input: unknown): Extract<UserspaceCommandHostRequest["program"], { kind: "native-node" }> {
  const program = record(input, "native process program"); exactKeys(program, ["kind", "entry", "source", "hostMode", "profile", "context"]);
  const entry = string(program["entry"], "native process entry"), hostMode = decodeNativeHostMode(program["hostMode"]);
  const source = decodeNativeSource(program["source"]);
  const p = record(program["profile"], "native compatibility profile"); exactKeys(p, ["runtime", "executable", "runtimeSHA256", "identity", "roots", "basis", "dependencyGeneration", "artifacts", "moduleSearchPaths", "requiredCapabilities", "operationSet", "sharedBufferBudget", "runtimeBuild", ...(p["identity"] === ANDROID_CA_PROFILE || p["identity"] === LINUX_CA_PROFILE ? ["nodeCa"] : [])]);
  const operationSet = integer(p["operationSet"], "native operation set", 0, 0xffff), sharedBufferBudget = integer(p["sharedBufferBudget"], "native shared-buffer budget", 1, NATIVE_MAX_SHARED_BYTES);
  const requiredCapabilities = p["requiredCapabilities"];
  if (requiredCapabilities !== 0 && requiredCapabilities !== 1 && requiredCapabilities !== 2 && requiredCapabilities !== 3 || requiredCapabilities !== 0 && p["identity"] !== "native-parity-fixture-v1") protocol("Invalid native capability requirements");
  const runtimeSHA256 = string(p["runtimeSHA256"], "native runtime digest");
  if (!/^[a-f0-9]{64}$/u.test(runtimeSHA256)) protocol("Invalid native runtime digest");
  const runtime = p["runtime"], executable = string(p["executable"], "native runtime executable"), identity = p["identity"], roots = decodeNativeRoots(p["roots"]), basis = p["basis"], dependencyGeneration = p["dependencyGeneration"], values = p["artifacts"];
  const runtimeBuild = decodeRuntimeBuild(p["runtimeBuild"], runtime);
  if (identity === ANDROID_NODE_PROFILE) {
    // OXAP 9 identifies a guest-image executable. Its generic .node trials use their own identity.
    if (runtimeBuild?.target !== "android-arm64" || !/^24\.[0-9]+\.[0-9]+$/u.test(runtimeBuild.node)
      || executable === "/workspace" || workspacePath(executable) || executable.split("/").some(part => new TextEncoder().encode(part).byteLength > 255)
      || basis === "trial" || sharedBufferBudget !== (basis === "verified" ? 8 << 20 : NATIVE_MAX_SHARED_BYTES)) protocol("Invalid Android Node v1 launch contract");
  }
  const linuxCa = identity === LINUX_CA_PROFILE, withCa = identity === ANDROID_CA_PROFILE || linuxCa;
  const ca = withCa ? { nodeCa: decodeNodeCa(p["nodeCa"], executable, runtimeSHA256, linuxCa) } : {};
  if (withCa && (runtime !== "node" || runtimeBuild === null || runtimeBuild.target !== (linuxCa ? undefined : "android-arm64") || !/^24\.[0-9]+\.[0-9]+$/u.test(runtimeBuild.node)
    || sharedBufferBudget !== (basis === "trial" || basis === "verified" ? 8 << 20 : 128 << 20))) protocol("Invalid Node CA launch contract");
  if (ca.nodeCa?.system === "file-and-directory") {
    const { libraryDirectory } = ca.nodeCa;
    if (!roots.some(root => root.kind === "image" && root.path === libraryDirectory)) protocol("Missing signed musl library root");
  }
  const apk = identity === ANDROID_ADDON_PROFILE;
  if (apk && (runtimeBuild?.target !== "android-arm64" || !/^24\.[0-9]+\.[0-9]+$/u.test(runtimeBuild.node)
    || basis !== "trial" && basis !== "verified" || sharedBufferBudget !== (8 << 20))) {
    protocol("Invalid Android add-on trial contract");
  }
  // A catalog build runs from its catalog path; a probed one from any file named for its runtime.
  const executableValid = runtimeBuild === null ? executable === (runtime === "node" ? "/usr/bin/node" : "/usr/local/bin/bun")
    : canonicalPath(executable) && new TextEncoder().encode(executable).byteLength < 4096
      && (runtimeBuild.target === "android-arm64" || executable.endsWith(runtime === "node" ? "/node" : "/bun"));
  if (!Array.isArray(values) || values.length > NATIVE_MAX_ARTIFACTS) protocol("Invalid native artifact list");
  const artifacts = values.map((value: unknown): NativeProcessProfile["artifacts"][number] => {
    const artifact = record(value, "native artifact"), kind = artifact["kind"]; exactKeys(artifact, ["kind", "path", "sha256", "inode", ...(kind === "shared-library" ? ["soname"] : [])]);
    const path = string(artifact["path"], "native artifact path"), sha256 = string(artifact["sha256"], "native artifact digest"), inode = artifact["inode"];
    if (!/^[a-f0-9]{64}$/u.test(sha256) || typeof inode !== "bigint" || inode <= 0n || inode >= 1n << 64n || !canonicalPath(path) || new TextEncoder().encode(path).byteLength >= 4096) protocol("Invalid native artifact identity");
    if (kind === "node-api") {
      if (!(path.endsWith(".node") && insideRoot(path, roots)) && !((apk || !linuxCa && withCa && (basis === "trial" || basis === "verified")) && isAndroidAddonSibling(path, executable))) protocol("Invalid native addon path");
      return { kind, path, sha256, inode };
    }
    const soname = string(artifact["soname"], "native library SONAME");
    if (kind !== "shared-library" || identity !== "native-parity-fixture-v1" || soname === "" || soname === "." || soname === ".." || soname.includes("/") || new TextEncoder().encode(soname).byteLength > 255 || Array.from(soname).some(character => character.charCodeAt(0) < 33 || character.charCodeAt(0) === 127)
      || !["/lib/", "/usr/lib/", "/usr/local/lib/"].some(directory => path === directory + soname) && !(soname === "libc.musl-x86_64.so.1" && path === "/lib/ld-musl-x86_64.so.1")
        && !(insideRoot(path, roots) && path.endsWith("/" + soname))) protocol("Invalid native library identity");
    return { kind, path, sha256, inode, soname };
  });
  const libraries = artifacts.filter(artifact => artifact.kind === "shared-library"), addons = artifacts.filter(artifact => artifact.kind === "node-api");
  if (apk || withCa) {
    const caPath = ca.nodeCa?.path;
    if (caPath !== undefined && addons.some(addon => addon.path === caPath)) protocol("Android CA and add-on paths overlap");
    const siblings = addons.filter(addon => addon.path.endsWith(".so"));
    if (apk && siblings.length === 0 || siblings.length > MAX_ANDROID_ADDON_CANDIDATES) protocol("Invalid Android add-on candidate count");
  }
  if (libraries.length > 32 || new Set(libraries.map(library => library.soname)).size !== libraries.length || addons.length + libraries.length !== artifacts.length) protocol("Duplicate or excessive native artifacts");
  // A trial loads exactly its entry add-on; the other bases have add-ons exactly when they vouch for some.
  if (basis !== "qualified" && basis !== "no-addons" && basis !== "verified" && basis !== "trial" || (basis !== "no-addons") !== (artifacts.length > 0)
    || (basis === "trial") !== (source.kind === "probe") || basis === "trial" && (addons.length !== 1 || libraries.length !== 0 || addons[0]?.path !== entry)) protocol("Invalid native admission basis");
  if (hostMode.kind === "proxy" && (basis !== "no-addons" || artifacts.length !== 0 || source.kind === "probe")) protocol("Proxy native host mode requires a pure-JS no-addons launch");
  const search = p["moduleSearchPaths"];
  if (!Array.isArray(search) || search.length > 4096) protocol("Invalid native module search paths");
  const moduleSearchPaths = search.map(value => string(value, "native module search path"));
  const t = record(program["context"], "native environment context");
  let context: NativeProcessContext;
  if (t["kind"] === "main") { exactKeys(t, ["kind"]); context = { kind: "main" }; }
  else if (t["kind"] === "fork") {
    exactKeys(t, ["kind", "parent"]); const parent = t["parent"];
    if (typeof parent !== "bigint" || parent <= 0n || parent >= 1n << 64n) protocol("Invalid native fork parent");
    context = { kind: "fork", parent };
  } else if (t["kind"] === "thread") {
    exactKeys(t, ["kind", "tid", "parent", "stdio"]);
    const tid = integer(t["tid"], "native TID", 1, 0x7fff_ffff), parent = t["parent"], stdio = t["stdio"];
    if (typeof parent !== "bigint" || parent <= 0n || parent >= 1n << 64n || !Array.isArray(stdio) || stdio.length !== 3) protocol("Invalid native thread context");
    const one = integer(stdio[0], "native stdin", 3, 0x7fff_ffff), two = integer(stdio[1], "native stdout", 3, 0x7fff_ffff), three = integer(stdio[2], "native stderr", 3, 0x7fff_ffff);
    const descriptors = hostMode.kind === "bridge" ? [hostMode.input, hostMode.output, one, two, three] : [one, two, three];
    if (new Set(descriptors).size !== descriptors.length) protocol("Aliased native thread descriptors");
    context = { kind: "thread", tid, parent, stdio: [one, two, three] };
  } else protocol("Unknown native environment context");
  if (source.kind === "eval" && context.kind !== "thread" && context.kind !== "main") protocol("Eval source requires a native main or worker context");
  if (source.kind === "probe" && context.kind !== "main") protocol("A trial load runs as a main native process");
  if (source.kind === "test" && context.kind !== "main") protocol("A test runner launch runs as a main native process");
  // A program's entry is workspace source or qualified image code; inline CLI eval uses `[eval]`, worker eval uses `[worker eval]`, `--test` uses `[test]`; a trial load's is its add-on.
  const entryValid = source.kind === "eval"
    ? entry === (context.kind === "main" ? NATIVE_CLI_EVAL_ENTRY : NATIVE_EVAL_ENTRY)
    : source.kind === "test" ? entry === NATIVE_TEST_ENTRY
    : source.kind === "probe" ? addons[0]?.path === entry
    : workspacePath(entry) || canonicalPath(entry) && insideRoot(entry, roots.filter(root => root.kind === "image"));
  if (program["kind"] !== "native-node" || !entryValid || entry.length >= 4096
    || runtime !== "node" && runtime !== "bun" || !executableValid || !isNativeProfileIdentity(identity)
    || typeof dependencyGeneration !== "bigint" || dependencyGeneration <= 0n || dependencyGeneration >= 1n << 62n
    || moduleSearchPaths.some(path => !canonicalPath(path) || new TextEncoder().encode(path).byteLength >= 4096 || !insideRoot(path, roots))
    || new Set(artifacts.map(artifact => artifact.path)).size !== artifacts.length) protocol("Unqualified native JavaScript process");
  return { kind: "native-node", entry, source, hostMode, profile: { runtime, executable, runtimeSHA256, identity, roots, basis, dependencyGeneration, artifacts, moduleSearchPaths, requiredCapabilities, operationSet, sharedBufferBudget, runtimeBuild, ...ca }, context };
}
