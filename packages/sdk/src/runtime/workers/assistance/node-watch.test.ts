import { expect, it, vi } from "vitest";
import type { AssistanceResult } from "../../protocol/assistance-reply.ts";
import { createAsyncContext } from "./async-context.ts";
import { createNodeWatchers } from "./node-watch.ts";

function fixture() {
  const context = createAsyncContext();
  const pending: PromiseWithResolvers<AssistanceResult>[] = [];
  const removed: number[] = []; const failures: unknown[] = []; let references = 0;
  const watchers = createNodeWatchers({
    callSync(operation) { if (operation.kind === "watch-add") return { kind: "watch-opened", watch: 1 }; if (operation.kind === "watch-remove") { removed.push(operation.watch); return { kind: "unit" }; } throw Error("operation"); },
    call(operation, referenced) { expect(operation.kind).toBe("watch-read"); expect(referenced).toBe(false); const reply = Promise.withResolvers<AssistanceResult>(); pending.push(reply); return reply.promise; },
    retain() { references++; return () => { references--; }; }, fail(error) { failures.push(error); },
  }, context, { enqueue: callback => { queueMicrotask(callback); } });
  return { context, watchers, pending, removed, failures, references: () => references };
}

it("shares Linux watches while preserving creation context and reference lifetimes", async () => {
  const f = fixture(); const store = new f.context.AsyncLocalStorage<string>();
  const first = store.run("creation", () => f.watchers.watch("/workspace/app"));
  const second = f.watchers.watch("/workspace/app", { encoding: "buffer", persistent: false });
  const seen: unknown[] = [];
  store.run("listener", () => first.on("change", (kind, name) => seen.push([kind, name, store.getStore()])));
  second.on("change", (kind, name) => seen.push([kind, name]));
  expect(f.references()).toBe(1);
  expect(first.unref()).toBe(first); expect(f.references()).toBe(0);
  expect(first.ref()).toBe(first); expect(f.references()).toBe(1);
  f.pending[0]?.resolve({ kind: "watch-events", events: [{ sequence: 1n, watch: 1, change: "change", mask: 2, cookie: 0, name: new Uint8Array([97]) }] });
  await vi.waitFor(() => expect(seen).toHaveLength(2));
  expect(seen[0]).toEqual(["change", "a", "creation"]);
  first.close(); expect(f.references()).toBe(0); expect(f.removed).toEqual([1]);
  second.close(); second.close(); expect(f.removed).toEqual([1, 1]);
  f.watchers.dispose();
});

it("retired inodes retain Node watcher lifetime and do not silently resubscribe", async () => {
  const f = fixture(); const watcher = f.watchers.watch("/workspace/app"); const seen: unknown[] = [];
  watcher.on("change", (...args) => seen.push(args)); watcher.on("close", () => seen.push("close"));
  f.pending[0]?.resolve({ kind: "watch-events", events: [{ sequence: 1n, watch: 1, change: "retired", mask: 0x8000, cookie: 0, name: null }] });
  await vi.waitFor(() => expect(seen).toEqual([["rename", "app"]]));
  expect(f.references()).toBe(1); expect(f.pending).toHaveLength(1);
  watcher.close(); await vi.waitFor(() => expect(seen).toContain("close"));
  expect(f.removed).toEqual([]); expect(f.references()).toBe(0);
});

it("overflow fails the affected process even when an application handles watcher errors", async () => {
  const f = fixture(); const watcher = f.watchers.watch("/workspace/app"); watcher.on("error", () => {});
  f.pending[0]?.resolve({ kind: "watch-events", events: [{ sequence: 1n, watch: null, change: "overflow", mask: 0x4000, cookie: 0, name: null }] });
  await vi.waitFor(() => expect(f.failures).toHaveLength(1));
  expect(f.failures[0]).toMatchObject({ code: "GUEST_CRASH" });
  expect(f.references()).toBe(0);
});

