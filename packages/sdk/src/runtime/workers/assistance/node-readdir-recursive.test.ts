import * as native from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { AssistanceOperation } from "../../protocol/assistance.js";
import type { AssistanceResult } from "../../protocol/assistance-reply.js";
import { createSyncFiles, createAsyncFiles } from "./node-files.js";
import { createAsyncContext } from "./async-context.js";

function linux(operation: AssistanceOperation): AssistanceResult {
  if (!["readdir", "readdir-entries", "stat"].includes(operation.kind) || !("path" in operation)) throw new Error(`Unexpected operation ${operation.kind}`);
  try {
    if (operation.kind === "readdir") return { kind: "names", names: native.readdirSync(operation.path) };
    if (operation.kind === "readdir-entries") {
      return { kind: "entries", entries: native.readdirSync(operation.path).map(name => ({ name, mode: native.lstatSync(join(operation.path, name)).mode })) };
    }
    const s = native.statSync(operation.path, { bigint: true });
    return { kind: "stat", stat: { dev: s.dev, ino: s.ino, nlink: s.nlink, size: s.size, blocks: s.blocks, mode: Number(s.mode), uid: Number(s.uid), gid: Number(s.gid), blksize: Number(s.blksize), atimeNs: s.atimeNs, mtimeNs: s.mtimeNs, ctimeNs: s.ctimeNs, details: null } };
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || typeof error.code !== "string" || !("errno" in error) || typeof error.errno !== "number") throw error;
    return { kind: "error", code: error.code, errno: -error.errno, syscall: operation.kind, path: operation.path, destination: null };
  }
}

/** React Router's build asks `readdir(dir, { recursive: true })`; it used to be refused as unsupported. */
it("lists a tree recursively as Node does, in all fs forms", async () => {
  const root = native.mkdtempSync(join(tmpdir(), "oxidevm-readdir-")), sync = createSyncFiles(linux, () => root);
  const async = createAsyncFiles(operation => Promise.resolve(linux(operation)), () => root, createAsyncContext(), () => () => {});
  try {
    native.mkdirSync(join(root, "a/deep"), { recursive: true });
    native.writeFileSync(join(root, "a/x.txt"), ""); native.writeFileSync(join(root, "a/deep/y.txt"), ""); native.writeFileSync(join(root, "b.txt"), "");
    native.mkdirSync(join(root, "empty"));
    native.symlinkSync(join(root, "a/deep"), join(root, "link")); native.symlinkSync(join(root, "absent"), join(root, "broken"));

    // a directory's own entries first, then each directory's entries in the order the directories were found
    const expected = ["a", "b.txt", "broken", "empty", "link", "a/deep", "a/x.txt", "link/y.txt", "a/deep/y.txt"];
    expect(sync.readdirSync(root, { recursive: true })).toEqual(expected);
    expect(await async.promises.readdir(root, { recursive: true })).toEqual(expected);
    expect(await new Promise((resolve, reject) => { async.readdir(root, { recursive: true }, (error: unknown, names: unknown) => { if (error === null) resolve(names); else reject(error instanceof Error ? error : new Error("readdir failed")); }); })).toEqual(expected);
    // the same set Node answers on this machine (Node's order within a directory is the file system's)
    expect(new Set(expected)).toEqual(new Set(native.readdirSync(root, { recursive: true, encoding: "utf8" })));

    // with file types the link stays a link, and what it leads to is listed under it
    const typed = sync.readdirSync(root, { recursive: true, withFileTypes: true });
    type Entry = { name: string; parentPath: string; isDirectory(): boolean; isSymbolicLink(): boolean };
    const shown = (entries: readonly (string | Entry)[]) => entries.map(entry => {
      if (typeof entry === "string") throw new Error("expected entries with file types");
      return `${entry.parentPath.slice(root.length)}/${entry.name}${entry.isDirectory() ? "/" : entry.isSymbolicLink() ? "@" : ""}`;
    });
    expect(shown(typed)).toEqual(["/a/", "/b.txt", "/broken@", "/empty/", "/link@", "/a/deep/", "/a/x.txt", "/link/y.txt", "/a/deep/y.txt"]);
    expect(new Set(shown(typed))).toEqual(new Set(shown(native.readdirSync(root, { recursive: true, withFileTypes: true }))));
    const typedCallback = await new Promise<(string | Entry)[]>((resolve, reject) => { async.readdir(root, { recursive: true, withFileTypes: true }, (error: unknown, entries: (string | Entry)[]) => { if (error === null) resolve(entries); else reject(error instanceof Error ? error : new Error("readdir failed")); }); });
    expect(shown(typedCallback)).toEqual(shown(typed));
    // Node 24's promise form with file types does not descend into a link to a directory; the sync and callback
    // forms do, and so does the promise form that returns names. Node 26.14 descends in this form too, so what
    // the host lists under the link is left out of the comparison with it.
    const typedPromise = await async.promises.readdir(root, { recursive: true, withFileTypes: true });
    expect(shown(typedPromise)).toEqual(["/a/", "/b.txt", "/broken@", "/empty/", "/link@", "/a/deep/", "/a/x.txt", "/a/deep/y.txt"]);
    const hostPromise = shown(await native.promises.readdir(root, { recursive: true, withFileTypes: true }));
    expect(new Set(shown(typedPromise))).toEqual(new Set(hostPromise.filter(entry => !entry.startsWith("/link/"))));

    expect(sync.readdirSync(join(root, "empty"), { recursive: true })).toEqual([]);
    expect(() => sync.readdirSync(join(root, "absent"), { recursive: true })).toThrow(/ENOENT/u);
    expect(sync.readdirSync(root, { recursive: false })).toEqual(["a", "b.txt", "broken", "empty", "link"]);
  } finally { native.rmSync(root, { recursive: true, force: true }); }
});
