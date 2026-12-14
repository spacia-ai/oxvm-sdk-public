import { describe, expect, it, vi } from "vitest";
import { createGuestModules } from "./guest-modules.js";
import type { ModuleCandidatesPort } from "./module-files.js";
import type { ModuleCandidateEntry, ResolveModuleCandidatesOptions, ResolveModuleCandidatesResult } from "../../js-process/compound-files.js";

it("combines canonical metadata and caches only the admitted immutable generation", () => {
  const sources = new Map([
    ["/workspace/node_modules/a.js", "module.exports = 1"],
    ["/workspace/node_modules/package.json", '{"type":"commonjs"}'],
    ["/workspace/app.js", "module.exports = 2"],
    ["/workspace/package.json", '{"type":"module"}'],
  ]);
  const missing = () => Object.assign(new Error("missing"), { code: "ENOENT" });
  const files = {
    readFileSync: vi.fn((path: string) => sources.get(path) ?? (() => { throw missing(); })()),
    statSync: vi.fn(() => { throw new Error("Separate stat crossing"); }),
    realpathSync: vi.fn(() => { throw new Error("Separate realpath crossing"); }),
  };
  const inspect = vi.fn((path: string) => {
    if (!sources.has(path)) throw missing();
    return { path, mode: 0o100644 };
  });
  const identity = { generation: 1n, profile: "node24-bun1-v1", roots: [{ kind: "dependencies", path: "/workspace/node_modules" }], runtime: "node", moduleSearchPaths: [] } as const;
  const modules = createGuestModules(files, identity, undefined, inspect);
  expect(modules.resolve("./a.js", "/workspace/node_modules/main.cjs", "require")).toBe("/workspace/node_modules/a.js");
  modules.read("/workspace/node_modules/a.js");
  const inspections = inspect.mock.calls.length;
  const reads = files.readFileSync.mock.calls.filter(([path]) => path.endsWith("package.json")).length;
  modules.resolve("./a.js", "/workspace/node_modules/main.cjs", "require");
  modules.read("/workspace/node_modules/a.js");
  expect(inspect.mock.calls.length).toBe(inspections);
  expect(files.readFileSync.mock.calls.filter(([path]) => path.endsWith("package.json"))).toHaveLength(reads);
  expect(modules.read("/workspace/app.js").format).toBe("module");
  sources.set("/workspace/package.json", '{"type":"commonjs"}');
  expect(modules.read("/workspace/app.js").format).toBe("commonjs");
  const next = createGuestModules(files, { ...identity, generation: 2n }, undefined, inspect);
  next.resolve("./a.js", "/workspace/node_modules/main.cjs", "require");
  expect(inspect.mock.calls.length).toBeGreaterThan(inspections);
});

it("validates symlink targets and preserves permission errors before caching metadata", () => {
  const files = {
    readFileSync: () => "module.exports = 1",
    statSync: () => undefined, realpathSync: (path: string) => path,
  };
  const identity = { generation: 1n, profile: "node24-bun1-v1", roots: [{ kind: "dependencies", path: "/workspace/node_modules" }], runtime: "node", moduleSearchPaths: [] } as const;
  const inspect = vi.fn(() => ({ path: "/workspace/private.js", mode: 0o100644 }));
  const modules = createGuestModules(files, identity, undefined, inspect);
  // A frozen link to editable source is followed, but its metadata is never cached.
  expect(modules.resolve("./link.js", "/workspace/node_modules/entry.cjs", "require")).toBe("/workspace/private.js");
  expect(modules.resolve("./link.js", "/workspace/node_modules/entry.cjs", "require")).toBe("/workspace/private.js");
  expect(inspect).toHaveBeenCalledTimes(2);
  inspect.mockImplementation(() => ({ path: "/workspace/other/node_modules/a.js", mode: 0o100644 }));
  expect(() => modules.resolve("./other.js", "/workspace/node_modules/entry.cjs", "require")).toThrow(/dependency generation/u);
  const denied = Object.assign(new Error("denied"), { code: "EACCES" });
  inspect.mockImplementation(() => { throw denied; });
  expect(() => modules.resolve("./link.js", "/workspace/node_modules/entry.cjs", "require")).toThrow(denied);
  inspect.mockImplementation(() => ({ path: "/workspace/node_modules/a.js", mode: 0o100644 }));
  expect(modules.resolve("./link.js", "/workspace/node_modules/entry.cjs", "require")).toBe("/workspace/node_modules/a.js");
});

