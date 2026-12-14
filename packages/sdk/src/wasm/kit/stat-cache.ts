import type { LinuxFileStat } from "../../js-process-types.js";

const S_IFMT = 0o170000, S_IFREG = 0o100000, S_IFDIR = 0o040000, S_IFLNK = 0o120000;

/** Host identity (`device:inode`) of the file a stat describes; every name of one file shares it. */
export function fileIdentity(stat: LinuxFileStat): string {
  return `${String(stat.device)}:${String(stat.inode)}`;
}

export function isDirectory(stat: LinuxFileStat): boolean {
  return (stat.mode & S_IFMT) === S_IFDIR;
}

/** Identity whose pages may be cached: regular files with a real inode number only, never devices, pipes or directories. */
export function cacheableIdentity(stat: LinuxFileStat): string | undefined {
  return (stat.mode & S_IFMT) === S_IFREG && stat.inode !== 0n ? fileIdentity(stat) : undefined;
}

export function parentPath(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash <= 0 ? "/" : path.slice(0, slash);
}

interface StatEntry {
  readonly stat: LinuxFileStat;
  readonly identity: string;
}

/**
 * Bounded LRU of `lstat` results by absolute path for exclusive-mode `bufferedFs`. Operations forget the
 * names they change and every name of a file whose metadata they change, found by its identity.
 */
export class PathStatCache {
  readonly #maxEntries: number;
  readonly #entries = new Map<string, StatEntry>();

  constructor(maxEntries: number) {
    this.#maxEntries = maxEntries;
  }

  get(path: string): LinuxFileStat | undefined {
    const entry = this.#entries.get(path);
    if (entry === undefined) return undefined;
    this.#entries.delete(path);
    this.#entries.set(path, entry);
    return entry.stat;
  }

  put(path: string, stat: LinuxFileStat): void {
    this.#entries.delete(path);
    this.#entries.set(path, { stat, identity: fileIdentity(stat) });
    while (this.#entries.size > this.#maxEntries) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
  }

  /** The cached regular file `path` names, which an open of `path` reaches without following a final symlink. */
  regularFile(path: string): { readonly key: string; readonly stat: LinuxFileStat } | undefined {
    const stat = this.#entries.get(path)?.stat;
    const key = stat === undefined ? undefined : cacheableIdentity(stat);
    return stat === undefined || key === undefined ? undefined : { key, stat };
  }

  /** Identity an operation following symlinks reaches, known only when the cached name is not a symlink. */
  followedIdentity(path: string): string | undefined {
    const entry = this.#entries.get(path);
    return entry === undefined || (entry.stat.mode & S_IFMT) === S_IFLNK ? undefined : entry.identity;
  }

  /** Forgets a created, renamed or removed name and its parent directory, under every cached name of that directory. */
  forgetName(path: string): void {
    this.#entries.delete(path);
    const parent = parentPath(path);
    const parentIdentity = this.#entries.get(parent)?.identity;
    if (parentIdentity === undefined) this.#entries.delete(parent);
    else this.forgetIdentity(parentIdentity);
  }

  forgetIdentity(identity: string): void {
    for (const [name, entry] of Array.from(this.#entries)) {
      if (entry.identity === identity) this.#entries.delete(name);
    }
  }

  /**
   * Whether unlinking an uncached `path` could alias any cached entry other than `parentPath(path)`:
   * true if a cached entry lies beneath `path/` (symlinked directory), lives in another directory
   * path (possible symlinked parent alias), or has `links > 1` (hard link in the same directory).
   */
  couldAliasUnlink(path: string): boolean {
    const parent = parentPath(path);
    const prefix = path === "/" ? "/" : `${path}/`;
    for (const [name, entry] of this.#entries) {
      if (name === parent) continue;
      if (name.startsWith(prefix) || parentPath(name) !== parent || entry.stat.links > 1n) {
        return true;
      }
    }
    return false;
  }

  get size(): number {
    return this.#entries.size;
  }

  clear(): void {
    this.#entries.clear();
  }
}
