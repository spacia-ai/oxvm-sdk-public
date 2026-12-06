import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, posix } from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as compilerNamespace from "@swc/wasm-web";
import { initializeCompiler, type AssistanceCompiler } from "./compiler.js";
import type { ModuleBindings } from "./module-bindings.js";
import { createLocalModuleLoader } from "./module-loader.js";
import { decodeTransformCacheEntries, ModuleTransforms, TRANSFORM_CACHE_ENTRY_MAX_CHARACTERS, type TransformCacheBatch } from "./transform-cache.js";

const bindings = (text: string): ModuleBindings => ({
  imports: [{ source: "./b.js", imported: "x", local: "x" }], exports: [{ exported: "y", local: "y" }], forwards: [], stars: [],
  dependencies: [{ source: "./b.js", attributes: {} }], runtimeName: "r", factoryName: "f", code: text, map: "{}", implementation: { code: `impl ${text}`, map: "{}" }, topLevelAwait: false,
});
const parts = (text: string) => ({ registration: { code: `reg ${text}`, map: "{}" }, implementation: { code: `low ${text}`, map: "{}" } });

describe("ModuleTransforms", () => {
  it("keys a module by its file, marker and text", () => {
    const cache = new ModuleTransforms([], () => undefined);
    const key = cache.key("/a.js", "oxidevm:source:1:", "export const y = 1;");
    expect(key).toMatch(/^[0-9a-f]{64}$/u);
    expect(cache.key("/a.js", "oxidevm:source:1:", "export const y = 1;")).toBe(key);
    expect(cache.key("/b.js", "oxidevm:source:1:", "export const y = 1;")).not.toBe(key);
    expect(cache.key("/a.js", "oxidevm:source:2:", "export const y = 1;")).not.toBe(key);
    expect(cache.key("/a.js", undefined, "export const y = 1;")).not.toBe(key);
    expect(cache.key("/a.js", "oxidevm:source:1:", "export const y = 2;")).not.toBe(key);
  });

  it("lowers a new module once, publishes it, and a later process answers from it without lowering", () => {
    const batches: TransformCacheBatch[] = [];
    const first = new ModuleTransforms([], batch => { batches.push(batch); });
    const key = first.key("/a.js", undefined, "text");
    const analyze = vi.fn(() => bindings("text")), lower = vi.fn(() => parts("text"));
    const made = first.bindings(key, analyze);
    expect(first.lower(key, made, lower)).toEqual(parts("text"));
    first.flush();
    expect(analyze).toHaveBeenCalledTimes(1);
    expect(lower).toHaveBeenCalledTimes(1);
    expect(batches).toHaveLength(1);
    expect(batches[0]?.used).toEqual([key]);
    expect(batches[0]?.entries[0]?.module.shape).not.toHaveProperty("code");

    const later = new ModuleTransforms(decodeTransformCacheEntries(JSON.parse(JSON.stringify(batches[0]?.entries))), () => undefined);
    const again = vi.fn(() => bindings("text")), lowerAgain = vi.fn(() => parts("text"));
    const cached = later.bindings(key, again);
    expect(cached.dependencies).toEqual(made.dependencies);
    expect(cached.code).toBe("");
    expect(later.lower(key, cached, lowerAgain)).toEqual(expect.objectContaining(parts("text")));
    expect(again).not.toHaveBeenCalled();
    expect(lowerAgain).not.toHaveBeenCalled();
  });

  it("does not keep a module that failed to lower, nor one too large to keep", () => {
    const published: TransformCacheBatch[] = [];
    const cache = new ModuleTransforms([], batch => { published.push(batch); });
    const failing = cache.key("/fail.js", undefined, "x");
    const failed = cache.bindings(failing, () => bindings("x"));
    expect(() => cache.lower(failing, failed, () => { throw new SyntaxError("bad"); })).toThrow(SyntaxError);
    const large = cache.key("/large.js", undefined, "y");
    const huge = "z".repeat(TRANSFORM_CACHE_ENTRY_MAX_CHARACTERS + 1);
    cache.lower(large, cache.bindings(large, () => bindings("y")), () => ({ registration: { code: huge, map: "" }, implementation: { code: "", map: "" } }));
    cache.flush();
    expect(published).toEqual([]);
  });

  it("refuses malformed entries", () => {
    const entry = { key: "a".repeat(64), module: { shape: { imports: [], exports: [], forwards: [], stars: [], dependencies: [], runtimeName: "r", factoryName: "f", topLevelAwait: false }, ...parts("t") } };
    expect(decodeTransformCacheEntries([entry])).toHaveLength(1);
    expect(() => decodeTransformCacheEntries([{ ...entry, key: "short" }])).toThrow();
    expect(() => decodeTransformCacheEntries([{ ...entry, extra: 1 }])).toThrow();
    expect(() => decodeTransformCacheEntries([{ ...entry, module: { ...entry.module, shape: { ...entry.module.shape, stars: "no" } } }])).toThrow();
    expect(() => decodeTransformCacheEntries({})).toThrow();
  });
});

