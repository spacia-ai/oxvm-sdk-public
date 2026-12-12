import { nodeAssert } from "./node-assert.ts";
import { MockTracker } from "./node-test-mock.ts";
import type { TestEvent, TestSummaryCounts } from "./node-test-reporters.ts";

export type TestFn = (context: TestContext, done?: (error?: unknown) => void) => unknown;
export type HookFn = (context: TestContext, done?: (error?: unknown) => void) => unknown;

export interface TestOptions {
  readonly concurrency?: number | boolean;
  readonly only?: boolean;
  readonly skip?: boolean | string;
  readonly todo?: boolean | string;
  readonly timeout?: number;
  readonly signal?: AbortSignal;
  readonly plan?: number;
}

export interface TestRunnerConfig {
  readonly only?: boolean;
  readonly testNamePatterns?: readonly RegExp[];
  readonly testSkipPatterns?: readonly RegExp[];
  readonly timeout?: number;
  readonly filePath?: string;
}

export interface TestContext {
  readonly name: string;
  readonly fullName: string;
  readonly filePath: string | undefined;
  readonly signal: AbortSignal;
  readonly assert: typeof nodeAssert;
  readonly mock: MockTracker;
  diagnostic(message: string): void;
  plan(count: number): void;
  skip(message?: string): void;
  todo(message?: string): void;
  test(name?: unknown, options?: unknown, fn?: unknown): Promise<void>;
  describe(name?: unknown, options?: unknown, fn?: unknown): Promise<void>;
  it(name?: unknown, options?: unknown, fn?: unknown): Promise<void>;
  before(fn?: unknown, options?: unknown): void;
  after(fn?: unknown, options?: unknown): void;
  beforeEach(fn?: unknown, options?: unknown): void;
  afterEach(fn?: unknown, options?: unknown): void;
}

interface ParsedTestArgs {
  readonly name: string;
  readonly options: TestOptions;
  readonly fn: TestFn | undefined;
}

function toError(value: unknown): Error {
  if (value instanceof Error) return value;
  if (typeof value === "string") return new Error(value);
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint" || value === null || value === undefined) return new Error(String(value));
  return new Error(Object.prototype.toString.call(value));
}

export function wrapTestFn(candidate: unknown): TestFn | undefined {
  if (typeof candidate !== "function") return undefined;
  if (candidate.length >= 2) {
    return (ctx: TestContext, done?: (error?: unknown) => void): unknown => Reflect.apply(candidate, undefined, [ctx, done]);
  }
  return (ctx: TestContext): unknown => Reflect.apply(candidate, undefined, [ctx]);
}

export function parseTestArgs(nameArg?: unknown, optionsArg?: unknown, fnArg?: unknown): ParsedTestArgs {
  let name = "<anonymous>";
  let options: TestOptions = {};
  let fn: TestFn | undefined;

  if (typeof nameArg === "function") {
    fn = wrapTestFn(nameArg);
    name = nameArg.name || "<anonymous>";
  } else if (typeof nameArg === "object" && nameArg !== null) {
    options = extractOptions(nameArg);
    if (typeof optionsArg === "function") {
      fn = wrapTestFn(optionsArg);
      name = optionsArg.name || "<anonymous>";
    }
  } else {
    if (typeof nameArg === "string") name = nameArg;
    if (typeof optionsArg === "function") {
      fn = wrapTestFn(optionsArg);
    } else if (typeof optionsArg === "object" && optionsArg !== null) {
      options = extractOptions(optionsArg);
      fn = wrapTestFn(fnArg);
    } else {
      fn = wrapTestFn(fnArg);
    }
  }
  return { name, options, fn };
}

function extractOptions(input: object): TestOptions {
  const concurrency: unknown = Reflect.get(input, "concurrency");
  const only: unknown = Reflect.get(input, "only");
  const skip: unknown = Reflect.get(input, "skip");
  const todo: unknown = Reflect.get(input, "todo");
  const timeout: unknown = Reflect.get(input, "timeout");
  const signal: unknown = Reflect.get(input, "signal");
  const plan: unknown = Reflect.get(input, "plan");
  return {
    ...(typeof concurrency === "number" || typeof concurrency === "boolean" ? { concurrency } : {}),
    ...(typeof only === "boolean" ? { only } : {}),
    ...(typeof skip === "boolean" || typeof skip === "string" ? { skip } : {}),
    ...(typeof todo === "boolean" || typeof todo === "string" ? { todo } : {}),
    ...(typeof timeout === "number" ? { timeout } : {}),
    ...(signal instanceof AbortSignal ? { signal } : {}),
    ...(typeof plan === "number" ? { plan } : {}),
  };
}

