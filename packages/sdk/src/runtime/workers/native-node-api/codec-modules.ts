import { decodeRuntimeBase64 } from "../../base64.js";

declare const NATIVE_BROTLI_WASM_BASE64: string;
declare const NATIVE_SQLITE_WASM_BASE64: string;
declare const NATIVE_ZSTD_WASM_BASE64: string;
declare const NATIVE_FAST_CODECS_WASM_BASE64: string;

const compile = (source: string) => WebAssembly.compile(decodeRuntimeBase64(source));
export const codecModules: Promise<readonly [WebAssembly.Module, WebAssembly.Module, WebAssembly.Module, WebAssembly.Module]> = Promise.all([
  compile(NATIVE_BROTLI_WASM_BASE64),
  compile(NATIVE_SQLITE_WASM_BASE64),
  compile(NATIVE_ZSTD_WASM_BASE64),
  compile(NATIVE_FAST_CODECS_WASM_BASE64),
]);
