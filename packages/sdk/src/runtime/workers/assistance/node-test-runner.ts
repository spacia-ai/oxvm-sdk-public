import { selectReporter, type TestRunOptions } from "./node-test.ts";
import { eventsToAsyncIterable, type TestEvent, type TestSummaryCounts } from "./node-test-reporters.ts";

export interface TestFileDiscoveryFs {
  readonly readdirSync: (path: string) => readonly string[];
  readonly statSync: (path: string) => { isFile(): boolean; isDirectory(): boolean } | undefined;
}

export interface ChildTestResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
}

export interface TestCliRunnerPorts {
  readonly cwd: () => string;
  readonly fs: TestFileDiscoveryFs;
  readonly runFile: (file: string, extraArgs: readonly string[], env: Readonly<Record<string, string | undefined>>) => Promise<ChildTestResult>;
  readonly writeStdout: (text: string) => void;
  readonly writeStderr: (text: string) => void;
  readonly setExitCode: (code: number) => void;
  readonly env: Readonly<Record<string, string | undefined>>;
}

const IGNORED_DIRS = new Set(["node_modules", ".git"]);
const DEFAULT_TEST_FILE = /(?:^|\/)(?:test|test-[^/]+|[^/]+[-._]test)\.(?:[cm]?js|[cm]?ts)$/u;
const IN_TEST_DIR = /(?:^|\/)test\/.*\.(?:[cm]?js|[cm]?ts)$/u;

function joinPosix(base: string, child: string): string {
  if (base === "" || base === ".") return child;
  return base.endsWith("/") ? `${base}${child}` : `${base}/${child}`;
}