describe("ModuleResolutionCache with OXJR 7 batched candidates", () => {
  const utf8 = new TextEncoder();

  function fakeCandidatePort(
    filesMap: Map<string, string>,
    dirsSet: Set<string>,
    options: {
      readonly getGeneration: () => bigint;
      readonly symlinks?: Map<string, string>;
      readonly errors?: Map<string, number>;
    },
  ) {
    const calls: { readonly candidates: readonly string[]; readonly options: ResolveModuleCandidatesOptions | undefined }[] = [];
    const port: ModuleCandidatesPort = {
      resolve(candidates, opts): ResolveModuleCandidatesResult {
        calls.push({ candidates: [...candidates], options: opts });
        const generation = options.getGeneration();
        const entries: ModuleCandidateEntry[] = [];
        for (const cand of candidates) {
          const errno = options.errors?.get(cand);
          if (errno !== undefined) {
            entries.push({ kind: "error", errno });
            break;
          }
          const canonical = options.symlinks?.get(cand) ?? cand;
          if (dirsSet.has(canonical)) {
            entries.push({ kind: "dir", mode: 0o040755, canonical });
            if (opts?.stopAtFirst ?? true) break;
            continue;
          }
          const text = filesMap.get(canonical);
          if (text !== undefined) {
            if (opts?.includeBytes === true) {
              const raw = utf8.encode(text);
              const limit = opts.maxFileBytes ?? 256 * 1024;
              if (raw.byteLength <= limit) {
                if (opts.ifGeneration !== undefined && opts.ifGeneration !== 0n && opts.ifGeneration === generation) {
                  entries.push({ kind: "file-unchanged", mode: 0o100644, canonical });
                } else {
                  entries.push({ kind: "file-bytes", mode: 0o100644, canonical, bytes: raw });
                }
              } else {
                entries.push({ kind: "file", mode: 0o100644, canonical });
              }
            } else {
              entries.push({ kind: "file", mode: 0o100644, canonical });
            }
            if (opts?.stopAtFirst ?? true) break;
            continue;
          }
          entries.push({ kind: "missing" });
        }
        return { generation, entries };
      },
    };
    return { port, calls };
  }

  it("batches extension probes, caches frozen misses, and collapses bare ancestor walks into 1 RTT with inline package.json", () => {
    const filesMap = new Map<string, string>([
      ["/workspace/site/node_modules/@pkg/sub/dist/nested/entry.js", "module.exports = 1"],
      ["/workspace/site/node_modules/@pkg/sub/package.json", '{"name":"@pkg/sub","type":"commonjs"}'],
      ["/workspace/site/node_modules/dep/package.json", '{"name":"dep","main":"./lib/index.js"}'],
      ["/workspace/site/node_modules/dep/lib/index.js", "module.exports = 42"],
      ["/workspace/site/node_modules/dep/util.json", '{"ok":true}'],
    ]);
    const dirsSet = new Set<string>([
      "/workspace",
      "/workspace/site",
      "/workspace/site/node_modules",
      "/workspace/site/node_modules/@pkg",
      "/workspace/site/node_modules/@pkg/sub",
      "/workspace/site/node_modules/@pkg/sub/dist",
      "/workspace/site/node_modules/@pkg/sub/dist/nested",
      "/workspace/site/node_modules/dep",
      "/workspace/site/node_modules/dep/lib",
    ]);
    const gen = 1n;
    const { port, calls } = fakeCandidatePort(filesMap, dirsSet, { getGeneration: () => gen });
    const missing = () => Object.assign(new Error("missing"), { code: "ENOENT" });
    const files = {
      readFileSync: vi.fn((path: string) => filesMap.get(path) ?? (() => { throw missing(); })()),
      statSync: vi.fn(() => { throw new Error("Unexpected statSync"); }),
      realpathSync: vi.fn(() => { throw new Error("Unexpected realpathSync"); }),
    };
    const identity = {
      generation: 1n,
      profile: "node24-bun1-v1",
      roots: [{ kind: "dependencies", path: "/workspace/site/node_modules" }],
      runtime: "node",
      moduleSearchPaths: [],
    } as const;

    const modules = createGuestModules(files, identity, undefined, undefined, [], undefined, undefined, port);
    // 1. Bare import from deeply nested frozen file: scope + ancestor walk + main file resolution.
    expect(modules.resolve("dep", "/workspace/site/node_modules/@pkg/sub/dist/nested/entry.js", "require"))
      .toBe("/workspace/site/node_modules/dep/lib/index.js");
    // Must not have read any package.json via separate readFileSync (all inline!).
    expect(files.readFileSync).not.toHaveBeenCalled();
    // Total batched calls for scope + bare walk + target file must be <= 4 (vs >20 single probes).
    expect(calls.length).toBeLessThanOrEqual(4);

    // 2. Repeated resolution of the exact same bare import inside frozen roots: ZERO IPCs!
    const afterCold = calls.length;
    expect(modules.resolve("dep", "/workspace/site/node_modules/@pkg/sub/dist/nested/entry.js", "require"))
      .toBe("/workspace/site/node_modules/dep/lib/index.js");
    expect(calls.length).toBe(afterCold);

    // 3. Extension probe: ../util resolves to dep/util.json in 1 batched IPC, then 0 IPCs on repeat!
    expect(modules.resolve("../util", "/workspace/site/node_modules/dep/lib/index.js", "require"))
      .toBe("/workspace/site/node_modules/dep/util.json");
    expect(calls.length).toBe(afterCold + 1);
    expect(modules.resolve("../util", "/workspace/site/node_modules/dep/lib/index.js", "require"))
      .toBe("/workspace/site/node_modules/dep/util.json");
    expect(calls.length).toBe(afterCold + 1);
  });

  it("re-validates mutable /workspace package.json via ifGeneration and immediately observes live edits (OBL-10)", () => {
    const filesMap = new Map<string, string>([
      ["/workspace/site/package.json", '{"type":"module"}'],
      ["/workspace/site/src/a.js", "export const x = 1;"],
      ["/workspace/site/src/b.js", "export const y = 2;"],
    ]);
    const dirsSet = new Set<string>(["/workspace", "/workspace/site", "/workspace/site/src"]);
    let gen = 5n;
    const { port, calls } = fakeCandidatePort(filesMap, dirsSet, { getGeneration: () => gen });
    const missing = () => Object.assign(new Error("missing"), { code: "ENOENT" });
    const files = {
      readFileSync: vi.fn((path: string) => filesMap.get(path) ?? (() => { throw missing(); })()),
      statSync: vi.fn(() => { throw new Error("Unexpected statSync"); }),
      realpathSync: vi.fn(() => { throw new Error("Unexpected realpathSync"); }),
    };
    const identity = {
      generation: 1n,
      profile: "node24-bun1-v1",
      roots: [{ kind: "dependencies", path: "/workspace/site/node_modules" }],
      runtime: "node",
      moduleSearchPaths: [],
    } as const;

    const modules = createGuestModules(files, identity, undefined, undefined, [], undefined, undefined, port);
    expect(modules.read("/workspace/site/src/a.js").format).toBe("module");
    expect(files.readFileSync.mock.calls.filter(([p]) => p.endsWith("package.json"))).toHaveLength(0);

    // Unchanged generation: passes ifGeneration=5n so Rust skips copying bytes (FILE_UNCHANGED).
    expect(modules.read("/workspace/site/src/b.js").format).toBe("module");
    const lastPkgCall = calls.filter(c => c.options?.includeBytes === true).at(-1);
    expect(lastPkgCall?.options?.ifGeneration).toBe(5n);

    // Concurrent mutation bumps VFS generation and changes package.json type to commonjs.
    filesMap.set("/workspace/site/package.json", '{"type":"commonjs"}');
    gen = 6n;
    expect(modules.read("/workspace/site/src/b.js").format).toBe("commonjs");

    // Creating a closer /workspace/site/src/package.json bumps generation and overrides immediately.
    filesMap.set("/workspace/site/src/package.json", '{"type":"module"}');
    gen = 7n;
    expect(modules.read("/workspace/site/src/b.js").format).toBe("module");
  });

  it("preserves EACCES, ERR_INVALID_PACKAGE_CONFIG, and mutable symlink non-caching with batched port", () => {
    const filesMap = new Map<string, string>([
      ["/workspace/private.js", "module.exports = 99"],
      ["/workspace/site/node_modules/broken/package.json", "{not-json"],
      ["/workspace/site/node_modules/broken/index.js", "module.exports = 1"],
    ]);
    const dirsSet = new Set<string>([
      "/workspace",
      "/workspace/site",
      "/workspace/site/node_modules",
      "/workspace/site/node_modules/broken",
    ]);
    const symlinks = new Map<string, string>([
      ["/workspace/site/node_modules/link.js", "/workspace/private.js"],
    ]);
    const errors = new Map<string, number>([
      ["/workspace/site/node_modules/secret.js", 13],
    ]);
    const gen = 1n;
    const { port, calls } = fakeCandidatePort(filesMap, dirsSet, { getGeneration: () => gen, symlinks, errors });
    const missing = () => Object.assign(new Error("missing"), { code: "ENOENT" });
    const files = {
      readFileSync: vi.fn((path: string) => filesMap.get(path) ?? (() => { throw missing(); })()),
      statSync: vi.fn(() => { throw new Error("Unexpected statSync"); }),
      realpathSync: vi.fn(() => { throw new Error("Unexpected realpathSync"); }),
    };
    const identity = {
      generation: 1n,
      profile: "node24-bun1-v1",
      roots: [{ kind: "dependencies", path: "/workspace/site/node_modules" }],
      runtime: "node",
      moduleSearchPaths: [],
    } as const;

    const modules = createGuestModules(files, identity, undefined, undefined, [], undefined, undefined, port);
    // Symlink into mutable /workspace is followed, never cached in frozen map.
    expect(modules.resolve("./link.js", "/workspace/site/node_modules/entry.cjs", "require")).toBe("/workspace/private.js");
    const afterFirstLink = calls.length;
    expect(modules.resolve("./link.js", "/workspace/site/node_modules/entry.cjs", "require")).toBe("/workspace/private.js");
    expect(calls.length).toBeGreaterThan(afterFirstLink);

    // EACCES propagates cleanly and is never cached.
    expect(() => modules.resolve("./secret.js", "/workspace/site/node_modules/entry.cjs", "require"))
      .toThrow(/EACCES/u);

    // Corrupt package.json throws ERR_INVALID_PACKAGE_CONFIG.
    expect(() => modules.resolve("broken", "/workspace/site/app.js", "require"))
      .toThrow(/Invalid package config/u);
  });
});
