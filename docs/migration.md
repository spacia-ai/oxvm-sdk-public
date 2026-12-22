# SDK migration

## OxVM package rename

The OxVM rename is prepared for the next approved public release. The new
packages are `@oxvm/sdk` and `@oxvm/cli`. Their command is `oxvm`.
Do not use these commands before that release is available.

```sh
npm uninstall @oxidevm/sdk @oxidevm/cli
npm install --save-exact @oxvm/sdk@latest @oxvm/cli@latest
```

Confirm that both installed versions match. Update imports from `@oxidevm/sdk`
to `@oxvm/sdk`, including its subpaths. Replace the `oxidevm` command in project
scripts with `oxvm`. A new CLI refuses an old SDK or a mixed package pair when
updating a project lock. npm aliases do not migrate a package's identity or binary.

Existing `oxidevm.config.ts`, `oxidevm.lock.json`, and module project files remain
supported. Keep one coherent layout. Conflicting new and legacy files fail
before staging. An explicit `--config` selects a configuration when needed.
Lock files must still have one owner. Use `oxvm assets install --update-lock`
after selecting the matching package pair. Keep required image and trust options.
A failed staging operation leaves the previous lock intact.

Fresh projects use `oxvm.config.ts`, `oxvm.lock.json`, `oxvm.image.ts`,
`oxvm.snapshot.ts`, and `oxvm.modules.*`. Renaming existing files is optional.
If you rename module files, update the declaration, lock, generated import,
development server paths, and staging directory together. Keep explicit
`publicDir` and `assetBaseUrl` values when retaining existing asset directories.
An implicit asset base in a loaded legacy configuration remains `/oxidevm/`.
Fresh configurations default to `/oxvm/`.

Self-hosted projects that retain the old asset base must set
`runtime: { hosting: "self-hosted", baseUrl: "/oxidevm/runtime/" }`.
Otherwise move the asset base and serving configuration together. The new
self-hosted default is `/oxvm/runtime/`. Both paths remain valid when explicit.
Image and module qualification serve engine, compliance and module-frame assets
under both runtime paths.

CLI signing and trust settings accept `OXVM_SIGNING_KEY_FILE`,
`OXVM_IMAGE_TRUST_FILE`, and `OXVM_SNAPSHOT_TRUST_FILE`. Their `OXIDEVM_*`
aliases remain valid. Different values under both names fail without echoing
the values. An explicit CLI flag takes precedence.

Engine staging accepts `OXVM_ENGINE_DIR` and legacy `OXIDEVM_ENGINE_DIR`.
Different values fail unless an explicit `engineDir` or `--engine-dir` selects
the directory. The Python image recipe accepts `OXVM_PANDAS_BASE_ROOTFS`,
`OXVM_PANDAS_BASE_BUNDLE`, `OXVM_PANDAS_BASE_TRUST`, and
`OXVM_IMAGE_SIGNING_KEY`, with the same legacy-alias conflict rule.
Private diagnostic and website build settings keep their existing names.

The new hosted default is `https://run.oxvm.dev`. Official runtime selections use
`https://tabvm.dev` for per-session previews. An explicit preview origin at
`oxvm.dev` or any of its subdomains fails with `INVALID_ARGUMENT` before the VM
starts, including alternate ports and trailing-dot hostnames. These hosts are
reserved for the trusted application and its services. The provider cutover must
remove legacy `*.oxvm.dev` guest preview routing before trusted OxVM services launch.
Unchanged clients that hard-code the old preview domain need an upgrade; they
cannot retain that preview service alongside the new trusted site. Change an explicitly configured old preview origin to `https://tabvm.dev`, or omit `preview` to use the official default. Keep per-session isolation. The retained official runtime host also selects the new preview domain when `preview` is omitted.

The new hosted default is `https://run.oxvm.dev`. Both exact official frame
origins retain `https://tabvm.dev` as their isolated preview service. Browser
data belongs to its origin and does not transfer through a redirect. Keep the
old application and runtime available to export workspaces and `.oxvm` backups.
Use the supported backup import path at the new origin. Account sessions also
require a fresh sign-in after the account domain changes.

Published old packages, frames, images, modules, hashes, and source URLs remain
valid. Backup formats, storage keys and raw engine Wasm names retain their existing technical identities. The plugin and marketplace IDs
remain `oxidevm` so existing installations can update. New skill IDs use `oxvm`.

Earlier release numbers in the historical sections below describe the
`@oxidevm` packages. They do not imply that the same versions exist under `@oxvm`.

## Early VM preloading (`preloadVM`)

`@oxvm/sdk` now exports `preloadVM(options: PreloadVMOptions): Promise<void>` so
applications can start fetching, verifying, and streaming-compiling the pinned
engine module (and an optional signed `image` manifest, or mounting the hosted
runtime frame) as soon as the page loads, before `createVM` runs. A matching
`createVM` call adopts the in-flight or completed preload transparently without
duplicating downloads or compilation.

## Userspace multi-CPU execution (`cpus`)

`createVM({ mode: "userspace", cpus })` accepts an optional integer `1..=8` for
parallel Userspace guest CPUs on both x86-64 and Android ARM64 when the page is
cross-origin isolated and shared WebAssembly memory is available (ADR 0032).
When `cpus` is omitted, the SDK defaults to `clamp(floor(hardwareConcurrency) - 1, 1, 4)`
on desktop (`1..=2` on mobile) with shared memory, or `1` without shared memory.
Explicit `cpus > 1` without cross-origin isolation and shared WebAssembly memory
fails loudly with `FEATURE_NOT_AVAILABLE` rather than falling back to 1 CPU.
Pass `cpus: 1` explicitly if you want single-CPU execution on cross-origin isolated pages.

## Rust bridge: registry crate and import namespace

Use the canonical crate for new programs:

```toml
[dependencies]
oxvm-bridge = "0.1.0"
```

Update Rust paths to `oxvm_bridge::`. The new crate imports `oxvm_bridge_v1`.
It requires the matching OxVM SDK. The SDK admits both this namespace and the
retained `oxidevm_bridge_v1` namespace through the same functions, permissions,
memory and handles. Unknown functions, namespace lookalikes and other ABI majors
are refused. Record layouts and signatures do not change, so ABI major 1 remains
unchanged. Existing binaries need no rebuild.

The old `oxidevm-bridge` crate remains available for existing releases. Publish
and verify the new SDK and crate before releasing rebuilt Rust modules.

## Native Node-API buffer inspection

Operation set 2 reports `Float16Array` creation and inspection requests with
`FEATURE_NOT_AVAILABLE`. Its current guest bridge supports typed-array kinds
0 through 10. Creation and inspection share one kind table and admission check.
DataView inspection reads its actual backing store, byte offset and byte length
through captured intrinsic getters. Instance and subclass properties cannot
replace that window. Shared-backed DataViews return `FEATURE_NOT_AVAILABLE`.

## Execution bootstrap deadline: typed reasons

