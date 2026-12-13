import { ANDROID_ADDON_PROFILE } from "./android-addon-candidate.ts";
import { ANDROID_CA_PROFILE } from "./android-node-ca.ts";

/** OXAP 9 identifies the original Android Node by its signed path and executable digest. */
export const ANDROID_NODE_PROFILE = "android-node24-v1";
type AndroidNodeProfile = typeof ANDROID_NODE_PROFILE | typeof ANDROID_ADDON_PROFILE | typeof ANDROID_CA_PROFILE;
export const LINUX_CA_PROFILE = "linux-node24-musl-ca-v1";
export type NativeProfileIdentity = typeof LINUX_CA_PROFILE | "node24-bun1-v1" | "native-parity-fixture-v1" | AndroidNodeProfile;

export function isAndroidNodeProfile(value: unknown): value is AndroidNodeProfile {
  return value === ANDROID_NODE_PROFILE || value === ANDROID_ADDON_PROFILE || value === ANDROID_CA_PROFILE;
}

export function isNativeProfileIdentity(value: unknown): value is NativeProfileIdentity {
  return value === LINUX_CA_PROFILE || value === "node24-bun1-v1" || value === "native-parity-fixture-v1" || isAndroidNodeProfile(value);
}
