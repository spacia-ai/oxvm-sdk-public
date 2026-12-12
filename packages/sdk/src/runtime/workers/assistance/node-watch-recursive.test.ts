import { Buffer } from "buffer";
import { describe, expect, it, vi } from "vitest";
import type { AssistanceResult } from "../../protocol/assistance-reply.ts";
import { createAsyncContext } from "./async-context.ts";
import { createNodeWatchers } from "./node-watch.ts";

interface FakeNode {
  readonly kind: "dir" | "file" | "symlink";
  readonly children?: Map<string, FakeNode>;
}

const MODE_DIR = 0o040755;
const MODE_FILE = 0o100644;
const MODE_LINK = 0o120777;

function createFakeFs(initial: FakeNode, maxWatches = 8192) {
  const handlesByPath = new Map<string, number>();
  const refs = new Map<number, number>();
  let nextHandle = 1;
  const pending: PromiseWithResolvers<AssistanceResult>[] = [];
  const failures: unknown[] = [];

  function resolveNode(path: string): FakeNode | undefined {
    const parts = path.split("/").filter(Boolean);
    let current: FakeNode | undefined = initial;
    for (const part of parts) {
      if (current?.kind !== "dir") return undefined;
      current = current.children?.get(part);
    }
    return current;
  }

  const io = {
    callSync(operation: { readonly kind: string; readonly path?: string; readonly watch?: number }): AssistanceResult {
      if (operation.kind === "lstat") {
        const node = resolveNode(operation.path ?? "");
        if (node === undefined) return { kind: "error", code: "ENOENT", errno: 2, syscall: "lstat", path: operation.path ?? null, destination: null };
        const mode = node.kind === "dir" ? MODE_DIR : node.kind === "symlink" ? MODE_LINK : MODE_FILE;
        return { kind: "stat", stat: { dev: 1n, ino: 1n, nlink: 1n, size: 0n, blocks: 0n, mode, uid: 0, gid: 0, blksize: 4096, atimeNs: 0n, mtimeNs: 0n, ctimeNs: 0n, details: null } };
      }
      if (operation.kind === "readdir-entries") {
        const node = resolveNode(operation.path ?? "");
        if (node?.kind !== "dir") return { kind: "error", code: "ENOTDIR", errno: 20, syscall: "readdir", path: operation.path ?? null, destination: null };
        const entries = [...(node.children?.entries() ?? [])].map(([name, child]) => ({
          name,
          mode: child.kind === "dir" ? MODE_DIR : child.kind === "symlink" ? MODE_LINK : MODE_FILE,
        }));
        return { kind: "entries", entries };
      }
      if (operation.kind === "watch-add") {
        const path = operation.path ?? "";
        if (resolveNode(path) === undefined) return { kind: "error", code: "ENOENT", errno: 2, syscall: "watch", path, destination: null };
        let handle = handlesByPath.get(path);
        if (handle === undefined) {
          if (refs.size >= maxWatches) return { kind: "error", code: "ENOSPC", errno: 28, syscall: "watch", path, destination: null };
          handle = nextHandle++;
          handlesByPath.set(path, handle);
        }
        refs.set(handle, (refs.get(handle) ?? 0) + 1);
        return { kind: "watch-opened", watch: handle };
      }
      if (operation.kind === "watch-remove") {
        const watch = operation.watch ?? 0;
        const count = refs.get(watch) ?? 0;
        if (count <= 0) return { kind: "error", code: "EINVAL", errno: 22, syscall: "watch-remove", path: null, destination: null };
        if (count === 1) refs.delete(watch);
        else refs.set(watch, count - 1);
        return { kind: "unit" };
      }
      throw new Error(`Unexpected op ${operation.kind}`);
    },
    call(): Promise<AssistanceResult> {
      const reply = Promise.withResolvers<AssistanceResult>();
      pending.push(reply);
      return reply.promise;
    },
    retain() { return () => {}; },
    fail(error: unknown) { failures.push(error); },
  };

  return { io, handlesByPath, refs, pending, failures };
}

