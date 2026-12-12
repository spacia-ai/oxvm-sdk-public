import { MAX_TRUST_ANCHORS } from "../wasm/net/tls-limits.ts";
import { isAndroidPackagePath } from "./android-addon-candidate.ts";

/** An OXAP 11 author measured these exact JavaScript lists on the signed Node. */
export interface AndroidCaLists {
  readonly startupSHA256: string;
  readonly bundledSHA256: string;
  readonly extraSHA256: string;
  readonly defaultWithExtraSHA256: string;
  readonly system: "empty";
  readonly defaultPolicy: "bundled-and-extra";
}
export { MAX_TRUST_BYTES as MAX_NODE_CA_BYTES } from "../wasm/net/tls-limits.ts";

/** Only complete bounded certificate blocks can stand for a measured nonempty source. */
export function completeCaBlocks(text: string, count: number): boolean {
  return count > 0 && count <= MAX_TRUST_ANCHORS && ["-----BEGIN CERTIFICATE-----", "-----END CERTIFICATE-----"]
    .every(marker => text.split(marker).length - 1 === count);
}

/** The signed file is inside the executable's immutable package. Neither path can name a workspace or an alias. */
export function packageCaPath(executable: string, file: string): boolean {
  const parent = executable.slice(0, executable.lastIndexOf("/"));
  return isAndroidPackagePath(executable) && isAndroidPackagePath(file) && parent !== "" && file !== executable && file.startsWith(parent + "/");
}

export const ANDROID_CA_PROFILE = "android-node24-v3";
export interface AndroidNodeCa extends AndroidCaLists {
  readonly executable: string;
  readonly runtimeSHA256: string;
  readonly path: string;
  readonly fileSHA256: string;
  readonly extraAtStartup: boolean;
  readonly bytes: Uint8Array;
}
