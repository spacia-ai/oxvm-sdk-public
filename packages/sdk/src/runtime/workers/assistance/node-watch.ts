import { Buffer } from "buffer";
import { exactKeys, record } from "../../decode.js";
import { VMError } from "../../errors.js";
import type { AssistanceWatchEvent } from "../../protocol/assistance-watch.js";
import type { AsyncContext } from "./async-context.js";
import type { ProcessIO } from "./process-io.js";
import type { ProcessScheduler } from "./process-scheduler.js";
import { nodeResult } from "./node-file-operations.js";
import { createNodePath } from "./node-path.js";
import { EventEmitter } from "./node-streams.js";
import {
  createRecursiveWatch,
  type FileKind,
  type RecursiveDirEntry,
  type RecursiveWatchController,
  type WatchSubscriptionRecipient,
} from "./node-watch-recursive.ts";

export type FilesystemWatcher = EventEmitter & { close(): void; ref(): FilesystemWatcher; unref(): FilesystemWatcher };

const MODE_TYPE_MASK = 0o170000;
const MODE_DIR = 0o040000;
const MODE_LINK = 0o120000;

export function createNodeWatchers(
  io: Pick<ProcessIO, "call" | "callSync" | "retain" | "fail">,
  context: AsyncContext, scheduler: Pick<ProcessScheduler, "enqueue">,
): { readonly watch: (path: unknown, options?: unknown, listener?: unknown) => FilesystemWatcher; dispose(): void } {
  const groups = new Map<number, Set<WatchSubscriptionRecipient>>();
  const watchers = new Set<Watcher>();
  /** Closed watches whose last notes are still to come. Linux ends every removed or dropped watch with one
   * retirement note; it arrives in the read under way or, in a burst of changes, in a later one. */
  const closing = new Set<number>();
  let disposed = false; let reading = false; let sequence = 0n;
  const basename = createNodePath(() => "/").basename;

  function dispose(): void {
    disposed = true;
    for (const watcher of watchers) watcher.finish(false);
    groups.clear(); closing.clear();
  }
  function fail(error: unknown): void { if (!disposed) { dispose(); io.fail(error); } }
  function pump(): void {
    if (disposed || reading || groups.size === 0) return;
    reading = true;
    let pending;
    try { pending = io.call({ kind: "watch-read" }, false); }
    catch (error) { fail(error); return; }
    void pending.then(result => {
      if (disposed) return;
      scheduler.enqueue(() => {
        if (disposed) return;
        try {
          const reply = nodeResult(result);
          if (reply.kind !== "watch-events") throw new VMError("PROTOCOL_ERROR", "Invalid watcher reply");
          for (const event of reply.events) receive(event);
        } catch (error) { fail(error); }
        finally { reading = false; pump(); }
      });
    }, fail);
  }
  function receive(event: AssistanceWatchEvent): void {
    if (event.sequence !== sequence + 1n) throw new VMError("PROTOCOL_ERROR", "Watcher event sequence was lost");
    sequence = event.sequence;
    if (event.change === "overflow") throw new VMError("GUEST_CRASH", "Linux watcher queue overflow; restart the affected task", { api: "fs.watch", restartRequired: true });
    if (event.watch === null) throw new VMError("PROTOCOL_ERROR", "Watcher event has no inode identity");
    const group = groups.get(event.watch);
    if (group === undefined) {
      if (closing.has(event.watch)) { if (event.change === "retired") closing.delete(event.watch); return; }
      throw new VMError("PROTOCOL_ERROR", "Unknown watcher event identity");
    }
    const recipients = [...group];
    if (event.change === "retired") {
      groups.delete(event.watch);
      for (const recipient of recipients) recipient.onRetired(event.watch);
    }
    for (const recipient of recipients) recipient.receive(event);
  }

  function addWatchHandle(path: string): number {
    const result = nodeResult(io.callSync({ kind: "watch-add", path }));
    if (result.kind !== "watch-opened") throw new VMError("PROTOCOL_ERROR", "Invalid watcher creation reply");
    return result.watch;
  }

  function removeWatchHandle(handle: number, ignoreMissing = true): void {
    const reply = io.callSync({ kind: "watch-remove", watch: handle });
    // EINVAL: Linux dropped the watch already (its file was removed or replaced) and the note of that has not
    // arrived yet. Node's FSWatcher.close() succeeds then, and Vite's watcher relies on it.
    if (ignoreMissing && reply.kind === "error" && reply.code === "EINVAL") return;
    const result = nodeResult(reply);
    if (result.kind !== "unit") throw new VMError("PROTOCOL_ERROR", "Invalid watcher close reply");
  }

  function subscribeHandle(handle: number, recipient: WatchSubscriptionRecipient): void {
    const group = groups.get(handle) ?? new Set<WatchSubscriptionRecipient>();
    group.add(recipient);
    groups.set(handle, group);
  }

  function unsubscribeHandle(handle: number, recipient: WatchSubscriptionRecipient, retired: boolean): void {
    const group = groups.get(handle);
    group?.delete(recipient);
    if (group?.size === 0) {
      groups.delete(handle);
      if (!retired) closing.add(handle);
    }
  }

  function lstatKind(path: string): FileKind {
    const reply = io.callSync({ kind: "lstat", path });
    if (reply.kind === "error") return "missing";
    if (reply.kind !== "stat") return "missing";
    const typeBits = reply.stat.mode & MODE_TYPE_MASK;
    if (typeBits === MODE_DIR) return "directory";
    if (typeBits === MODE_LINK) return "symlink";
    return "file";
  }

  function readDirEntries(path: string): readonly RecursiveDirEntry[] | undefined {
    const reply = io.callSync({ kind: "readdir-entries", path });
    if (reply.kind !== "entries") return undefined;
    return reply.entries;
  }

  class Watcher extends EventEmitter implements FilesystemWatcher, WatchSubscriptionRecipient {
    native = true;
    recursiveController: RecursiveWatchController | undefined;
    private closed = false;
    private release: (() => void) | undefined;
    private readonly run = context.capture();
    private readonly abort = () => this.close();
    constructor(readonly handle: number, readonly path: string, readonly encoding: WatchEncoding, persistent: boolean, readonly signal: AbortSignal | undefined) {
      super();
      watchers.add(this);
      if (persistent) this.ref();
      signal?.addEventListener("abort", this.abort, { once: true });
    }
    ref(): this { if (!this.closed) this.release ??= io.retain(); return this; }
    unref(): this { this.release?.(); this.release = undefined; return this; }
    close(): void {
      if (this.closed) return;
      if (this.recursiveController !== undefined) {
        this.recursiveController.close(true);
        this.recursiveController = undefined;
      } else if (this.native) {
        removeWatchHandle(this.handle, true);
      }
      this.finish(true);
    }
    finish(notify: boolean): void {
      if (this.closed) return;
      this.closed = true; this.unref(); watchers.delete(this);
      this.signal?.removeEventListener("abort", this.abort);
      if (this.recursiveController !== undefined) {
        this.recursiveController.close(false);
        this.recursiveController = undefined;
      } else {
        unsubscribeHandle(this.handle, this, !this.native);
      }
      if (notify) scheduler.enqueue(() => this.run(() => { this.emit("close"); }));
    }
    onRetired(): void {
      this.native = false;
    }
    emitEncoded(eventType: "change" | "rename", rawName: string | Uint8Array | null): void {
      if (this.closed) return;
      const bytes = rawName === null ? Buffer.from(basename(this.path)) : typeof rawName === "string" ? Buffer.from(rawName) : Buffer.from(rawName);
      const name = this.encoding === "buffer" ? bytes : this.encoding === "base64url" ? bytes.toString("base64").replace(/=/gu, "").replace(/\+/gu, "-").replace(/\//gu, "_") : bytes.toString(this.encoding);
      this.run(() => { this.emit("change", eventType, name); });
    }
    receive(event: AssistanceWatchEvent): void {
      this.emitEncoded(event.change === "change" ? "change" : "rename", event.name);
    }
  }

  function watch(path: unknown, value?: unknown, callback?: unknown): FilesystemWatcher {
    if (disposed) throw new VMError("ABORTED", "Filesystem watcher owner is disposed");
    if (typeof path !== "string" || path.includes("\0")) throw new TypeError("Only UTF-8 string watch paths are supported");
    if (typeof value === "function") { callback = value; value = undefined; }
    if (callback !== undefined && typeof callback !== "function") throw new TypeError("Watch listener must be a function");
    const options = value === undefined || value === null ? {} : typeof value === "string" ? { encoding: value } : record(value, "watch options");
    exactKeys(options, [], ["encoding", "persistent", "recursive", "signal"]);
    const encoding = watchEncoding(options["encoding"] ?? "utf8");
    const persistent = options["persistent"] ?? true; const recursive = options["recursive"] ?? false;
    if (typeof persistent !== "boolean" || typeof recursive !== "boolean") throw new TypeError("Invalid watcher boolean option");
    const signal = options["signal"];
    if (signal !== undefined && !(signal instanceof AbortSignal)) throw new TypeError("Invalid watcher AbortSignal");
    if (watchers.size >= 8192) throw new VMError("QUOTA_EXCEEDED", "Filesystem watcher count exhausted");
    let handle = 0;
    if (signal?.aborted !== true) {
      if (path === "") throw Object.assign(new Error("ENOENT: watch"), { code: "ENOENT", errno: -2, syscall: "watch", path });
      handle = addWatchHandle(path);
    }
    const watcher = new Watcher(handle, path, encoding, persistent, signal);
    if (typeof callback === "function") watcher.on("change", (...args: unknown[]) => { Reflect.apply(callback, watcher, args); });
    if (signal?.aborted === true) { watcher.native = false; watcher.close(); return watcher; }
    if (recursive && lstatKind(path) === "directory") {
      try {
        watcher.recursiveController = createRecursiveWatch(path, handle, {
          addWatch: addWatchHandle,
          removeWatch: removeWatchHandle,
          readDirEntries,
          lstatKind,
          subscribe: subscribeHandle,
          unsubscribe: unsubscribeHandle,
        }, (eventType, relativeName) => { watcher.emitEncoded(eventType, relativeName); });
      } catch (error) {
        watcher.finish(false);
        throw error;
      }
    } else {
      subscribeHandle(handle, watcher);
    }
    pump(); return watcher;
  }
  return { watch, dispose };
}

type WatchEncoding = "buffer" | "utf8" | "utf16le" | "latin1" | "ascii" | "base64" | "base64url" | "hex";
function watchEncoding(value: unknown): WatchEncoding {
  if (value === "buffer") return value;
  if (typeof value !== "string") throw new TypeError("Invalid watcher encoding");
  switch (value.toLowerCase()) {
    case "utf8": case "utf-8": return "utf8";
    case "ucs2": case "ucs-2": case "utf16le": case "utf-16le": return "utf16le";
    case "binary": case "latin1": return "latin1";
    case "ascii": return "ascii";
    case "base64": return "base64";
    case "base64url": return "base64url";
    case "hex": return "hex";
    default: throw new TypeError("Invalid watcher encoding");
  }
}
