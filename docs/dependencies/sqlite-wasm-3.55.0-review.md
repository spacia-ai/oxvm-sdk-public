# SQLite engine for fast-path `node:sqlite`

`@sqlite.org/sqlite-wasm` 3.55.0-build1 is an Apache-2.0 dependency with no transitive dependencies.
Its exact package and integrity digest are pinned in `pnpm-lock.yaml`. No license allowlist changes
are needed, and `pnpm licenses:check` passes with it.

| Upstream package | Pinned version | License | Artifact | SHA-256 |
| --- | --- | --- | --- | --- |
| `@sqlite.org/sqlite-wasm` | `3.55.0-build1` | `Apache-2.0` | `LICENSE.md` | `0e477752267338eb6349017ec47b3caaad78323df6a31f165b46a95d20b9811e` |
| `@sqlite.org/sqlite-wasm` | `3.55.0-build1` | `Apache-2.0` | `dist/sqlite3.wasm` | `179b9ead9276152427a51ff88a9e670fb35a13ff432713f9fdf0a4788ecdb3b5` |

## Why it is needed

Node.js 24 ships the built-in `node:sqlite` module (`DatabaseSync`, `StatementSync`, `Session`,
`backup`, `constants`). Its API is synchronous (`new DatabaseSync(...)`, `db.exec(...)`,
`stmt.run/get/all/iterate(...)`) and supports both in-memory (`:memory:`) and file-backed SQLite
databases. Previously, constructing `DatabaseSync` or calling `backup` threw `FEATURE_NOT_AVAILABLE`
on the fast path, forcing any program using `node:sqlite` into emulated Linux on subsequent launches.

## What is used

Only the compiled WebAssembly binary `dist/sqlite3.wasm` is bundled inside the native execution
frame's lazy `codec-modules` chunk (respecting the frame's strict `connect-src 'none'` CSP). The
Emscripten JavaScript loader, OPFS proxy, and worker wrappers shipped in the npm package are not
bundled or executed. Instead, the native broker compiles `sqlite3.wasm` in parallel with its other
modules, and process workers instantiate it synchronously and lazily on first database open through
first-party TypeScript POSIX/WASI bindings (`sqlite-vfs.ts`) connected to the VM's Rust Linux VFS
(`LinuxSyncFiles`) and a first-party Node 24 `node:sqlite` implementation (`sqlite-wasm.ts`,
`node-sqlite-statement.ts`, `node-sqlite.ts`).

## What it does not change

- SQLite files live exclusively in the VM's real Linux VFS (the same files visible to guest Linux
  tools and `node:fs`); no browser OPFS or IndexedDB state is opened directly from `node:sqlite`.
- Native dynamic SQLite extensions (`loadExtension`) remain explicitly refused with
  `FEATURE_NOT_AVAILABLE`.
- Processes that never import or open `node:sqlite` do not instantiate `sqlite3.wasm`.
- The regenerated CycloneDX SBOM records both the npm package and the emitted `.wasm` asset hash.

## Verification

Unit tests in `packages/sdk/src/runtime/workers/assistance/node-sqlite.test.ts` verify `:memory:`
and file-backed VFS persistence, transactions, rollback, prepared statements, parameter binding,
BigInt/BLOB/null-prototype rows, `columns()`, `iterate()`, custom SQL `function()` and `aggregate()`,
`setAuthorizer()`, `createTagStore()`, `Session` changesets/patchsets and `applyChangeset()`,
`backup()`, read-only enforcement, and Node 24 error shapes (`ERR_SQLITE_ERROR`,
`ERR_ILLEGAL_CONSTRUCTOR`, `ERR_INVALID_STATE`, `FEATURE_NOT_AVAILABLE` for `loadExtension`).
