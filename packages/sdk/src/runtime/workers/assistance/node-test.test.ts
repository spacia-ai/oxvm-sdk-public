import { describe, expect, it } from "vitest";
import { createNodeTest } from "./node-test.ts";
import { discoverTestFiles, runTestCli } from "./node-test-runner.ts";

describe("node:test runner and lifecycle", () => {
  it("runs describe/it suites with before/beforeEach/afterEach/after hooks, subtests, skip, todo, and plan", async () => {
    const output: string[] = [];
    const order: string[] = [];
    let exitCode = 0;
    let retained = 0;

    const mod = createNodeTest({
      writeStdout: text => { output.push(text); },
      setExitCode: code => { exitCode = code; },
      retain: () => { retained++; return () => { retained--; }; },
      schedule: cb => { queueMicrotask(cb); },
      defaultReporter: () => "tap",
    });

    await mod.describe("math", () => {
      mod.before(() => { order.push("before"); });
      mod.beforeEach(() => { order.push("beforeEach"); });
      mod.afterEach(() => { order.push("afterEach"); });
      mod.after(() => { order.push("after"); });

      void mod.it("adds", async (t: { plan(n: number): void; test(name: string, fn: () => void): Promise<void>; assert: { strictEqual(a: unknown, b: unknown): void } }) => {
        order.push("adds");
        t.plan(1);
        await t.test("nested", () => {
          order.push("nested");
          t.assert.strictEqual(1 + 1, 2);
        });
      });

      void mod.it.skip("ignored", () => { order.push("should-not-run"); });
      void mod.it.todo("later");
    });

    const joined = output.join("");
    expect(exitCode).toBe(0);
    expect(retained).toBe(0);
    expect(order).toEqual(["before", "beforeEach", "adds", "beforeEach", "nested", "afterEach", "afterEach", "after"]);
    expect(joined).toContain("TAP version 13");
    expect(joined).toContain("ok 1 - adds");
    expect(joined).toContain("# SKIP");
    expect(joined).toContain("# TODO");
    expect(joined).toContain("# fail 0");
  });

  it("sets exitCode=1 on failing assertions and enforces only filtering", async () => {
    const output: string[] = [];
    let exitCode = 0;
    const mod = createNodeTest({
      writeStdout: text => { output.push(text); },
      setExitCode: code => { exitCode = code; },
      retain: () => () => {},
      schedule: cb => { queueMicrotask(cb); },
      defaultReporter: () => "spec",
    });

    void mod.test("skipped-by-only", () => { throw new Error("should be skipped"); });
    await mod.test.only("focused-fail", (t: { assert: { strictEqual(a: unknown, b: unknown): void } }) => {
      t.assert.strictEqual(1, 2);
    });

    expect(exitCode).toBe(1);
    expect(output.join("")).toContain("✖ focused-fail");
    expect(output.join("")).toContain("ℹ skipped 1");
  });

  it("discovers Node 24 .js and .ts test files while skipping node_modules and executes CLI runs", async () => {
    const files = new Map<string, "dir" | "file">([
      ["/workspace", "dir"],
      ["/workspace/a.test.ts", "file"],
      ["/workspace/b-test.mjs", "file"],
      ["/workspace/helper.ts", "file"],
      ["/workspace/test", "dir"],
      ["/workspace/test/unit.cjs", "file"],
      ["/workspace/node_modules", "dir"],
      ["/workspace/node_modules/pkg.test.js", "file"],
    ]);
    const fs = {
      readdirSync(dir: string): string[] {
        const prefix = dir.endsWith("/") ? dir : `${dir}/`;
        const names = new Set<string>();
        for (const path of files.keys()) {
          if (!path.startsWith(prefix)) continue;
          const rest = path.slice(prefix.length);
          const first = rest.split("/")[0];
          if (first !== undefined && first !== "") names.add(first);
        }
        return [...names];
      },
      statSync(path: string) {
        const kind = files.get(path);
        if (kind === undefined) return undefined;
        return { isFile: () => kind === "file", isDirectory: () => kind === "dir" };
      },
    };

    const found = discoverTestFiles("/workspace", [], fs);
    expect(found).toEqual(["/workspace/a.test.ts", "/workspace/b-test.mjs", "/workspace/test/unit.cjs"]);

    const out: string[] = [];
    let code = 0;
    await runTestCli([], { reporter: "tap" }, {
      cwd: () => "/workspace",
      fs,
      runFile: file => Promise.resolve({ exitCode: file.endsWith("unit.cjs") ? 1 : 0, stdout: "", stderr: "", durationMs: 2 }),
      writeStdout: text => { out.push(text); },
      writeStderr: () => {},
      setExitCode: next => { code = next; },
      env: {},
    });
    expect(code).toBe(1);
    expect(out.join("")).toContain("ok 1 - a.test.ts");
    expect(out.join("")).toContain("not ok 3 - test/unit.cjs");
  });
});
