import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { isAndroidPackagePath } from "./android-addon-candidate.ts";
import { MAX_NODE_CA_BYTES, packageCaPath, type AndroidNodeCa } from "./android-node-ca.ts";
import { record, exactKeys, string } from "./decode.ts";
import { protocol, type Reader } from "./js-process/codec.ts";

interface LinuxNodeCa extends Omit<AndroidNodeCa, "system"> {
  readonly system: "file-and-directory";
  readonly libraryDirectory: string;
  readonly hostStartupSHA256: string;
  readonly systemFileSHA256: string;
  readonly systemListSHA256: string;
  readonly systemBytes: Uint8Array;
}
export type NativeNodeCa = AndroidNodeCa | LinuxNodeCa;

export function readNodeCa(r: Reader, linux: boolean): NativeNodeCa {
  if (r.u8() !== (linux ? 2 : 1)) protocol("Unknown Node CA policy");
  return readNodeCaBody(r, linux);
}

export function readNodeCaBody(r: Reader, linux: boolean): NativeNodeCa {
  const executable = r.text(4095), runtimeSHA256 = r.text(64), path = r.text(4095), fileSHA256 = r.text(64);
  const startupSHA256 = r.text(64), bundledSHA256 = r.text(64), extraSHA256 = r.text(64), defaultWithExtraSHA256 = r.text(64), extra = r.u8();
  if (extra > 1) protocol("Invalid startup CA selection");
  const common = { executable, runtimeSHA256, path, fileSHA256, startupSHA256, bundledSHA256, extraSHA256, defaultWithExtraSHA256,
    defaultPolicy: "bundled-and-extra" as const, extraAtStartup: extra === 1, bytes: r.blob(MAX_NODE_CA_BYTES) };
  return linux ? { ...common, system: "file-and-directory", libraryDirectory: r.text(4095), hostStartupSHA256: r.text(64),
    systemFileSHA256: r.text(64), systemListSHA256: r.text(64), systemBytes: r.blob(MAX_NODE_CA_BYTES) } : { ...common, system: "empty" };
}

function source(input: unknown, expected: string): Uint8Array {
  if (!(input instanceof Uint8Array) || input.length === 0 || input.length > MAX_NODE_CA_BYTES) protocol("Invalid Node CA bytes");
  const bytes = new Uint8Array(input);
  if (bytesToHex(sha256(bytes)) !== expected) protocol("Node CA source changed");
  return bytes;
}

/** Revalidate both wire and forwarded process messages. The worker does not open a path. */
export function decodeNodeCa(value: unknown, executable: string, runtimeSHA256: string, linux: boolean): NativeNodeCa {
  const c = record(value, "Node CA evidence");
  exactKeys(c, ["executable", "runtimeSHA256", "path", "fileSHA256", "startupSHA256", "bundledSHA256", "extraSHA256", "defaultWithExtraSHA256",
    "system", "defaultPolicy", "extraAtStartup", "bytes", ...(linux ? ["libraryDirectory", "hostStartupSHA256", "systemFileSHA256", "systemListSHA256", "systemBytes"] : [])]);
  const pin = (key: string) => { const s = string(c[key], key); if (!/^[a-f0-9]{64}$/u.test(s)) protocol("Invalid Node CA digest"); return s; };
  const path = string(c["path"], "Node CA file"), fileSHA256 = pin("fileSHA256"), extraAtStartup = c["extraAtStartup"];
  if (c["executable"] !== executable || pin("runtimeSHA256") !== runtimeSHA256 || c["defaultPolicy"] !== "bundled-and-extra"
    || typeof extraAtStartup !== "boolean") protocol("Invalid Node CA authority");
  const common = { executable, runtimeSHA256, path, fileSHA256, startupSHA256: pin("startupSHA256"), bundledSHA256: pin("bundledSHA256"),
    extraSHA256: pin("extraSHA256"), defaultWithExtraSHA256: pin("defaultWithExtraSHA256"), defaultPolicy: "bundled-and-extra" as const,
    extraAtStartup, bytes: source(c["bytes"], fileSHA256) };
  if (!linux) {
    if (c["system"] !== "empty" || !packageCaPath(executable, path)) protocol("Invalid Android CA authority");
    return { ...common, system: "empty" };
  }
  const libraryDirectory = string(c["libraryDirectory"], "musl library directory"), systemFileSHA256 = pin("systemFileSHA256");
  if (c["system"] !== "file-and-directory" || !isAndroidPackagePath(executable) || !executable.endsWith("/node")
    || !isAndroidPackagePath(libraryDirectory) || libraryDirectory.includes(":") || !isAndroidPackagePath(path)
    || !path.startsWith(libraryDirectory + "/") || path === executable) protocol("Invalid Linux CA authority");
  return { ...common, system: "file-and-directory", libraryDirectory, hostStartupSHA256: pin("hostStartupSHA256"),
    systemFileSHA256, systemListSHA256: pin("systemListSHA256"), systemBytes: source(c["systemBytes"], systemFileSHA256) };
}

export function checkNodeCaEnvironment(ca: NativeNodeCa, env: readonly string[], thread: boolean): void {
  const entries = env.filter(e => e.startsWith("NODE_EXTRA_CA_CERTS=")).map(e => e.slice("NODE_EXTRA_CA_CERTS=".length));
  if (entries.length > 1 || entries.some(v => v !== ca.path)
    || !thread && ca.extraAtStartup !== (entries[0] === ca.path)) protocol("Node startup CA environment mismatch");
  if (ca.system === "file-and-directory") {
    const single = (key: string, value: string) => {
      const selected = env.filter(e => e.startsWith(key + "="));
      return thread && selected.length === 0 || selected.length === 1 && selected[0] === key + "=" + value;
    };
    if (!single("LD_LIBRARY_PATH", ca.libraryDirectory) || !single("OPENSSL_CONF", "/dev/null")
      || env.some(e => /^(?:SSL_CERT_FILE|SSL_CERT_DIR|LD_PRELOAD)=/u.test(e))) protocol("Linux startup environment mismatch");
  }
}
