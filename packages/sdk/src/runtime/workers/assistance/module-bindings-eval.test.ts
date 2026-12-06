import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { beforeAll, expect, it } from "vitest";
import * as compilerNamespace from "@swc/wasm-web";
import { initializeCompiler, type AssistanceCompiler } from "./compiler.js";
import { createLocalModuleLoader } from "./module-loader.js";
import { lowerModuleBindings } from "./module-bindings.js";

let compiler: AssistanceCompiler | undefined, system = "";
beforeAll(async () => {
  const require = createRequire(import.meta.url), root = dirname(require.resolve("@swc/wasm-web"));
  compiler = initializeCompiler(compilerNamespace, await WebAssembly.compile(await readFile(join(root, "wasm_bg.wasm"))));
  system = await readFile(require.resolve("systemjs/dist/s.js"), "utf8");
});
async function evaluate(source: string) {
  if (compiler === undefined) throw new Error("Compiler is not initialized");
  return createLocalModuleLoader(compiler, system, { resolve: path => path, read: () => ({ format: "module", source }) }).import("/workspace/eval.mjs");
}

it("retains native lexical reads of literal identifiers, live values and function parameters", async () => {
  const result = await evaluate('let value=1;const read=()=>eval("value");export const first=read();value=2;export const second=read();function inspect(module){return eval(`module`)}export const parameter=inspect(42);');
  expect(result).toMatchObject({ first: 1, second: 2, parameter: 42 });
});

it("preserves eval value references and lexical initialization failures", async () => {
  const result = await evaluate('let early;try{eval("later")}catch(error){early=error.name}const later=42;function fn(){return this}export const receiver=eval("fn")()===undefined;export const removed=delete eval("later");export {early};');
  expect(result).toMatchObject({ receiver: true, removed: true, early: "ReferenceError" });
});

it("keeps custom eval calls observable instead of replacing them with a lexical value", async () => {
  const original = globalThis.eval;
  try {
    Reflect.set(globalThis, "eval", () => "custom");
    expect(await evaluate('const value=42;export const result=eval("value");')).toMatchObject({ result: "custom" });
  } finally { Reflect.set(globalThis, "eval", original); }
});

it.each([
  'const value="missing";eval(value);',
  'const value=42;eval("value + 1");',
  'eval("_moduleRuntime");',
  'import {value} from "./other.mjs";eval("value");',
])("keeps dynamic source and transformed import bindings gated: %s", source => {
  expect(() => lowerModuleBindings(source, "/eval.mjs")).toThrow("direct lexical eval");
});

// Found by the engine's test set with zod 4 (`{ ...schemas }` over `export function stringFormat(format, fn, _params = {})`):
// a declaration exports the names it binds in the module, never a function's parameters or a class's members.
it("exports only what an exported declaration binds in the module scope", async () => {
  const source = 'export function format(first, { nested }, [item], _params = {}, ...rest) { return [first, nested, item, _params, rest.length]; }\n'
    + 'export class Shape { constructor(side) { this.side = side; } area(scale) { return this.side * scale; } }\n'
    + 'export const { left, right: renamed } = { left: 1, right: 2 }, [head] = [3];\n'
    + 'export async function* stream(count) { yield count; }\n';
  expect(lowerModuleBindings(source, "/workspace/eval.mjs").exports.map(binding => binding.exported).sort()).toEqual(["Shape", "format", "head", "left", "renamed", "stream"]);
  const namespace = await evaluate(source);
  expect(Object.keys(namespace as object).sort()).toEqual(["Shape", "format", "head", "left", "renamed", "stream"]);
  // Reading every export, as an object spread of the namespace does, must not throw.
  const copy = { ...namespace };
  expect(copy["left"]).toBe(1); expect(copy["renamed"]).toBe(2); expect(copy["head"]).toBe(3);
});

it.each([
  ["await Promise.resolve(1); export const x = 1;", true],
  ["for await (const v of []) {} export {};", true],
  ["export default await Promise.resolve(2);", true],
  ["export async function f() { return await 1; }", false],
  ["export const g = async () => { for await (const v of []) {} };", false],
  ["export class C { static async m() { await 1; } }", false],
])("finds top-level await only outside every function: %s", (source, expected) => {
  expect(lowerModuleBindings(source, "/m.js").topLevelAwait).toBe(expected);
});
