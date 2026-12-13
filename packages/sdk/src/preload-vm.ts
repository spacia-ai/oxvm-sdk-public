import type { PreloadVMOptions } from "./contracts.js";

/**
 * Starts downloading, verifying, and compiling engine assets (and an optional pinned image manifest,
 * or mounting the hidden runtime frame) before `createVM` is called. A matching `createVM` call
 * transparently adopts the verified in-flight or completed preload without duplicating network or
 * compilation work.
 */
export async function preloadVM(options: PreloadVMOptions): Promise<void> {
  const { preloadVMInternal } = await import("./preload-vm-store.js");
  return preloadVMInternal(options);
}