A missed execution bootstrap deadline keeps its code, `CORE_LOAD_FAILED`, and gains a
stable `detail.reason`. `execution-document-silent` means the execution frame loaded
and never answered, which is also how a browser reports a document refused by its
`frame-ancestors` policy. `execution-document-not-loaded` means the frame never
loaded. Both carry `detail.origin` and, where the browser exposes
`location.ancestorOrigins`, `detail.ancestors`. The message changed from "Execution
bootstrap exceeded ten seconds" and now names the execution origin; match on
`detail.reason`, not on the text. The deadline, the protocol and every other failure
are unchanged. See [JavaScript acceleration](acceleration.md).

## Explicit image projects

`ProjectConfig` accepts an optional `image` location, manifest SHA-256, and author
trust key. Its mode must match the project. The project lock records this exact
image and rejects later changes without an explicit project update.

Application initialization accepts `--image <bundle> --image-trust <file>`.
Both options are required together. Asset installation accepts
`--image <bundle> --trust <file>` and preserves existing project locks.

A newly installed custom image now becomes the project's image lock. Earlier
development builds could stage a custom image while locking the managed
default instead. Recreate that development lock from the explicitly selected
image before updating its assets. The installer never replaces a conflicting
existing lock silently.

Release catalog schema 3 describes a release with no managed images and no
managed kernel integration. Schema 2 remains supported for existing private
releases. A release with no configured default returns `FEATURE_NOT_AVAILABLE`
when a caller requests one. Supply an image explicitly in these releases.

## Version and runtime identity

SDK packages, CLI packages, embedded SDK version, and catalog version belong to
the same release. Update them together. The CLI archive must depend exactly on
the matching SDK version.

A hosted runtime frame also uses the SDK version in its URL and handshake.
Building a package does not deploy that hosted frame. Private qualification
serves matching assets through a browser fixture without deployment.

