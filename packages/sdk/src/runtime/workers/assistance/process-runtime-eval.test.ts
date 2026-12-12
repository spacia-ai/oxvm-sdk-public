import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import * as compilerNamespace from "@swc/wasm-web";
import { createLazyCompiler } from "./compiler.js";
import { runLocalProcess, type LocalProcessStart } from "./process-runtime.js";
import type { ProcessRuntimeIO } from "./process-io.js";

class ProcessStop extends Error {}
const STOP = new ProcessStop("process-exit");

async function runCliEval(start: Pick<LocalProcessStart, "entry" | "args" | "execArgv" | "env">) {
  const require = createRequire(import.meta.url);
  const swcRoot = dirname(require.resolve("@swc/wasm-web"));
  const [compilerModule, systemSource] = await Promise.all([
    WebAssembly.compile(await readFile(join(swcRoot, "wasm_bg.wasm"))),
    readFile(require.resolve("systemjs/dist/s.js"), "utf8"),
  ]);
  const httpParser = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
  const compiler = createLazyCompiler(compilerNamespace, compilerModule);
  const stdoutChunks: string[] = [], stderrChunks: string[] = [];
  const decoder = new TextDecoder();
  let exitCode: number | undefined;
  let exceptionHandler: Parameters<ProcessRuntimeIO["setExceptionHandler"]>[0] | undefined;
  const procStatus = new TextEncoder().encode("Pid:\t42\nPPid:\t1\nUid:\t1000\t1000\t1000\t1000\nGid:\t1000\t1000\t1000\t1000\n");
  let procOffset = 0;
  const io: ProcessRuntimeIO = {
    hasPending: false,
    callSync: op => {
      if (op.kind === "open" && op.path === "/proc/self/status") { procOffset = 0; return { kind: "opened", fd: 7 }; }
      if (op.kind === "fstat" && op.fd === 7) return { kind: "stat", stat: { details: { rdev: 0n, birthtimeNs: 0n }, dev: 1n, ino: 3n, nlink: 1n, size: BigInt(procStatus.byteLength), blocks: 0n, mode: 0o100444, uid: 1000, gid: 1000, blksize: 4096, atimeNs: 0n, mtimeNs: 0n, ctimeNs: 0n } };
      if (op.kind === "read" && op.fd === 7) {
        const chunk = procStatus.slice(procOffset, procOffset + op.length);
        procOffset += chunk.byteLength;
        return { kind: "data", bytes: chunk };
      }
      if (op.kind === "close" && op.fd === 7) return { kind: "unit" };
      if (op.kind === "stat" && op.path === "/workspace") {
        return { kind: "stat", stat: { details: { rdev: 0n, birthtimeNs: 0n }, dev: 1n, ino: 2n, nlink: 2n, size: 0n, blocks: 0n, mode: 0o040755, uid: 1000, gid: 1000, blksize: 4096, atimeNs: 0n, mtimeNs: 0n, ctimeNs: 0n } };
      }
      return { kind: "error", errno: 2, code: "ENOENT", syscall: op.kind, path: null, destination: null };
    },
    call: op => Promise.resolve(io.callSync(op)),
    retain: () => () => undefined,
    drain: () => Promise.resolve(undefined),
    setCallbackScheduler: () => undefined,
    setInput: () => undefined,
    setChildEvents: () => undefined,
    setSignals: () => undefined,
    forkSync: () => ({ kind: "error", errno: 38, code: "ENOSYS" }),
    forkInput: () => Promise.resolve({ kind: "unit" }),
    forkOutputAck: () => undefined,
    setForkEvents: () => undefined,
    forkSignal: () => ({ kind: "unit" }),
    fail: error => { throw error; },
    terminate: code => { exitCode = code; throw STOP; },
    halt: () => { throw STOP; },
    signalExit: () => undefined,
    ready: () => undefined,
    setExceptionHandler: handler => { exceptionHandler = handler; },
    applicationException: (error, origin, promise) => { exceptionHandler?.(error, origin ?? "uncaughtException", promise); },
    output: (stream, bytes) => { (stream === "stdout" ? stdoutChunks : stderrChunks).push(decoder.decode(bytes)); },
  };
  try {
    await runLocalProcess({ ...start, cwd: "/workspace", dependencies: { generation: 1n, profile: "node24-bun1-v1", roots: [], runtime: "node", moduleSearchPaths: [] } }, io, {
      compiler,
      systemSource,
      httpParser,
      socketRuntime: { runtime: "node" },
      metadata: { nodeVersion: "24.18.1", execPath: "/usr/bin/node", argv0: "node", isMainThread: true },
    });
  } catch (error) {
    if (error !== STOP) throw error;
  }
  return { exitCode, stdout: stdoutChunks.join(""), stderr: stderrChunks.join("") };
}

