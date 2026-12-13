import type { AssistanceWatchEvent } from "../../protocol/assistance-watch.js";

const MODE_TYPE_MASK = 0o170000;
const MODE_DIR = 0o040000;
const MODE_LINK = 0o120000;

export type FileKind = "directory" | "file" | "symlink" | "missing";

export interface RecursiveDirEntry {
  readonly name: string;
  readonly mode: number;
}

export interface WatchSubscriptionRecipient {
  receive(event: AssistanceWatchEvent): void;
  onRetired(handle: number): void;
}

export interface RecursiveWatchPort {
  addWatch(path: string): number;
  removeWatch(handle: number, ignoreMissing?: boolean): void;
  readDirEntries(path: string): readonly RecursiveDirEntry[] | undefined;
  lstatKind(path: string): FileKind;
  subscribe(handle: number, recipient: WatchSubscriptionRecipient): void;
  unsubscribe(handle: number, recipient: WatchSubscriptionRecipient, retired: boolean): void;
}

export interface RecursiveWatchController {
  close(removeNative: boolean): void;
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

function joinPosix(base: string, child: string): string {
  if (base === "" || base === ".") return child;
  return base.endsWith("/") ? `${base}${child}` : `${base}/${child}`;
}

function joinRel(rel: string, child: string): string {
  return rel === "" ? child : `${rel}/${child}`;
}

interface SubtreeEntry {
  readonly rel: string;
  readonly abs: string;
  readonly handle: number;
  readonly recipient: WatchSubscriptionRecipient;
  retired: boolean;
}

/**
 * Node.js Linux recursive `fs.watch` subtree tracker over existing `watch-add` / `watch-remove`
 * operations. Walks real subdirectories (never following symlinks), attaches watches dynamically
 * as new directories appear, tears down deleted subtrees, and rolls back cleanly on quota errors.
 */
export function createRecursiveWatch(
  rootPath: string,
  rootHandle: number,
  port: RecursiveWatchPort,
  emitEvent: (eventType: "change" | "rename", relativeName: string | null) => void,
): RecursiveWatchController {
  const byRel = new Map<string, SubtreeEntry>();
  let closed = false;

  function removeEntry(entry: SubtreeEntry, removeNative: boolean): void {
    if (byRel.get(entry.rel) !== entry) return;
    byRel.delete(entry.rel);
    if (removeNative && !entry.retired) port.removeWatch(entry.handle, true);
    port.unsubscribe(entry.handle, entry.recipient, entry.retired);
  }

  function removeSubtree(relPrefix: string, removeNative: boolean): void {
    const prefix = `${relPrefix}/`;
    const targets: SubtreeEntry[] = [];
    for (const entry of byRel.values()) {
      if (entry.rel === relPrefix || entry.rel.startsWith(prefix)) targets.push(entry);
    }
    for (const entry of targets) removeEntry(entry, removeNative);
  }

  function makeRecipient(rel: string, abs: string): WatchSubscriptionRecipient {
    const recipient: WatchSubscriptionRecipient = {
      receive(event) {
        if (closed) return;
        const name = event.name === null ? null : utf8Decoder.decode(event.name);
        if (event.change === "retired") {
          const entry = byRel.get(rel);
          if (entry !== undefined) entry.retired = true;
          if (rel === "") emitEvent("rename", null);
          else if (entry !== undefined) removeEntry(entry, false);
          return;
        }
        const eventType = event.change === "change" ? "change" : "rename";
        const fullRel = name === null ? (rel === "" ? null : rel) : joinRel(rel, name);
        emitEvent(eventType, fullRel);
        if (eventType === "rename" && name !== null) {
          const childRel = joinRel(rel, name);
          const childAbs = joinPosix(abs, name);
          const kind = port.lstatKind(childAbs);
          if (kind === "directory") {
            if (!byRel.has(childRel)) {
              try { attachSubtree(childRel, childAbs, true); }
              catch { /* Directory vanished or became unreadable mid-race. */ }
            }
          } else if (kind === "missing") {
            removeSubtree(childRel, true);
          }
        }
      },
      onRetired() {
        const entry = byRel.get(rel);
        if (entry !== undefined) entry.retired = true;
      },
    };
    return recipient;
  }

  function registerEntry(rel: string, abs: string, handle: number): SubtreeEntry {
    const recipient = makeRecipient(rel, abs);
    const entry: SubtreeEntry = { rel, abs, handle, recipient, retired: false };
    byRel.set(rel, entry);
    port.subscribe(handle, recipient);
    return entry;
  }

  function attachSubtree(rel: string, abs: string, emitDiscovered: boolean): void {
    const handle = port.addWatch(abs);
    registerEntry(rel, abs, handle);
    const entries = port.readDirEntries(abs);
    if (entries === undefined) return;
    for (const child of entries) {
      if (child.name === "." || child.name === "..") continue;
      const childRel = joinRel(rel, child.name);
      const childAbs = joinPosix(abs, child.name);
      if (emitDiscovered) emitEvent("rename", childRel);
      const typeBits = child.mode & MODE_TYPE_MASK;
      if (typeBits === MODE_LINK) continue;
      const isDir = typeBits === MODE_DIR || (typeBits === 0 && port.lstatKind(childAbs) === "directory");
      if (isDir && !byRel.has(childRel)) attachSubtree(childRel, childAbs, emitDiscovered);
    }
  }

  // Register root handle first; walk descendants and roll back every acquired handle on failure.
  registerEntry("", rootPath, rootHandle);
  try {
    const entries = port.readDirEntries(rootPath);
    if (entries !== undefined) {
      for (const child of entries) {
        if (child.name === "." || child.name === "..") continue;
        const typeBits = child.mode & MODE_TYPE_MASK;
        if (typeBits === MODE_LINK) continue;
        const childAbs = joinPosix(rootPath, child.name);
        const isDir = typeBits === MODE_DIR || (typeBits === 0 && port.lstatKind(childAbs) === "directory");
        if (isDir) attachSubtree(child.name, childAbs, false);
      }
    }
  } catch (error) {
    closed = true;
    for (const entry of [...byRel.values()]) removeEntry(entry, true);
    throw error;
  }

  return {
    close(removeNative: boolean): void {
      if (closed) return;
      closed = true;
      for (const entry of [...byRel.values()]) removeEntry(entry, removeNative);
    },
  };
}
