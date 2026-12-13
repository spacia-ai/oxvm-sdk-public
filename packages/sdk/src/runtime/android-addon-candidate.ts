/** OXAP 10 and OXCR 22 identify individual immutable Android package files. */
export const ANDROID_ADDON_PROFILE = "android-node24-v2";
export const MAX_ANDROID_ADDON_CANDIDATES = 8;

/** Ordinary, canonical Bionic paths exclude APK member syntax and linker substitutions. */
export function isAndroidPackagePath(path: string): boolean {
  return path.length < 4096 && path.startsWith("/") && !path.startsWith("/workspace/") && path !== "/workspace"
    && /^[!-~]+$/u.test(path) && !path.includes("!") && !path.includes("$")
    && path.slice(1).split("/").every(part => part.length > 0 && part.length <= 255 && part !== "." && part !== "..");
}

/** An immutable Android library may be a trial input outside the JavaScript roots. */
export function isAndroidAddonPath(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return isAndroidPackagePath(path) && name !== ".so" && name.endsWith(".so");
}

export function isAndroidAddonSibling(path: string, executable: string): boolean {
  return isAndroidAddonPath(path) && isAndroidPackagePath(executable) && path !== executable
    && path.slice(0, path.lastIndexOf("/")) === executable.slice(0, executable.lastIndexOf("/"));
}