Project locks bind the SDK version, engine release, image, and staging paths.
Updating a dependency alone does not migrate a project lock: follow
[Upgrade the SDK](#upgrade-the-sdk), which stages and verifies the replacement
release and image before it rewrites the lock.

Restore point formats and runtime support remain experimental. A package
version change does not establish snapshot compatibility or runtime GA.

## Upgrade the SDK

`oxidevm.lock.json` binds one release: the SDK and CLI version, the engine
release, the image and the staging paths. After an upgrade,
`oxidevm assets install` (the starter's `npm run assets`) refuses the old lock
and says what differs and how to update it:

```text
INVALID_ARGUMENT: project lock oxidevm.lock.json does not match the installed SDK release and project configuration (differing fields: sdkVersion, cliVersion, engine, engineRelease): locked SDK 0.0.9, engine sha256:<old engine>, image sha256:<image>; installed SDK 0.0.10, engine sha256:<new engine>, image sha256:<image>; run `npx oxidevm assets install --update-lock` to stage this release's assets and rewrite the lock (pass --image and --trust again for an image the project configuration does not name)
```

1. Update `@oxidevm/sdk` and `@oxidevm/cli` together, to the same version:
   `npm install @oxidevm/sdk@<version>` and
   `npm install --save-dev @oxidevm/cli@<version>` (`pnpm add` or `bun add`
   likewise).
2. Run `npx oxidevm assets install --update-lock` with the options you stage
   with, such as `--config`, `--engine-dir` or `--reference`. The old lock never
   vouches for an image: for an image that the project configuration does not
   name, pass `--image <bundle> --trust <author.public.json>` again.
   - The command refuses to run unless the project's `@oxidevm/sdk` and the CLI
     are the same version, before it stages anything.
   - It stages and verifies this release's assets as `assets install` always
     does. Only then does it write `oxidevm.lock.json`, in one step: a
     temporary file renamed over the old lock. A failed or interrupted run
     keeps the old lock; fix the cause and run it again.
   - It prints the change on stderr:

     ```text
     Updated oxidevm.lock.json for this SDK release:
       SDK     0.0.9 → 0.0.10
       engine  sha256:<old engine> → sha256:<new engine>
       image   sha256:<image> (unchanged)
     ```

     A lock that already matches is not rewritten.
3. Review `oxidevm.lock.json` and commit it with the package update.
4. Start the application and run `npx oxidevm doctor` in the project
   directory. Its `lock` check passes once the lock matches the installed SDK,
   and fails with the explanation above until then.

What changed for code and scripts:

- `InstallAssetsOptions.updateLock` is the option behind `--update-lock`, and
  `InstallAssetsResult.lock` (`ProjectLockChange`: `updated`, `from` and `to`,
  each a `ProjectLockIdentity` of `sdkVersion`, `engineRelease` and
  `manifestSHA256`) reports what installation did to the lock. `from` is present
  only when an existing lock was replaced. Without `updateLock`, a missing lock
  is still written before staging (`updated: true` without `from`) and an
  existing one is never replaced. `assets install` prints on stderr whatever it
  writes to the lock.
- The refusal of an outdated lock stays `INVALID_ARGUMENT` and gains
  `detail: { reason: "project-lock-stale", fields, locked, installed }`. A lock
  whose structure, `image.trust` or `staging` fields, SDK version, engine
  release or image digest cannot be read is refused with `PROTOCOL_ERROR`;
  earlier releases reported some of these as `INVALID_ARGUMENT`.
- With `updateLock`, an image that the configuration does not name needs
  `trust` (`INVALID_ARGUMENT`, reason `project-lock-image-trust`), and a lock
  that changes while assets are staged is left alone (`PERMISSION_DENIED`,
  reason `project-lock-changed`).
- The CLI JSON report is schema 3: every `--json` report has
  `schemaVersion: 3`, the `assets install` result has `lock`, and
  `decodeCliReport` refuses schema 2 reports with
  `unsupported CLI report schema`. Update scripts that compare
  `schemaVersion` with 2.
- `oxidevm doctor` has a new closed check, `lock` (`DoctorCheck`), which reads
  the project configuration named by `--config` or, without it,
  `oxidevm.config.ts` in the current directory. Without either it is
  `not-configured`. `DoctorOptions.project` selects the configuration for
  `doctorProject`. A doctor report without the `lock` check is refused by
  `decodeDoctorReport`.

## Workspaces in several tabs and sites

`createVM` accepts `workspaceInUse: "fail" | "temporary"` (requires `workspaceId`).
`"fail"`, the default, keeps the existing behavior: a workspace another VM holds,
in this tab or another, rejects with `STORAGE_ERROR` and
`detail.reason: "workspace-in-use"`. `"temporary"` opens the VM on a new temporary
workspace instead, which starts empty, saves nothing and is removed with the VM.

`WorkspacePersistence`'s ephemeral form carries a `reason`:
`{ kind: "ephemeral", reason: "no-workspace-id" | "workspace-in-use" }`. Code that
built or compared `{ kind: "ephemeral" }` adds the reason. The in-use error's
message now names the workspace and the ways forward; match on
`detail.reason`, never on the message.

The hosted runtime frame keeps each embedding origin's storage apart: its own
OPFS directory, IndexedDB databases, workspace locks and handoff channels, and
`eraseLocalData` erases only that origin's data. Browsers partition the frame by
top-level site, so before this release pages of one site (for example
`app.example.com` and `docs.example.com`, or two `localhost` ports) shared one
store. A page on this release no longer sees workspaces that a page saved
through an earlier release's frame; that data stays in the browser, and older
frames keep using it. Self-hosted pages keep their storage layout.

A tab that closes without disposing its VM leaves an ephemeral workspace behind;
the next VM of the same origin removes it in the background.

## Relay identity in the hosted frame

Relays see the runtime frame's origin, `https://run.oxidevm.dev`, for every page
that embeds the frame. Before this release the personal relay therefore asked the
user to approve `https://run.oxidevm.dev` with whatever workspace ID the page chose,
whichever site asked, and a server relay's session route could not tell its own
page from any other page that embeds the frame.

A VM in the hosted frame now presents the workspace `<page origin> <workspaceId>`
to relays. The personal relay's approval and session list name the page,
`vm.network.state`'s `awaiting-approval` reports that workspace ID (its `origin`
stays the frame's), and a server relay's session route receives it as
`workspaceId`. The page's origin and `workspaceId` together must fit 256
characters, or `connect` rejects with `INVALID_ARGUMENT`.

The frame also sends a server relay's session request and revocation without
cookies. A session route that authorized frame-hosted pages by cookie, which
needed `SameSite=None` cookies, credentialed CORS for the frame's origin and a
browser that sends third-party cookies, authenticates them with `headers`
instead. Self-hosted pages keep their relay identity and cookies.

## Hosted starter development

New starters select the hosted runtime frame in development and production.
Normal `init` writes signed image references without installing engine files or
image archives. Explicit `--engine-dir` and private operator profiles retain
local runtime staging. A local custom image alone does not select a local engine.

Existing applications can select frame hosting in `src/runtime.ts`. The pinned
hosted runtime must exist. Missing hosted assets fail without a local fallback.
This changes the storage origin. Existing local runtime workspaces remain at
their original origin and do not migrate automatically.

## Doctor for frame-hosted applications

`oxidevm doctor` checks applications on the hosted runtime frame. Earlier
releases reported every browser check of such an application as failed
("deployed browser probe did not load or finish") because it serves no
`/oxidevm/` assets.

- `DoctorReport` has a new required member, `hosting` (type `DoctorHosting`):
  `{ kind: "self-hosted", assets }` with the asset base the doctor probed, or
  `{ kind: "frame", frame }` with this SDK release's runtime frame URL.
  `decodeDoctorReport`, and the CLI's `decodeCliReport` for `doctor`, refuse a
  report without it. Scripts that compare a report's keys add `hosting`.
- A check has a new status, `not-applicable`, only for `worker-load` and
  `storage` and only in a frame-hosted report: they run inside the runtime
  frame. Every other check is still `passed` or `failed`, and a self-hosted
  report keeps all eight browser checks.
- `DoctorOptions` has `hosting` (`"frame"` or `"self-hosted"`) and
  `frameOrigin`, and the CLI has `--hosting` and `--frame-origin`. Without a
  hosting the doctor checks a self-hosted runtime when the application serves
  the SDK's doctor probe at its asset base, and the hosted frame otherwise. A
  self-hosted application is checked as before; pass `--hosting self-hosted`
  to check one that serves no assets yet.
- The CLI's `DoctorCheck` and `DoctorReport` types are now the SDK's, and the
  CLI exports `DoctorHosting` too.

## Image pack order and the starter image 0.0.2

The image builder fills an image's 4 MiB delivery packs in a new order: the
paths a recipe lists in its new `packFirst` option, in that order, then every
other file by guest path, then the evidence. Before, it filled them in
content-hash order. A cold start downloads every pack that holds a file it
reads, so files read together now share packs. A `packFirst` path may cross
symlinks but must end at a file; a path the image does not have fails the
build with `INVALID_ARGUMENT`. Packs are part of the signed manifest, so
rebuilding an unchanged image with this SDK gives it a new manifest digest:
update the references that pin it.

The Python + pandas starter image is now 0.0.2. It has the files of 0.0.1,
with the files a first `python3` run reads packed first, and is signed with a
new author key, `ed25519-d753cdd5739b36c670441766e2c08ea8`. The SDK does not
boot a workspace saved on an image signed by another key: `createVM` rejects
with `PROTOCOL_ERROR` and `detail.reason: "image-trust-changed"`. An app that
moves from the 0.0.1 image to 0.0.2 keeps its users' files by starting such a
workspace again with `restorePoint: "update-image"`, as the generated starter
now does, or starts them on a new `workspaceId`.

## Module commands

This release lets an application turn a command module's commands on for one
Userspace VM, so that every program in the VM runs the module like any other
program (engine ADR 0027). It needs an engine release with Userspace API 145:
with another engine the VM does not start (`CORE_LOAD_FAILED`, "Userspace Wasm
API is unsupported").

- **The `commands` manifest field.** A command module may declare `commands`,
  1 to 16 names that programs in a VM run as `/usr/local/bin/<name>`.
  `module.json` keeps `schemaVersion: 1`. SDK 0.0.8 and earlier do not know the
  field: `oxidevm wasm add` of such a release fails with
  `INVALID_ARGUMENT: module.json: unexpected protocol field commands` (reason
  `wasm-manifest-invalid`, exit status 2), and `oxidevm wasm build` of a
  `module.ts` that declares it reports a `manifest-invalid` finding,
  `module declaration: unexpected protocol field commands`, and exits 3. Update
  the SDK and the CLI together before you install or build such a module. A
  release that adds a command asks for consent again, even from a trusted owner,
  and the comparison shows `+ command:<name>`.
- **`enableModuleCommands`.** New in `@oxidevm/sdk/wasm`, with the types
  `ModuleCommands`, `ModuleCommandsStatus`, `SkippedModuleCommand`,
  `EnableCommandsOptions`, `EnableCommandsArgs` and `ErasedEnableCommandsOptions`.
  Its failures add four reasons: `wasm-module-commands` and
  `wasm-module-command-conflict` (`INVALID_ARGUMENT`),
  `wasm-module-command-unavailable` (`FEATURE_NOT_AVAILABLE`) and
  `wasm-module-command-limit` (`QUOTA_EXCEEDED`). No `VMErrorCode` changes.
- **Commands are checked once each time they are turned on.**
  `enableModuleCommands` fetches and checks every pinned file when it turns the
  commands on, and every run uses those copies; turn the commands off and on to
  check again. `spawnModule` still checks every pinned file at every start, and
  status `121` does not occur for commands.
- **`CommandIO<N>` and `CommandHooks<N>`.** Both take the module's command
  names, `N`, which default to none, so code that names them without a type
  argument is unchanged. For a module that declares commands, `Hooks<M>` is
  `CommandHooks<names>`, and `main`'s `io` also has `invocation` and `terminals`;
  for a module without commands, reading them does not type-check. New types:
  `Invocation`, `Terminals` and `CommandName`.
- **`process.signals`.** A new capability for `requires.host` gives the adapter
  `host.process.signals` (`trap` and `raise`; types `ProcessSignals`,
  `SignalTrap` and `TrappableSignal`). It and `commands` need Userspace API 145
  (`CAPABILITY_MIN_API`, `COMMANDS_MIN_API` and `manifestMinApi`), which the
  consent card shows. A signal that a module does not trap keeps its default
  action, as before.
- **Unfetchable pinned files.** A pinned file that cannot be fetched now ends the
  runner with status `120` and reason `wasm-module-artifact`, and `spawnModule`
  rejects with `CORE_LOAD_FAILED` and `detail.file`. SDK 0.0.8 reported it as an
  adapter fault: status `123`, `GUEST_CRASH` `wasm-module-adapter`.
- **`spawnModule` needs a VM that `createVM` made.** It now starts the runner
  through the VM's private owner record and passes the launch description in the
  runner's start message, so argv and `/proc/<pid>/cmdline` show only the
  caller's arguments. Another object that only has a `spawnJS`, such as a wrapper
  or a test double, is refused with `INVALID_ARGUMENT`, and a System VM or a
  hosted frame's VM with `FEATURE_NOT_AVAILABLE`. A handle that is not one is
  refused with `INVALID_ARGUMENT` `wasm-manifest-invalid` instead of a
  `TypeError`.
- **JS process protocol 4.** Every JS process's start message now carries its
  signal words, and `serveProcess` refuses an older start message: rebuild the
  workers you start with `spawnJS` with this SDK.
- **Placement diagnostics.** `JSProcessPlacementEvent` gains `subject`: `"node"`
  and `"bun"` keep their `runtime`, and `"module-command"` has `runtime: null`
  and runs either in Linux, with the new reasons `module-command-unregistered` and
  `module-command-concurrency` or the existing context and capacity reasons, or
  with `placement: "browser-module"` and the `registration` that turned it on.
  Code that switches on `runtime` or `placement` handles the new values. Traces
  15 and 16 stay readable.
- **`oxidevm wasm doctor` and `oxidevm wasm add --json`.** The doctor has a new
  closed check, `commands`: a note that names the commands each module declares,
  names that more than one module declares, the `PATH` a terminal needs and the
  image programs a name can take the place of. `engine-api` counts commands too.
  The JSON result of `oxidevm wasm add` has `commands` (the names) for a module
  that declares them, other results keep their exact keys, and
  `oxidevm wasm init --json` reports `commands` for a command module.
- **The module template.** `oxidevm wasm init` gives a command module its own id
  as a command (`commands: ["<id>"]`, unless the id starts with `oxidevm`), moves
  its behaviour to `src/command.ts`, which returns `CommandHooks<"<id>">`, and
  adds `test/command.test.ts`, a README section "Run it from a shell" and
  `AGENTS.md` rules for runs that programs in the VM start. A service project is
  unchanged.

## Isolated module workers

This release moves every module worker out of the application's origin (engine
ADR 0028), together with the signal and network changes below. Worker protocol
178, JS process protocol 5, frame protocol 17, module broker protocol 1 and
module frame bootstrap 2 change together; `module.json` stays at schema 1.

- **Module frame.** Module code (`spawnModule`, module commands and services)
  runs in a per-VM sandboxed frame with an opaque origin, opened on first use.
  It can no longer reach the page's cookies, IndexedDB, OPFS, CacheStorage, Web
  Locks, BroadcastChannels or the browser's network. A self-hosted application
  serves the SDK's `assets/module-frame/` at `<runtime.baseUrl>module-frame/`
  with the headers in its `frame.json` (see
  [Deployment](deployment.md#webassembly-modules)); `oxidevm assets install`
  stages it there beside the engine. Under a page CSP, allow the module frame
  in `frame-src`.
- **No fallback.** A browser that cannot isolate module workers refuses modules
  with `FEATURE_NOT_AVAILABLE` `wasm-module-isolation-unavailable` and a
  `detail.capability`. WebKit and Safari refuse modules (`blob-workers`);
  Chromium and Firefox run them.
- **The frame checks its own policy.** A module frame served without the
  `Content-Security-Policy` of its `frame.json` would still be opaque and
  isolated, but module code would have the browser's network. The frame now
  checks that its policy is in force (a fetch of a `data:` URL from the frame,
  and `importScripts` of one from a runner, must be refused) and otherwise
  refuses modules with `capability: "frame-policy"`. A development server or
  middleware made for 0.0.9 that serves `module-frame/` like any other asset
  fails this way; serve it with the frame's headers.
- **Hosted runtime frame.** `spawnModule` and `enableModuleCommands` now work
  with a VM in the hosted runtime frame (frame protocol 17). The page reads the
  module's staged files from its own origin and sends the VM those it lacks;
  `wasm-module-command-unavailable` no longer names the hosted frame.
- **Verify once per VM.** Each pinned file is checked once per VM, by the VM's
  Userspace worker, before any of the module's code runs; later starts and
  command runs reuse the checked copy. A file that does not match makes
  `spawnModule` or `enableModuleCommands` reject with `GUEST_CRASH`
  `wasm-module-integrity` before any process exists, so status `121` no longer
  occurs. A VM holds at most 512 MiB of checked copies (`QUOTA_EXCEEDED`
  `wasm-module-copy-limit`); `wasm-module-command-limit` now counts only command
  sets and names. `host.artifacts.url(name)` is always a `blob:` URL of the
  checked copy. The `integrity` property of `oxidevm wasm test` accepts that
  rejection.
- **Exclusive services.** The VM's Userspace worker takes the workspace lease of
  an `exclusive: "workspace"` service before the process starts. A manifest whose
  `requires.browser` names `indexeddb` or `web-locks` is refused with
  `FEATURE_NOT_AVAILABLE` `wasm-module-prerequisite`, because the module frame has
  neither; drop the declaration when the adapter does not use them.
- **WebCrypto.** In Chromium, `crypto.subtle` is unavailable to module code (its
  workers are not secure contexts); `crypto.getRandomValues` remains.
- **Lost frames.** A module frame that leaves the document or stops answering
  ends the VM's module processes with status `125`; the next start opens a new
  frame.

## Module signals and network reach

This release needs an engine release with Userspace API 146 and release.json
schema 4, which adds a fifth module, `oxidevm_tls.wasm` (identity `tlsApi`
1). With an engine that reports Userspace API 145 the VM does not start
(`CORE_LOAD_FAILED`, "Userspace Wasm API is unsupported"), and `pnpm
engine:pin` refuses a schema 3 release.

- **Every module process carries a network reach (engine ADR 0029).** Rust
  refuses a connection or an addressed datagram beyond it with `EACCES`. A
  module whose `module.json` names `sockets.connect` without a reach token, as
  every module built by an earlier CLI does, has VM-only reach: it still reaches
  programs in its own VM, but no longer the internet. A module without
  `sockets.connect` has no client network at all; the listeners its runner
  exposes still serve VM clients.
- **JS trace 18.** `JSProcessTrace` gains `refusals`, one
  `JSProcessRefusalEvent` (reason `module-network-reach`, the declared reach,
  the attempted scope and the destination) per refused request, empty for
  traces 15 to 17. The request's own service row still carries the errno.
- **JS process protocol 5 signal buffer.** A non-native start message's
  `signals` is now a 1,568-byte buffer: 64 pending bits, Pyodide's interrupt
  word at byte 8 and a ring of 64 real-time arrivals with their details. The
  eight-byte signal words of protocol 4 are refused; rebuild the workers you
  start with `spawnJS` with this SDK. A module's `interruptBuffer` is the view
  of the interrupt word, as before.
- **`host.process.signals` masks.** `block`, `unblock` and `pending` are new
  (types `BlockableSignal` and `SignalName`), and the process keeps the mask it
  inherited. `raise` is now `kill(getpid(), signal)`: a blocked signal stays
  pending instead of reaching its trap at once.
- **Real-time signals.** `trap` also takes `SIGRTMIN` to `SIGRTMAX`, by name
  or number (35 to 64), and is generic in the signals it names: a real-time
  signal yields a `RealtimeArrival` (`signal`, `value`, `code`, `pid`, `uid`), a
  standard one its name as before. New types: `TrapSignal`, `TrapArrival`,
  `TrappedSignal`, `RealtimeArrival` and `RealtimeSignalNumber`. `SignalTrap`
  takes the trapped signals as a type argument, which defaults to
  `TrappableSignal`, so existing code is unchanged.
- **Network reach tokens.** `requires.host` takes `net.vm` or `net.internet`
  (at most one; both need Userspace API 146), and an internet module may add
  `network: { hosts?, purpose? }`, which follows `requires` in `module.json`
  (still `schemaVersion: 1`). SDK 0.0.9 and earlier refuse the new tokens and
  the field: update the SDK and the CLI together before you install or build
  such a module. `oxidevm wasm build` now refuses `sockets.connect` without a
  reach token; add `net.vm` to keep what an earlier build reached. New types:
  `NetHost`, `NetConnectOptions`, `NetConnection`, `NetworkDecl` and
  `ModuleReach`.
- **Module network client.** A module with a reach gets a working `host.net`
  (`resolve`, `connect`, `resolveSync`, `connectSync`, `tls`) and `fetch` and
  `WebSocket` globals on its own VM sockets; a module without one gets
  "network not declared" stand-ins, and `XMLHttpRequest`, `EventSource`,
  `WebTransport` and `RTCPeerConnection` no longer exist in module workers.
  Failures are `NetError` (or `TypeError("fetch failed")` with a `NetError`
  cause); new exports `NetError`, `TlsError`, `NetSyncConnection`,
  `NetTlsSession`, `kit.net`, `kit.tls`, `kit.emscripten.network` and
  `MODULE_EXIT.unavailable` (69). `oxidevm wasm test` reports three more
  properties: `network-direct`, `network-declared` and `network-offline`. The
  engine's TLS module is no longer fetched when a Userspace VM boots.
- **`@oxidevm/sdk/wasm/testing`.** A new export, `testHost(definition, inputs)`,
  runs a module definition through the real runner against an in-memory Linux
  process and VM network for unit tests.
- **`oxidevm wasm init --network none|vm|internet`.** Generated modules declare
  their reach, carry a README "Network" section and AGENTS.md networking rules,
  test their command through `testHost`, and (with a reach) get `src/net.ts`
  and `test/net.test.ts`. The `--json` result of `wasm init` has a new
  `network` field.
- **Install review and doctor.** The consent card has a `network` row (and
  `ConsentCard.network`), a release that widens its reach asks for consent
  again (`+ host:net.internet`), `oxidevm wasm doctor` has a new closed check,
  `network`, and `oxidevm wasm add --json` reports `network` for a module with
  a reach. `oxidevm wasm build` has a new warning, `adapter-network`.
- **Generic acceleration admission is on.** With the engine release this SDK
  pins, Userspace decides by itself whether a `node` or `bun` launch under
  `/workspace` runs on the fast path, for any project: add-ons are admitted by
  static checks and a one-time sealed trial load instead of a fixed list, a
  runtime binary outside the qualified builds is probed once, and an image
  needs no acceleration profile. `commandInterceptors: "auto"` stays the
  default and `OXIDEVM_ACCELERATION=off` still keeps a command and its children
  in Linux. New in the placement trace: the `basis` values `verified` and
  `trial`, the Linux reasons 43 to 54 (`addon-not-node-api`, `addon-glibc`,
  `addon-unresolved-symbol`, `addon-library-unavailable`, `addon-trial-failed`,
  `addon-trial-timeout`, `addon-trial-deferred`, `host-protocol-unsupported`,
  `runtime-probe-pending`, `runtime-family-unsupported`, `runtime-probe-failed`,
  `addon-names-unserved`) with the deciding add-on in `addon`, and the late
  failure kinds `shared-buffer-budget`, `unadmitted-module` and
  `read-only-dependencies`. A launch that a trial vouches for may share at most
  8 MiB with native code.
- **`JSProcessTrace.droppedDecisions` (trace 20).** Placements, late failures
  and refusals have a bounded queue of their own, so service events no longer
  push them out. `droppedDecisions` counts the ones that queue overwrote and is
  `null` for an older engine; `dropped` now counts overwritten service events
  only. Check `droppedDecisions` before treating `placements` as complete.
- **Launches that now stay in Linux.** A TypeScript entry (`node main.ts`,
  `bun main.ts`; `.ts`, `.mts`, `.cts`, `.tsx`) is placed in Linux with
  `unsupported-invocation`, because the fast path neither strips types nor
  transpiles. A TypeScript module a program imports is the late failure
  `unavailable-builtin` (`TypeScript type stripping` under Node,
  `TypeScript transpilation` under Bun). An install-phase package script
  (`npm_lifecycle_event` of `preinstall`, `install`, `postinstall`,
  `prepublish`, `preprepare`, `prepare` or `postprepare`) and everything it
  starts is placed in Linux with `unsupported-environment`. A Linux program
  that a fast-path process starts sees the normal writable project, including
  `node_modules`; only the fast-path process itself holds them read-only.
- **`node:fs` file times on the fast path.** `utimes`, `futimes` and `lutimes`
  (callback, `Sync` and `fs.promises` forms, and `FileHandle.utimes`) are
  served in Userspace with Node 24's argument rules and nanosecond precision.
  In System mode they remain the late failure `unavailable-builtin`.
- **A million live native callbacks (bridge 18).** A callback identity now
  carries a 20-bit slot, so the helper can hold 1,048,576 functions and
  finalizers at once; every wrapped native object holds one until it is
  collected, and one Astro build wraps more than the 4,096 of earlier bridges.
  The SDK also admits 4,096 live asynchronous work items, thread-safe functions
  and unsettled native promises (128 before). The image builder writes
  `bridge\t18`, so the helper it is given must be the bridge 18 helper of the
  engine release this SDK pins. Images with a `bridge\t17` row or older keep
  their limits and run as before.
- **Asynchronous completions wait for a turn (bridge 17).** The image builder now
  writes `bridge\t17` into an acceleration profile, so the helper it is given
  must be the bridge 17 helper of the engine release this SDK pins. A profile
  that says 17 over an older helper fails its first native launch, which then
  runs in full Linux. Images already built keep their `bridge\t16` row, or no
  row, and run as before.
- **Native Node signal listeners (bridge 16).** Images built by this SDK write
  `bridge\t16` into their acceleration profile, and Rust passes it to the SDK in
  the launch record (OXCR 19). Accelerated `node` then lets `process.on` listen
  for SIGQUIT, SIGUSR1, SIGUSR2 and every other catchable standard signal. An
  image built by an earlier SDK keeps bridge 15: SIGHUP, SIGINT and SIGTERM
  listeners work as before, and a listener for another signal throws
  `FEATURE_NOT_AVAILABLE` with reason `native-bridge-signal-listener` until the
  image is rebuilt.

## Module host operations for WASI adapters

Manifests may declare four new `requires.host` capabilities, all needing
Userspace API 147: `files.at` (`host.at`), `clock` (`host.clock`), `random`
(`host.random`) and `process.sync` (`infoSync`, `spawnSync`, `waitSync`,
`signalSync` and `runSync` on `host.process`). `host.net` gains
`connectUnixSync(path)`, and `NetErrorCode` gains `ENOENT`, which a Unix socket
path that names nothing reports. The public types are `LinuxAtFiles`,
`LinuxDirent`, `LinuxNanoTime`, `LinuxPollRequest`, `LinuxPollReady`,
`ClockHost`, `LinuxClock`, `RandomHost`, `ProcessSync`, `NativeSyncChildSpec`,
`NativeSyncRunSpec` and `NativeSyncRunResult` from `@oxidevm/sdk/js-process`.
A manifest that declares `process.sync` lists "programs it starts follow the
VM's own network policy" on its consent card, as `process.spawn` does. Nothing
changes for a manifest that declares none of them.

`host.kit.wasi` runs `wasm32-wasip1` programs over these capabilities (`run`,
`compile`, `readProgram`, `admitShape`, `admit`, `AdmissionError`, `limits`,
`rootPreopen`), and the `oxvm-bridge` Rust crate (`crates/oxvm-bridge`)
calls its `oxidevm_bridge_v1` imports. Both are additive.

## Module conformance outcomes

- **`network-offline` for every module.** `oxidevm wasm test` now checks
  `network-offline` for a module that declares no reach as well (it was
  `not-applicable`): with the VM local-only, a command run with your `--arg`s
  ends with a status from 0 to 119 and, when it fails, writes a line on
  standard error; a service stays ready. A command without a reach that exits
  non-zero without a line on standard error now fails this property.
- **A `refused` result.** When the browser cannot isolate module workers
  (`wasm-module-isolation-unavailable`, with its `capability`) or lacks a
  declared prerequisite (`wasm-module-prerequisite`, with what is `missing`),
  `oxidevm wasm test` reports `result: "refused"` with a `refusal` object,
  every property `not-applicable`, and exits `4`. Before, such a run failed
  `integrity` and `exit-range` and exited `3`. Passed and failed reports keep
  `schemaVersion` 1 and their shape; the SDK exports the new
  `WasmTestRefusal` type from `@oxidevm/sdk/image-builder`.

## Module author fixes

Fixes found while building a large interpreter module (Pyodide) against the
private alpha, released with the module networking changes above.

- **`oxidevm wasm test` starts modules.** The conformance page now serves the
  module frame (`module-frame/` beside the runtime, engine ADR 0028) with the
  headers its `frame.json` names, so the `integrity`, `exit-range` and
  `network-offline` properties start the module instead of failing on HTTP 404
  for `module-frame/broker.js`.
- **Up to 64 upstream components.** A manifest's `upstream` list now takes up
  to 64 entries, as many as a release carries artifacts (it took 16). An SDK
  0.0.9 or earlier refuses a manifest with more than 16.
- **Emscripten name lookups and read timeouts.** `kit.emscripten.networkImports(imports)`
  is new: applied to an Emscripten program's imports before instantiation, it
  makes `getaddrinfo` fail with `EAI_NONAME` or `EAI_AGAIN` for a name the VM
  cannot resolve, where the program got `0.0.0.0` before (it still does without
  it). `kit.emscripten.network` now returns an `EmscriptenNetwork` with
  `receiveTimeout(fd, ms | null)`. `NetSyncConnection.read` takes
  `{ timeoutMs }` (`NetReadOptions`): a read that waits longer fails with
  `ETIMEDOUT`, `errno` 11.
- **`data:` URLs are not network use.** The runner no longer writes a
  `network-direct` warning on the module's standard error, and `oxidevm wasm
  test` no longer fails `network-direct`, for `importScripts("data:...")` or a
  policy refusal of a `data:` URL (Pyodide's classic-worker probe); remote URLs
  are still reported. `oxidevm wasm build --check` no longer warns
  `adapter-network` for a literal `data:` URL.
- **Blocking reads in `testHost`.** A synchronous read on the in-memory network
  now waits, as in the browser, instead of failing with `EAGAIN` when nothing
  has arrived yet; a read nothing will ever answer fails with
  `FEATURE_NOT_AVAILABLE` (`testhost-blocked-read`). `TestNet.tcp` serves raw TCP
  services by `host:port` for blocking clients (new types `TestTcpService` and
  `TestConnection`, with `after(ms, action)` on the network's clock).
- **Synchronous artifact reads.** `HostArtifacts` gains `blob(name)`, the VM's
  verified copy as a `Blob`, and `bytesSync(name)`, its bytes read without
  awaiting, both typed by the declared artifact names and served from the
  copies the VM already checked. A hand-written fake `HostArtifacts` in an
  adapter's unit tests needs the two members; `testHost` serves them from the
  artifact bytes it is given.

## Submitting forms without a request stream

The [preview host](deployment.md#preview-host) can forward submissions in
browsers that provide a blob but omit `Request.body`, including Firefox.
Previously these requests returned HTTP 501. On isolated hosts, native POST
forms can also reach origin-checking servers before client scripts load
when the browser supplies the same-origin referrer. Refresh the host's preview
assets together and reload the preview. No application, guest, or transport
protocol change is required. The hosted behavior changes when the shared
preview assets roll out.

## Preview site access

A preview page now reaches only its own session origin. Some ways a page can reach
another site are outside its policy, such as navigation (links, form submissions —
there is no `form-action` directive — and `window.open`), WebRTC and DNS prefetch
hints. One preview host serves every SDK version, so once the preview host's
assets are updated this default applies to every SDK version's previews at once.
The page policy's `connect-src` was `'self' ws: wss:`, which let a socket from the
page, such as one a worker of the page opened, reach any host; it is now `'self'`.
A preview page that opened `ws:` or `wss:` sockets to another host stops reaching
it until the embedding application allows the site with
`exposePort(port, { siteAccess })` or `PreviewHandle.setSiteAccess` (see the
[API reference](api.md#preview-site-access)). An allowed site also admits the
page's `fetch`, scripts, styles, fonts, images, media and frames from it, which
the policy never admitted before. The page's `WebSocket` constructor still
bridges a socket to the page's own host to the guest's server. For another host
it used to throw `SecurityError`; now it opens the browser's own WebSocket, which
the policy decides: only an allowed `wss:` site connects, and `ws:` to another
host never does. Requests that the guest's own server makes still need
`vm.network`.

What changed for code:

- `@oxidevm/sdk` adds `PreviewHandle.setSiteAccess(access, { signal? })`,
  `PreviewHandle.watchBlockedSites(listener, { signal })`, the `siteAccess`
  option of `exposePort`, `previewSite`, `MAX_PREVIEW_SITES` and the types
  `PreviewSiteAccess` and `BlockedPreviewSite`. A hand-written `PreviewHandle`,
  such as a test double, adds the two methods.
- `exposePort` validates its options: `null`, a value that is not an object and
  any key other than `signal` and `siteAccess` reject with `INVALID_ARGUMENT`.
  Earlier releases ignored them.
- The diagnostics `PreviewHandle` (`@oxidevm/sdk/diagnostics`, what
  `RuntimeVM.exposePort` returns) gains a required `setSiteAccess` and a required
  `watchBlockedSites`, and `RuntimeVM.exposePort` accepts `siteAccess`. Code that
  implements either adds them. The diagnostics watch behaves as the public one,
  except that a watch started after disposal rejects with `ABORTED`, because
  disposal closes the VM's preview handles; while disposal runs, it rejects with
  `PROTOCOL_ERROR`, as the public one does.
- The runtime frame protocol is version 19. A page and the hosted runtime frame
  always share one SDK version (`https://run.oxidevm.dev/v/<sdk-version>/`), so
  this needs no change of its own.
- Update self-hosted preview assets with the SDK or before it. Against older
  assets, any access other than `{ kind: "none" }` rejects after 10 s with
  `FEATURE_NOT_AVAILABLE` and `detail.reason: "preview-host-outdated"` (see the
  [deployment guide](deployment.md#preview-host)).

## Automatic save pauses

An automatic save the VM refuses as busy no longer reports `save-failed`. The
VM refuses a save while a JS process lives, and while Linux cannot quiesce for a
checkpoint. Automatic saves then pause and report `auto-save-paused` with
`reason: "busy"`. They report it again when its cause changes, or after they
report another event or any save succeeds. Their timed retry comes after one
minute, doubling up to fifteen. Other failed automatic saves still report
`save-failed`; each failure in a row now doubles the interval from two minutes
up to fifteen. A successful save starts both back-offs over (see the
[API reference](api.md#vm-restore-points)).

What changed for code:

- `SnapshotEvent` gains `{ type: "auto-save-paused"; reason: "busy"; cause:
  "js-process-active" | "not-quiesced"; retryInMilliseconds: number }` beside
  the `reason: "quota"` pause. A `switch` on `type` already has the
  `auto-save-paused` case, so TypeScript reports nothing: check `reason`
  wherever a pause was taken to mean that storage is full.
- An automatic `save-started` can now end with `auto-save-paused` instead of
  `save-finished` or `save-failed`: the first busy refusal reports
  `save-started`, then `auto-save-paused`. A page that clears "Saving…" only on
  `save-finished` or `save-failed` must also clear it on `auto-save-paused`.
- While the pause lasts, retries the VM refuses again report nothing, so a page
  keeps showing the pause. A retry that ends some other way reports its
  `save-started` and then its `save-finished` or `save-failed`.
- Named and safety captures never pause. A busy refusal still rejects to the
  caller with `FEATURE_NOT_AVAILABLE` and `detail.reason: "js-process-active"`,
  or with the checkpoint's `PROTOCOL_ERROR`, and reports its own `save-failed`:
  a page's last event can be that failure while automatic saves stay paused.

## Node.js built-ins on the fast path

A fast-path process (`node` or `bun` JavaScript in a browser worker, see
[JavaScript acceleration](acceleration.md)) provides most of what Node.js v24.18.1
exports. Before this release about 400 exports and 22 built-in modules were missing;
what is still missing is recorded in
`packages/sdk/src/runtime/workers/assistance/builtin-gaps.controls.json`. No public
SDK type, `VMError` code or `detail.reason` changed. `fs.chown`, `fchown` and `lchown`
need the engine release this SDK pins (Userspace API 154).

Programs that stay on the fast path now, and ran in full Linux after their first
failure before:

- **`node:crypto`** beyond hashes: key derivation, AES and ChaCha20 ciphers, key objects
  (PEM, DER, JWK), RSA, ECDSA and EdDSA signatures, RSA encryption, key and prime
  generation, Diffie-Hellman and ECDH. It is JavaScript and not constant-time: treat keys
  used in a fast-path process as development keys. DSA, the post-quantum key types, DES,
  Camellia, ARIA, AES-XTS, `X509Certificate`, `Certificate`, `encapsulate` and
  `decapsulate` are still not available there.
- **`node:fs`**: `opendir` and `Dir`, `cpSync`, `exists`, `readv` and `writev`,
  `openAsBlob`, `glob`, `mkdtempDisposable`, `watchFile`, `promises.watch`, `Utf8Stream`,
  the ownership calls and `fs.write(fd, text, encoding, callback)`.
- **`node:module`**: every member, with `registerHooks`. `module.register` runs
  asynchronous hooks for `import`; a synchronous load that a registered `load` hook would
  have to transform is refused.
- **`node:dns`**: `lookup`, `resolve*`, `reverse`, `Resolver` and `lookupService` are
  answered in the process, from the hosts file and the VM's resolver over the VM's
  sockets. `lookup` no longer starts the guest's Node for each name.
- **Servers and sockets**: `tls.createServer` and `https.createServer` (one guest Node
  process per listening server, 256 connections each; `SNICallback`, `ALPNCallback` and
  PSK callbacks are refused), `node:dgram` between programs in the VM (datagrams that
  would leave the VM are refused, except DNS to the VM's resolver; no multicast groups),
  and the client-side members of `url`, `net`, `http`, `http2` and `tls` that were
  missing.
- **Whole modules**: `domain`, `repl` (one realm: `useGlobal: false` still evaluates in
  the process's global, and there is no terminal mode), `trace_events` (categories only;
  nothing is written), `punycode`, `readline/promises`, `stream/consumers`.
- **`process.memoryUsage.rss()`** answers with the resident set of the process's Linux
  task. `process.memoryUsage()` and the `v8` heap statistics calls still fail with
  `FEATURE_NOT_AVAILABLE`.

Behaviour that changed for a program already on the fast path:

- **The global `WebSocket` connects through the VM.** It was the browser's class, which
  connects from the page's network. It, and `http.WebSocket`, now use the process's own
  Linux sockets: a connection reaches what the VM reaches, under the VM's network
  policy, and nothing else. `permessage-deflate` is not offered.
- **`error.stack` in Firefox reads as Node's does**, `Error: message` followed by
  `    at …` lines, instead of Firefox's `function@file:line:column` lines. A function
  the program installs as `Error.prepareStackTrace` receives call sites that name the
  program's own files in Chromium and Firefox.
- **`fs.cp` honours its options.** It read only `recursive` before. `filter`,
  `dereference`, `errorOnExist`, `force`, `mode`, `preserveTimestamps` and
  `verbatimSymlinks` now act as in Node, so a copy that used to overwrite or follow
  links regardless of them can now fail or copy differently.
- **`require("events")` returns a wrapper around the emitter class** that streams and
  sockets share, so that the constructor reads its `captureRejections` option. It has the
  same prototype and static members, and `instanceof` answers the same either way.

Still placed in full Linux on the launch after their first use: `cluster`, `node:test`,
`node:sea`, inspector sessions, `process.setuid` and the other identity setters,
`process.dlopen`, `process.execve` and `process.abort`. Native broker protocol 5 (native bootstrap
22) splits native process IPC into a direct `servicePort` plus a broker-only `syncPort` and adds
fast-path `new Worker(code, { eval: true })`, in-process `node:zlib` Brotli (`brotli-wasm`), and
in-process `node:sqlite` (`@sqlite.org/sqlite-wasm` over the VM's Linux VFS; `loadExtension` stays
refused with `FEATURE_NOT_AVAILABLE`).

## Engine release schema 6: the shared Userspace engine

The SDK accepts engine releases with `release.json` schema 6, which lists a
sixth module after the five of schema 5: `oxidevm_userspace_shared.wasm`, the
shared-memory build of the Userspace engine. Schemas 4 and 5 remain supported
with five modules; a schema 6 release without the sixth module, or an older
one with it, is refused (`CORE_LOAD_FAILED`), and so is a private-channel
`assets.json` that does not list exactly the files of its release.

- **One Userspace engine per start.** When the page is cross-origin isolated
  with `SharedArrayBuffer` and the pinned release has the shared build, a
  Userspace VM downloads, verifies and runs `oxidevm_userspace_shared.wasm`
  and does not fetch `oxidevm_userspace.wasm`; otherwise it fetches
  `oxidevm_userspace.wasm` as before. On the shared build, translated code is
  prepared by a JIT translator worker that joins the engine's memory.
- **Self-hosting.** `oxvm assets install` stages every module the pinned
  release lists, so a schema 6 release adds one file under `runtime/`. Serve
  it like the other modules (`application/wasm`, immutable).
- With a schema 5 pin nothing changes: no shared Userspace module exists and
  none is requested.

## Engine release schema 7: single-ISA Userspace modules

The SDK accepts engine releases with `release.json` schema 7 (`USERSPACE_API_VERSION`
160, runtime worker protocol 193), which splits the combined Userspace engine into
single-ISA WebAssembly builds:

- `oxidevm_userspace_x86_64.wasm` and `oxidevm_userspace_x86_64_shared.wasm`
- `oxidevm_userspace_arm64.wasm` and `oxidevm_userspace_arm64_shared.wasm`

Schemas 4, 5, and 6 remain supported. On a schema 7 release, `createVM` and `preloadVM`
download and compile only the single Userspace module matching `options.target` (default
x86-64 vs `target: "android-arm64"`) and cross-origin isolation (`_shared.wasm` when
isolated with `SharedArrayBuffer`). `oxvm assets install` stages all eight modules under
`runtime/`. Serve `.wasm` modules with cacheable `Cache-Control` headers so browsers can
populate V8's compiled Wasm code cache on warm reloads.

## Userspace API 162: compound VFS operations (`OXJR 6`) and immediate submit

Userspace API 162 pairs `OXJR 6` (bounded compound file operations `65560..=65563`:
`compound-read-file`, `compound-write-file`, `compound-read-dir`, and `compound-remove-tree`),
`OXJT 26`, and the `oxidevm_userspace_js_submit_immediate` Wasm export across the engine and SDK.
Deploy matching engine and SDK builds; mismatched `OXJR` or `USERSPACE_API_VERSION` peers fail
loudly at initialization or admission. `decodeJSProcessTrace` continues to read historical `OXJT`
15–25 traces alongside `OXJT 26`.

## Userspace API 164–165: module-resolution batching, Userspace AOT (`OXAI v3`), IPC/socket batching (`OXJR 8`), SMP module broadcast, and N-API operation set 4

- **Userspace API 164 (`OXJR 7`, `OXJT 27`)** adds `resolve-module-candidates` (`65564`) with
  atomic VFS `mutation_generation` validation for cold CJS/ESM module resolution, plus the
  single-pass `oxvm-js-lowerer` Wasm module lowerer (`TRANSFORM_CACHE_FORMAT = 2`).
- **Userspace API 165 (`OXJR 8`, `OXJT 28`)** adds `read-dir-stat` (`65565`) and
  `recvfrom-drain` (`65566`), mode-neutral Userspace AOT (`OXAI` v3 with `executionMode`,
  `flatWindowMode`, and `smpCoherent` validation; `AOT_COMPILER_PROTOCOL_VERSION = 2`), default-on
  `CacheStorage` + `WebAssembly.compileStreaming` disk code caching (`JIT_COMPILER_PROTOCOL_VERSION = 4`,
  128 MiB LRU keyed by `(engineReleaseId, jitApiVersion, moduleKey, cpuKey)`), multi-vCPU shared
  module broadcast (`USERSPACE_VCPU_PROTOCOL_VERSION = 2`), opt-in WASI exclusive page caching
  (`Preopen.exclusive` / `WasiRunOptions.fileCache`, preserving POSIX `"write-through"` defaults),
  and N-API `BRIDGE_OPERATION_SET` / `NATIVE_OPERATION_SET = 4` batched property/class calls.
- Deploy matching engine and SDK builds; mismatched `USERSPACE_API_VERSION`, `OXJR`, `OXAI`, or
  `NATIVE_OPERATION_SET` peers fail loudly. `decodeJSProcessTrace` continues to read historical
  `OXJT` 15–27 traces alongside `OXJT 28`.
