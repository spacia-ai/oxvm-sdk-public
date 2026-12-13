import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchPinnedBytes, loadEngineAssets, userspaceEngineName } from "./engine-assets.js";
import { sha256Hex } from "./runtime/workers/snapshot-content.js";

/** Stand-in modules for a pinned release, so a test can serve the exact bytes the pin names. */
const modules = vi.hoisted(() => new Map([
  ["oxidevm_core.wasm", Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, 1)],
  ["oxidevm_core_shared.wasm", Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, 2)],
  ["oxidevm_netstack.wasm", Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, 3)],
  ["oxidevm_userspace.wasm", Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, 4)],
  ["oxidevm_tls.wasm", Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, 5)],
]));
/** What a schema-6 release adds: a test pushes `artifact` onto `listed` to pin the shared Userspace module too. */
const sharedUserspace = vi.hoisted(() => ({
  // A valid module: the header and one empty custom section named "s".
  bytes: Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, 0, 2, 1, 115),
  artifact: { name: "oxidevm_userspace_shared.wasm", mode: "userspace", bytes: 12, sha256: "" },
  listed: new Array<{ readonly name: string; readonly mode: string; readonly bytes: number; readonly sha256: string }>(),
}));
vi.mock("./engine.generated.js", async () => {
  const { sha256Hex: digest } = await import("./runtime/workers/snapshot-content.js");
  const artifacts: typeof sharedUserspace.listed = [];
  for (const [name, bytes] of modules) artifacts.push({ name, mode: name === "oxidevm_userspace.wasm" || name === "oxidevm_tls.wasm" ? "userspace" : "system", bytes: bytes.length, sha256: await digest(bytes) });
  sharedUserspace.artifact.sha256 = await digest(sharedUserspace.bytes);
  return {
    engineReleaseId: "e".repeat(64), engineDownload: null, engineCompliance: null,
    engineRelease: { schemaVersion: 3, engineSource: { commit: "c".repeat(40), dirty: false, nativeInputsSHA256: "d".repeat(64) }, identities: { coreApi: 16, jitAbi: 59, userspaceApi: 29, netstackApi: 2 },
      get artifacts() { return [...artifacts, ...sharedUserspace.listed]; } },
  };
});

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); sharedUserspace.listed.length = 0; });

function cached(initial?: Uint8Array) {
  const bodies = new Map<string, Response>();
  const cache = {
    match: (url: URL) => Promise.resolve(bodies.get(url.href)?.clone()),
    put: (url: URL, response: Response) => { bodies.set(url.href, response.clone()); return Promise.resolve(); },
    delete: (url: URL) => Promise.resolve(bodies.delete(url.href)),
  };
  vi.stubGlobal("caches", { open: () => Promise.resolve(cache) });
  return { cache, bodies, seed: (url: URL) => { if (initial !== undefined) bodies.set(url.href, new Response(initial.slice())); } };
}

it.each([
  ["reserve-workspace", 100, 0],
  ["reserve-workspace", 512, 1],
  ["ordinary", 100, 1],
] as const)("retains verified pinned assets with %s policy at a %s MiB quota", async (cache, quotaMiB, stored) => {
  const storage = cached();
  const bytes = Uint8Array.of(1, 2, 3);
  const url = new URL("https://assets.test/pinned.wasm");
  const digest = await sha256Hex(bytes);
  const quota = quotaMiB * 1024 * 1024;
  vi.stubGlobal("navigator", { storage: { estimate: () => Promise.resolve({ quota, usage: 0 }) } });
  vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(new Response(bytes)));
  expect(await fetchPinnedBytes(url, digest, "engine", undefined, undefined, {
    expectedBytes: bytes.length, cache,
  })).toEqual(bytes);
  expect(storage.bodies.size).toBe(stored);
});

it("loads a verified cached asset without any network download or download progress", async () => {
  cached();
  const bytes = Uint8Array.of(1, 2, 3), url = new URL("https://assets.test/pinned.wasm"), digest = await sha256Hex(bytes);
  const network = vi.fn<typeof fetch>().mockResolvedValue(new Response(bytes));
  vi.stubGlobal("fetch", network);
  await fetchPinnedBytes(url, digest, "engine", undefined, undefined, { expectedBytes: bytes.length });
  network.mockRejectedValue(new TypeError("offline"));
  const progress = vi.fn();
  expect(await fetchPinnedBytes(url, digest, "engine", undefined, progress, { expectedBytes: bytes.length })).toEqual(bytes);
  expect(network).toHaveBeenCalledTimes(1);
  expect(progress).not.toHaveBeenCalled();
});

