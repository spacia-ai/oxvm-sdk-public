import type { PreloadVMOptions } from "./contracts.js";
import { abortIfRequested, loadEngineAssets, userspaceEngineName, type LoadedEngineAssets } from "./engine-assets.js";
import { mountRuntimeFrame, type MountedRuntimeFrame } from "./frame/client/iframe.js";
import { isImageRef, type ImageInfo, type ImageRef } from "./image.js";
import type { PinnedAssetCache } from "./pinned-assets.js";
import { exactKeys, record } from "./runtime/decode.js";
import { VMError } from "./runtime/errors.js";
import { decodeImagePreparation } from "./runtime/protocol/image-preparation.js";
import type { ImagePreparation, RuntimeMode } from "./values.js";
import { verifyImage } from "./verified-image.js";
import { decodePublicRuntime, type RuntimeSelection } from "./vm-options.js";

const MAX_ENGINE_PRELOADS = 4;
const MAX_IMAGE_PRELOADS = 4;
const MAX_FRAME_PRELOADS = 2;

export interface VerifiedPreloadedImage {
  readonly info: ImageInfo;
  readonly memoryMiB: number;
  readonly maxProcesses?: number;
  readonly manifest: Uint8Array<ArrayBuffer>;
}

interface PreloadEntry<T> {
  readonly promise: Promise<T>;
  readonly controller: AbortController;
  readonly disposeValue: (value: T) => void;
  waiters: number;
  settled: boolean;
  consumed: boolean;
  value: T | undefined;
}

type ValidatedPreloadOptions =
  | {
      readonly mode: "system";
      readonly target?: undefined;
      readonly runtime: RuntimeSelection;
      readonly image?: ImageRef<"system">;
      readonly imagePreparation: ImagePreparation;
      readonly signal?: AbortSignal;
    }
  | {
      readonly mode: "userspace";
      readonly target?: "android-arm64";
      readonly runtime: RuntimeSelection;
      readonly image?: ImageRef<"userspace">;
      readonly imagePreparation: ImagePreparation;
      readonly signal?: AbortSignal;
    };

const enginePreloads = new Map<string, PreloadEntry<LoadedEngineAssets>>();
const imagePreloads = new Map<string, PreloadEntry<VerifiedPreloadedImage>>();
const framePreloads = new Map<string, PreloadEntry<MountedRuntimeFrame>>();

/**
 * Starts downloading, verifying, and compiling engine assets (and an optional pinned image manifest,
 * or mounting the hidden runtime frame) before `createVM` is called. A matching `createVM` call
 * transparently adopts the verified in-flight or completed preload without duplicating network or
 * compilation work.
 */
export async function preloadVMInternal(input: PreloadVMOptions): Promise<void> {
  const options = decodePreloadOptions(input);
  abortIfRequested(options.signal);
  if (options.runtime.hosting === "frame") {
    if (!globalThis.crossOriginIsolated) {
      throw new VMError(
        "FEATURE_NOT_AVAILABLE",
        "the OxVM runtime frame needs a cross-origin isolated page: serve it with Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp (or credentialless)",
        { reason: "browser-unsupported", requirement: "cross-origin-isolation" },
      );
    }
    const { origin } = options.runtime;
    const entry = getOrCreateEntry(
      framePreloads,
      origin,
      MAX_FRAME_PRELOADS,
      signal => mountRuntimeFrame(origin, signal),
      frame => frame.remove(),
    );
    await awaitPreloadEntry(framePreloads, origin, entry, options.signal);
    return;
  }
  if (typeof globalThis.location !== "object") {
    throw new VMError("FEATURE_NOT_AVAILABLE", "VM preloading requires a browser location", { reason: "browser-unsupported" });
  }
  const baseHref = new URL(options.runtime.baseUrl, location.href).href;
  const cache: PinnedAssetCache = options.mode === "userspace" && options.imagePreparation !== "before-ready"
    ? "reserve-workspace"
    : "ordinary";
  const engineKey = enginePreloadKey(options.mode, baseHref, cache, options.target);
  const engineEntry = getOrCreateEntry(
    enginePreloads,
    engineKey,
    MAX_ENGINE_PRELOADS,
    async signal => {
      const assets = await loadEngineAssets(options.mode, baseHref, signal, undefined, cache, options.target);
      if (options.mode === "userspace") {
        try {
          await assets.compile(userspaceEngineName(options.target));
        } catch (error: unknown) {
          assets.dispose();
          throw error;
        }
      }
      return assets;
    },
    assets => assets.dispose(),
  );
  const tasks: Promise<unknown>[] = [awaitPreloadEntry(enginePreloads, engineKey, engineEntry, options.signal)];
  if (options.image !== undefined) {
    const image = options.image;
    const imageKey = imagePreloadKey(image, location.href, cache);
    const imageEntry = getOrCreateEntry(
      imagePreloads,
      imageKey,
      MAX_IMAGE_PRELOADS,
      signal => verifyImage(image, location.href, signal, undefined, cache),
      () => undefined,
    );
    tasks.push(awaitPreloadEntry(imagePreloads, imageKey, imageEntry, options.signal));
  }
  await Promise.all(tasks);
}

