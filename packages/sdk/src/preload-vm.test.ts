import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as EngineAssets from "./engine-assets.js";
import type { LoadedEngineAssets } from "./engine-assets.js";
import { createVM, defineImage, preloadVM } from "./index.js";
import { consumePreloadedEngineAssets, consumePreloadedRuntimeFrame, resetPreloadedVMState } from "./preload-vm-store.js";
import { VMError } from "./runtime/errors.js";
import { ScriptedWorker } from "./runtime/system-vm.test-support.js";
import { canonicalUserspaceRootfsBytes, decodeUserspaceRootfsManifest, userspaceTreeIdentity } from "./runtime/userspace-rootfs.js";

const state = vi.hoisted(() => ({
  loadCalls: 0,
  disposedCount: 0,
  frameMounts: 0,
  frameRemovals: 0,
  failNextEngine: false,
  pendingEngine: undefined as PromiseWithResolvers<undefined> | undefined,
  engineStarted: undefined as PromiseWithResolvers<undefined> | undefined,
  lastEngineSignal: undefined as AbortSignal | undefined,
}));

vi.mock("./license-admission.js", () => ({
  admitLicense: () => Promise.resolve({ tier: "development" }),
}));

vi.mock("./frame/client/iframe.js", () => ({
  mountRuntimeFrame: (_origin: string, signal?: AbortSignal) => {
    state.frameMounts += 1;
    if (signal?.aborted === true) return Promise.reject(new VMError("ABORTED", "aborted"));
    const channel = new MessageChannel();
    return Promise.resolve({
      port: channel.port1,
      engineReleaseId: "e".repeat(64),
      remove: () => {
        state.frameRemovals += 1;
        channel.port1.close();
        channel.port2.close();
      },
    });
  },
}));

vi.mock("./engine-assets.js", async importOriginal => {
  const actual = await importOriginal<typeof EngineAssets>();
  return {
    ...actual,
    loadEngineAssets: async (
      mode: "system" | "userspace",
      _base: string,
      signal?: AbortSignal,
      _progress?: unknown,
      _cache?: unknown,
      target?: "android-arm64",
    ): Promise<LoadedEngineAssets> => {
      state.loadCalls += 1;
      state.lastEngineSignal = signal;
      state.engineStarted?.resolve(undefined);
      if (state.pendingEngine !== undefined) {
        await state.pendingEngine.promise;
      }
      actual.abortIfRequested(signal);
      if (state.failNextEngine) {
        state.failNextEngine = false;
        throw new VMError("CORE_LOAD_FAILED", "SHA-256 mismatch");
      }
      const name = mode === "userspace" ? actual.userspaceEngineName(target) : "oxidevm_core.wasm";
      const compiled = new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0));
      return {
        urls: new Map([[name, `blob:${name}-${String(state.loadCalls)}`]]),
        compile: requested => {
          if (requested !== name) throw new VMError("CORE_LOAD_FAILED", `SDK release does not contain ${requested}`);
          return Promise.resolve(compiled);
        },
        lazy: () => Promise.reject(new Error("unused")),
        dispose: () => {
          state.disposedCount += 1;
        },
      };
    },
  };
});

const MANIFEST_URL = "https://images.example/preload/manifest.json";
const STOP = "stopped after storage prepared";

