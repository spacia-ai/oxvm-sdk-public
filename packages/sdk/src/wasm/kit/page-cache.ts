/**
 * Bounded LRU page cache with read-ahead granularity and dirty extent coalescing for
 * POSIX-over-Linux-bridge module filesystems (`host.kit.posix.bufferedFs`). Entries are keyed by the
 * caller's file key; `bufferedFs` uses the host file identity (`device:inode`), not a path.
 */

export const DEFAULT_PAGE_CACHE_MAX_BYTES = 16 * 1024 * 1024;
export const DEFAULT_PAGE_SIZE_BYTES = 64 * 1024;
export const MAX_COALESCED_EXTENT_BYTES = 1024 * 1024;

export interface DirtyExtent {
  readonly offset: number;
  readonly bytes: Uint8Array;
}

export interface PageCacheOptions {
  readonly maxBytes?: number;
  readonly pageBytes?: number;
  readonly onFlushDirty?: (path: string, extents: readonly DirtyExtent[]) => void;
}

export interface PageCacheStats {
  readonly hits: number;
  readonly misses: number;
  readonly evictions: number;
  readonly dirtyFlushes: number;
  readonly cachedBytes: number;
}

interface PageSlot {
  readonly data: Uint8Array;
  validLength: number;
  dirtyStart: number;
  dirtyEnd: number;
}

interface CachedFile {
  readonly pages: Map<number, PageSlot>;
  /** Exact known file size (from stat, truncate, O_TRUNC, or EOF pread); undefined until observed. */
  size: number | undefined;
  /** Highest end offset written locally; guarantees stat() never under-reports unflushed growth. */
  writtenEnd: number;
}

interface LruEntry {
  readonly path: string;
  readonly pageIndex: number;
}

function lruKey(path: string, pageIndex: number): string {
  return `${path}\0${String(pageIndex)}`;
}

function isDirty(slot: PageSlot): boolean {
  return slot.dirtyStart < slot.dirtyEnd;
}

export class FilePageCache {
  readonly #maxBytes: number;
  readonly #pageBytes: number;
  readonly #onFlushDirty: ((path: string, extents: readonly DirtyExtent[]) => void) | undefined;
  readonly #files = new Map<string, CachedFile>();
  readonly #lru = new Map<string, LruEntry>();
  #totalBytes = 0;
  #hits = 0;
  #misses = 0;
  #evictions = 0;
  #dirtyFlushes = 0;

  constructor(options: PageCacheOptions = {}) {
    this.#pageBytes = Math.max(4096, options.pageBytes ?? DEFAULT_PAGE_SIZE_BYTES);
    this.#maxBytes = Math.max(this.#pageBytes * 2, options.maxBytes ?? DEFAULT_PAGE_CACHE_MAX_BYTES);
    this.#onFlushDirty = options.onFlushDirty;
  }

  get pageBytes(): number {
    return this.#pageBytes;
  }

  stats(): PageCacheStats {
    return {
      hits: this.#hits,
      misses: this.#misses,
      evictions: this.#evictions,
      dirtyFlushes: this.#dirtyFlushes,
      cachedBytes: this.#totalBytes,
    };
  }

  knownSize(path: string): number | undefined {
    const file = this.#files.get(path);
    if (file === undefined || file.size === undefined) return undefined;
    return Math.max(file.size, file.writtenEnd);
  }

  minSize(path: string): number {
    const file = this.#files.get(path);
    if (file === undefined) return 0;
    return Math.max(file.size ?? 0, file.writtenEnd);
  }

  setKnownSize(path: string, size: number): void {
    const file = this.#ensureFile(path);
    file.size = Math.max(size, file.writtenEnd);
  }

  hasDirty(path?: string): boolean {
    if (path !== undefined) {
      const file = this.#files.get(path);
      if (file === undefined) return false;
      for (const slot of file.pages.values()) {
        if (isDirty(slot)) return true;
      }
      return false;
    }
    for (const file of this.#files.values()) {
      for (const slot of file.pages.values()) {
        if (isDirty(slot)) return true;
      }
    }
    return false;
  }

  dirtyPaths(): string[] {
    const paths: string[] = [];
    for (const [path, file] of this.#files) {
      for (const slot of file.pages.values()) {
        if (isDirty(slot)) {
          paths.push(path);
          break;
        }
      }
    }
    return paths;
  }