describe("the loader with a transform cache", () => {
  async function setup(): Promise<{ readonly compiler: AssistanceCompiler; readonly system: string }> {
    const require = createRequire(import.meta.url), root = dirname(require.resolve("@swc/wasm-web"));
    const compiler = initializeCompiler(compilerNamespace, await WebAssembly.compile(await readFile(join(root, "wasm_bg.wasm"))));
    return { compiler, system: await readFile(require.resolve("systemjs/dist/s.js"), "utf8") };
  }
  const files = new Map([
    ["/app/main.js", "import { double } from './lib.js'; import { sep } from 'node:path'; export const value = double(21); export const separator = sep; export async function later() { return await Promise.resolve(value); }"],
    ["/app/lib.js", "export function double(x) { return x * 2; }"],
  ]);
  const modules = {
    resolve: (request: string, parent: string) => (request.startsWith("./") ? posix.join(posix.dirname(parent), request) : request),
    read: (path: string) => { const source = files.get(path); if (source === undefined) throw new Error(`Missing ${path}`); return { source, format: "module" as const }; },
  };

  it("runs the same program from its entries without lowering any module again", async () => {
    const { compiler, system } = await setup();
    const batches: TransformCacheBatch[] = [];
    const first = new ModuleTransforms([], batch => { batches.push(batch); });
    const run = await createLocalModuleLoader(compiler, system, modules, { path: { sep: "/" } }, "/app", { transforms: first }).import("/app/main.js");
    first.flush();
    expect(run["value"]).toBe(42);
    // The two files and the built-in's generated wrapper.
    expect(batches.flatMap(batch => batch.entries)).toHaveLength(3);

    const counting = { ...compiler, transform: vi.fn((source: string, options: Readonly<Record<string, unknown>>) => compiler.transform(source, options)) };
    const second = new ModuleTransforms(decodeTransformCacheEntries(JSON.parse(JSON.stringify(batches.flatMap(batch => batch.entries)))), () => undefined);
    const again = await createLocalModuleLoader(counting, system, modules, { path: { sep: "/" } }, "/app", { transforms: second }).import("/app/main.js");
    expect(again["value"]).toBe(42);
    expect(again["separator"]).toBe("/");
    const later = again["later"];
    expect(typeof later === "function" ? await Reflect.apply(later, undefined, []) : undefined).toBe(42);
    expect(counting.transform).not.toHaveBeenCalled();
  });

  it("lowers a changed file again instead of using its old entry", async () => {
    const { compiler, system } = await setup();
    const batches: TransformCacheBatch[] = [];
    const first = new ModuleTransforms([], batch => { batches.push(batch); });
    await createLocalModuleLoader(compiler, system, modules, { path: { sep: "/" } }, "/app", { transforms: first }).import("/app/main.js");
    first.flush();
    const changed = { ...modules, read: (path: string) => (path === "/app/lib.js" ? { source: "export function double(x) { return x * 3; }", format: "module" as const } : modules.read(path)) };
    const second = new ModuleTransforms(batches.flatMap(batch => batch.entries), () => undefined);
    const run = await createLocalModuleLoader(compiler, system, changed, { path: { sep: "/" } }, "/app", { transforms: second }).import("/app/main.js");
    expect(run["value"]).toBe(63);
  });
});