async function servedImage() {
  const ownership = { uid: 0, gid: 0 };
  const blob = "a".repeat(64);
  const evidence = (name: string, digit: string) => ({ url: `./evidence/${name}`, bytes: 1, sha256: digit.repeat(64) });
  const draft = {
    schemaVersion: 5,
    kind: "linux-user-rootfs",
    id: "preload-test",
    version: "1",
    architecture: "x86_64",
    cpuProfile: "x86-64-v2",
    sourceDateEpoch: 1_786_060_800,
    rootTreeSha256: blob,
    workspaceBaseSha256: blob,
    fileCount: 2,
    totalBytes: 4,
    blobs: [{ sha256: blob, bytes: 4, url: "./blobs/aa" }],
    entries: [
      { type: "directory", path: "bin", mode: 0o755, ownership },
      { type: "file", path: "bin/sh", mode: 0o755, blob, ownership },
    ],
    runtimes: { supportingFiles: [] },
    provenance: {
      keyId: "author",
      signature: "A".repeat(86),
      sbom: evidence("sbom", "b"),
      notices: evidence("notices", "c"),
      correspondingSources: evidence("sources", "d"),
      reproducibility: evidence("reproducibility", "e"),
    },
  };
  const url = new URL(MANIFEST_URL);
  const decoded = decodeUserspaceRootfsManifest(draft, url);
  const unsigned = { ...draft, ...await userspaceTreeIdentity(decoded.entries, decoded.blobs, draft.schemaVersion) };
  const keys = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const signature = Buffer.from(
    await crypto.subtle.sign("Ed25519", keys.privateKey, canonicalUserspaceRootfsBytes(decodeUserspaceRootfsManifest(unsigned, url))),
  ).toString("base64url");
  const bytes = new TextEncoder().encode(JSON.stringify({ ...unsigned, provenance: { ...unsigned.provenance, signature } }));
  const requests: string[] = [];
  vi.stubGlobal("fetch", vi.fn((target: string | URL) => {
    requests.push(String(target));
    return Promise.resolve(String(target) === MANIFEST_URL ? new Response(bytes.slice()) : new Response(null, { status: 404 }));
  }));
  const image = defineImage({
    mode: "userspace",
    manifestUrl: MANIFEST_URL,
    manifestSHA256: Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex"),
    trust: {
      algorithm: "Ed25519",
      keyId: "author",
      publicKey: Buffer.from(await crypto.subtle.exportKey("spki", keys.publicKey)).toString("base64"),
    },
  });
  return { image, bytes, requests };
}

beforeEach(() => {
  resetPreloadedVMState();
  state.loadCalls = 0;
  state.disposedCount = 0;
  state.frameMounts = 0;
  state.frameRemovals = 0;
  state.failNextEngine = false;
  state.pendingEngine = undefined;
  state.lastEngineSignal = undefined;
  vi.stubGlobal("Worker", ScriptedWorker);
  vi.stubGlobal("location", new URL("https://app.example.test/"));
  vi.stubGlobal("crossOriginIsolated", false);
  ScriptedWorker.answers.set("prepare-userspace-rootfs", () => {
    throw new VMError("STORAGE_ERROR", STOP);
  });
});