  readRange(
    path: string,
    position: number,
    length: number,
    target: Uint8Array,
    targetOffset: number,
    fillPage: (pageOffset: number, count: number) => Uint8Array,
  ): number {
    if (length <= 0) return 0;
    const file = this.#ensureFile(path);
    if (file.size !== undefined && position >= file.size) {
      this.#hits++;
      return 0;
    }
    let copied = 0;
    let cursor = position;
    while (copied < length) {
      if (file.size !== undefined && cursor >= file.size) break;
      const pageIndex = Math.floor(cursor / this.#pageBytes);
      const offsetInPage = cursor - pageIndex * this.#pageBytes;
      const pageOffset = pageIndex * this.#pageBytes;
      let slot = file.pages.get(pageIndex);
      if (slot !== undefined) {
        this.#hits++;
        this.#touch(path, pageIndex);
      } else {
        this.#misses++;
        const bytes = fillPage(pageOffset, this.#pageBytes);
        slot = this.#insertPage(path, file, pageIndex, bytes);
        if (bytes.byteLength < this.#pageBytes) {
          // The host's EOF; unflushed writes past it still count toward the file size.
          const observedEnd = Math.max(pageOffset + bytes.byteLength, file.writtenEnd);
          file.size = file.size === undefined ? observedEnd : Math.min(file.size, observedEnd);
        }
      }
      this.#extendToSize(file, slot, pageOffset);
      const available = slot.validLength - offsetInPage;
      if (available <= 0) break;
      const chunk = Math.min(length - copied, available);
      target.set(slot.data.subarray(offsetInPage, offsetInPage + chunk), targetOffset + copied);
      copied += chunk;
      cursor += chunk;
      if (offsetInPage + chunk < this.#pageBytes && offsetInPage + chunk === slot.validLength) break;
    }
    return copied;
  }

  /**
   * Caches `length` bytes at `position` as dirty data. A page that the write covers only partly and whose
   * existing bytes are neither cached nor known to lie past EOF is loaded with `fillPartialPage`; without
   * one, the write stops before that page and returns the bytes cached so far, so the caller can write the
   * rest through to the host instead of flushing zeros over bytes it never read.
   */
  writeRange(
    path: string,
    position: number,
    source: Uint8Array,
    sourceOffset: number,
    length: number,
    fillPartialPage: ((pageOffset: number, count: number) => Uint8Array) | undefined,
  ): number {
    if (length <= 0) return 0;
    const file = this.#ensureFile(path);
    let written = 0;
    let cursor = position;
    while (written < length) {
      const pageIndex = Math.floor(cursor / this.#pageBytes);
      const offsetInPage = cursor - pageIndex * this.#pageBytes;
      const chunk = Math.min(length - written, this.#pageBytes - offsetInPage);
      let slot = file.pages.get(pageIndex);
      if (slot === undefined) {
        const pageOffset = pageIndex * this.#pageBytes;
        const overwritesWhole = offsetInPage === 0 && chunk === this.#pageBytes;
        const pastKnownEof = file.size !== undefined && pageOffset >= file.size;
        const needsExisting = !overwritesWhole && !pastKnownEof;
        if (needsExisting && fillPartialPage === undefined) break;
        const initial = needsExisting && fillPartialPage !== undefined
          ? fillPartialPage(pageOffset, this.#pageBytes)
          : new Uint8Array(0);
        slot = this.#insertPage(path, file, pageIndex, initial);
      } else {
        this.#touch(path, pageIndex);
      }
      if (offsetInPage > slot.validLength) {
        slot.data.fill(0, slot.validLength, offsetInPage);
      }
      slot.data.set(source.subarray(sourceOffset + written, sourceOffset + written + chunk), offsetInPage);
      const endInPage = offsetInPage + chunk;
      if (endInPage > slot.validLength) slot.validLength = endInPage;
      const markStart = Math.min(slot.dirtyStart, offsetInPage);
      const markEnd = Math.max(slot.dirtyEnd, endInPage);
      slot.dirtyStart = markStart;
      slot.dirtyEnd = markEnd;
      written += chunk;
      cursor += chunk;
    }
    if (written === 0) return 0;
    if (cursor > file.writtenEnd) file.writtenEnd = cursor;
    if (file.size !== undefined && cursor > file.size) {
      file.size = cursor;
    }
    return written;
  }

  collectDirtyExtents(path: string): DirtyExtent[] {
    const file = this.#files.get(path);
    if (file === undefined) return [];
    const dirtyIndices: number[] = [];
    for (const [pageIndex, slot] of file.pages) {
      if (isDirty(slot)) dirtyIndices.push(pageIndex);
    }
    if (dirtyIndices.length === 0) return [];
    dirtyIndices.sort((left, right) => left - right);

    const extents: DirtyExtent[] = [];
    let runStart = -1;
    let runEnd = -1;
    let parts: Uint8Array[] = [];

    const emitRun = (): void => {
      if (runStart < 0 || parts.length === 0) return;
      if (parts.length === 1) {
        const single = parts[0];
        if (single !== undefined) extents.push({ offset: runStart, bytes: single.slice() });
      } else {
        const merged = new Uint8Array(runEnd - runStart);
        let pos = 0;
        for (const part of parts) {
          merged.set(part, pos);
          pos += part.byteLength;
        }
        extents.push({ offset: runStart, bytes: merged });
      }
      runStart = -1;
      runEnd = -1;
      parts = [];
    };

    for (const pageIndex of dirtyIndices) {
      const slot = file.pages.get(pageIndex);
      if (slot === undefined || !isDirty(slot)) continue;
      const absStart = pageIndex * this.#pageBytes + slot.dirtyStart;
      const absEnd = pageIndex * this.#pageBytes + slot.dirtyEnd;
      const slice = slot.data.subarray(slot.dirtyStart, slot.dirtyEnd);
      if (runStart >= 0 && absStart === runEnd && (absEnd - runStart) <= MAX_COALESCED_EXTENT_BYTES) {
        parts.push(slice);
        runEnd = absEnd;
      } else {
        emitRun();
        runStart = absStart;
        runEnd = absEnd;
        parts = [slice];
      }
    }
    emitRun();
    return extents;
  }

  markRangeClean(path: string, offset: number, length: number): void {
    const file = this.#files.get(path);
    if (file === undefined || length <= 0) return;
    const end = offset + length;
    const firstPage = Math.floor(offset / this.#pageBytes);
    const lastPage = Math.floor((end - 1) / this.#pageBytes);
    for (let pageIndex = firstPage; pageIndex <= lastPage; pageIndex++) {
      const slot = file.pages.get(pageIndex);
      if (slot === undefined || !isDirty(slot)) continue;
      const pageStart = pageIndex * this.#pageBytes;
      const clearStart = Math.max(0, offset - pageStart);
      const clearEnd = Math.min(this.#pageBytes, end - pageStart);
      if (clearStart <= slot.dirtyStart && clearEnd >= slot.dirtyEnd) {
        slot.dirtyStart = this.#pageBytes;
        slot.dirtyEnd = 0;
      } else if (clearStart <= slot.dirtyStart && clearEnd > slot.dirtyStart) {
        slot.dirtyStart = clearEnd;
      } else if (clearEnd >= slot.dirtyEnd && clearStart < slot.dirtyEnd) {
        slot.dirtyEnd = clearStart;
      }
    }
  }

  markClean(path: string): void {
    const file = this.#files.get(path);
    if (file === undefined) return;
    for (const slot of file.pages.values()) {
      slot.dirtyStart = this.#pageBytes;
      slot.dirtyEnd = 0;
    }
  }

  /** Drops any cached pages overlapping `[offset, offset + length)` after a pass-through host write. */
  invalidateRange(path: string, offset: number, length: number): void {
    const file = this.#files.get(path);
    if (file === undefined || length <= 0) return;
    const end = offset + length;
    const firstPage = Math.floor(offset / this.#pageBytes);
    const lastPage = Math.floor((end - 1) / this.#pageBytes);
    for (let pageIndex = firstPage; pageIndex <= lastPage; pageIndex += 1) {
      const slot = file.pages.get(pageIndex);
      if (slot === undefined) continue;
      file.pages.delete(pageIndex);
      this.#lru.delete(lruKey(path, pageIndex));
      this.#totalBytes -= slot.data.byteLength;
    }
    if (end > file.writtenEnd) file.writtenEnd = end;
    if (file.size !== undefined && end > file.size) file.size = end;
  }

  truncate(path: string, length: number): void {
    const file = this.#files.get(path);
    if (file === undefined) return;
    file.size = length;
    file.writtenEnd = Math.min(file.writtenEnd, length);
    const keepPages = Math.ceil(length / this.#pageBytes);
    for (const [pageIndex, slot] of Array.from(file.pages.entries())) {
      if (pageIndex >= keepPages) {
        file.pages.delete(pageIndex);
        this.#lru.delete(lruKey(path, pageIndex));
        this.#totalBytes -= slot.data.byteLength;
      } else {
        const tail = Math.min(this.#pageBytes, length - pageIndex * this.#pageBytes);
        if (tail > slot.validLength) {
          // Growth zero-fills from the old EOF, so a cached partial page gains a valid zero region.
          slot.data.fill(0, slot.validLength, tail);
          slot.validLength = tail;
        } else if (tail < slot.validLength) {
          slot.data.fill(0, tail, slot.validLength);
          slot.validLength = tail;
        }
        if (slot.dirtyEnd > tail) {
          slot.dirtyEnd = tail;
          if (slot.dirtyStart >= slot.dirtyEnd) {
            slot.dirtyStart = this.#pageBytes;
            slot.dirtyEnd = 0;
          }
        }
      }
    }
  }

  remove(path: string): void {
    const file = this.#files.get(path);
    if (file === undefined) return;
    for (const [pageIndex, slot] of file.pages) {
      this.#lru.delete(lruKey(path, pageIndex));
      this.#totalBytes -= slot.data.byteLength;
    }
    this.#files.delete(path);
  }

  clear(): void {
    this.#files.clear();
    this.#lru.clear();
    this.#totalBytes = 0;
  }

  /**
   * A page cached short at an earlier EOF gains the zero-filled gap up to the current size, which a later
   * write past that page (not yet flushed) grew; the host holds nothing there that the cache has not seen.
   */
  #extendToSize(file: CachedFile, slot: PageSlot, pageOffset: number): void {
    const end = Math.max(file.size ?? 0, file.writtenEnd);
    const tail = Math.min(this.#pageBytes, end - pageOffset);
    if (tail <= slot.validLength) return;
    slot.data.fill(0, slot.validLength, tail);
    slot.validLength = tail;
  }

  #ensureFile(path: string): CachedFile {
    let file = this.#files.get(path);
    if (file === undefined) {
      file = { pages: new Map(), size: undefined, writtenEnd: 0 };
      this.#files.set(path, file);
    }
    return file;
  }

  #touch(path: string, pageIndex: number): void {
    const key = lruKey(path, pageIndex);
    const entry = this.#lru.get(key);
    if (entry !== undefined) {
      this.#lru.delete(key);
      this.#lru.set(key, entry);
    }
  }

  #insertPage(path: string, file: CachedFile, pageIndex: number, initial: Uint8Array): PageSlot {
    this.#evictIfNeeded(path);
    // Eviction drops a file record whose last clean page it removed; the page inserted here keeps it alive.
    if (this.#files.get(path) !== file) this.#files.set(path, file);
    const data = new Uint8Array(this.#pageBytes);
    const validLength = Math.min(initial.byteLength, this.#pageBytes);
    if (validLength > 0) data.set(initial.subarray(0, validLength), 0);
    const slot: PageSlot = {
      data,
      validLength,
      dirtyStart: this.#pageBytes,
      dirtyEnd: 0,
    };
    file.pages.set(pageIndex, slot);
    this.#lru.set(lruKey(path, pageIndex), { path, pageIndex });
    this.#totalBytes += this.#pageBytes;
    return slot;
  }

  #evictIfNeeded(protectPath: string): void {
    while (this.#totalBytes + this.#pageBytes > this.#maxBytes && this.#lru.size > 0) {
      if (this.#evictOldestClean()) continue;
      // Only dirty pages remain: flush one path's dirty pages via callback so no writes are dropped.
      const candidatePath = this.#pickDirtyPath(protectPath);
      if (candidatePath === undefined || this.#onFlushDirty === undefined) break;
      const extents = this.collectDirtyExtents(candidatePath);
      if (extents.length === 0) break;
      this.#dirtyFlushes++;
      this.#onFlushDirty(candidatePath, extents);
      this.markClean(candidatePath);
      if (!this.#evictOldestClean()) break;
    }
  }

  #evictOldestClean(): boolean {
    for (const [key, entry] of this.#lru) {
      const file = this.#files.get(entry.path);
      const slot = file?.pages.get(entry.pageIndex);
      if (slot === undefined) {
        this.#lru.delete(key);
        continue;
      }
      if (!isDirty(slot)) {
        file?.pages.delete(entry.pageIndex);
        if (file !== undefined && file.pages.size === 0 && file.size === undefined) {
          this.#files.delete(entry.path);
        }
        this.#lru.delete(key);
        this.#totalBytes -= slot.data.byteLength;
        this.#evictions++;
        return true;
      }
    }
    return false;
  }

  #pickDirtyPath(protectPath: string): string | undefined {
    let fallback: string | undefined;
    for (const entry of this.#lru.values()) {
      const slot = this.#files.get(entry.path)?.pages.get(entry.pageIndex);
      if (slot === undefined || !isDirty(slot)) continue;
      if (entry.path !== protectPath) return entry.path;
      fallback ??= entry.path;
    }
    return fallback;
  }
}
