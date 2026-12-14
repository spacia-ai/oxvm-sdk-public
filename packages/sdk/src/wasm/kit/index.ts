import { bufferedFs } from "./buffered-fs.js";
import { emscriptenFs, toEmscriptenStats } from "./emscripten-fs.js";
import { emscriptenErrno, linuxErrno } from "./errno.js";
import { createDirectoryAtomically, syncPath } from "./directory.js";
import { readExactly, readFrame, writeFrame } from "./framing.js";
import { createGate } from "./gate.js";
import { runNative } from "./native-run.js";
import { emscriptenNetwork, emscriptenNetworkImports, linuxErrnoOf } from "./emscripten-network.js";
import { describeNetError } from "./net.js";
import { handshakeSync, tlsSession } from "./tls.js";
import { admit, admitShape, AdmissionError, compile, LIMITS, readProgram, ROOT_PREOPEN, run } from "./wasi/index.js";

export type { AtomicDirectory } from "./directory.js";
export type { BufferedFsDiagnostics, BufferedFsHost, BufferedFsMode, BufferedFsOptions, BufferedPosixFs } from "./buffered-fs.js";
export type { EmscriptenFsErrnoAdapter, EmscriptenFsOptions, EmscriptenFsStats, EmscriptenPosixAdapter } from "./emscripten-fs.js";
export type { DirtyExtent, PageCacheOptions, PageCacheStats } from "./page-cache.js";
export type { Gate } from "./gate.js";
export type { NativeRunHost, NativeRunRequest, NativeRunResult } from "./native-run.js";
export type { BlockingIo } from "./tls.js";
export type { EmscriptenNetwork } from "./emscripten-network.js";
export type { Preopen, WasiFileCacheOptions, WasiHost, WasiIO, WasiRunHost, WasiRunOptions } from "./wasi/index.js";

/**
 * Helpers the runner hands every adapter as `host.kit`. They hold no state of their own, so an
 * adapter bundle stays small and every module on one SDK version shares one tested implementation.
 */
export interface Kit {
  readonly errno: {
    /** The Linux errno of a failed host operation, or `undefined` for any other error. */
    readonly of: typeof linuxErrno;
    /** The number Emscripten's `FS.ErrnoError` takes for a Linux errno (unmapped values become `EIO`). */
    readonly toEmscripten: typeof emscriptenErrno;
  };
  readonly framing: {
    readonly readExactly: typeof readExactly;
    readonly readFrame: typeof readFrame;
    readonly writeFrame: typeof writeFrame;
  };
  /** An exclusive section with cancellable first-in-first-out waiting. */
  readonly gate: typeof createGate;
  /** A native Linux child with piped streams, a deadline and bounded output. */
  readonly runNative: typeof runNative;
  readonly directory: {
    readonly sync: typeof syncPath;
    readonly createAtomically: typeof createDirectoryAtomically;
  };
  /** Adapting an Emscripten program's own runtime (engine ADR 0029, N-4). */
  readonly emscripten: {
    /** Connects the program's SOCKFS stream sockets and `getaddrinfo` to `host.net`; returns per-socket receive timeouts. */
    readonly network: typeof emscriptenNetwork;
    /** Wraps the program's `getaddrinfo` import, before instantiation, so a lookup failure is EAI_NONAME or EAI_AGAIN. */
    readonly networkImports: typeof emscriptenNetworkImports;
  };
  /** The engine's sans-IO TLS client (ADR 0029, N-4), verified against the VM's trust store. */
  readonly tls: {
    readonly session: typeof tlsSession;
    readonly handshakeSync: typeof handshakeSync;
  };
  /**
   * wasm32-wasip1 programs (a Rust `cargo build --target wasm32-wasip1`, C, Zig) as this module's Linux process: WASI
   * Preview1 over the VM's live files, clocks and entropy, plus the `oxvm_bridge_v1` imports for process identity,
   * native children and VM sockets (the `oxidevm-bridge` Rust crate).
   */
  readonly wasi: {
    /** Runs an admitted program once with fresh state; resolves with the module's exit status. */
    readonly run: typeof run;
    /** Checks the bytes, compiles, then checks the imports; a refused program runs no code. */
    readonly compile: typeof compile;
    /** Reads a program file once through one descriptor, at most `limits.programBytes`. */
    readonly readProgram: typeof readProgram;
    /** Checks only the bytes (structure, memory, table, start section). */
    readonly admitShape: typeof admitShape;
    /** Checks only a compiled program's imports and exports. */
    readonly admit: typeof admit;
    /** What `admitShape`, `admit` and `compile` throw for a refused program. */
    readonly AdmissionError: typeof AdmissionError;
    /** The profile's limits. */
    readonly limits: typeof LIMITS;
    /** The default grant: the whole VM tree under the process's own credentials. */
    readonly rootPreopen: typeof ROOT_PREOPEN;
  };
  /** Network failures (ADR 0029, N-5). */
  readonly net: {
    /** One line for a failure; a command prints it and exits `MODULE_EXIT.unavailable` (69). */
    readonly describe: typeof describeNetError;
    /** The Linux errno a network failure carries, or the closest one. */
    readonly errno: typeof linuxErrnoOf;
  };
  /** Buffered POSIX filesystem adapters over `host.fs` (`pread`/`pwrite`/`batch` + bounded LRU page cache). */
  readonly posix: {
    readonly bufferedFs: typeof bufferedFs;
    readonly emscriptenFs: typeof emscriptenFs;
    readonly toEmscriptenStats: typeof toEmscriptenStats;
  };
}

/** The kit implementation; the runner injects it and adapter unit tests can pass it in a fake host. */
export const kit: Kit = Object.freeze({
  errno: Object.freeze({ of: linuxErrno, toEmscripten: emscriptenErrno }),
  framing: Object.freeze({ readExactly, readFrame, writeFrame }),
  gate: createGate,
  runNative,
  directory: Object.freeze({ sync: syncPath, createAtomically: createDirectoryAtomically }),
  emscripten: Object.freeze({ network: emscriptenNetwork, networkImports: emscriptenNetworkImports }),
  tls: Object.freeze({ session: tlsSession, handshakeSync }),
  wasi: Object.freeze({ run, compile, readProgram, admitShape, admit, AdmissionError, limits: LIMITS, rootPreopen: ROOT_PREOPEN }),
  net: Object.freeze({ describe: describeNetError, errno: linuxErrnoOf }),
  posix: Object.freeze({ bufferedFs, emscriptenFs, toEmscriptenStats }),
});
