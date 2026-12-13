import { ANDROID_ADDON_PROFILE, isAndroidAddonPath, isAndroidAddonSibling } from "../android-addon-candidate.js";
import { ANDROID_CA_PROFILE } from "../android-node-ca.js";
import { type Reader, protocol } from "./codec.js";

/** The executable whose process loaded this native file. Both digests come from the captured launch. */
export interface NativeTrialArtifact {
  readonly executable: string;
  readonly runtimeSHA256: string;
  readonly path: string;
  readonly sha256: string;
}

/** Older traces identify the native trial but do not record either file digest. */
export function readTrialArtifact(r: Reader, version: number, entry: string | null, profile: string): NativeTrialArtifact | null | undefined {
  const apk = entry !== null && isAndroidAddonPath(entry) && (profile === ANDROID_ADDON_PROFILE || profile === ANDROID_CA_PROFILE);
  if (version < 22) return apk ? null : undefined;
  const tag = r.u8();
  if (tag === 0 && !apk) return undefined;
  if (tag !== 1 || !apk) return protocol("Invalid native trial artifact");
  const executable = r.text(4095), runtimeSHA256 = r.text(64), sha256 = r.text(64);
  if (!isAndroidAddonSibling(entry, executable) || !/^[0-9a-f]{64}$/u.test(runtimeSHA256) || !/^[0-9a-f]{64}$/u.test(sha256)) {
    return protocol("Invalid native trial identity");
  }
  return { executable, runtimeSHA256, path: entry, sha256 };
}
