# Workspace persistence

Userspace persists framework caches as ordinary workspace files. This includes
`.next` and Vite's dependency cache. Each framework decides whether its cache
can be reused. Persistence does not make a cache valid across incompatible
framework or dependency versions.

After a full publication, Rust captures cumulative changes against the
acknowledged snapshot baseline. Storage retains the snapshot's existing content
references and publishes the delta. Rust tracks dirty workspace nodes directly
so ordinary small writes avoid walking unchanged subtrees, falling back to a
full walk if the dirty set overflows its bound or after a fresh restore. It
does not export unchanged file bodies or use editor watch events as a durable
journal.

Module durable paths (`state.durable` under `/workspace/...`) are mounted as
decoupled per-module OPFS volumes inside the storage worker (`storage.worker`).
Their subtrees stay visible through `/workspace` and the workspace API, but are
excluded from the whole-workspace snapshot (`OXRF`) so `fsync`/`fdatasync` on a
module volume persists only its dirty page writes and reloads lazily on demand
without streaming the whole volume at boot. The module frame never touches OPFS
or IndexedDB directly.
Each volume's index and the per-workspace volume registry are replaced
crash-safely: a commit writes a new copy beside the last committed one and
deletes replaced file data only after that copy is durable, so a failed or
interrupted commit leaves the previously committed files readable. A browser
without OPFS (the IndexedDB fallback) has no durable volume storage: launching
a module that declares a `/workspace/...` durable path fails with
`FEATURE_NOT_AVAILABLE` instead of keeping the volume only in memory.

The delta includes removals, renames, hardlinks, metadata and mapped-file writes.
It compacts through a full capture when it exceeds 16 MiB or 4,096 changed paths.
A replaced runtime or persistence owner starts with a full capture. Existing
snapshot and delta formats remain readable.

One publication runs at a time. Later writes share one pending publication and
retain the first mutation's deadline. Explicit flushes wait for durable
acknowledgement. A failed commit leaves changes dirty. Writes after a captured
revision need a later commit. Publication and restore retain content integrity,
producer-retirement and crash-recovery checks.

Workspace persistence saves files. Native snapshots and suspend still reject a
live JavaScript process. They do not save its heap or connections.
