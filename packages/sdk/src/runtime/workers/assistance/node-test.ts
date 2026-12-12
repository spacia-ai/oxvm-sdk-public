import { EventEmitter } from "./node-streams.ts";
import { nodeAssert } from "./node-assert.ts";
import { unavailableNodeApi } from "./node-capability.ts";
import {
  createTestNode,
  parseTestArgs,
  runTestTree,
  wrapTestFn,
  type TestNode,
  type TestOptions,
  type TestRunnerConfig,
} from "./node-test-context.ts";
import { MockTracker } from "./node-test-mock.ts";
import { dot, eventsToAsyncIterable, junit, lcov, spec, tap, type TestEvent } from "./node-test-reporters.ts";

export interface NodeTestPorts {
  readonly writeStdout: (text: string) => void;
  readonly setExitCode: (code: number) => void;
  readonly retain: () => () => void;
  readonly schedule: (callback: () => void) => void;
  readonly filePath?: () => string | undefined;
  readonly defaultReporter?: () => string | undefined;
  readonly defaultConfig?: () => TestRunnerConfig;
  readonly runFiles?: (files: readonly string[], options: TestRunOptions) => AsyncIterable<TestEvent>;
}

export interface TestRunOptions {
  readonly files?: readonly string[];
  readonly globPatterns?: readonly string[];
  readonly concurrency?: number | boolean;
  readonly only?: boolean;
  readonly timeout?: number;
  readonly testNamePatterns?: readonly RegExp[];
  readonly testSkipPatterns?: readonly RegExp[];
  readonly signal?: AbortSignal;
  readonly cwd?: string;
}

export function selectReporter(name: string | undefined): (source: AsyncIterable<TestEvent>) => AsyncGenerator<string> {
  switch (name) {
    case "tap": return tap;
    case "dot": return dot;
    case "junit": return junit;
    case "lcov": return lcov;
    case "spec": case undefined: return spec;
    default: return spec;
  }
}

export interface NodeTestCallable {
  (name?: unknown, options?: unknown, callback?: unknown): Promise<void>;
  readonly skip: (name?: unknown, options?: unknown, callback?: unknown) => Promise<void>;
  readonly todo: (name?: unknown, options?: unknown, callback?: unknown) => Promise<void>;
  readonly only: (name?: unknown, options?: unknown, callback?: unknown) => Promise<void>;
}

export interface NodeTestModule extends NodeTestCallable {
  readonly default: NodeTestCallable;
  readonly test: NodeTestCallable;
  readonly describe: NodeTestCallable;
  readonly it: NodeTestCallable;
  readonly suite: NodeTestCallable;
  readonly before: (fn?: unknown) => void;
  readonly after: (fn?: unknown) => void;
  readonly beforeEach: (fn?: unknown) => void;
  readonly afterEach: (fn?: unknown) => void;
  readonly mock: MockTracker;
  readonly assert: typeof nodeAssert;
  readonly snapshot: Readonly<{
    readonly setDefaultSnapshotSerializers: () => never;
    readonly setResolveSnapshotPath: () => never;
  }>;
  readonly run: (options?: unknown) => TestsStream;
}