describe("fs.watch({ recursive: true })", () => {
  it("watches nested subdirectories, skips symlinks, tracks dynamic subdirs, and cleans up handles on close", async () => {
    const subB: FakeNode = { kind: "dir", children: new Map([["leaf.txt", { kind: "file" }]]) };
    const subA: FakeNode = { kind: "dir", children: new Map([["b", subB], ["linkdir", { kind: "symlink" }]]) };
    const root: FakeNode = { kind: "dir", children: new Map([["a", subA], ["top.txt", { kind: "file" }]]) };
    const tree: FakeNode = { kind: "dir", children: new Map([["root", root]]) };
    const fake = createFakeFs(tree);
    const watchers = createNodeWatchers(fake.io, createAsyncContext(), { enqueue: cb => { queueMicrotask(cb); } });

    const events: [string, string | Buffer][] = [];
    const watcher = watchers.watch("/root", { recursive: true }, (event: unknown, filename: unknown) => {
      events.push([String(event), filename instanceof Buffer ? filename : String(filename)]);
    });

    // Root + /root/a + /root/a/b watched; symlink /root/a/linkdir skipped.
    expect(fake.handlesByPath.has("/root")).toBe(true);
    expect(fake.handlesByPath.has("/root/a")).toBe(true);
    expect(fake.handlesByPath.has("/root/a/b")).toBe(true);
    expect(fake.handlesByPath.has("/root/a/linkdir")).toBe(false);
    expect(fake.refs.size).toBe(3);

    const hRoot = fake.handlesByPath.get("/root") ?? 0;
    const hB = fake.handlesByPath.get("/root/a/b") ?? 0;

    // 1. Modify nested file in /root/a/b -> emits "a/b/leaf.txt"
    fake.pending[0]?.resolve({
      kind: "watch-events",
      events: [{ sequence: 1n, watch: hB, change: "change", mask: 2, cookie: 0, name: new TextEncoder().encode("leaf.txt") }],
    });
    await vi.waitFor(() => expect(events).toEqual([["change", "a/b/leaf.txt"]]));

    // 2. Dynamically create /root/c/early.txt before watch attaches -> discovers and watches /root/c + emits both!
    const subC: FakeNode = { kind: "dir", children: new Map([["early.txt", { kind: "file" }]]) };
    root.children?.set("c", subC);
    fake.pending[1]?.resolve({
      kind: "watch-events",
      events: [{ sequence: 2n, watch: hRoot, change: "rename", mask: 0x100, cookie: 0, name: new TextEncoder().encode("c") }],
    });
    await vi.waitFor(() => expect(events).toEqual([
      ["change", "a/b/leaf.txt"],
      ["rename", "c"],
      ["rename", "c/early.txt"],
    ]));
    expect(fake.handlesByPath.has("/root/c")).toBe(true);
    expect(fake.refs.size).toBe(4);

    // 3. Delete /root/c -> tears down watch handle for /root/c cleanly.
    root.children?.delete("c");
    fake.pending[2]?.resolve({
      kind: "watch-events",
      events: [{ sequence: 3n, watch: hRoot, change: "rename", mask: 0x200, cookie: 0, name: new TextEncoder().encode("c") }],
    });
    await vi.waitFor(() => expect(fake.refs.size).toBe(3));

    // 4. Closing watcher removes all remaining handles with zero leaks.
    watcher.close();
    expect(fake.refs.size).toBe(0);
    expect(fake.failures).toEqual([]);
  });

  it("rolls back every acquired handle cleanly if watch quota is exceeded mid-walk", () => {
    const root: FakeNode = {
      kind: "dir",
      children: new Map([
        ["d1", { kind: "dir", children: new Map() }],
        ["d2", { kind: "dir", children: new Map() }],
        ["d3", { kind: "dir", children: new Map() }],
      ]),
    };
    const fake = createFakeFs({ kind: "dir", children: new Map([["root", root]]) }, 2);
    const watchers = createNodeWatchers(fake.io, createAsyncContext(), { enqueue: cb => { queueMicrotask(cb); } });
    expect(() => watchers.watch("/root", { recursive: true })).toThrow(/ENOSPC/u);
    expect(fake.refs.size).toBe(0);
  });

  it("supports buffer encoding and AbortSignal teardown", () => {
    const root: FakeNode = { kind: "dir", children: new Map([["sub", { kind: "dir", children: new Map() }]]) };
    const fake = createFakeFs({ kind: "dir", children: new Map([["root", root]]) });
    const watchers = createNodeWatchers(fake.io, createAsyncContext(), { enqueue: cb => { queueMicrotask(cb); } });
    const controller = new AbortController();
    const seen: unknown[] = [];
    watchers.watch("/root", { recursive: true, encoding: "buffer", signal: controller.signal }, (_event: unknown, name: unknown) => {
      seen.push(name);
    });
    expect(fake.refs.size).toBe(2);
    controller.abort();
    expect(fake.refs.size).toBe(0);
    expect(seen).toEqual([]);
  });
});
