import { expect, it } from "vitest";
import { nativeArguments } from "./launch-context.js";

it("keeps execution flags separate from project arguments and rejects unqualified flags", () => {
  expect(nativeArguments(["node", "--enable-source-maps", "build.cjs", "--custom"])).toEqual({ kind: "file", entry: "build.cjs", execArgv: ["--enable-source-maps"], args: ["--custom"] });
  expect(() => nativeArguments(["node", "--import", "hook.mjs", "build.cjs"])).toThrow();
  expect(() => nativeArguments(["node", "--require", "patch.cjs"])).toThrow();
});

it("carries the implemented execution options of a Node launch, and source-map flags only for Bun (ADR 0026, 1.11)", () => {
  expect(nativeArguments(["node", "-r", "dotenv/config", "--no-warnings", "-C", "dev", "--enable-source-maps", "--enable-source-maps", "server.js", "-r", "x"]))
    .toEqual({ kind: "file", entry: "server.js", execArgv: ["-r", "dotenv/config", "--no-warnings", "-C", "dev", "--enable-source-maps", "--enable-source-maps"], args: ["-r", "x"] });
  expect(nativeArguments(["bun", "--enable-source-maps", "server.js"], "bun")).toEqual({ kind: "file", entry: "server.js", execArgv: ["--enable-source-maps"], args: [] });
  expect(() => nativeArguments(["bun", "-r", "x", "server.js"], "bun")).toThrow();
});

it("retains the script spelling independently of its canonical code identity", () => {
  expect(nativeArguments(["node", "/usr/bin/npm", "run", "dev"]))
    .toEqual({ kind: "file", entry: "/usr/bin/npm", execArgv: [], args: ["run", "dev"] });
});

it("parses inline eval, print, and option terminators without leaking -- into execArgv", () => {
  expect(nativeArguments(["node", "-e", "console.log(1)", "arg1", "--arg2"]))
    .toEqual({ kind: "eval", code: "console.log(1)", print: false, execArgv: ["-e", "console.log(1)"], args: ["arg1", "--arg2"] });
  expect(nativeArguments(["node", "-p", "1+2", "--", "-x", "y"]))
    .toEqual({ kind: "eval", code: "1+2", print: true, execArgv: ["-p", "1+2"], args: ["-x", "y"] });
  expect(nativeArguments(["node", "--no-warnings", "--", "main.js", "-x"]))
    .toEqual({ kind: "file", entry: "main.js", execArgv: ["--no-warnings"], args: ["-x"] });
  expect(() => nativeArguments(["bun", "-e", "1+2"], "bun")).toThrow();
  expect(() => nativeArguments(["node", "-p"])).toThrow();
});

it("keeps the original preload bytes, runner and trailing arguments separate", () => {
  const preload = "--import=data:text/javascript,globalThis.x='%E2%82%AC%2B%25'";
  expect(nativeArguments(["/apk/lib/node.so", preload, "./runner.mjs", "/workspace", "--import=tail"]))
    .toEqual({ kind: "file", entry: "./runner.mjs", execArgv: [preload], args: ["/workspace", "--import=tail"] });
});

it("parses node --test runner flags and trailing file targets while keeping Bun refused", () => {
  expect(nativeArguments(["node", "--test", "--test-reporter=tap", "--test-only", "a.test.js", "b.test.ts"]))
    .toEqual({ kind: "test", execArgv: ["--test", "--test-reporter=tap", "--test-only"], args: ["a.test.js", "b.test.ts"] });
  expect(nativeArguments(["node", "--test", "--test-name-pattern", "math", "--test-timeout=5000"]))
    .toEqual({ kind: "test", execArgv: ["--test", "--test-name-pattern", "math", "--test-timeout=5000"], args: [] });
  expect(() => nativeArguments(["bun", "--test"], "bun")).toThrow();
});
