import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import * as compilerNamespace from "@swc/wasm-web";
import { describe, expect, it } from "vitest";
import { lateFailureOf } from "../../js-process/late-failure.js";
import { initializeCompiler } from "./compiler.js";
import { createGuestModules } from "./guest-modules.js";
import { createLocalModuleLoader } from "./module-loader.js";

const esm = "type T = string | number;\nexport function read(value: T): T { return value; }\n";
const cjs = "const n: number = 7; module.exports = n;\n";
const sources = new Map([
  ["/opt/tool/main.mjs", "export const load = url => import(url);"],
  ["/opt/tool/index.ts", esm],
  ["/opt/tool/plain.ts", cjs],
  ["/opt/tool/esm/package.json", '{"type":"module"}'],
  ["/opt/tool/esm/util.ts", esm],
  ["/opt/tool/esm/util.cts", cjs],
  ["/opt/tool/cjs/package.json", '{"type":"commonjs"}'],
  ["/opt/tool/cjs/util.ts", cjs],
  ["/opt/tool/cjs/util.mts", esm],
  ["/opt/tool/typeless/package.json", "{}"],
  ["/opt/tool/typeless/typed.ts", esm],
  ["/opt/tool/node_modules/pkg/test.ts", esm],
  ["/opt/tool/bad.ts", "enum X { A, B }\n"],
  ["/opt/tool/invalid.ts", "const a: = 42;\n"],
  ["/workspace/live.ts", esm],
  ["/workspace/node_modules/pkg/test.ts", esm],
]);