it("abort and duplicate close release exactly once and suppress queued data", async () => {
  const f = fixture(); const controller = new AbortController();
  const watcher = f.watchers.watch("/workspace/app", { signal: controller.signal });
  const changes = vi.fn(); const close = vi.fn(); watcher.on("change", changes); watcher.on("close", close);
  controller.abort(); watcher.close();
  f.pending[0]?.resolve({ kind: "watch-events", events: [{ sequence: 1n, watch: 1, change: "rename", mask: 0x100, cookie: 0, name: new Uint8Array([97]) }] });
  await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  expect(changes).not.toHaveBeenCalled(); expect(f.removed).toEqual([1]); expect(f.references()).toBe(0); expect(f.failures).toEqual([]);
  const aborted = new AbortController(); aborted.abort();
  const early = f.watchers.watch("/workspace/missing", { signal: aborted.signal });
  early.on("close", close);
  await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(2));
  expect(f.pending).toHaveLength(1); expect(f.removed).toEqual([1]); expect(f.references()).toBe(0);
  f.watchers.dispose();
});

it("lost sequences fail explicitly and unsupported recursive watching is not a no-op", async () => {
  const f = fixture();
  expect(() => f.watchers.watch("/workspace", { recursive: true })).toThrow("fs.watch recursive");
  expect(f.pending).toHaveLength(0);
  f.watchers.watch("/workspace");
  f.pending[0]?.resolve({ kind: "watch-events", events: [{ sequence: 2n, watch: 1, change: "change", mask: 2, cookie: 0, name: null }] });
  await vi.waitFor(() => expect(f.failures).toHaveLength(1));
  expect(f.failures[0]).toMatchObject({ code: "PROTOCOL_ERROR" }); expect(f.references()).toBe(0);
});

// Vite's watcher (chokidar) closes the watch of a file that was just removed or replaced. Linux has dropped that watch
// already, and the note saying so may not have arrived yet; Node's FSWatcher.close() never throws for it.
it("closes a watcher whose Linux watch is already gone, and still reports other failures", async () => {
  const context = createAsyncContext(); const answers: AssistanceResult[] = [
    { kind: "error", code: "EINVAL", errno: 22, syscall: "watch-remove", path: null, destination: null },
    { kind: "error", code: "EBADF", errno: 9, syscall: "watch-remove", path: null, destination: null },
  ];
  let opened = 0, references = 0;
  const watchers = createNodeWatchers({
    callSync(operation) { if (operation.kind === "watch-add") return { kind: "watch-opened", watch: ++opened }; const answer = answers.shift(); if (operation.kind === "watch-remove" && answer !== undefined) return answer; throw Error("operation"); },
    call() { return new Promise<AssistanceResult>(() => {}); },
    retain() { references++; return () => { references--; }; }, fail() {},
  }, context, { enqueue: callback => { queueMicrotask(callback); } });
  const gone = watchers.watch("/workspace/app/routes/page.tsx"); let closed = false; gone.on("close", () => { closed = true; });
  expect(() => { gone.close(); }).not.toThrow();
  await vi.waitFor(() => expect(closed).toBe(true));
  expect(references).toBe(0);
  const other = watchers.watch("/workspace/app/routes/other.tsx");
  expect(() => { other.close(); }).toThrow(/EBADF/u);
});