export function createNodeTest(ports: NodeTestPorts): NodeTestModule {
  const root = createTestNode("root", "", -1, true, {}, undefined);
  const suiteStack: TestNode[] = [root];
  const sharedMock = new MockTracker();
  let scheduledAutoRun = false;
  let autoRunPromise: Promise<void> | undefined;

  function activeSuite(): TestNode {
    return suiteStack[suiteStack.length - 1] ?? root;
  }

  function scheduleAutoRun(): Promise<void> {
    if (autoRunPromise !== undefined) return autoRunPromise;
    if (!scheduledAutoRun) {
      scheduledAutoRun = true;
      const release = ports.retain();
      autoRunPromise = new Promise<void>(resolve => {
        ports.schedule(() => {
          void (async () => {
            try {
              const events: TestEvent[] = [];
              const filePath = ports.filePath?.();
              const config: TestRunnerConfig = {
                ...(ports.defaultConfig?.() ?? {}),
                ...(filePath !== undefined ? { filePath } : {}),
              };
              const result = await runTestTree(root, config, event => { events.push(event); });
              const reporter = selectReporter(ports.defaultReporter?.());
              for await (const chunk of reporter(eventsToAsyncIterable(events))) {
                ports.writeStdout(chunk);
              }
              if (!result.success) ports.setExitCode(1);
            } finally {
              sharedMock.restoreAll();
              release();
              resolve();
            }
          })();
        });
      });
    }
    return autoRunPromise ?? Promise.resolve();
  }

  function registerTest(isSuite: boolean, extraOptions: TestOptions, name?: unknown, options?: unknown, fn?: unknown): Promise<void> {
    const parsed = parseTestArgs(name, options, fn);
    const merged: TestOptions = { ...parsed.options, ...extraOptions };
    const parent = activeSuite();
    const nesting = parent === root ? 0 : parent.nesting + 1;
    const node = createTestNode(parsed.name, parent === root ? "" : parent.fullName, nesting, isSuite, merged, isSuite ? undefined : parsed.fn);
    parent.children.push(node);

    // For describe/suite, run body synchronously to collect nested it/before/after registrations.
    if (isSuite && parsed.fn !== undefined && merged.skip !== true && typeof merged.skip !== "string") {
      suiteStack.push(node);
      try {
        const bodyResult = parsed.fn({
          name: node.name,
          fullName: node.fullName,
          filePath: ports.filePath?.(),
          signal: new AbortController().signal,
          assert: nodeAssert,
          mock: sharedMock,
          diagnostic() {},
          plan() {},
          skip() {},
          todo() {},
          test: (n?: unknown, o?: unknown, f?: unknown) => registerTest(false, {}, n, o, f),
          describe: (n?: unknown, o?: unknown, f?: unknown) => registerTest(true, {}, n, o, f),
          it: (n?: unknown, o?: unknown, f?: unknown) => registerTest(false, {}, n, o, f),
          before: (f?: unknown) => { registerHook("before", f); },
          after: (f?: unknown) => { registerHook("after", f); },
          beforeEach: (f?: unknown) => { registerHook("beforeEach", f); },
          afterEach: (f?: unknown) => { registerHook("afterEach", f); },
        });
        if (bodyResult instanceof Promise) {
          return bodyResult.then(() => scheduleAutoRun());
        }
      } finally {
        suiteStack.pop();
      }
    }
    return scheduleAutoRun();
  }

  function registerHook(kind: "before" | "after" | "beforeEach" | "afterEach", fn?: unknown): void {
    const hook = wrapTestFn(fn);
    if (hook === undefined) return;
    const suite = activeSuite();
    if (kind === "before") suite.beforeHooks.push(hook);
    else if (kind === "after") suite.afterHooks.push(hook);
    else if (kind === "beforeEach") suite.beforeEachHooks.push(hook);
    else suite.afterEachHooks.push(hook);
  }

  function makeCallable(isSuite: boolean) {
    const fn = (name?: unknown, options?: unknown, callback?: unknown): Promise<void> => registerTest(isSuite, {}, name, options, callback);
    return Object.assign(fn, {
      skip: (name?: unknown, options?: unknown, callback?: unknown): Promise<void> => registerTest(isSuite, { skip: true }, name, options, callback),
      todo: (name?: unknown, options?: unknown, callback?: unknown): Promise<void> => registerTest(isSuite, { todo: true }, name, options, callback),
      only: (name?: unknown, options?: unknown, callback?: unknown): Promise<void> => registerTest(isSuite, { only: true }, name, options, callback),
    });
  }

  const testFn = makeCallable(false);
  const describeFn = makeCallable(true);
  const itFn = makeCallable(false);
  const suiteFn = makeCallable(true);
  const before = (fn?: unknown): void => { registerHook("before", fn); };
  const after = (fn?: unknown): void => { registerHook("after", fn); };
  const beforeEach = (fn?: unknown): void => { registerHook("beforeEach", fn); };
  const afterEach = (fn?: unknown): void => { registerHook("afterEach", fn); };

  const snapshot = Object.freeze({
    setDefaultSnapshotSerializers: (): never => unavailableNodeApi("test.snapshot.setDefaultSnapshotSerializers"),
    setResolveSnapshotPath: (): never => unavailableNodeApi("test.snapshot.setResolveSnapshotPath"),
  });

  function run(options?: unknown): TestsStream {
    const opts: TestRunOptions = typeof options === "object" && options !== null ? parseRunOptions(options) : {};
    const stream = new TestsStream();
    const files = opts.files ?? [];
    const release = ports.retain();
    void (async () => {
      try {
        if (ports.runFiles !== undefined) {
          for await (const event of ports.runFiles(files, opts)) {
            stream.push(event);
          }
        }
        stream.push(null);
      } catch (error) {
        stream.destroy(error instanceof Error ? error : new Error(String(error)));
      } finally {
        release();
      }
    })();
    return stream;
  }

  const exportsObject = Object.assign(testFn, {
    default: testFn,
    test: testFn,
    describe: describeFn,
    it: itFn,
    suite: suiteFn,
    before,
    after,
    beforeEach,
    afterEach,
    skip: testFn.skip,
    todo: testFn.todo,
    only: testFn.only,
    mock: sharedMock,
    assert: nodeAssert,
    snapshot,
    run,
  });

  return exportsObject;
}