it("caches pinned compiler bytes without reporting them as initial shell downloads", async () => {
  cached();
  const bytes = Uint8Array.of(1, 2, 3), url = new URL("https://assets.test/esbuild.wasm"), digest = await sha256Hex(bytes);
  const network = vi.fn<typeof fetch>().mockResolvedValue(new Response(bytes)), progress = vi.fn();
  vi.stubGlobal("fetch", network);
  expect(await fetchPinnedBytes(url, digest, "compiler", undefined, progress, { expectedBytes: bytes.length })).toEqual(bytes);
  expect(await fetchPinnedBytes(url, digest, "compiler", undefined, progress, { expectedBytes: bytes.length })).toEqual(bytes);
  expect(network).toHaveBeenCalledOnce(); expect(progress).not.toHaveBeenCalled();
  network.mockResolvedValue(new Response(Uint8Array.of(9)));
  await expect(fetchPinnedBytes(url, "f".repeat(64), "compiler", undefined, undefined, { expectedBytes: bytes.length })).rejects.toMatchObject({ code: "CORE_LOAD_FAILED" });
});

it.each([Uint8Array.of(9, 9, 9), Uint8Array.of(1)])("repairs an invalid cached asset before executing its replacement", async broken => {
  const bytes = Uint8Array.of(1, 2, 3), url = new URL("https://assets.test/pinned.wasm"), digest = await sha256Hex(bytes);
  const storage = cached(broken), key = new URL(url); key.searchParams.set("oxidevm-sha256", digest); storage.seed(key);
  const deletion = vi.spyOn(storage.cache, "delete");
  vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(new Response(bytes)));
  expect(await fetchPinnedBytes(url, digest, "engine", undefined, undefined, { expectedBytes: bytes.length })).toEqual(bytes);
  expect(deletion).toHaveBeenCalledOnce();
  expect(new Uint8Array(await (await storage.cache.match(key))?.arrayBuffer() ?? new ArrayBuffer(0))).toEqual(bytes);
});

/** Serves every pinned module at its name, except `replace`d ones (a status or other bytes). */
/** Serves the stand-in modules; returns the names requested so far. */
function serve(replace: ReadonlyMap<string, Uint8Array | number> = new Map()): () => readonly string[] {
  const requested: string[] = [];
  vi.stubGlobal("fetch", (input: URL | string) => {
    const name = new URL(String(input)).pathname.split("/").at(-1) ?? "";
    requested.push(name);
    const replacement = replace.get(name);
    if (typeof replacement === "number") return Promise.resolve(new Response("missing", { status: replacement }));
    const body = replacement ?? modules.get(name);
    return Promise.resolve(body === undefined ? new Response("missing", { status: 404 }) : new Response(new Uint8Array(body)));
  });
  return () => requested;
}

it("rejects a mismatched engine before a worker can execute it", async () => {
  vi.stubGlobal("fetch", () => Promise.resolve(new Response(new Uint8Array([0, 97, 115, 109]))));
  await expect(loadEngineAssets("userspace", "https://assets.test/", undefined)).rejects.toMatchObject({ code: "CORE_LOAD_FAILED" });
});
it("honors a pre-aborted asset request without starting a download", async () => {
  const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
  await expect(loadEngineAssets("system", "https://assets.test/", AbortSignal.abort())).rejects.toMatchObject({ code: "ABORTED" });
  expect(fetch).not.toHaveBeenCalled();
});
it("revalidates digest-qualified cached bytes offline and never hides a server or cache-integrity error", async () => {
  const stored = new Map<string, Response>();
  vi.stubGlobal("caches", { open: () => Promise.resolve({ match: (url: URL) => Promise.resolve(stored.get(String(url))?.clone()), put: (url: URL, response: Response) => { stored.set(String(url), response.clone()); return Promise.resolve(); }, delete: (url: URL) => Promise.resolve(stored.delete(String(url))) }) });
  const bytes = new TextEncoder().encode("pinned"); const digest = await sha256Hex(bytes); const url = new URL("https://assets.test/core.wasm");
  vi.stubGlobal("fetch", () => Promise.resolve(new Response(bytes)));
  expect(await fetchPinnedBytes(url, digest, "engine")).toEqual(bytes);
  vi.stubGlobal("fetch", () => Promise.reject(new TypeError("offline")));
  expect(await fetchPinnedBytes(url, digest, "engine")).toEqual(bytes);
  for (const key of stored.keys()) stored.set(key, new Response("tampered"));
  await expect(fetchPinnedBytes(url, digest, "engine")).rejects.toThrow(/SHA-256/u);
  vi.stubGlobal("fetch", () => Promise.resolve(new Response("missing", { status: 404 })));
  await expect(fetchPinnedBytes(url, digest, "engine")).rejects.toMatchObject({ code: "CORE_LOAD_FAILED", detail: { status: 404 } });
});