export interface TestNode {
  readonly name: string;
  readonly fullName: string;
  readonly nesting: number;
  readonly isSuite: boolean;
  readonly options: TestOptions;
  readonly fn: TestFn | undefined;
  readonly children: TestNode[];
  readonly beforeHooks: HookFn[];
  readonly afterHooks: HookFn[];
  readonly beforeEachHooks: HookFn[];
  readonly afterEachHooks: HookFn[];
}

export function createTestNode(
  name: string,
  parentFullName: string,
  nesting: number,
  isSuite: boolean,
  options: TestOptions,
  fn: TestFn | undefined,
): TestNode {
  return {
    name,
    fullName: parentFullName === "" ? name : `${parentFullName} > ${name}`,
    nesting,
    isSuite,
    options,
    fn,
    children: [],
    beforeHooks: [],
    afterHooks: [],
    beforeEachHooks: [],
    afterEachHooks: [],
  };
}

function invokeWithDone(fn: TestFn, ctx: TestContext): Promise<void> {
  if (fn.length >= 2) {
    return new Promise<void>((resolve, reject) => {
      let finished = false;
      const done = (error?: unknown): void => {
        if (finished) return;
        finished = true;
        if (error !== undefined && error !== null) reject(toError(error));
        else resolve();
      };
      try {
        const result = fn(ctx, done);
        if (result instanceof Promise) {
          void result.then(() => { /* wait for done */ }, (error: unknown) => { done(error); });
        }
      } catch (error) {
        done(error);
      }
    });
  }
  return Promise.resolve().then(() => fn(ctx)).then(() => undefined);
}

function withTimeout(work: Promise<void>, timeoutMs: number | undefined, controller: AbortController): Promise<void> {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return work;
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      const error = new Error(`test timed out after ${String(timeoutMs)}ms`);
      controller.abort(error);
      reject(error);
    }, timeoutMs);
    void work.then(
      () => { clearTimeout(timer); resolve(); },
      (error: unknown) => { clearTimeout(timer); reject(toError(error)); },
    );
  });
}

function matchesPatterns(fullName: string, config: TestRunnerConfig): boolean {
  if (config.testNamePatterns !== undefined && config.testNamePatterns.length > 0) {
    if (!config.testNamePatterns.some(pattern => pattern.test(fullName))) return false;
  }
  if (config.testSkipPatterns !== undefined && config.testSkipPatterns.length > 0) {
    if (config.testSkipPatterns.some(pattern => pattern.test(fullName))) return false;
  }
  return true;
}

function makeRootHookContext(filePath: string | undefined): TestContext {
  return {
    name: "root",
    fullName: "root",
    filePath,
    signal: new AbortController().signal,
    assert: nodeAssert,
    mock: new MockTracker(),
    diagnostic() {},
    plan() {},
    skip() {},
    todo() {},
    test: () => Promise.resolve(),
    describe: () => Promise.resolve(),
    it: () => Promise.resolve(),
    before() {},
    after() {},
    beforeEach() {},
    afterEach() {},
  };
}

