# Brotli compression for fast-path `node:zlib`

`brotli-wasm` 3.0.1 is an Apache-2.0 dependency with no transitive dependencies. Its exact package
and integrity digest are pinned in `pnpm-lock.yaml`. No license allowlist changes are needed, and
`pnpm licenses:check` passes with it.

| Upstream package | Pinned version | License | Artifact | SHA-256 |
| --- | --- | --- | --- | --- |
| `brotli-wasm` | `3.0.1` | `Apache-2.0` | `LICENSE` | `c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4` |
| `brotli-wasm` | `3.0.1` | `Apache-2.0` | `pkg.web/brotli_wasm_bg.wasm` | `9ef0a025046bf7d87b7cdb8eac3f73a5c8fea2f1adb848cc9768345573fcd8a9` |

## Why it is needed

A fast-path process runs a program's JavaScript in a browser worker. Node's `node:zlib` exposes
synchronous (`brotliCompressSync`, `brotliDecompressSync`), asynchronous (`brotliCompress`,
`brotliDecompress`), and streaming (`createBrotliCompress`, `createBrotliDecompress`) Brotli APIs.
Previously, synchronous and callback Brotli calls failed on the fast path (forcing subsequent runs
into emulated Linux), and streaming Brotli spawned an emulated `/usr/bin/node` helper child.

## What is used

Only the compiled WebAssembly binary `pkg.web/brotli_wasm_bg.wasm` is bundled inside the native
execution frame's lazy `codec-modules` chunk (respecting the frame's strict `connect-src 'none'`
CSP). The native broker compiles it in parallel with its existing compiler modules and hands the
compiled `WebAssembly.Module` to process workers, which instantiate it synchronously and lazily on
the first Brotli call through first-party TypeScript bindings in
`packages/sdk/src/runtime/workers/assistance/brotli-codec.ts`.

## What it does not change

- Existing `pako`-backed DEFLATE/gzip/raw operations stay untouched.
- Guest-helper streaming Brotli (`node-brotli.ts`) remains available as the fallback for options that
  require mid-stream `BROTLI_OPERATION_FLUSH` or encoder flags outside `brotli-wasm`'s streaming API.
- Nothing outside fast-path processes imports or loads `brotli-wasm`.
- The regenerated CycloneDX SBOM records both the npm package and the emitted `.wasm` asset hash.

## Verification

Unit tests in `packages/sdk/src/runtime/workers/assistance/brotli-codec.test.ts` cross-check
synchronous, callback, and streaming compression and decompression byte-for-byte against host
Node.js `node:zlib`, including quality parameters, `maxOutputLength`, truncated/corrupt input
errors, and `AsyncLocalStorage` propagation.