it("executes CLI -e with real Node argv, [eval] filename, checksum compute, and extended options", async () => {
  const code = [
    "let x = 1; for (let i = 0; i < 50000; i++) x = (Math.imul(x, 1103515245) + 12345) & 2147483647;",
    "console.log(JSON.stringify({",
    "  x, argv: process.argv, fn: __filename, dn: __dirname, title: process.title,",
    "  limit: Error.stackTraceLimit, order: require('node:dns').getDefaultResultOrder(),",
    "  auto: require('node:net').getDefaultAutoSelectFamily(),",
    "  timeout: require('node:net').getDefaultAutoSelectFamilyAttemptTimeout(),",
    "  throwDep: process.throwDeprecation, traceDep: process.traceDeprecation, traceWarn: process.traceProcessWarnings,",
    "}));",
  ].join("\n");
  const result = await runCliEval({
    entry: { kind: "eval", code, print: false, filename: "[eval]" },
    args: ["arg1", "--arg2"],
    execArgv: [
      "--title=bench",
      "--stack-trace-limit=25",
      "--dns-result-order=ipv4first",
      "--no-network-family-autoselection",
      "--network-family-autoselection-attempt-timeout=500",
      "--throw-deprecation",
      "--trace-deprecation",
      "--trace-warnings",
      "-e",
      code,
    ],
    env: {},
  });
  expect(result.exitCode).toBe(0);
  expect(result.stderr).toBe("");
  expect(JSON.parse(result.stdout)).toEqual({
    x: 1221129777,
    argv: ["/usr/bin/node", "arg1", "--arg2"],
    fn: "[eval]",
    dn: ".",
    title: "bench",
    limit: 25,
    order: "ipv4first",
    auto: false,
    timeout: 500,
    throwDep: true,
    traceDep: true,
    traceWarn: true,
  });
});

it("prints inspected result for CLI -p and runs inline ESM for --input-type=module -e", async () => {
  const printed = await runCliEval({
    entry: { kind: "eval", code: "({ answer: 1 + 2 })", print: true, filename: "[eval]" },
    args: [],
    execArgv: ["-p", "({ answer: 1 + 2 })"],
    env: {},
  });
  expect(printed).toEqual({ exitCode: 0, stdout: "{ answer: 3 }\n", stderr: "" });

  const esmCode = "import path from 'node:path'; console.log(path.join('a', 'b'));";
  const esm = await runCliEval({
    entry: { kind: "eval", code: esmCode, print: false, filename: "[eval]" },
    args: [],
    execArgv: ["--input-type=module", "-e", esmCode],
    env: {},
  });
  expect(esm).toEqual({ exitCode: 0, stdout: "a/b\n", stderr: "" });
});

it("applies --disable-warning in CLI eval while preserving warning listeners", async () => {
  const code = "let seen=0; process.on('warning', ()=>seen++); process.emitWarning('skip', {type:'DeprecationWarning', code:'DEP0001'}); process.emitWarning('keep', 'CustomWarning'); process.nextTick(()=>console.log('seen='+seen));";
  const result = await runCliEval({
    entry: { kind: "eval", code, print: false, filename: "[eval]" },
    args: [],
    execArgv: ["--disable-warning=DEP0001", "-e", code],
    env: {},
  });
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toBe("seen=2\n");
  expect(result.stderr).not.toContain("DEP0001");
  expect(result.stderr).toContain("CustomWarning: keep");
});

it("fires beforeExit listeners and allows scheduling follow-up async work before draining", async () => {
  const code = [
    "let count = 0;",
    "process.on('beforeExit', () => {",
    "  count++;",
    "  console.log('beforeExit:' + count);",
    "  if (count === 1) Promise.resolve().then(() => console.log('microtask'));",
    "});",
  ].join("\n");
  const result = await runCliEval({
    entry: { kind: "eval", code, print: false, filename: "[eval]" },
    args: [],
    execArgv: ["-e", code],
    env: {},
  });
  expect(result).toEqual({ exitCode: 0, stdout: "beforeExit:1\nmicrotask\nbeforeExit:2\n", stderr: "" });
});