export async function runTestTree(
  root: TestNode,
  config: TestRunnerConfig,
  emit: (event: TestEvent) => void,
): Promise<{ readonly success: boolean; readonly counts: TestSummaryCounts; readonly durationMs: number }> {
  const startAll = performance.now();
  const counts = { tests: 0, suites: 0, passed: 0, failed: 0, cancelled: 0, skipped: 0, todo: 0, topLevel: 0 };

  async function executeNode(
    node: TestNode,
    testNumber: number,
    inheritedBeforeEach: readonly HookFn[],
    inheritedAfterEach: readonly HookFn[],
    onlyActive: boolean,
  ): Promise<boolean> {
    const fileField = config.filePath !== undefined ? { file: config.filePath } : {};
    if (node.nesting === 0) counts.topLevel++;
    const started = performance.now();
    const initialSkip = node.options.skip;
    const initialTodo = node.options.todo;
    let skipReason: string | boolean | undefined = initialSkip;
    const todoReason: string | boolean | undefined = initialTodo;

    if (onlyActive && node.options.only !== true && !node.isSuite) {
      skipReason ??= "'only' option not set";
    }
    if (!node.isSuite && !matchesPatterns(node.fullName, config)) {
      skipReason ??= "test name does not match pattern";
    }

    if (skipReason !== undefined && skipReason !== false) {
      if (node.isSuite) counts.suites++;
      else { counts.tests++; counts.skipped++; }
      emit({
        type: "test:pass",
        data: { name: node.name, nesting: node.nesting, testNumber, details: { duration_ms: 0, ...(node.isSuite ? { type: "suite" as const } : {}) }, skip: skipReason, ...fileField },
      });
      return true;
    }

    if (todoReason !== undefined && todoReason !== false && node.fn === undefined) {
      counts.tests++;
      counts.todo++;
      emit({
        type: "test:pass",
        data: { name: node.name, nesting: node.nesting, testNumber, details: { duration_ms: 0 }, todo: todoReason, ...fileField },
      });
      return true;
    }

    emit({ type: "test:start", data: { name: node.name, nesting: node.nesting, ...fileField } });

    const controller = new AbortController();
    const mock = new MockTracker();
    let plannedCount: number | undefined = node.options.plan;
    let runtimeSkip: string | true | undefined;
    let runtimeTodo: string | true | undefined = todoReason !== undefined && todoReason !== false ? todoReason : undefined;
    let actualSubtests = 0;
    let childPass = true;
    let runtimeError: unknown;
    const dynamicChildren: Promise<void>[] = [];

    const ctx: TestContext = {
      name: node.name,
      fullName: node.fullName,
      filePath: config.filePath,
      signal: controller.signal,
      assert: nodeAssert,
      mock,
      diagnostic(message: string): void {
        emit({ type: "test:diagnostic", data: { message, nesting: node.nesting, ...fileField } });
      },
      plan(count: number): void { plannedCount = count; },
      skip(message?: string): void { runtimeSkip = message ?? true; },
      todo(message?: string): void { runtimeTodo = message ?? true; },
      test(name?: unknown, options?: unknown, fn?: unknown): Promise<void> {
        const parsed = parseTestArgs(name, options, fn);
        const child = createTestNode(parsed.name, node.fullName, node.nesting + 1, false, parsed.options, parsed.fn);
        const index = ++actualSubtests;
        const job = executeNode(child, index, [...inheritedBeforeEach, ...node.beforeEachHooks], [...node.afterEachHooks, ...inheritedAfterEach], onlyActive).then(ok => {
          if (!ok) childPass = false;
        });
        dynamicChildren.push(job);
        return job;
      },
      describe(name?: unknown, options?: unknown, fn?: unknown): Promise<void> {
        const parsed = parseTestArgs(name, options, fn);
        const child = createTestNode(parsed.name, node.fullName, node.nesting + 1, true, parsed.options, parsed.fn);
        const index = ++actualSubtests;
        const job = executeNode(child, index, [...inheritedBeforeEach, ...node.beforeEachHooks], [...node.afterEachHooks, ...inheritedAfterEach], onlyActive).then(ok => {
          if (!ok) childPass = false;
        });
        dynamicChildren.push(job);
        return job;
      },
      it(name?: unknown, options?: unknown, fn?: unknown): Promise<void> {
        return ctx.test(name, options, fn);
      },
      before(fn?: unknown): void { const wrapped = wrapTestFn(fn); if (wrapped !== undefined) node.beforeHooks.push(wrapped); },
      after(fn?: unknown): void { const wrapped = wrapTestFn(fn); if (wrapped !== undefined) node.afterHooks.push(wrapped); },
      beforeEach(fn?: unknown): void { const wrapped = wrapTestFn(fn); if (wrapped !== undefined) node.beforeEachHooks.push(wrapped); },
      afterEach(fn?: unknown): void { const wrapped = wrapTestFn(fn); if (wrapped !== undefined) node.afterEachHooks.push(wrapped); },
    };

    try {
      if (!node.isSuite) {
        for (const hook of inheritedBeforeEach) await invokeWithDone(hook, ctx);
      }
      if (node.fn !== undefined) {
        await withTimeout(invokeWithDone(node.fn, ctx), node.options.timeout ?? config.timeout, controller);
      }
      if (node.children.length > 0) {
        const childOnly = onlyActive || node.children.some(c => c.options.only === true);
        for (const hook of node.beforeHooks) await invokeWithDone(hook, ctx);
        const nextBeforeEach = [...inheritedBeforeEach, ...node.beforeEachHooks];
        const nextAfterEach = [...node.afterEachHooks, ...inheritedAfterEach];
        let childIndex = 0;
        for (const child of node.children) {
          childIndex++;
          actualSubtests++;
          const ok = await executeNode(child, childIndex, nextBeforeEach, nextAfterEach, childOnly);
          if (!ok) childPass = false;
        }
        for (const hook of node.afterHooks) await invokeWithDone(hook, ctx);
      }
      if (dynamicChildren.length > 0) await Promise.all(dynamicChildren);
      if (plannedCount !== undefined && actualSubtests !== plannedCount) {
        throw new Error(`test plan != count: expected ${String(plannedCount)} subtests, ran ${String(actualSubtests)}`);
      }
    } catch (error) {
      runtimeError = error;
    } finally {
      if (!node.isSuite) {
        for (const hook of inheritedAfterEach) {
          try { await invokeWithDone(hook, ctx); }
          catch (hookError) { runtimeError ??= hookError; }
        }
      }
      mock.restoreAll();
    }

    const durationMs = performance.now() - started;
    if (node.isSuite) counts.suites++;
    else counts.tests++;

    const passed = runtimeError === undefined && childPass;
    if (runtimeSkip !== undefined) {
      if (!node.isSuite) counts.skipped++;
      emit({
        type: "test:pass",
        data: { name: node.name, nesting: node.nesting, testNumber, details: { duration_ms: durationMs, ...(node.isSuite ? { type: "suite" as const } : {}) }, skip: runtimeSkip, ...fileField },
      });
      return true;
    }
    if (runtimeTodo !== undefined) {
      if (!node.isSuite) counts.todo++;
      emit({
        type: "test:pass",
        data: { name: node.name, nesting: node.nesting, testNumber, details: { duration_ms: durationMs }, todo: runtimeTodo, ...fileField },
      });
      return true;
    }
    if (passed) {
      if (!node.isSuite) counts.passed++;
      emit({
        type: "test:pass",
        data: { name: node.name, nesting: node.nesting, testNumber, details: { duration_ms: durationMs, ...(node.isSuite ? { type: "suite" as const } : {}) }, ...fileField },
      });
      return true;
    }
    if (!node.isSuite) counts.failed++;
    emit({
      type: "test:fail",
      data: { name: node.name, nesting: node.nesting, testNumber, details: { duration_ms: durationMs, error: runtimeError ?? new Error("subtest failed"), ...(node.isSuite ? { type: "suite" as const } : {}) }, ...fileField },
    });
    return false;
  }

  let overallPass = true;
  const rootOnly = config.only === true || root.children.some(c => c.options.only === true);
  for (const hook of root.beforeHooks) {
    try { await invokeWithDone(hook, makeRootHookContext(config.filePath)); }
    catch (error) { overallPass = false; emit({ type: "test:fail", data: { name: "before", nesting: 0, testNumber: 0, details: { duration_ms: 0, error } } }); }
  }
  let idx = 0;
  for (const child of root.children) {
    idx++;
    const ok = await executeNode(child, idx, root.beforeEachHooks, root.afterEachHooks, rootOnly);
    if (!ok) overallPass = false;
  }
  for (const hook of root.afterHooks) {
    try { await invokeWithDone(hook, makeRootHookContext(config.filePath)); }
    catch (error) { overallPass = false; emit({ type: "test:fail", data: { name: "after", nesting: 0, testNumber: 0, details: { duration_ms: 0, error } } }); }
  }
  const durationMs = performance.now() - startAll;
  emit({ type: "test:summary", data: { success: overallPass, counts, duration_ms: durationMs, ...(config.filePath !== undefined ? { file: config.filePath } : {}) } });
  return { success: overallPass, counts, durationMs };
}