function fixture(version = "24.22.3", amaro: unknown = true, mode = "strip", runtime: "node" | "bun" = "node") {
  const files = {
    realpathSync(path: string) {
      if (path === "/opt/tool/link.ts") return "/workspace/live.ts";
      if (!sources.has(path)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return path;
    },
    readFileSync(path: string) {
      const value = sources.get(path);
      if (value === undefined) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return value;
    },
    statSync(path: string) { return sources.has(path) ? { isFile: () => true, isDirectory: () => false } : undefined; },
  };
  const identity = { generation: 1n, profile: "node24-bun1-v1", runtime, moduleSearchPaths: [],
    roots: [{ kind: "image", path: "/opt/tool", sha256: "a".repeat(64) }, { kind: "dependencies", path: "/workspace/node_modules" }] } as const;
  const property = (value: object) => ({ value, writable: false, configurable: false });
  return createGuestModules(files, identity, undefined, undefined, [], {
    nodeVersion: version, processBuild: {
      config: property({ variables: { node_use_amaro: amaro } }), features: property({ typescript: mode }),
    },
  });
}

describe("Node 24 strip-only loading from immutable image roots", () => {
  it("detects module syntax after erasure and honors explicit extensions and package scopes", () => {
    const files = fixture();
    for (const file of ["index.ts", "esm/util.ts", "cjs/util.mts", "typeless/typed.ts"]) {
      for (const kind of ["require", "import"] as const) {
        const result = files.read("/opt/tool/" + file, kind);
        expect(result.format).toBe("module");
        expect(result.source).toBe(" ".repeat(25) + "\nexport function read(value   )    { return value; }\n");
        expect(result.typelessPackage).toBe(file.startsWith("typeless/") ? "/opt/tool/typeless/package.json" : undefined);
      }
    }
    for (const file of ["plain.ts", "cjs/util.ts", "esm/util.cts"]) {
      expect(files.read("/opt/tool/" + file)).toEqual({ format: "commonjs", source: "const n         = 7; module.exports = n;\n" });
    }
  });

  it("executes a dynamic file URL import and a CommonJS require through the real module loader", async () => {
    const require = createRequire(import.meta.url), root = dirname(require.resolve("@swc/wasm-web"));
    const compiler = initializeCompiler(compilerNamespace, await WebAssembly.compile(await readFile(join(root, "wasm_bg.wasm"))));
    const loader = createLocalModuleLoader(compiler, await readFile(require.resolve("systemjs/dist/s.js"), "utf8"), fixture());
    const load = (await loader.import("/opt/tool/main.mjs"))["load"];
    if (typeof load !== "function") throw new Error("Missing dynamic importer");
    const module: unknown = await Reflect.apply(load, undefined, ["file:///opt/tool/index.ts"]);
    if (typeof module !== "object" || module === null) throw new Error("Missing module namespace");
    const read: unknown = Reflect.get(module, "read");
    if (typeof read !== "function") throw new Error("Missing named export");
    expect(Reflect.apply(read, undefined, [12])).toBe(12);
    expect(loader.require("/opt/tool/esm/util.cts")).toBe(7);
  });

  it("preserves Node's type-stripping error codes", () => {
    const files = fixture();
    expect(() => files.read("/opt/tool/bad.ts")).toThrow(expect.objectContaining({ code: "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX" }));
    expect(() => files.read("/opt/tool/invalid.ts")).toThrow(expect.objectContaining({ code: "ERR_INVALID_TYPESCRIPT_SYNTAX" }));
    expect(() => files.read("/opt/tool/node_modules/pkg/test.ts")).toThrow(expect.objectContaining({
      code: "ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING",
      message: 'Stripping types is currently unsupported for files under node_modules, for "/opt/tool/node_modules/pkg/test.ts"',
    }));
  });

  it("strips workspace TypeScript and symlinks outside node_modules while retaining limitations for unqualified builds, disabled strip-types, node_modules, and Bun", () => {
    const failure = (files: ReturnType<typeof fixture>, path = "/opt/tool/index.ts") => {
      try { files.read(path); } catch (error) { return lateFailureOf(error); }
      throw new Error("Unexpected TypeScript admission");
    };
    const unavailable = { kind: "unavailable-builtin", detail: "TypeScript type stripping" };
    for (const files of [fixture("22.0.0"), fixture(undefined, false), fixture(undefined, "true"), fixture(undefined, true, "transform")]) {
      expect(failure(files)).toEqual(unavailable);
    }
    expect(fixture().read("/workspace/live.ts")).toEqual({
      format: "module",
      source: " ".repeat(25) + "\nexport function read(value   )    { return value; }\n",
    });
    expect(fixture().read("/opt/tool/link.ts")).toEqual({
      format: "module",
      source: " ".repeat(25) + "\nexport function read(value   )    { return value; }\n",
    });
    expect(() => fixture().read("/workspace/node_modules/pkg/test.ts")).toThrow(expect.objectContaining({
      code: "ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING",
    }));
    expect(failure(fixture(undefined, true, "strip", "bun"))).toEqual({ ...unavailable, detail: "TypeScript transpilation" });
  });

  it("respects explicit --no-experimental-strip-types override and strips shebang workspace scripts", async () => {
    const localSources = new Map([
      ["/workspace/cli.ts", "#!/usr/bin/env node\nexport const answer: number = 42;\n"],
      ["/workspace/enum.ts", "export enum Color { Red = 1 }\n"],
    ]);
    const files = {
      realpathSync: (path: string) => {
        if (!localSources.has(path)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
        return path;
      },
      readFileSync: (path: string) => {
        const value = localSources.get(path);
        if (value === undefined) throw Object.assign(new Error("missing"), { code: "ENOENT" });
        return value;
      },
      statSync: (path: string) => localSources.has(path) ? { isFile: () => true, isDirectory: () => false } : undefined,
    };
    const identity = { generation: 1n, profile: "node24-bun1-v1", runtime: "node", moduleSearchPaths: [], roots: [] } as const;
    const property = (value: object) => ({ value, writable: false, configurable: false });
    const build = {
      nodeVersion: "24.18.1",
      processBuild: { config: property({ variables: { node_use_amaro: true } }), features: property({ typescript: "strip" }) },
    };
    const enabled = createGuestModules(files, identity, undefined, undefined, [], build, true);
    const disabled = createGuestModules(files, identity, undefined, undefined, [], build, false);

    expect(() => disabled.read("/workspace/cli.ts")).toThrow(expect.objectContaining({ code: "FEATURE_NOT_AVAILABLE" }));
    expect(() => enabled.read("/workspace/enum.ts")).toThrow(expect.objectContaining({ code: "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX" }));

    const require = createRequire(import.meta.url), root = dirname(require.resolve("@swc/wasm-web"));
    const compiler = initializeCompiler(compilerNamespace, await WebAssembly.compile(await readFile(join(root, "wasm_bg.wasm"))));
    const loader = createLocalModuleLoader(compiler, await readFile(require.resolve("systemjs/dist/s.js"), "utf8"), enabled);
    const loaded = await loader.import("/workspace/cli.ts");
    expect(loaded["answer"]).toBe(42);
  });
});
