import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readlink, rename, symlink } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { nativeArguments } from "../native-node-api/launch-context.js";
import { createLocalModuleLoader, type LocalModuleFiles } from "./module-loader.js";
import { toolchain } from "./node-module.test-support.js";
import { validateNodeEnvironment } from "./node-process.js";
import { runNodeEntry } from "./process-entry.js";

const temporary: string[] = [];
afterEach(() => { for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function directory(): string {
  const dir = mkdtempSync(join(process.cwd(), ".preload-oracle-"));
  temporary.push(dir);
  return dir;
}
const data = (body: string) => "data:text/javascript," + encodeURIComponent(body);

/** Both loaders use the same local files. The SDK test supplies the filesystem built-ins through its usual module table. */
async function assisted(argv: string[], cwd: string, tmpdir = cwd, env: Record<string, string> = {}) {
  const parsed = nativeArguments(["node", ...argv]);
  if (parsed.kind !== "file") throw new Error("Expected file invocation");
  const options = validateNodeEnvironment(env, parsed.entry, parsed.execArgv), tools = await toolchain();
  const files: LocalModuleFiles = {
    resolve: (name, parent) => name.startsWith("file:") ? fileURLToPath(name) : resolve(parent, "..", name),
    read(path) { return { format: path.endsWith(".cjs") ? "commonjs" : "module", source: readFileSync(path, "utf8") }; },
  };
  const loader = createLocalModuleLoader(tools.compiler, tools.system, files, {
    fs: { appendFileSync }, "fs/promises": { lstat, mkdir, mkdtemp, readlink, rename, symlink },
    path: { basename, join, resolve: (...parts: string[]) => resolve(cwd, ...parts) }, os: { tmpdir: () => tmpdir },
  }, cwd);
  await runNodeEntry({ kind: "file", path: resolve(cwd, parsed.entry) }, options, loader, files, { run: callback => callback() }, () => {});
}
function node(argv: string[], cwd: string, environment: Record<string, string> = {}) {
  const child = spawnSync(process.execPath, argv, { cwd, env: { ...process.env, NODE_OPTIONS: "", ...environment }, encoding: "utf8", timeout: 10_000 });
  if (child.error !== undefined) throw child.error;
  return child;
}

it.each(["main.mjs", "main.cjs"])("matches Node's require phase, awaited imports, cache and main identity for %s", async entry => {
  const cwd = directory(), trace = join(cwd, "trace"), output = JSON.stringify(trace);
  writeFileSync(join(cwd, "one.cjs"), `require('node:fs').appendFileSync(${output}, 'one:' + module.parent.id + '\\n');`);
  writeFileSync(join(cwd, "two.cjs"), `require('node:fs').appendFileSync(${output}, 'two:' + typeof require.main + '\\n');`);
  const first = data(`import { appendFileSync } from 'node:fs'; const { basename } = await import('node:path'); appendFileSync(${output}, basename('/a/first') + ':' + import.meta.url + '\\n');`);
  const second = data(`import { appendFileSync } from 'node:fs'; await Promise.resolve(); appendFileSync(${output}, 'second\\n');`);
  writeFileSync(join(cwd, entry), entry.endsWith(".mjs")
    ? `import { appendFileSync } from 'node:fs'; appendFileSync(${output}, 'main:' + import.meta.main);`
    : `require('node:fs').appendFileSync(${output}, 'main:' + [module.id, module.parent === undefined, require.main === module].join(','));`);
  const argv = ["--import=" + first, "-r", "./two.cjs", "--import", second, "--import=" + first, entry];
  const env = { NODE_OPTIONS: "--require ./one.cjs" };
  const real = node(argv, cwd, env);
  expect([real.status, real.stderr]).toEqual([0, ""]);
  const expected = readFileSync(trace, "utf8");
  expect(expected.startsWith("one:internal/preload\ntwo:undefined\nfirst:" + first + "\nsecond\nmain:")).toBe(true);
  rmSync(trace);
  await assisted(argv, cwd, cwd, env);
  expect(readFileSync(trace, "utf8")).toBe(expected);
});

it("stops at a rejected top-level await before the next preload or main", async () => {
  const cwd = directory(), trace = join(cwd, "trace");
  const write = `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(trace)}, 'ran');`;
  writeFileSync(join(cwd, "main.mjs"), write);
  const argv = ["--import=" + data("await Promise.reject(new Error('preload stopped'));"), "--import=" + data(write), "main.mjs"];
  const real = node(argv, cwd);
  expect(real.status).toBe(1);
  expect(real.stderr).toContain("Error: preload stopped");
  expect(existsSync(trace)).toBe(false);
  await expect(assisted(argv, cwd)).rejects.toThrow("preload stopped");
  expect(existsSync(trace)).toBe(false);
});

it("gives a require hook the preload's parent URL, original UTF-8 bytes and the real file entry", async () => {
  const cwd = directory(), trace = join(cwd, "trace");
  const body = "const name = 'π+%';\n", url = data(body);
  writeFileSync(join(cwd, "hook.cjs"), `
const fs = require('node:fs'), write = row => fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify(row) + '\\n');
require('node:module').registerHooks({
  resolve(specifier, context, next) {
    const r = next(specifier, context);
    write(['resolve', specifier, context.parentURL, r.url, r.format]);
    return r;
  },
  load(url, context, next) {
    const r = next(url, context);
    write(['load', url, context.format, r.format, new TextDecoder().decode(r.source)]);
    return r;
  }
});`);
  writeFileSync(join(cwd, "main.mjs"), "export {};\n");
  const argv = ["--import=" + url, "-r", "./hook.cjs", "main.mjs"];
  const real = node(argv, cwd);
  expect([real.status, real.stderr]).toEqual([0, ""]);
  const expected = readFileSync(trace, "utf8");
  expect(expected).toContain(JSON.stringify(body));
  rmSync(trace);
  await assisted(argv, cwd);
  expect(readFileSync(trace, "utf8")).toBe(expected);
});

it("runs the Android argv bytes against Node for a new, existing, or invalid workspace link", async () => {
  const vectors = readFileSync(new URL("../../protocol/node-options.vectors.tsv", import.meta.url), "utf8");
  const row = vectors.split("\n").find(line => line.includes(" /data/local/tmp/oxidevm-site-maker/runner-assets/runner.mjs "));
  const token = row?.split("\t")[3]?.split(" ")[0];
  if (token === undefined || token === "") throw new Error("Missing Android preload vector");
  const option = decodeURIComponent(token);
  expect(createHash("sha256").update(option).digest("hex")).toBe("b7e4bb475f37c76f492805430f87694d0dc5b452b3031fc5a76fc3a852492bd9");
  const base = directory();
  for (const state of ["absent", "directory", "correct-link", "wrong-link", "file"]) {
    for (const engine of ["node", "sdk"]) {
      const cwd = join(base, engine + "-" + state), alias = join(cwd, "tmp"), observed = join(cwd, "ran");
      const temp = cwd + "-private-tmp", target = join(temp, "site-maker");
      mkdirSync(cwd);
      mkdirSync(temp);
      if (state === "directory") { mkdirSync(alias); writeFileSync(join(alias, "keep"), "original"); }
      if (state === "correct-link" || state === "wrong-link") symlinkSync(state === "correct-link" ? target : base, alias);
      if (state === "file") writeFileSync(alias, "original");
      writeFileSync(join(cwd, "runner.mjs"), `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(observed)}, 'ran');`);
      const argv = [option, "runner.mjs", cwd], failure = state === "file" ? "Expected a Site Maker temporary directory." :
        state === "wrong-link" ? "Unexpected Site Maker temporary directory link." : undefined;
      if (engine === "node") {
        const real = node(argv, cwd, { TMPDIR: temp });
        expect(real.status).toBe(failure === undefined ? 0 : 1);
        if (failure !== undefined) expect(real.stderr).toContain("Error: " + failure);
      } else if (failure === undefined) await assisted(argv, cwd, temp);
      else await expect(assisted(argv, cwd, temp)).rejects.toThrow(failure);
      const backups = readdirSync(cwd).filter(name => name.startsWith(".site-maker-previous-tmp-"));
      expect(backups).toHaveLength(state === "directory" ? 1 : 0);
      for (const name of backups) expect(readFileSync(join(cwd, name, "tmp/keep"), "utf8")).toBe("original");
      expect(existsSync(observed)).toBe(failure === undefined);
      if (state === "file") expect(readFileSync(alias, "utf8")).toBe("original");
      else expect(readlinkSync(alias)).toBe(state === "wrong-link" ? base : target);
      expect(lstatSync(target).mode & 0o777).toBe(0o700);
    }
  }
});

it("applies an ESM preload's registered load hook to the next data module", async () => {
  const cwd = directory(), trace = join(cwd, "trace");
  const hook = data(`export async function load(url, context, next) {
    const result = await next(url, context);
    if (!url.startsWith("data:")) return result;
    return { ...result, source: new TextDecoder().decode(result.source).replace("'before'", "'after'") };
  }`);
  const first = data(`import { register } from 'node:module'; register(${JSON.stringify(hook)});`);
  const second = data(`import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(trace)}, 'before');`);
  writeFileSync(join(cwd, "main.mjs"), "export {};");
  const argv = ["--no-warnings", "--import=" + first, "--import=" + second, "main.mjs"];
  const real = node(argv, cwd);
  expect([real.status, real.stderr]).toEqual([0, ""]);
  expect(readFileSync(trace, "utf8")).toBe("after");
  rmSync(trace);
  await assisted(argv, cwd);
  expect(readFileSync(trace, "utf8")).toBe("after");
});
