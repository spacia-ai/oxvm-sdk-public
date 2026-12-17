import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { record, string } from "../packages/sdk/src/runtime/decode.ts";
import { FAST_CODECS } from "../packages/sdk/src/runtime/fast-codecs-identity.ts";
import { selectedLicense } from "./license-expression.ts";
import { replaceOnce } from "./esbuild/platform-patch.ts";

const root = resolve(import.meta.dirname, "..");
const crateDir = join(root, "crates/oxvm-fast-codecs");
const cacheDir = join(root, ".cache/fast-codecs");
const outputDir = join(root, "packages/sdk/assets/codecs");
const targetWasm = join(outputDir, "fast-codecs.wasm");
const receiptFile = join(cacheDir, "fast-codecs-build.json");
// Cargo builds under .cache so a build never adds files to the source tree (the public export hashes that tree).
const targetDir = join(cacheDir, "target");
const LICENSE_FILE_PATTERN = /^(?:LICENSE|LICENCE|COPYING|COPYRIGHT|NOTICE)(?:[._-]|$)/iu;

const hash = (bytes: Uint8Array | string): string => createHash("sha256").update(bytes).digest("hex");

function array(value: unknown, label: string): readonly unknown[] {
  assert(Array.isArray(value), `${label} must be an array`);
  return Array.from<unknown>(value);
}