// The note that Linux dropped the watch can arrive batches later than the close that met EINVAL; it must not end the process.
it("ignores the late notes of a watch that was closed after Linux dropped it", async () => {
  const context = createAsyncContext(); const pending: PromiseWithResolvers<AssistanceResult>[] = []; const failures: unknown[] = [];
  let opened = 0;
  const watchers = createNodeWatchers({
    callSync(operation) {
      if (operation.kind === "watch-add") return { kind: "watch-opened", watch: ++opened };
      if (operation.kind === "watch-remove") return operation.watch === 1 ? { kind: "error", code: "EINVAL", errno: 22, syscall: "watch-remove", path: null, destination: null } : { kind: "unit" };
      throw Error("operation");
    },
    call() { const reply = Promise.withResolvers<AssistanceResult>(); pending.push(reply); return reply.promise; },
    retain() { return () => {}; }, fail(error) { failures.push(error); },
  }, context, { enqueue: callback => { queueMicrotask(callback); } });
  const gone = watchers.watch("/workspace/app/routes/page.tsx"), kept = watchers.watch("/workspace/app/routes"); const seen: unknown[] = [];
  kept.on("change", (kind, name) => seen.push([kind, name]));
  gone.close();
  pending[0]?.resolve({ kind: "watch-events", events: [{ sequence: 1n, watch: 2, change: "change", mask: 2, cookie: 0, name: new Uint8Array([97]) }] });
  await vi.waitFor(() => expect(pending).toHaveLength(2));
  pending[1]?.resolve({ kind: "watch-events", events: [
    { sequence: 2n, watch: 1, change: "rename", mask: 0x400, cookie: 0, name: null },
    { sequence: 3n, watch: 1, change: "retired", mask: 0x8000, cookie: 0, name: null },
    { sequence: 4n, watch: 2, change: "change", mask: 2, cookie: 0, name: new Uint8Array([98]) },
  ] });
  await vi.waitFor(() => expect(seen).toEqual([["change", "a"], ["change", "b"]]));
  expect(failures).toEqual([]);
  // once its retirement has arrived, that identity is unknown again
  pending[2]?.resolve({ kind: "watch-events", events: [{ sequence: 5n, watch: 1, change: "change", mask: 2, cookie: 0, name: null }] });
  await vi.waitFor(() => expect(failures).toHaveLength(1));
  expect(failures[0]).toMatchObject({ code: "PROTOCOL_ERROR" });
});

// Linux answers every removed watch with one last note. A read holds 4096 bytes, so in a burst of changes that
// note comes a read or two after the close.
it("ignores the last note of a closed watch when it comes in a later read", async () => {
  const context = createAsyncContext(); const pending: PromiseWithResolvers<AssistanceResult>[] = []; const failures: unknown[] = [];
  let opened = 0;
  const watchers = createNodeWatchers({
    callSync(operation) { if (operation.kind === "watch-add") return { kind: "watch-opened", watch: ++opened }; if (operation.kind === "watch-remove") return { kind: "unit" }; throw Error("operation"); },
    call() { const reply = Promise.withResolvers<AssistanceResult>(); pending.push(reply); return reply.promise; },
    retain() { return () => {}; }, fail(error) { failures.push(error); },
  }, context, { enqueue: callback => { queueMicrotask(callback); } });
  const closed = watchers.watch("/workspace/app/routes/page.tsx"), kept = watchers.watch("/workspace/app/routes"); const seen: unknown[] = [];
  kept.on("change", (kind, name) => seen.push([kind, name]));
  closed.close();
  pending[0]?.resolve({ kind: "watch-events", events: [{ sequence: 1n, watch: 2, change: "change", mask: 2, cookie: 0, name: new Uint8Array([97]) }] });
  await vi.waitFor(() => expect(pending).toHaveLength(2));
  pending[1]?.resolve({ kind: "watch-events", events: [{ sequence: 2n, watch: 2, change: "change", mask: 2, cookie: 0, name: new Uint8Array([98]) }] });
  await vi.waitFor(() => expect(pending).toHaveLength(3));
  pending[2]?.resolve({ kind: "watch-events", events: [
    { sequence: 3n, watch: 1, change: "retired", mask: 0x8000, cookie: 0, name: null },
    { sequence: 4n, watch: 2, change: "change", mask: 2, cookie: 0, name: new Uint8Array([99]) },
  ] });
  await vi.waitFor(() => expect(seen).toEqual([["change", "a"], ["change", "b"], ["change", "c"]]));
  expect(failures).toEqual([]);
});