function resolvePosix(cwd: string, target: string): string {
  if (target.startsWith("/")) return target;
  return joinPosix(cwd, target.replace(/^\.\//u, ""));
}

/** Discovers test files matching Node 24's default `--test` file patterns. */
export function discoverTestFiles(cwd: string, inputs: readonly string[], fs: TestFileDiscoveryFs): string[] {
  const discovered: string[] = [];
  const walk = (dir: string, explicitDir: boolean): void => {
    let names: readonly string[];
    try { names = fs.readdirSync(dir); }
    catch { return; }
    for (const name of [...names].sort()) {
      if (IGNORED_DIRS.has(name)) continue;
      const full = joinPosix(dir, name);
      let info: { isFile(): boolean; isDirectory(): boolean } | undefined;
      try { info = fs.statSync(full); }
      catch { continue; }
      if (info === undefined) continue;
      if (info.isDirectory()) {
        walk(full, explicitDir);
      } else if (info.isFile()) {
        const rel = full.startsWith(`${cwd}/`) ? full.slice(cwd.length + 1) : full;
        if (DEFAULT_TEST_FILE.test(rel) || IN_TEST_DIR.test(rel)) discovered.push(full);
      }
    }
  };

  if (inputs.length === 0) {
    walk(cwd, false);
    return discovered;
  }

  for (const raw of inputs) {
    const resolved = resolvePosix(cwd, raw);
    let info: { isFile(): boolean; isDirectory(): boolean } | undefined;
    try { info = fs.statSync(resolved); }
    catch { continue; }
    if (info === undefined) continue;
    if (info.isFile()) discovered.push(resolved);
    else if (info.isDirectory()) walk(resolved, true);
  }
  return [...new Set(discovered)];
}

export interface NodeTestCliOptions {
  readonly only?: boolean;
  readonly testNamePatterns?: readonly string[];
  readonly testSkipPatterns?: readonly string[];
  readonly reporter?: string;
  readonly concurrency?: number;
  readonly timeout?: number;
}

/** Runs `node --test [files...]` using isolated child processes and streams formatted reporter output. */
export async function runTestCli(
  patterns: readonly string[],
  options: NodeTestCliOptions,
  ports: TestCliRunnerPorts,
): Promise<void> {
  const cwd = ports.cwd();
  const files = discoverTestFiles(cwd, patterns, ports.fs);
  const startAll = performance.now();
  const events: TestEvent[] = [];
  let passed = 0;
  let failed = 0;

  const childEnv: Record<string, string | undefined> = {
    ...ports.env,
    OXVM_NODE_TEST_CHILD: "1",
    ...(options.only === true ? { OXVM_NODE_TEST_ONLY: "1" } : {}),
    ...(options.testNamePatterns !== undefined && options.testNamePatterns.length > 0
      ? { OXVM_NODE_TEST_NAME_PATTERNS: JSON.stringify(options.testNamePatterns) } : {}),
    ...(options.testSkipPatterns !== undefined && options.testSkipPatterns.length > 0
      ? { OXVM_NODE_TEST_SKIP_PATTERNS: JSON.stringify(options.testSkipPatterns) } : {}),
    ...(options.timeout !== undefined ? { OXVM_NODE_TEST_TIMEOUT: String(options.timeout) } : {}),
    ...(options.reporter !== undefined ? { OXVM_NODE_TEST_REPORTER: options.reporter } : {}),
  };

  const maxConcurrency = Math.max(1, options.concurrency ?? 1);
  let cursor = 0;
  const results = new Array<ChildTestResult | undefined>(files.length);

  async function worker(): Promise<void> {
    while (cursor < files.length) {
      const idx = cursor++;
      const file = files[idx];
      if (file === undefined) break;
      results[idx] = await ports.runFile(file, [], childEnv);
    }
  }

  await Promise.all(Array.from({ length: Math.min(maxConcurrency, Math.max(1, files.length)) }, worker));

  for (let idx = 0; idx < files.length; idx++) {
    const file = files[idx];
    const result = results[idx];
    if (file === undefined || result === undefined) continue;
    const displayName = file.startsWith(`${cwd}/`) ? file.slice(cwd.length + 1) : file;
    if (result.stderr !== "") ports.writeStderr(result.stderr);
    if (result.stdout !== "" && options.reporter === undefined) {
      ports.writeStdout(result.stdout);
    }
    if (result.exitCode === 0) {
      passed++;
      events.push({
        type: "test:pass",
        data: { name: displayName, nesting: 0, testNumber: idx + 1, details: { duration_ms: result.durationMs }, file },
      });
    } else {
      failed++;
      events.push({
        type: "test:fail",
        data: {
          name: displayName,
          nesting: 0,
          testNumber: idx + 1,
          details: { duration_ms: result.durationMs, error: new Error(`test file exited with code ${String(result.exitCode)}`) },
          file,
        },
      });
    }
  }

  const counts: TestSummaryCounts = {
    tests: passed + failed,
    suites: 0,
    passed,
    failed,
    cancelled: 0,
    skipped: 0,
    todo: 0,
    topLevel: passed + failed,
  };
  events.push({
    type: "test:summary",
    data: { success: failed === 0, counts, duration_ms: performance.now() - startAll },
  });

  const reporter = selectReporter(options.reporter);
  for await (const chunk of reporter(eventsToAsyncIterable(events))) {
    ports.writeStdout(chunk);
  }
  if (failed > 0) ports.setExitCode(1);
}

/** Programmatic `run({ files })` adapter returning an AsyncIterable of `TestEvent`. */
export async function* runTestFilesStream(
  files: readonly string[],
  options: TestRunOptions,
  ports: Pick<TestCliRunnerPorts, "cwd" | "fs" | "runFile" | "env">,
): AsyncGenerator<TestEvent> {
  const cwd = options.cwd ?? ports.cwd();
  const resolved = files.length > 0 ? discoverTestFiles(cwd, files, ports.fs) : discoverTestFiles(cwd, [], ports.fs);
  const started = performance.now();
  let passed = 0;
  let failed = 0;
  const childEnv: Record<string, string | undefined> = {
    ...ports.env,
    OXVM_NODE_TEST_CHILD: "1",
    ...(options.only === true ? { OXVM_NODE_TEST_ONLY: "1" } : {}),
    ...(options.timeout !== undefined ? { OXVM_NODE_TEST_TIMEOUT: String(options.timeout) } : {}),
  };

  for (let idx = 0; idx < resolved.length; idx++) {
    const file = resolved[idx];
    if (file === undefined) continue;
    const displayName = file.startsWith(`${cwd}/`) ? file.slice(cwd.length + 1) : file;
    yield { type: "test:start", data: { name: displayName, nesting: 0, file } };
    const result = await ports.runFile(file, [], childEnv);
    if (result.exitCode === 0) {
      passed++;
      yield { type: "test:pass", data: { name: displayName, nesting: 0, testNumber: idx + 1, details: { duration_ms: result.durationMs }, file } };
    } else {
      failed++;
      yield { type: "test:fail", data: { name: displayName, nesting: 0, testNumber: idx + 1, details: { duration_ms: result.durationMs, error: new Error(`exit code ${String(result.exitCode)}`) }, file } };
    }
  }
  yield {
    type: "test:summary",
    data: {
      success: failed === 0,
      counts: { tests: passed + failed, suites: 0, passed, failed, cancelled: 0, skipped: 0, todo: 0, topLevel: passed + failed },
      duration_ms: performance.now() - started,
    },
  };
}