afterEach(() => {
  resetPreloadedVMState();
  ScriptedWorker.reset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("preloadVM", () => {
  it("validates options strictly and rejects unknown keys, modes, targets, and wrong-mode images", async () => {
    const served = await servedImage();
    const invalidInputs: readonly unknown[] = [
      null,
      { mode: "other" },
      { mode: "userspace", unknownKey: true },
      { mode: "system", target: "android-arm64" },
      { mode: "userspace", target: "riscv64" },
      { mode: "system", image: served.image },
      { mode: "userspace", signal: "not-a-signal" },
      { mode: "userspace", imagePreparation: "lazy" },
    ];
    for (const input of invalidInputs) {
      await expect(Reflect.apply(preloadVM, undefined, [input])).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    }
    expect(state.loadCalls).toBe(0);
  });

  it("deduplicates engine and verified image manifest between preloadVM and createVM", async () => {
    const served = await servedImage();
    await preloadVM({ mode: "userspace", image: served.image });
    expect(state.loadCalls).toBe(1);
    expect(served.requests).toEqual([MANIFEST_URL]);

    await expect(createVM({ mode: "userspace", image: served.image, commandInterceptors: "off" })).rejects.toMatchObject({ message: STOP });
    expect(state.loadCalls).toBe(1);
    expect(served.requests).toEqual([MANIFEST_URL]);
    // openLocalVM adopted the preloaded assets and disposed them on failure.
    expect(state.disposedCount).toBe(1);
  });

  it("joins an in-flight preload when createVM starts before preloadVM finishes", async () => {
    const served = await servedImage();
    const gate = Promise.withResolvers<undefined>();
    state.pendingEngine = gate;

    const workerSpy = vi.spyOn(globalThis, "Worker");
    const preloadController = new AbortController();
    const preloading = preloadVM({ mode: "userspace", image: served.image, signal: preloadController.signal });
    const creating = createVM({ mode: "userspace", workspaceId: "join-test", image: served.image, commandInterceptors: "off" });
    // Wait deterministically until openLocalVM has started (spawning storage inspection) and adopted the preload.
    await vi.waitFor(() => { expect(workerSpy).toHaveBeenCalled(); });

    // Even if preloadVM's caller aborts now, createVM already adopted ownership of the in-flight engine load.
    preloadController.abort();
    await expect(preloading).rejects.toMatchObject({ code: "ABORTED" });
    expect(state.lastEngineSignal?.aborted).toBe(false);

    gate.resolve(undefined);
    await expect(creating).rejects.toMatchObject({ message: STOP });
    expect(state.loadCalls).toBe(1);
    expect(served.requests).toEqual([MANIFEST_URL]);
  });

  it("evicts failed preloads so a subsequent retry succeeds", async () => {
    state.failNextEngine = true;
    await expect(preloadVM({ mode: "userspace" })).rejects.toMatchObject({ code: "CORE_LOAD_FAILED" });
    await preloadVM({ mode: "userspace" });
    expect(state.loadCalls).toBe(2);
    const adopted = consumePreloadedEngineAssets("userspace", "https://app.example.test/oxvm/runtime/", "reserve-workspace");
    expect(adopted).toBeDefined();
    (await adopted)?.dispose();
    expect(state.disposedCount).toBe(1);
  });

  it("honors pre-aborted and in-flight AbortSignal cancellations", async () => {
    await expect(preloadVM({ mode: "userspace", signal: AbortSignal.abort() })).rejects.toMatchObject({ code: "ABORTED" });
    expect(state.loadCalls).toBe(0);

    const gate = Promise.withResolvers<undefined>();
    const started = Promise.withResolvers<undefined>();
    state.pendingEngine = gate;
    state.engineStarted = started;
    const controller = new AbortController();
    const running = preloadVM({ mode: "userspace", signal: controller.signal });
    await started.promise;
    controller.abort();
    await expect(running).rejects.toMatchObject({ code: "ABORTED" });
    expect(state.lastEngineSignal?.aborted).toBe(true);
    state.engineStarted = undefined;
    gate.resolve(undefined);
  });

  it("disposes evicted entries when the bounded LRU capacity is exceeded", async () => {
    for (let index = 0; index < 5; index += 1) {
      await preloadVM({ mode: "userspace", runtime: { hosting: "self-hosted", baseUrl: `/rt-${String(index)}/` } });
    }
    expect(state.loadCalls).toBe(5);
    expect(state.disposedCount).toBe(1);
  });

  it("pre-mounts and adopts the runtime frame in frame mode", async () => {
    await expect(preloadVM({ mode: "userspace", runtime: { hosting: "frame", origin: "https://runtime.oxvm.dev" } }))
      .rejects.toMatchObject({ code: "FEATURE_NOT_AVAILABLE" });

    vi.stubGlobal("crossOriginIsolated", true);
    await preloadVM({ mode: "userspace", runtime: { hosting: "frame", origin: "https://runtime.oxvm.dev" } });
    expect(state.frameMounts).toBe(1);
    const adopted = consumePreloadedRuntimeFrame("https://runtime.oxvm.dev");
    expect(adopted).toBeDefined();
    (await adopted)?.remove();
    expect(state.frameRemovals).toBe(1);
  });

  it("aborts cleanly and disposes adopted engine assets when createVM cancels during adoption", async () => {
    const served = await servedImage();
    const gate = Promise.withResolvers<undefined>();
    state.pendingEngine = gate;

    const preloading = preloadVM({ mode: "userspace", image: served.image });
    const createController = new AbortController();
    const workerSpy = vi.spyOn(globalThis, "Worker");
    const creating = createVM({
      mode: "userspace",
      workspaceId: "abort-adopt-test",
      image: served.image,
      commandInterceptors: "off",
      signal: createController.signal,
    });
    await vi.waitFor(() => { expect(workerSpy).toHaveBeenCalled(); });

    createController.abort();
    await expect(creating).rejects.toMatchObject({ code: "ABORTED" });
    gate.resolve(undefined);
    await preloading;
    expect(state.disposedCount).toBe(1);
  });
});