/** Adopts a matching preloaded engine asset bundle for `openLocalVM`, transferring disposal ownership. */
export function consumePreloadedEngineAssets(
  mode: RuntimeMode,
  baseHref: string,
  cache: PinnedAssetCache,
  target?: "android-arm64",
  signal?: AbortSignal,
): Promise<LoadedEngineAssets> | undefined {
  return consumeEntry(enginePreloads, enginePreloadKey(mode, baseHref, cache, target), signal);
}

/** Adopts a matching preloaded verified image manifest for `openLocalVM`. */
export function consumePreloadedImage(
  image: ImageRef<RuntimeMode>,
  baseHref: string,
  cache: PinnedAssetCache,
  signal?: AbortSignal,
): Promise<VerifiedPreloadedImage> | undefined {
  return consumeEntry(imagePreloads, imagePreloadKey(image, baseHref, cache), signal);
}

/** Adopts a pre-mounted runtime frame for `createFrameVM`, transferring removal ownership. */
export function consumePreloadedRuntimeFrame(
  origin: string,
  signal?: AbortSignal,
): Promise<MountedRuntimeFrame> | undefined {
  return consumeEntry(framePreloads, origin, signal);
}

/** Disposes and clears all cached preload entries; intended for deterministic unit tests only. */
export function resetPreloadedVMState(): void {
  clearEntries(enginePreloads);
  clearEntries(imagePreloads);
  clearEntries(framePreloads);
}

function enginePreloadKey(
  mode: RuntimeMode,
  baseHref: string,
  cache: PinnedAssetCache,
  target?: "android-arm64",
): string {
  const artifact = mode === "userspace" ? userspaceEngineName(target) : "system";
  return `${mode}\0${target ?? ""}\0${baseHref}\0${artifact}\0${cache}`;
}

function imagePreloadKey(image: ImageRef<RuntimeMode>, baseHref: string, cache: PinnedAssetCache): string {
  const url = new URL(image.manifestUrl, baseHref).href;
  return `${image.mode}\0${url}\0${image.manifestSHA256}\0${image.trust.keyId}\0${image.trust.publicKey}\0${cache}`;
}

function getOrCreateEntry<T>(
  cache: Map<string, PreloadEntry<T>>,
  key: string,
  maxEntries: number,
  start: (signal: AbortSignal) => Promise<T>,
  disposeValue: (value: T) => void,
): PreloadEntry<T> {
  const existing = cache.get(key);
  if (existing !== undefined) {
    cache.delete(key);
    cache.set(key, existing);
    return existing;
  }
  while (cache.size >= maxEntries) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    evictEntry(cache, oldestKey);
  }
  const controller = new AbortController();
  const state: { waiters: number; settled: boolean; consumed: boolean; value: T | undefined } = {
    waiters: 0,
    settled: false,
    consumed: false,
    value: undefined,
  };
  const selfRef: { current: PreloadEntry<T> | undefined } = { current: undefined };
  const promise = start(controller.signal).then(
    value => {
      state.settled = true;
      state.value = value;
      // If evicted while still pending and never consumed by createVM, release resources immediately.
      if (!state.consumed && cache.get(key) !== selfRef.current) {
        disposeValue(value);
      }
      return value;
    },
    (error: unknown) => {
      state.settled = true;
      if (cache.get(key) === selfRef.current) cache.delete(key);
      throw error;
    },
  );
  // Keep unhandled rejections quiet when a preload fails after its original caller already aborted.
  void promise.catch(() => undefined);
  const stored: PreloadEntry<T> = {
    promise,
    controller,
    disposeValue,
    get waiters() { return state.waiters; },
    set waiters(count: number) { state.waiters = count; },
    get settled() { return state.settled; },
    set settled(done: boolean) { state.settled = done; },
    get consumed() { return state.consumed; },
    set consumed(used: boolean) { state.consumed = used; },
    get value() { return state.value; },
    set value(resolved: T | undefined) { state.value = resolved; },
  };
  selfRef.current = stored;
  cache.set(key, stored);
  return stored;
}