describe("modules served from the runtime base URL", () => {
  it("returns a Blob URL for each module of the mode once every pinned module verifies", async () => {
    serve();
    const created = vi.spyOn(URL, "createObjectURL"); const revoked = vi.spyOn(URL, "revokeObjectURL");
    const assets = await loadEngineAssets("system", "https://assets.test/oxidevm/runtime/");
    expect([...assets.urls.keys()]).toEqual(["oxidevm_core.wasm", "oxidevm_core_shared.wasm", "oxidevm_netstack.wasm"]);
    expect(created).toHaveBeenCalledTimes(3);
    assets.dispose();
    expect(revoked).toHaveBeenCalledTimes(3);
  });

  const shared = modules.get("oxidevm_core_shared.wasm") ?? new Uint8Array();
  it.each([
    ["wrong bytes", Uint8Array.from(shared, (byte, index) => index === shared.length - 1 ? byte ^ 1 : byte)],
    ["a wrong length", Uint8Array.of(...shared, 0)],
    ["HTTP 404", 404],
  ] as const)("rejects a module served with %s and creates no Blob URL", async (_case, replacement) => {
    serve(new Map([["oxidevm_core_shared.wasm", replacement]]));
    const created = vi.spyOn(URL, "createObjectURL");
    const failure = loadEngineAssets("system", "https://assets.test/oxidevm/runtime/");
    await expect(failure).rejects.toMatchObject({ code: "CORE_LOAD_FAILED" });
    expect(created).not.toHaveBeenCalled();
    await expect(failure).rejects.toMatchObject({ detail: { asset: "oxidevm_core_shared.wasm", engineRelease: "e".repeat(64) } });
  });

  it("fetches the TLS module only when a module first needs it, once per VM (ADR 0029)", async () => {
    const requested = serve();
    const assets = await loadEngineAssets("userspace", "https://assets.test/oxidevm/runtime/");
    expect([...assets.urls.keys()]).toEqual(["oxidevm_userspace.wasm"]);
    expect(requested()).not.toContain("oxidevm_tls.wasm");
    const [first, second] = await Promise.all([assets.lazy("oxidevm_tls.wasm"), assets.lazy("oxidevm_tls.wasm")]);
    expect(first).toEqual(modules.get("oxidevm_tls.wasm"));
    expect(second).toBe(first);
    expect(requested().filter(name => name === "oxidevm_tls.wasm")).toHaveLength(1);
    await expect(assets.lazy("oxidevm_userspace.wasm")).rejects.toMatchObject({ code: "CORE_LOAD_FAILED" });
    assets.dispose();
  });
});

