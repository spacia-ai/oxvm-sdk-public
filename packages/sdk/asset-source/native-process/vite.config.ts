import { productionJavaScript } from "../../../../scripts/production-javascript.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { defineConfig } from "vite";

const require = createRequire(import.meta.url);
const lowererWasmBytes = readFileSync(join(import.meta.dirname, "../../assets/compilers/js-lowerer.wasm"));
const fastCodecsWasmBytes = readFileSync(join(import.meta.dirname, "../../assets/codecs/fast-codecs.wasm"));
const parser: unknown = require("undici/lib/llhttp/llhttp-wasm.js");
assert(Buffer.isBuffer(parser));

const brotliDir = dirname(require.resolve("brotli-wasm"));
const brotliMeta: unknown = JSON.parse(readFileSync(join(brotliDir, "package.json"), "utf8"));
assert(typeof brotliMeta === "object" && brotliMeta !== null && "version" in brotliMeta && brotliMeta.version === "3.0.1");
const brotliWasmBytes = readFileSync(join(brotliDir, "pkg.web/brotli_wasm_bg.wasm"));

const sqliteDistDir = dirname(require.resolve("@sqlite.org/sqlite-wasm"));
const sqliteMeta: unknown = JSON.parse(readFileSync(join(sqliteDistDir, "../package.json"), "utf8"));
assert(typeof sqliteMeta === "object" && sqliteMeta !== null && "version" in sqliteMeta && sqliteMeta.version === "3.55.0-build1");
const sqliteWasmBytes = readFileSync(join(sqliteDistDir, "sqlite3.wasm"));

const zstdWasmPath = require.resolve("@tootallnate/zstd-wasm/zstd.wasm");
const zstdMeta: unknown = JSON.parse(readFileSync(join(dirname(zstdWasmPath), "../package.json"), "utf8"));
assert(typeof zstdMeta === "object" && zstdMeta !== null && "version" in zstdMeta && zstdMeta.version === "0.1.0");
const zstdWasmBytes = readFileSync(zstdWasmPath);

// Vite 8 bundles with Rolldown, which, unlike Vite 7's CommonJS plugin, leaves Node's free `global` in CommonJS
// dependencies (@babel/traverse's evaluator reads global[name]) as is; a worker has no `global`.
// The native execution frame enforces `connect-src 'none'`, so broker-compiled Wasm payloads stay in lazy JS chunks.
const defines = {
  global: "globalThis",
  NATIVE_COMPILER_WASM_BASE64: JSON.stringify(lowererWasmBytes.toString("base64")),
  NATIVE_HTTP_PARSER_BASE64: JSON.stringify(parser.toString("base64")),
  NATIVE_BROTLI_WASM_BASE64: JSON.stringify(brotliWasmBytes.toString("base64")),
  NATIVE_SQLITE_WASM_BASE64: JSON.stringify(sqliteWasmBytes.toString("base64")),
  NATIVE_ZSTD_WASM_BASE64: JSON.stringify(zstdWasmBytes.toString("base64")),
  NATIVE_FAST_CODECS_WASM_BASE64: JSON.stringify(fastCodecsWasmBytes.toString("base64")),
  ASSISTANCE_SYSTEM_SOURCE: JSON.stringify(readFileSync(require.resolve("systemjs/dist/s.min.js"), "utf8").replace(/^\/\/# sourceMappingURL=.*$/gmu, "")),
};
export default defineConfig({ plugins: [productionJavaScript()], root: import.meta.dirname, base: "./", define: defines,
  build: { outDir: "../../assets/native-process", emptyOutDir: true, target: "esnext" },
  worker: {
    format: "es",
    // Keep the process worker's largest dependencies in separately compiled modules.
    rolldownOptions: { output: { codeSplitting: { groups: [
      { name: "syntax", test: /[/]node_modules[/]@babel[/]/u, priority: 2 },
      { name: "dependencies", test: /[/]node_modules[/]/u, minSize: 64_000 },
    ] } } },
    plugins: () => [productionJavaScript(), { name: "native-runtime-build-inputs", config: () => ({ define: defines }) }],
  },
});
