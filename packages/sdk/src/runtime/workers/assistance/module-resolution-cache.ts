import { linuxErrnoCode } from "../../linux-errno.js";
import {
  MAX_MODULE_CANDIDATES,
  MAX_MODULE_CANDIDATES_TOTAL_BYTES,
  MAX_MODULE_INLINE_FILE_BYTES,
  type ModuleCandidateEntry,
  type ResolveModuleCandidatesOptions,
  type ResolveModuleCandidatesResult,
} from "../../js-process/compound-files.js";
import type { ModulePathInfo } from "./module-files.js";
import { nodeResult } from "./node-file-operations.js";

const FROZEN_CACHE_LIMIT = 32_768;
const LIVE_PACKAGE_CACHE_LIMIT = 512;
const PREFETCH_INLINE_BYTES = 64 * 1024;
const S_IFMT = 0o170_000;
const S_IFREG = 0o100_000;
const S_IFDIR = 0o040_000;
const UTF8_DECODE = new TextDecoder();
const UTF8_ENCODE = new TextEncoder();

export interface ModuleCandidatesPort {
  resolve(
    candidates: readonly string[],
    options?: ResolveModuleCandidatesOptions,
  ): ResolveModuleCandidatesResult;
}

export interface ModuleResolutionCacheDeps {
  readonly port?: ModuleCandidatesPort;
  readonly pathInfo?: (path: string) => ModulePathInfo;
  readonly readFileUtf8: (path: string) => string;
  readonly isImmutable: (path: string) => boolean;
  readonly validateCanonical: (path: string, canonical: string) => string;
  readonly admit: (path: string) => void;
  readonly invalidMetadata: (path: string) => Error;
  readonly missing: (error: unknown) => boolean;
}

interface LivePackageEntry {
  readonly generation: bigint;
  readonly canonical: string;
  readonly mode: number;
  readonly parsed: Record<string, unknown>;
}

export interface ResolvedPackageJson {
  readonly index: number;
  readonly path: string;
  readonly info: Record<string, unknown>;
}

export interface FileAndDirProbe {
  readonly file: string | undefined;
  readonly firstIsDir: boolean;
}

function isRegularFile(mode: number): boolean {
  return (mode & S_IFMT) === S_IFREG;
}

function isDirectory(mode: number): boolean {
  return (mode & S_IFMT) === S_IFDIR;
}

function boundedSet<Key, Value>(map: Map<Key, Value>, limit: number, key: Key, value: Value): void {
  if (map.size >= limit) map.clear();
  map.set(key, value);
}

/** Owns canonical path, negative ENOENT, and package.json caching across frozen and live VFS roots. */
export class ModuleResolutionCache {
  readonly #deps: ModuleResolutionCacheDeps;
  readonly #frozenInfo = new Map<string, ModulePathInfo | null>();
  readonly #frozenPackages = new Map<string, Record<string, unknown> | null>();
  readonly #livePackages = new Map<string, LivePackageEntry>();

  constructor(deps: ModuleResolutionCacheDeps) {
    this.#deps = deps;
  }

  get hasNativeInfo(): boolean {
    return this.#deps.port !== undefined || this.#deps.pathInfo !== undefined;
  }

