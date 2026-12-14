import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, posix } from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import * as swcNamespace from "@swc/wasm-web";
import { VMError } from "../../errors.js";
import { initializeCompiler, transformSource, type AssistanceCompiler } from "./compiler.js";
import { installFunctionSources } from "./function-sources.js";
import { installGeneratedFunctions } from "./generated-functions.js";
import { lowerModuleBindings } from "./module-bindings.js";
import { createLocalModuleLoader } from "./module-loader.js";
import { createLazyJsLowererCompiler, initializeJsLowererCompiler } from "./module-lowerer-wasm.js";
import { createStripTypeScriptTypes } from "./node-module-typescript.js";
import { SourceMap } from "./node-source-map.js";

const require = createRequire(import.meta.url);
const lowererWasmPath = join(import.meta.dirname, "../../../../assets/compilers/js-lowerer.wasm");

let wasmModule: WebAssembly.Module;
let compiler: AssistanceCompiler;
let legacyCompiler: AssistanceCompiler;
let systemSource = "";
let restoreFunctionSources: (() => void) | undefined;

beforeAll(async () => {
  wasmModule = await WebAssembly.compile(await readFile(lowererWasmPath));
  compiler = initializeJsLowererCompiler(wasmModule);
  const swcRoot = dirname(require.resolve("@swc/wasm-web"));
  legacyCompiler = initializeCompiler(swcNamespace, await WebAssembly.compile(await readFile(join(swcRoot, "wasm_bg.wasm"))));
  systemSource = await readFile(require.resolve("systemjs/dist/s.js"), "utf8");
});

afterEach(() => {
  restoreFunctionSources?.();
  restoreFunctionSources = undefined;
});

function createLoader(files: Readonly<Record<string, string>>, formatFor?: (path: string) => "module" | "commonjs") {
  return createLocalModuleLoader(compiler, systemSource, {
    resolve(specifier, parent) {
      if (specifier.startsWith("./") || specifier.startsWith("../")) {
        return posix.resolve(posix.dirname(parent), specifier);
      }
      return specifier;
    },
    read(path) {
      const source = files[path];
      if (source === undefined) throw new Error(`Missing fixture ${path}`);
      return { source, format: formatFor?.(path) ?? (path.endsWith(".cjs") ? "commonjs" : "module") };
    },
  });
}