describe("the Userspace engine build a context runs", () => {
  const plain = "oxidevm_userspace.wasm", shared = "oxidevm_userspace_shared.wasm";
  const serveBoth = () => serve(new Map([[shared, sharedUserspace.bytes]]));

  it("downloads only the shared-memory build when the context is isolated and the release has it", async () => {
    sharedUserspace.listed.push(sharedUserspace.artifact); vi.stubGlobal("crossOriginIsolated", true);
    const requested = serveBoth();
    expect(userspaceEngineName()).toBe(shared);
    const assets = await loadEngineAssets("userspace", "https://assets.test/oxidevm/runtime/");
    expect([...assets.urls.keys()]).toEqual([shared]);
    expect(requested()).toEqual([shared]);
    await expect(assets.compile(shared)).resolves.toBeInstanceOf(WebAssembly.Module);
    expect(() => assets.compile(plain)).toThrow(/does not contain/u);
    assets.dispose();
  });

  it("verifies the shared build against its pin like any module", async () => {
    sharedUserspace.listed.push(sharedUserspace.artifact); vi.stubGlobal("crossOriginIsolated", true);
    serve(new Map([[shared, Uint8Array.of(...sharedUserspace.bytes.subarray(0, 11), 116)]]));
    await expect(loadEngineAssets("userspace", "https://assets.test/oxidevm/runtime/")).rejects.toMatchObject({ code: "CORE_LOAD_FAILED", detail: { asset: shared } });
  });

  it.each([
    ["is not cross-origin isolated", false, true],
    ["has no SharedArrayBuffer", true, false],
  ] as const)("keeps the ordinary build and never requests the shared one when the context %s", async (_case, isolated, buffers) => {
    sharedUserspace.listed.push(sharedUserspace.artifact); vi.stubGlobal("crossOriginIsolated", isolated);
    if (!buffers) vi.stubGlobal("SharedArrayBuffer", undefined);
    const requested = serveBoth();
    expect(userspaceEngineName()).toBe(plain);
    const assets = await loadEngineAssets("userspace", "https://assets.test/oxidevm/runtime/");
    expect([...assets.urls.keys()]).toEqual([plain]);
    expect(requested()).toEqual([plain]);
    assets.dispose();
  });

  it("keeps the ordinary build in an isolated context when the release has no shared build (schema 5 and older)", async () => {
    vi.stubGlobal("crossOriginIsolated", true);
    const requested = serveBoth();
    expect(userspaceEngineName()).toBe(plain);
    const assets = await loadEngineAssets("userspace", "https://assets.test/oxidevm/runtime/");
    expect([...assets.urls.keys()]).toEqual([plain]);
    expect(requested()).toEqual([plain]);
    assets.dispose();
  });

  it("stores cached wasm modules with application/wasm content-type and streams compilation when available", async () => {
    sharedUserspace.listed.push(sharedUserspace.artifact); vi.stubGlobal("crossOriginIsolated", true);
    const storage = cached();
    const compileStreaming = vi.spyOn(WebAssembly, "compileStreaming");
    vi.stubGlobal("fetch", () => Promise.resolve(new Response(sharedUserspace.bytes.slice(), { headers: { "Content-Type": "application/wasm" } })));
    const assets = await loadEngineAssets("userspace", "https://assets.test/oxidevm/runtime/");
    try {
      const compiled = await assets.compile(shared);
      expect(compiled).toBeInstanceOf(WebAssembly.Module);
      expect(compileStreaming).toHaveBeenCalledOnce();
      const storedEntry = [...storage.bodies.values()][0];
      expect(storedEntry?.headers.get("content-type")).toBe("application/wasm");
    } finally {
      assets.dispose();
    }
  });

  it("leaves the System modules alone in a release with the shared Userspace build", async () => {
    sharedUserspace.listed.push(sharedUserspace.artifact); vi.stubGlobal("crossOriginIsolated", true);
    serveBoth();
    const assets = await loadEngineAssets("system", "https://assets.test/oxidevm/runtime/");
    expect([...assets.urls.keys()]).toEqual(["oxidevm_core.wasm", "oxidevm_core_shared.wasm", "oxidevm_netstack.wasm"]);
    assets.dispose();
  });

  it("downloads only the active single-ISA Userspace module on schema-7 releases", async () => {
    const x86Plain = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, 0, 2, 1, 120);
    const x86Shared = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, 0, 2, 1, 88);
    const armPlain = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, 0, 2, 1, 97);
    const armShared = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, 0, 2, 1, 65);
    const extra = [
      ["oxidevm_userspace_x86_64.wasm", x86Plain],
      ["oxidevm_userspace_x86_64_shared.wasm", x86Shared],
      ["oxidevm_userspace_arm64.wasm", armPlain],
      ["oxidevm_userspace_arm64_shared.wasm", armShared],
    ] as const;
    for (const [name, bytes] of extra) {
      sharedUserspace.listed.push({ name, mode: "userspace", bytes: bytes.length, sha256: await sha256Hex(bytes) });
    }
    vi.stubGlobal("crossOriginIsolated", true);
    const requested = serve(new Map(extra));
    expect(userspaceEngineName()).toBe("oxidevm_userspace_x86_64_shared.wasm");
    expect(userspaceEngineName("android-arm64")).toBe("oxidevm_userspace_arm64_shared.wasm");
    const armAssets = await loadEngineAssets("userspace", "https://assets.test/oxidevm/runtime/", undefined, undefined, "ordinary", "android-arm64");
    expect([...armAssets.urls.keys()]).toEqual(["oxidevm_userspace_arm64_shared.wasm"]);
    expect(requested()).toEqual(["oxidevm_userspace_arm64_shared.wasm"]);
    armAssets.dispose();

    vi.stubGlobal("crossOriginIsolated", false);
    expect(userspaceEngineName()).toBe("oxidevm_userspace_x86_64.wasm");
    expect(userspaceEngineName("android-arm64")).toBe("oxidevm_userspace_arm64.wasm");
    const x86Assets = await loadEngineAssets("userspace", "https://assets.test/oxidevm/runtime/");
    expect([...x86Assets.urls.keys()]).toEqual(["oxidevm_userspace_x86_64.wasm"]);
    x86Assets.dispose();
  });
});