function parseRunOptions(input: object): TestRunOptions {
  const files: unknown = Reflect.get(input, "files");
  const globPatterns: unknown = Reflect.get(input, "globPatterns");
  const concurrency: unknown = Reflect.get(input, "concurrency");
  const only: unknown = Reflect.get(input, "only");
  const timeout: unknown = Reflect.get(input, "timeout");
  const patterns: unknown = Reflect.get(input, "testNamePatterns");
  const skipPatterns: unknown = Reflect.get(input, "testSkipPatterns");
  const cwd: unknown = Reflect.get(input, "cwd");
  const toRegexArray = (value: unknown): readonly RegExp[] | undefined => {
    if (value instanceof RegExp) return [value];
    if (typeof value === "string") return [new RegExp(value, "u")];
    if (Array.isArray(value)) {
      return value.flatMap(item => item instanceof RegExp ? [item] : typeof item === "string" ? [new RegExp(item, "u")] : []);
    }
    return undefined;
  };
  const testNamePatterns = toRegexArray(patterns);
  const testSkipPatterns = toRegexArray(skipPatterns);
  return {
    ...(Array.isArray(files) ? { files: files.filter((f): f is string => typeof f === "string") } : {}),
    ...(Array.isArray(globPatterns) ? { globPatterns: globPatterns.filter((g): g is string => typeof g === "string") } : {}),
    ...(typeof concurrency === "number" || typeof concurrency === "boolean" ? { concurrency } : {}),
    ...(typeof only === "boolean" ? { only } : {}),
    ...(typeof timeout === "number" ? { timeout } : {}),
    ...(testNamePatterns !== undefined ? { testNamePatterns } : {}),
    ...(testSkipPatterns !== undefined ? { testSkipPatterns } : {}),
    ...(typeof cwd === "string" ? { cwd } : {}),
  };
}

type StreamWaitResult =
  | { readonly done: false; readonly value: TestEvent }
  | { readonly done: true; readonly error?: Error };

/** Strictly-typed object-mode EventEmitter + AsyncIterable stream returned by `test.run()`. */
export class TestsStream extends EventEmitter {
  readonly #buffer: TestEvent[] = [];
  readonly #waiters: ((result: StreamWaitResult) => void)[] = [];
  #ended = false;
  #error: Error | undefined;

  push(event: TestEvent | null): boolean {
    if (this.#ended) return false;
    if (event === null) {
      this.#ended = true;
      for (const resolve of this.#waiters.splice(0)) resolve({ done: true });
      this.emit("end");
      this.emit("close");
      return false;
    }
    this.emit(event.type, event.data);
    this.emit("data", event);
    const waiter = this.#waiters.shift();
    if (waiter !== undefined) waiter({ done: false, value: event });
    else this.#buffer.push(event);
    return true;
  }

  destroy(error?: Error): this {
    if (this.#ended) return this;
    this.#ended = true;
    this.#error = error;
    for (const resolve of this.#waiters.splice(0)) {
      resolve(error !== undefined ? { done: true, error } : { done: true });
    }
    if (error !== undefined) this.emit("error", error);
    this.emit("close");
    return this;
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<TestEvent> {
    for (;;) {
      const next = this.#buffer.shift();
      if (next !== undefined) { yield next; continue; }
      if (this.#error !== undefined) throw this.#error;
      if (this.#ended) return;
      const result = await new Promise<StreamWaitResult>(resolve => {
        this.#waiters.push(resolve);
      });
      if (result.done) {
        if (result.error !== undefined) throw result.error;
        return;
      }
      yield result.value;
    }
  }

  compose(reporter: (source: AsyncIterable<TestEvent>) => AsyncIterable<string>): AsyncIterable<string> {
    return reporter(this);
  }
}