describe("single-pass Rust/Wasm JS lowerer (SL-05)", () => {
  it("executes cyclic ESM live bindings, re-exports, default names, TLA, and require(esm) parity", async () => {
    const loader = createLoader({
      "/workspace/counter.mjs": "export let count = 0; export function inc() { count += 1; return count; } export default function () { return count; }",
      "/workspace/cycle-a.mjs": "import { fromB } from './cycle-b.mjs'; export let a = 1; export function read() { return [a, fromB()]; } a = 2;",
      "/workspace/cycle-b.mjs": "import { a } from './cycle-a.mjs'; export function fromB() { return a * 10; }",
      "/workspace/reexport.mjs": "export { count, inc as bump } from './counter.mjs'; export * as all from './counter.mjs';",
      "/workspace/tla.mjs": "const v = await Promise.resolve(21); let sum = 0; async function* gen() { yield 1; yield 2; } for await (const item of gen()) { sum += item; } export const total = v + sum;",
      "/workspace/entry.mjs": "import defFn from './counter.mjs'; import { count, bump, all } from './reexport.mjs'; import { read } from './cycle-a.mjs'; import { total } from './tla.mjs'; bump(); export const result = { count, defName: defFn.name, defVal: defFn(), allCount: all.count, cycle: read(), total, url: import.meta.url, argsType: typeof arguments };",
      "/workspace/sync-only.mjs": "export const value = 123;",
      "/workspace/tla-fresh.mjs": "export const awaited = await Promise.resolve(7);",
      "/workspace/req-sync.cjs": "module.exports = require('./sync-only.mjs').value;",
      "/workspace/req-tla.cjs": "module.exports = require('./tla-fresh.mjs');",
    });

    const ns = await loader.import("/workspace/entry.mjs");
    expect(ns["result"]).toEqual({
      count: 1,
      defName: "default",
      defVal: 1,
      allCount: 1,
      cycle: [2, 20],
      total: 24,
      url: "file:///workspace/entry.mjs",
      argsType: "undefined",
    });
    expect(loader.require("/workspace/req-sync.cjs")).toBe(123);
    expect(() => loader.require("/workspace/req-tla.cjs")).toThrow(/ERR_REQUIRE_ASYNC_MODULE|top-level await/u);
  });

  it("preserves async super arrows, empty async intrinsics, UTF-16 function sources, and source maps", async () => {
    const body = `const marker = new Error('expected rejection');
class Parent { async value(value) { await Promise.resolve();
  if (this.name !== 'child') throw new Error('receiver changed');
  if (value < 0) throw marker; return value;
} }
class Child extends Parent { name = 'child'; async run(value) {
  const invoke = fn => fn();
  return await invoke(async () => { await Promise.resolve(); return await super.value(arguments[0]); });
} }
export const superRes = Promise.all([new Child().run(42), new Child().run(-1).catch(e => e === marker)]);
export const emptyFn = async function () {};
export const emptyArrow = async () => {};
export const emptyGen = async function* () {};
const emoji = '😀';
export function greet(x) { return emoji + x; }
export class Box { static async make() { return 1; } }`;

    const loader = createLoader({ "/workspace/m.mjs": body });
    restoreFunctionSources = installFunctionSources(globalThis, loader.functionSources);
    const ns = await loader.import("/workspace/m.mjs");
    await expect(ns["superRes"]).resolves.toEqual([42, true]);

    const nativeAsyncProto: unknown = Object.getPrototypeOf(async () => { await Promise.resolve(); });
    const nativeGenProto: unknown = Object.getPrototypeOf(async function* () {});
    expect(Object.getPrototypeOf(ns["emptyFn"])).toBe(nativeAsyncProto);
    expect(Object.getPrototypeOf(ns["emptyArrow"])).toBe(nativeAsyncProto);
    expect(Object.getPrototypeOf(ns["emptyGen"])).toBe(nativeGenProto);
    expect(Function.prototype.toString.call(ns["greet"])).toBe("function greet(x) { return emoji + x; }");
    const box: unknown = ns["Box"];
    const makeMethod: unknown = typeof box === "function" ? Reflect.get(box, "make") : undefined;
    expect(Function.prototype.toString.call(makeMethod)).toBe("async make() { return 1; }");

    // Generated Function constructor + sloppy CJS source map fidelity.
    const realm = { Function, eval: globalThis.eval };
    const restoreGen = installGeneratedFunctions(compiler, realm);
    try {
      const fn: unknown = Reflect.apply(realm.Function, undefined, ["return (async () => await Promise.resolve(9))();"]);
      if (typeof fn !== "function") throw new Error("Missing generated function");
      await expect(Reflect.apply(fn, undefined, [])).resolves.toBe(9);
    } finally {
      restoreGen();
    }

    const cjs = "const empty = async /* c */ function*() {};\nwith ({answer: 42}) { globalThis.answer = answer; }\nthrow new Error('marker');";
    const transformed = transformSource(compiler, cjs, "commonjs", "/coordinates.cjs");
    const line = transformed.code.split("\n").findIndex(row => row.includes("throw new Error"));
    expect(line).toBeGreaterThan(-1);
    const payload: unknown = JSON.parse(transformed.map);
    expect(payload).toMatchObject({ sourcesContent: [cjs] });
    expect(new SourceMap(payload).findEntry(line, 0)).toMatchObject({ originalSource: "/coordinates.cjs", originalLine: 2, originalColumn: 0 });
  });

  it("matches Node 24 direct lexical eval rules, scriptBindings, dynamicImport, and stripTypeScriptTypes", () => {
    const lowerModule = compiler.lowerModule;
    if (lowerModule === undefined) throw new Error("Expected lowerModule");
    expect(() => lowerModule("import { x } from './a.mjs'; eval('x');", "/a.mjs")).toThrow(/direct lexical eval/u);
    expect(() => lowerModule("eval('_moduleRuntime');", "/a.mjs")).toThrow(/direct lexical eval/u);
    expect(lowerModule("let v = 1; export const r = eval('v');", "/a.mjs").shape.exports).toHaveLength(1);

    expect(compiler.hasDynamicImport("import('./x.js')")).toBe(true);
    expect(compiler.hasDynamicImport("const x = 1;")).toBe(false);
    expect(compiler.scriptBindings("40 + 2")).toBe("none");
    expect(compiler.scriptBindings("var a = 1")).toBe("global");
    expect(compiler.scriptBindings("1 +")).toBe("unparsed");

    const strip = createStripTypeScriptTypes({ transform: (src, opts) => compiler.transform(src, opts) });
    expect(strip("const a: number = 1;\n", { mode: "transform" })).toBe("const a = 1;\n");
    expect(() => strip("const a: = 1;\n")).toThrow(/Unexpected token `=`/u);
  });

  it("enforces strict failure modes: SyntaxError on bad JS and PROTOCOL_ERROR on ABI skew / invalid Wasm (OBL-05)", () => {
    const lowerModule = compiler.lowerModule;
    if (lowerModule === undefined) throw new Error("Expected lowerModule");
    expect(() => lowerModule("export const = ;", "/broken.mjs")).toThrow(SyntaxError);
    expect(() => transformSource(compiler, "function ( {", "commonjs", "/broken.cjs")).toThrow(SyntaxError);

    // Minimal valid Wasm exporting wrong ABI version 99 + memory.
    const section = (id: number, body: readonly number[]): number[] => [id, body.length, ...body];
    const utf8 = (text: string): number[] => [text.length, ...new TextEncoder().encode(text)];
    const skewedBytes = new Uint8Array([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
      ...section(1, [1, 0x60, 0, 1, 0x7f]),
      ...section(3, [1, 0]),
      ...section(5, [1, 0, 1]),
      ...section(7, [2, ...utf8("memory"), 2, 0, ...utf8("oxjl_abi_version"), 0, 0]),
      ...section(10, [1, 5, 0, 0x41, 0xe3, 0x00, 0x0b]),
    ]);
    const skewedModule = new WebAssembly.Module(skewedBytes);
    expect(() => initializeJsLowererCompiler(skewedModule)).toThrow(VMError);
    try {
      initializeJsLowererCompiler(skewedModule);
    } catch (error) {
      expect(error).toMatchObject({ code: "PROTOCOL_ERROR" });
    }

    // Lazy compiler defers instantiation until first call, then rejects skewed ABI.
    const lazySkewed = createLazyJsLowererCompiler(skewedModule);
    expect(() => lazySkewed.hasDynamicImport("1")).toThrow(VMError);

    // Real lazy compiler succeeds on first use.
    const lazyReal = createLazyJsLowererCompiler(wasmModule);
    expect(lazyReal.hasDynamicImport("import('./a.js')")).toBe(true);
  });

  it("outperforms the legacy Babel+double-SWC pipeline by >= 5x on a realistic ESM bundle (OBL-06)", () => {
    const chunks: string[] = [
      "import { helper } from './helper.mjs';",
      "const AsyncFn = (async () => {}).constructor;",
    ];
    for (let index = 0; index < 350; index++) {
      chunks.push(`export async function fn${String(index)}(x) { const a = await Promise.resolve(x + ${String(index)}); return helper(a, import.meta.url); }`);
      chunks.push(`export function sync${String(index)}(v) { return { v, index: ${String(index)}, h: helper(v), AsyncFn }; }`);
    }
    const bigSource = chunks.join("\n");
    const lowerModule = compiler.lowerModule;
    if (lowerModule === undefined) throw new Error("Expected lowerModule");

    // Warm up both compilers.
    lowerModule("export const w = 1;", "/w.mjs", "oxidevm:source:1:");
    const wb = lowerModuleBindings("export const w = 1;", "/w.mjs", "oxidevm:source:1:");
    transformSource(legacyCompiler, wb.code, "module", "/w.mjs", wb.map);
    transformSource(legacyCompiler, wb.implementation.code, "commonjs", "/w.mjs", wb.implementation.map);

    const t0 = performance.now();
    const b = lowerModuleBindings(bigSource, "/big.mjs", "oxidevm:source:1:");
    transformSource(legacyCompiler, b.code, "module", "/big.mjs", b.map);
    transformSource(legacyCompiler, b.implementation.code, "commonjs", "/big.mjs", b.implementation.map);
    const legacyMs = performance.now() - t0;

    const t1 = performance.now();
    const fast = lowerModule(bigSource, "/big.mjs", "oxidevm:source:1:");
    const fastMs = performance.now() - t1;

    expect(fast.shape.exports.length).toBe(700);
    expect(legacyMs / fastMs).toBeGreaterThanOrEqual(5);
  });
});
