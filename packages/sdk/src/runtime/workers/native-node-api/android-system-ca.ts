import type { LinuxSyncFiles } from "../../../js-process-types.js";
import { ANDROID_CA_PROFILE } from "../../android-node-ca.js";
import { LinuxError, descriptor, protocol } from "../../js-process/codec.js";
import type { NativeProcessProfile } from "../../userspace-command-abi.js";
import type { NodeCaEvidence } from "../assistance/node-tls-certificates.js";
import { nativeNodeCaEvidence } from "./runtime-build.js";

type Profile = Pick<NativeProcessProfile, "identity" | "nodeCa">;
type Files = Pick<LinuxSyncFiles, "lstat" | "writeAll">;

/** OXCS binds the executable, interpreter and ordered shared objects. Only these two
 * measured Android startups emitted the same diagnostic for their empty system list. */
export function systemCaStartup(profile: Profile): string | null {
  const ca = profile.nodeCa;
  if (profile.identity !== ANDROID_CA_PROFILE || ca?.system !== "empty"
    || ca.runtimeSHA256 !== "c7d271d59e1b74acacf6cb2738eb07ca7152eeea664cacbcaaed06719424b9f2") return null;
  return ca.startupSHA256 === "b89e54416c78d1b91d36a5016f03ced4ead12f54a25e926745caca0c70b53277"
    || ca.startupSHA256 === "7a9959c5d86797240d5d12cba0cb55f6065d9b06b524a1b8e5707870caedc37b" ? ca.startupSHA256 : null;
}

const diagnostic = new TextEncoder().encode("Cannot open directory /data/data/com.termux/files/usr/etc/tls/certs to load OpenSSL certificates.\n");
// Capture these before user scripts can replace the global methods.
const { compareExchange, load, notify, store, wait } = Atomics;
const FRESH = 0, READING = 1, EMPTY = 2, UNQUALIFIED = 3;

function lookup(files: Files): boolean {
  // Both measured mounts lack this ancestor of the OpenSSL file and directory.
  // Ask Rust at first use. A populated or inaccessible tree needs its own evidence.
  try { files.lstat("/data/data"); return false; }
  catch (error) {
    if (!(error instanceof LinuxError)) throw error;
    if (error.errno !== 2) return false;
  }
  // The native write bypasses process.stderr, including a worker's redirected stream.
  try { files.writeAll(descriptor(2), diagnostic); }
  catch (error) {
    if (!(error instanceof LinuxError) || error.errno !== 9) throw error;
  }
  return true;
}

function systemList(state: Int32Array, files: Files): boolean {
  const prior = compareExchange(state, 0, FRESH, READING);
  if (prior === READING) {
    // A cancelled worker cannot leave another worker waiting indefinitely.
    wait(state, 0, READING, 1_000);
    return load(state, 0) === EMPTY;
  }
  if (prior !== FRESH) return prior === EMPTY;
  let result = UNQUALIFIED;
  try {
    if (lookup(files)) result = EMPTY;
    return result === EMPTY;
  } finally {
    store(state, 0, result);
    notify(state, 0);
  }
}

/** A signed empty list alone does not identify the native process's stderr behavior. */
export function processCaEvidence(profile: Profile, shared: unknown, files: Files, thread = false): NodeCaEvidence | undefined {
  const evidence = nativeNodeCaEvidence(profile);
  let state: Int32Array | undefined;
  if (systemCaStartup(profile) === null) {
    if (shared !== null) protocol("Unexpected system CA state");
  } else {
    if (!(shared instanceof SharedArrayBuffer) || shared.growable || shared.byteLength !== 4) protocol("Invalid system CA state");
    state = new Int32Array(shared);
    const phase = load(state, 0);
    if (phase < FRESH || phase > UNQUALIFIED || (!thread && phase !== FRESH)) protocol("Invalid system CA phase");
  }
  if (profile.identity !== ANDROID_CA_PROFILE || evidence === undefined) return evidence;
  return { ...evidence, source(list, maxBytes) {
    if (list === "system" && (state === undefined || !systemList(state, files))) return undefined;
    return evidence.source(list, maxBytes);
  } };
}