function runCommand(command: string, args: readonly string[], cwd: string, extraEnv: NodeJS.ProcessEnv = {}): string {
  const result = spawnSync(command, [...args], {
    cwd,
    env: { ...process.env, ...extraEnv },
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error !== undefined || result.status !== 0) {
    throw new Error(`${command} ${args[0] ?? ""} failed: ${result.stderr}`, { cause: result.error });
  }
  return result.stdout.trim();
}

async function computeInputsHash(rustcVerbose: string): Promise<{ readonly inputsSHA256: string; readonly cargoLockSHA256: string }> {
  const cargoToml = await readFile(join(crateDir, "Cargo.toml"));
  const cargoLock = await readFile(join(crateDir, "Cargo.lock"));
  const srcEntries = (await readdir(join(crateDir, "src"), { withFileTypes: true }))
    .filter(entry => entry.isFile() && entry.name.endsWith(".rs"))
    .sort((left, right) => left.name.localeCompare(right.name, "en"));
  const parts: Uint8Array[] = [
    Buffer.from(rustcVerbose),
    cargoToml,
    cargoLock,
    await readFile(import.meta.filename),
  ];
  for (const entry of srcEntries) {
    parts.push(Buffer.from(entry.name), await readFile(join(crateDir, "src", entry.name)));
  }
  return { inputsSHA256: hash(Buffer.concat(parts)), cargoLockSHA256: hash(cargoLock) };
}

async function collectCrateInventory(wasmSHA256: string): Promise<{
  readonly sbom: string;
  readonly notices: string;
  readonly componentCount: number;
}> {
  const allowed = new Set(
    array(JSON.parse(await readFile(join(root, "config/allowed-licenses.json"), "utf8")), "license policy")
      .map(value => string(value, "license")),
  );
  const metadataRaw = execFileSync(
    "cargo",
    ["metadata", "--manifest-path", join(crateDir, "Cargo.toml"), "--format-version", "1", "--filter-platform", "wasm32-unknown-unknown", "--locked"],
    { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  );
  const metadata = record(JSON.parse(metadataRaw) as unknown, "fast-codecs cargo metadata");
  const packages = array(metadata["packages"], "cargo packages");
  const components: Record<string, unknown>[] = [];
  const notices: string[] = [];

  for (const entry of packages) {
    const pkg = record(entry, "cargo package");
    const name = string(pkg["name"], "crate name");
    const version = string(pkg["version"], "crate version");
    if (name === "oxvm-fast-codecs") continue;
    const rawLicense = typeof pkg["license"] === "string" ? pkg["license"] : "";
    const declared = rawLicense.replace(/\//gu, " OR ");
    const selected = selectedLicense(declared, allowed);
    assert(selected !== undefined, `Unapproved fast-codecs crate license: ${name}@${version}: ${rawLicense}`);

    const manifestDir = dirname(string(pkg["manifest_path"], "crate manifest"));
    const licenseFiles = (await readdir(manifestDir, { withFileTypes: true }))
      .filter(file => file.isFile() && LICENSE_FILE_PATTERN.test(file.name))
      .sort((left, right) => left.name.localeCompare(right.name, "en"));
    const sections: string[] = [];
    for (const file of licenseFiles) {
      sections.push(`${file.name}\n${await readFile(join(manifestDir, file.name), "utf8")}`);
    }
    const targets = array(pkg["targets"], "crate targets");
    const procMacro = targets.some(target => array(record(target, "target")["kind"], "target kind").includes("proc-macro"));
    components.push({
      type: "library",
      name,
      version,
      "bom-ref": `pkg:cargo/${name}@${version}`,
      purl: `pkg:cargo/${name}@${version}`,
      scope: procMacro ? "excluded" : "required",
      licenses: [{ expression: selected }],
      properties: [
        { name: "oxidevm:declared-license", value: declared },
        { name: "oxidevm:use", value: procMacro ? "build-time code generation; notices retained" : "source dependency closure for fast-codecs.wasm" },
      ],
    });
    notices.push(`${name}@${version}\nDeclared: ${declared}\nSelected: ${selected}\n${sections.join("\n")}\n`);
  }

  const sbom = `${JSON.stringify({
    bomFormat: "CycloneDX",
    specVersion: "1.6",
    version: 1,
    metadata: {
      component: {
        type: "library",
        name: "oxvm-fast-codecs",
        version: FAST_CODECS.version,
        hashes: [{ alg: "SHA-256", content: wasmSHA256 }],
        licenses: [{ expression: "Apache-2.0" }],
      },
    },
    components,
  }, null, 2)}\n`;

  return { sbom, notices: notices.join("\n\n"), componentCount: components.length };
}

function parseRustcField(verbose: string, key: string): string {
  const match = new RegExp(`^${key}:\\s*(.+)$`, "mu").exec(verbose);
  assert(match?.[1] !== undefined, `rustc --version --verbose missing ${key}`);
  return match[1].trim();
}

function pathVariants(path: string): readonly string[] {
  const resolved = resolve(path);
  try {
    const real = realpathSync(resolved);
    return real === resolved ? [resolved] : [resolved, real];
  } catch {
    return [resolved];
  }
}

const rustcVerbose = runCommand("rustc", ["--version", "--verbose"], root);
const rustcRelease = parseRustcField(rustcVerbose, "release");
assert.equal(rustcRelease, FAST_CODECS.rustcVersion, "Use the pinned Rust toolchain for fast-codecs.wasm");
const rustcCommitHash = parseRustcField(rustcVerbose, "commit-hash");
const { inputsSHA256, cargoLockSHA256 } = await computeInputsHash(rustcVerbose);
await mkdir(outputDir, { recursive: true });
await mkdir(cacheDir, { recursive: true });

const receipt = await readFile(receiptFile, "utf8")
  .then(value => record(JSON.parse(value) as unknown, "fast-codecs build receipt"))
  .catch(() => undefined);
const previous = await readFile(targetWasm).catch(() => undefined);

if (receipt?.["inputsSHA256"] !== inputsSHA256 || previous === undefined || receipt["wasmSHA256"] !== hash(previous)) {
  const cargoHomeEnv = process.env["CARGO_HOME"];
  const cargoHome = cargoHomeEnv !== undefined && cargoHomeEnv.length > 0 ? resolve(cargoHomeEnv) : join(homedir(), ".cargo");
  const rustcSysroot = runCommand("rustc", ["--print", "sysroot"], root);
  const remapFlags: string[] = [];
  for (const variant of pathVariants(root)) remapFlags.push(`--remap-path-prefix=${variant}=/oxvm-sdk`);
  for (const variant of pathVariants(cargoHome)) remapFlags.push(`--remap-path-prefix=${variant}=/cargo`);
  for (const variant of pathVariants(rustcSysroot)) {
    remapFlags.push(`--remap-path-prefix=${join(variant, "lib/rustlib/src/rust")}=/rustc/${rustcCommitHash}`);
    remapFlags.push(`--remap-path-prefix=${variant}=/rust-sysroot`);
  }
  const encodedRustFlags = ["-C", "target-feature=+simd128", ...remapFlags].join("\x1f");
  runCommand(
    "cargo",
    ["build", "--release", "--target", "wasm32-unknown-unknown", "--locked"],
    crateDir,
    { CARGO_INCREMENTAL: "0", CARGO_ENCODED_RUSTFLAGS: encodedRustFlags, CARGO_TARGET_DIR: targetDir },
  );
  const builtWasm = join(targetDir, "wasm32-unknown-unknown/release/oxvm_fast_codecs.wasm");
  await copyFile(builtWasm, targetWasm);
  const builtHash = hash(await readFile(targetWasm));
  await writeFile(receiptFile, `${JSON.stringify({ schemaVersion: 1, inputsSHA256, wasmSHA256: builtHash }, null, 2)}\n`);
  if (process.env["CI"] === "true") {
    await rm(targetDir, { recursive: true, force: true });
  }
}

const wasm = await readFile(targetWasm);
const wasmSHA256 = hash(wasm);

// Verify the compiled Wasm artifact is strictly zero-import and speaks the pinned ABI version.
const wasmRuntime: unknown = Reflect.get(globalThis, "WebAssembly");
assert(typeof wasmRuntime === "object" && wasmRuntime !== null, "Node WebAssembly runtime is unavailable");
const ModuleCtor: unknown = Reflect.get(wasmRuntime, "Module");
const InstanceCtor: unknown = Reflect.get(wasmRuntime, "Instance");
assert(typeof ModuleCtor === "function" && typeof InstanceCtor === "function", "WebAssembly constructors are unavailable");
const compiled: unknown = Reflect.construct(ModuleCtor, [wasm]);
const importsFn: unknown = Reflect.get(ModuleCtor, "imports");
assert(typeof importsFn === "function", "WebAssembly.Module.imports is unavailable");
const importsList: unknown = Reflect.apply(importsFn, ModuleCtor, [compiled]);
assert(Array.isArray(importsList) && importsList.length === 0, "fast-codecs.wasm must declare zero host imports");
const instance: unknown = Reflect.construct(InstanceCtor, [compiled, {}]);
const instanceExports: unknown = typeof instance === "object" && instance !== null ? Reflect.get(instance, "exports") : undefined;
const abiFn: unknown = typeof instanceExports === "object" && instanceExports !== null ? Reflect.get(instanceExports, "fc_abi_version") : undefined;
assert(typeof abiFn === "function", "fast-codecs.wasm is missing fc_abi_version");
assert.equal(Reflect.apply(abiFn, undefined, []), FAST_CODECS.abiVersion, "fast-codecs.wasm ABI version mismatch");

if (process.argv.includes("--update-identity")) {
  const identityFile = join(root, "packages/sdk/src/runtime/fast-codecs-identity.ts");
  let source = await readFile(identityFile, "utf8");
  source = replaceOnce(source, `wasmSHA256: "${FAST_CODECS.wasmSHA256}"`, `wasmSHA256: "${wasmSHA256}"`);
  source = replaceOnce(source, `wasmBytes: ${String(FAST_CODECS.wasmBytes)}`, `wasmBytes: ${String(wasm.length)}`);
  source = replaceOnce(source, `cargoLockSHA256: "${FAST_CODECS.cargoLockSHA256}"`, `cargoLockSHA256: "${cargoLockSHA256}"`);
  await writeFile(identityFile, source);
} else {
  assert.equal(wasmSHA256, FAST_CODECS.wasmSHA256, "Rebuilt fast-codecs.wasm differs from fast-codecs-identity.ts");
  assert.equal(wasm.length, FAST_CODECS.wasmBytes, "Rebuilt fast-codecs.wasm byte count differs from fast-codecs-identity.ts");
  assert.equal(cargoLockSHA256, FAST_CODECS.cargoLockSHA256, "crates/oxvm-fast-codecs/Cargo.lock differs from fast-codecs-identity.ts");
}

const inventory = await collectCrateInventory(wasmSHA256);
await writeFile(join(outputDir, "fast-codecs-sbom.cdx.json"), inventory.sbom);
await writeFile(join(outputDir, "fast-codecs-NOTICES.txt"), inventory.notices);
await writeFile(join(outputDir, "fast-codecs.provenance.json"), `${JSON.stringify({
  schemaVersion: 1,
  crate: "oxvm-fast-codecs",
  version: FAST_CODECS.version,
  abiVersion: FAST_CODECS.abiVersion,
  rustc: rustcVerbose.split("\n")[0] ?? rustcVerbose,
  inputsSHA256,
  cargoLockSHA256,
  wasmSHA256,
  bytes: wasm.length,
  componentCount: inventory.componentCount,
  noticesSHA256: hash(inventory.notices),
  sbomSHA256: hash(inventory.sbom),
}, null, 2)}\n`);

process.stdout.write(`${JSON.stringify({ target: targetWasm, wasmSHA256, bytes: wasm.length, componentCount: inventory.componentCount })}\n`);