async function awaitPreloadEntry<T>(
  cache: Map<string, PreloadEntry<T>>,
  key: string,
  entry: PreloadEntry<T>,
  signal?: AbortSignal,
): Promise<void> {
  entry.waiters += 1;
  try {
    await raceAbort(entry.promise, signal, "VM preload was aborted");
  } catch (error: unknown) {
    entry.waiters -= 1;
    if (entry.waiters === 0 && !entry.settled && !entry.consumed && cache.get(key) === entry) {
      cache.delete(key);
      entry.controller.abort();
    }
    throw error;
  }
  entry.waiters -= 1;
}

function consumeEntry<T>(
  cache: Map<string, PreloadEntry<T>>,
  key: string,
  signal?: AbortSignal,
): Promise<T> | undefined {
  const entry = cache.get(key);
  if (entry === undefined) return undefined;
  cache.delete(key);
  entry.consumed = true;
  if (signal === undefined) return entry.promise;
  if (signal.aborted) {
    if (entry.settled) {
      if (entry.value !== undefined) entry.disposeValue(entry.value);
    } else {
      entry.controller.abort();
      void entry.promise.then(value => entry.disposeValue(value), () => undefined);
    }
    return Promise.reject(new VMError("ABORTED", "VM creation was aborted"));
  }
  return raceAbort(entry.promise, signal, "VM creation was aborted", () => {
    if (entry.waiters === 0 && !entry.settled) entry.controller.abort();
    void entry.promise.then(value => entry.disposeValue(value), () => undefined);
  });
}

function raceAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  abortMessage: string,
  onAbortCleanup?: () => void,
): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) return Promise.reject(new VMError("ABORTED", abortMessage));
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = () => {
      onAbortCleanup?.();
      rejectPromise(new VMError("ABORTED", abortMessage));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener("abort", onAbort);
        resolvePromise(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        rejectPromise(error instanceof Error ? error : new VMError("CORE_LOAD_FAILED", String(error)));
      },
    );
  });
}

function evictEntry<T>(cache: Map<string, PreloadEntry<T>>, key: string): void {
  const entry = cache.get(key);
  if (entry === undefined) return;
  cache.delete(key);
  if (entry.consumed) return;
  if (entry.settled) {
    if (entry.value !== undefined) entry.disposeValue(entry.value);
    return;
  }
  entry.controller.abort();
}

function clearEntries<T>(cache: Map<string, PreloadEntry<T>>): void {
  for (const key of [...cache.keys()]) evictEntry(cache, key);
}

function decodePreloadOptions(input: unknown): ValidatedPreloadOptions {
  try {
    const value = record(input, "preload options");
    const mode = value["mode"];
    if (mode !== "system" && mode !== "userspace") {
      throw new VMError("INVALID_ARGUMENT", "mode must be system or userspace");
    }
    exactKeys(
      value,
      ["mode"],
      ["runtime", "image", "imagePreparation", "signal", ...(mode === "userspace" ? ["target"] : [])],
    );
    const signal = value["signal"];
    if (signal !== undefined && !(signal instanceof AbortSignal)) {
      throw new VMError("INVALID_ARGUMENT", "signal must be an AbortSignal");
    }
    const runtime = decodePublicRuntime(value["runtime"]);
    const imagePreparation = decodeImagePreparation(value["imagePreparation"]);
    const image = value["image"];
    if (mode === "system") {
      if (image !== undefined && !isImageRef(image, "system")) {
        throw new VMError("INVALID_ARGUMENT", "image must be a system reference returned by defineImage");
      }
      return {
        mode: "system",
        runtime,
        imagePreparation,
        ...(image === undefined ? {} : { image }),
        ...(signal === undefined ? {} : { signal }),
      };
    }
    const target = value["target"];
    if (target !== undefined && target !== "android-arm64") {
      throw new VMError("INVALID_ARGUMENT", "Unknown Userspace target");
    }
    if (image !== undefined && !isImageRef(image, "userspace")) {
      throw new VMError("INVALID_ARGUMENT", "image must be a userspace reference returned by defineImage");
    }
    return {
      mode: "userspace",
      runtime,
      imagePreparation,
      ...(target === undefined ? {} : { target }),
      ...(image === undefined ? {} : { image }),
      ...(signal === undefined ? {} : { signal }),
    };
  } catch (error: unknown) {
    if (error instanceof VMError && error.code === "PROTOCOL_ERROR") {
      throw new VMError("INVALID_ARGUMENT", error.message);
    }
    throw error;
  }
}