  #throwErrno(errno: number, path: string): never {
    return nodeResult({
      kind: "error",
      errno,
      code: linuxErrnoCode(errno),
      syscall: "stat",
      path,
      destination: null,
    });
  }

  #recordFrozenInfo(path: string, info: ModulePathInfo): void {
    if (!this.#deps.isImmutable(path) || !this.#deps.isImmutable(info.path)) return;
    boundedSet(this.#frozenInfo, FROZEN_CACHE_LIMIT, path, info);
  }

  #recordFrozenMissing(path: string): void {
    if (!this.#deps.isImmutable(path)) return;
    boundedSet(this.#frozenInfo, FROZEN_CACHE_LIMIT, path, null);
  }

  #recordFrozenPackage(path: string, canonical: string, parsed: Record<string, unknown>): void {
    if (!this.#deps.isImmutable(path) || !this.#deps.isImmutable(canonical)) return;
    boundedSet(this.#frozenPackages, FROZEN_CACHE_LIMIT, path, parsed);
  }

  #recordFrozenPackageMissing(path: string): void {
    if (!this.#deps.isImmutable(path)) return;
    boundedSet(this.#frozenPackages, FROZEN_CACHE_LIMIT, path, null);
  }

  #recordLivePackage(path: string, entry: LivePackageEntry): void {
    boundedSet(this.#livePackages, LIVE_PACKAGE_CACHE_LIMIT, path, entry);
  }

  #parsePackageJson(path: string, text: string): Record<string, unknown> {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      throw this.#deps.invalidMetadata(path);
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw this.#deps.invalidMetadata(path);
    }
    const info: Record<string, unknown> = Object.fromEntries(Object.entries(value));
    for (const key of ["name", "type"]) {
      if (Object.hasOwn(info, key) && typeof info[key] !== "string") {
        throw this.#deps.invalidMetadata(path);
      }
    }
    return info;
  }

  #applyInfoEntry(path: string, entry: ModuleCandidateEntry): ModulePathInfo | undefined {
    switch (entry.kind) {
      case "missing":
        this.#recordFrozenMissing(path);
        return undefined;
      case "error":
        return this.#throwErrno(entry.errno, path);
      case "file":
      case "dir":
      case "file-bytes":
      case "file-unchanged": {
        const info: ModulePathInfo = { path: entry.canonical, mode: entry.mode };
        this.#deps.validateCanonical(path, info.path);
        this.#recordFrozenInfo(path, info);
        return info;
      }
    }
  }

  inspect(path: string): ModulePathInfo | undefined {
    if (this.#frozenInfo.has(path)) {
      return this.#frozenInfo.get(path) ?? undefined;
    }
    if (this.#deps.port !== undefined) {
      const reply = this.#deps.port.resolve([path], { stopAtFirst: true, includeBytes: false });
      const entry = reply.entries[0];
      return entry === undefined ? undefined : this.#applyInfoEntry(path, entry);
    }
    if (this.#deps.pathInfo !== undefined) {
      try {
        const info = this.#deps.pathInfo(path);
        this.#deps.validateCanonical(path, info.path);
        this.#recordFrozenInfo(path, info);
        return info;
      } catch (error) {
        if (this.#deps.missing(error)) {
          this.#recordFrozenMissing(path);
          return undefined;
        }
        throw error;
      }
    }
    return undefined;
  }

  requireInfo(path: string): ModulePathInfo {
    const info = this.inspect(path);
    if (info === undefined) return this.#throwErrno(2, path);
    return info;
  }

  resolveFileAndDir(candidates: readonly string[]): FileAndDirProbe {
    const toProbe: { readonly index: number; readonly path: string }[] = [];
    let stopIndex = candidates.length;
    for (let index = 0; index < candidates.length; index += 1) {
      const path = candidates[index];
      if (path === undefined) continue;
      if (this.#frozenInfo.has(path)) {
        const cached = this.#frozenInfo.get(path);
        if (cached !== null && cached !== undefined && isRegularFile(cached.mode)) {
          stopIndex = index;
          break;
        }
        continue;
      }
      toProbe.push({ index, path });
    }

    const probed = new Map<number, ModuleCandidateEntry>();
    if (toProbe.length > 0 && this.#deps.port !== undefined) {
      const reply = this.#deps.port.resolve(
        toProbe.map(item => item.path),
        { stopAtFirst: false, includeBytes: false },
      );
      for (let i = 0; i < reply.entries.length; i += 1) {
        const item = toProbe[i];
        const entry = reply.entries[i];
        if (item !== undefined && entry !== undefined) probed.set(item.index, entry);
      }
    }

    let firstIsDir = false;
    for (let index = 0; index <= stopIndex && index < candidates.length; index += 1) {
      const path = candidates[index];
      if (path === undefined) continue;
      let info: ModulePathInfo | undefined;
      if (this.#frozenInfo.has(path)) {
        info = this.#frozenInfo.get(path) ?? undefined;
      } else if (this.#deps.port !== undefined) {
        const entry = probed.get(index);
        info = entry === undefined ? undefined : this.#applyInfoEntry(path, entry);
      } else {
        info = this.inspect(path);
      }
      if (info === undefined) continue;
      if (isRegularFile(info.mode)) {
        this.#deps.admit(path);
        return { file: info.path, firstIsDir: false };
      }
      if (index === 0 && isDirectory(info.mode)) {
        firstIsDir = true;
      }
    }
    return { file: undefined, firstIsDir };
  }

  readPackageJson(path: string, turnCache?: ReadonlyMap<string, Record<string, unknown>>): Record<string, unknown> | undefined {
    const turnHit = turnCache?.get(path);
    if (turnHit !== undefined) return turnHit;
    return this.resolveFirstPackageJson([path])?.info;
  }

  resolveFirstPackageJson(candidatePaths: readonly string[]): ResolvedPackageJson | undefined {
    if (this.#deps.port === undefined) {
      for (let index = 0; index < candidatePaths.length; index += 1) {
        const path = candidatePaths[index];
        if (path === undefined) continue;
        const info = this.#readSinglePackageJsonFallback(path);
        if (info !== undefined) return { index, path, info };
      }
      return undefined;
    }

    for (let base = 0; base < candidatePaths.length; base += MAX_MODULE_CANDIDATES) {
      const chunk = candidatePaths.slice(base, base + MAX_MODULE_CANDIDATES);
      const found = this.#resolvePackageJsonChunk(chunk, base);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  #resolvePackageJsonChunk(chunk: readonly string[], baseIndex: number): ResolvedPackageJson | undefined {
    const toProbe: { readonly index: number; readonly path: string }[] = [];
    let knownHit: ResolvedPackageJson | undefined;
    for (let index = 0; index < chunk.length; index += 1) {
      const path = chunk[index];
      if (path === undefined) continue;
      if (this.#frozenPackages.has(path)) {
        const cached = this.#frozenPackages.get(path);
        if (cached !== null && cached !== undefined) {
          knownHit = { index: baseIndex + index, path, info: cached };
          break;
        }
        continue;
      }
      if (this.#frozenInfo.has(path) && this.#frozenInfo.get(path) === null) {
        continue;
      }
      toProbe.push({ index, path });
    }
    if (toProbe.length === 0) return knownHit;

    let ifGeneration = 0n;
    for (const item of toProbe) {
      const live = this.#livePackages.get(item.path);
      if (live !== undefined) {
        ifGeneration = live.generation;
        break;
      }
    }

    const reply = this.#deps.port?.resolve(
      toProbe.map(item => item.path),
      {
        stopAtFirst: true,
        includeBytes: true,
        maxFileBytes: MAX_MODULE_INLINE_FILE_BYTES,
        ifGeneration,
      },
    );
    if (reply === undefined) return knownHit;

    for (let i = 0; i < reply.entries.length; i += 1) {
      const item = toProbe[i];
      const entry = reply.entries[i];
      if (item === undefined || entry === undefined) continue;
      const resolved = this.#decodePackageEntry(item.path, entry, reply.generation);
      if (resolved !== undefined) {
        return { index: baseIndex + item.index, path: item.path, info: resolved };
      }
    }
    return knownHit;
  }

  #decodePackageEntry(
    path: string,
    entry: ModuleCandidateEntry,
    generation: bigint,
  ): Record<string, unknown> | undefined {
    switch (entry.kind) {
      case "missing":
        this.#recordFrozenMissing(path);
        this.#recordFrozenPackageMissing(path);
        this.#livePackages.delete(path);
        return undefined;
      case "error":
        return this.#throwErrno(entry.errno, path);
      case "dir": {
        this.#deps.validateCanonical(path, entry.canonical);
        // Trigger the exact Linux EISDIR error Node produces when package.json is a directory.
        const text = this.#deps.readFileUtf8(entry.canonical);
        return this.#parsePackageJson(path, text);
      }
      case "file-unchanged": {
        this.#deps.validateCanonical(path, entry.canonical);
        const live = this.#livePackages.get(path);
        if (live !== undefined && live.generation === generation && live.canonical === entry.canonical) {
          return live.parsed;
        }
        const text = this.#deps.readFileUtf8(entry.canonical);
        const parsed = this.#parsePackageJson(path, text);
        this.#storePackageJson(path, entry.canonical, entry.mode, generation, parsed);
        return parsed;
      }
      case "file-bytes": {
        this.#deps.validateCanonical(path, entry.canonical);
        this.#recordFrozenInfo(path, { path: entry.canonical, mode: entry.mode });
        const parsed = this.#parsePackageJson(path, UTF8_DECODE.decode(entry.bytes));
        this.#storePackageJson(path, entry.canonical, entry.mode, generation, parsed);
        return parsed;
      }
      case "file": {
        this.#deps.validateCanonical(path, entry.canonical);
        this.#recordFrozenInfo(path, { path: entry.canonical, mode: entry.mode });
        const text = this.#deps.readFileUtf8(entry.canonical);
        const parsed = this.#parsePackageJson(path, text);
        this.#storePackageJson(path, entry.canonical, entry.mode, generation, parsed);
        return parsed;
      }
    }
  }

  #storePackageJson(
    path: string,
    canonical: string,
    mode: number,
    generation: bigint,
    parsed: Record<string, unknown>,
  ): void {
    if (this.#deps.isImmutable(path) && this.#deps.isImmutable(canonical)) {
      this.#recordFrozenPackage(path, canonical, parsed);
      return;
    }
    this.#recordLivePackage(path, { generation, canonical, mode, parsed });
  }

  #readSinglePackageJsonFallback(path: string): Record<string, unknown> | undefined {
    if (this.#frozenPackages.has(path)) {
      return this.#frozenPackages.get(path) ?? undefined;
    }
    let canonicalPath: string;
    if (this.#deps.pathInfo !== undefined) {
      const info = this.inspect(path);
      if (info === undefined) {
        this.#recordFrozenPackageMissing(path);
        return undefined;
      }
      canonicalPath = info.path;
    } else {
      canonicalPath = path;
    }
    let text: string;
    try {
      text = this.#deps.readFileUtf8(canonicalPath);
    } catch (error) {
      if (this.#deps.missing(error)) {
        this.#recordFrozenPackageMissing(path);
        return undefined;
      }
      throw error;
    }
    const parsed = this.#parsePackageJson(path, text);
    if (this.#frozenInfo.has(path)) {
      this.#recordFrozenPackage(path, canonicalPath, parsed);
    }
    return parsed;
  }

  /**
   * Prefetches ancestor bare-package candidates in a single OXJR 7 call without altering Node
   * lookup or error order. Returns a single-turn map of any inline-parsed mutable package.json
   * files discovered in this call.
   */
  prefetchBareRoots(
    roots: readonly string[],
    subpath: string,
    kind: "require" | "import",
  ): Map<string, Record<string, unknown>> | undefined {
    if (this.#deps.port === undefined || roots.length === 0) return undefined;
    const includeExtensions = kind === "require" || subpath === ".";
    const batch: string[] = [];
    let totalBytes = 0;

    for (const root of roots) {
      const pkgPath = `${root}/package.json`;
      const cachedPkg = this.#frozenPackages.get(pkgPath);
      if (cachedPkg !== undefined && cachedPkg !== null) break;
      const target = subpath === "." ? root : `${root}/${subpath.slice(2)}`;
      const level = includeExtensions
        ? [pkgPath, target, `${target}.js`, `${target}.json`, `${target}.node`]
        : [pkgPath, target];
      let hitCachedTarget = false;
      for (const candidate of level) {
        if (this.#frozenPackages.get(candidate) === null) continue;
        if (this.#frozenInfo.has(candidate)) {
          const cached = this.#frozenInfo.get(candidate);
          if (cached !== null && cached !== undefined) {
            hitCachedTarget = true;
            break;
          }
          continue;
        }
        const byteLength = UTF8_ENCODE.encode(candidate).byteLength;
        if (
          byteLength === 0
          || byteLength > 4095
          || batch.length >= MAX_MODULE_CANDIDATES
          || totalBytes + byteLength > MAX_MODULE_CANDIDATES_TOTAL_BYTES
        ) {
          break;
        }
        batch.push(candidate);
        totalBytes += byteLength;
      }
      if (hitCachedTarget || batch.length >= MAX_MODULE_CANDIDATES) break;
    }
    if (batch.length === 0) return undefined;

    const reply = this.#deps.port.resolve(batch, {
      stopAtFirst: true,
      includeBytes: true,
      maxFileBytes: PREFETCH_INLINE_BYTES,
    });
    let turnPackages: Map<string, Record<string, unknown>> | undefined;
    for (let i = 0; i < reply.entries.length; i += 1) {
      const path = batch[i];
      const entry = reply.entries[i];
      if (path === undefined || entry === undefined) continue;
      if (entry.kind === "missing") {
        this.#recordFrozenMissing(path);
        if (path.endsWith("/package.json")) this.#recordFrozenPackageMissing(path);
        continue;
      }
      if (entry.kind === "error") break;
      try {
        this.#deps.validateCanonical(path, entry.canonical);
      } catch {
        break;
      }
      this.#recordFrozenInfo(path, { path: entry.canonical, mode: entry.mode });
      if (entry.kind === "file-bytes" && path.endsWith("/package.json")) {
        try {
          const parsed = this.#parsePackageJson(path, UTF8_DECODE.decode(entry.bytes));
          this.#storePackageJson(path, entry.canonical, entry.mode, reply.generation, parsed);
          (turnPackages ??= new Map()).set(path, parsed);
        } catch {
          break;
        }
      }
    }
    return turnPackages;
  }
}
