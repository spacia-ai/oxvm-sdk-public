import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { boolean, exactKeys, integer, record, string } from "../../decode.ts";
import type { TransformedSource } from "./compiler.ts";
import type { ModuleBindings } from "./module-bindings.ts";

/**
 * Lowered ES modules a process can reuse instead of lowering them again.
 *
 * Lowering an ES module (Babel's binding analysis, then SWC's SystemJS and CommonJS passes) costs far more than running
 * most modules: a 1.5 MB server bundle took about 40 s of a phone's 47 s start (2026-12-04). The result depends only on
 * the module's text, its file name, its function-source marker and this lowering's version, so an entry is keyed by a
 * SHA-256 of exactly those and a changed file can never meet a stale entry.
 *
 * The entries come from the runtime (the VM's storage, per workspace) at process start and new ones go back to it; a
 * process only reads and adds. Nothing here trusts an entry more than the module text it replaces: an entry is code the
 * same workspace's processes produced from its own files.
 */

/** Changes with any change to what lowering produces for the same input (module-bindings.ts, compiler.ts). */
export const TRANSFORM_CACHE_FORMAT = 2;
/** A module whose lowered parts are larger than this is lowered every time instead of being kept. */
export const TRANSFORM_CACHE_ENTRY_MAX_CHARACTERS = 48 * 1024 * 1024;
/** New entries wait this long for more before they are sent, so one start sends one batch. */
const PUBLISH_DELAY_MS = 1_000;

/** What linking needs of a module: its bindings without the text that only lowering reads. */
export type ModuleShape = Omit<ModuleBindings, "code" | "map" | "implementation" | "prelowered">;
export interface LoweredModule {
  readonly shape: ModuleShape;
  /** The module's SystemJS registration and its implementation, both as `transformSource` returned them. */
  readonly registration: TransformedSource;
  readonly implementation: TransformedSource;
}
export interface TransformCacheEntry { readonly key: string; readonly module: LoweredModule }
/** A batch for the runtime: entries made since the last batch, and every key this process used so far. */
export interface TransformCacheBatch { readonly entries: readonly TransformCacheEntry[]; readonly used: readonly string[] }

// Captured before application code runs: a program's timers must not decide when its runtime is told.
const delay = setTimeout.bind(globalThis);
const encoder = new TextEncoder();

export class ModuleTransforms {
  readonly #known = new Map<string, LoweredModule>();
  readonly #pending = new Map<string, ModuleBindings>();
  readonly #used = new Set<string>();
  #fresh: TransformCacheEntry[] = [];
  #scheduled = false;

  constructor(entries: Iterable<TransformCacheEntry>, readonly publish: (batch: TransformCacheBatch) => void) {
    for (const entry of entries) this.#known.set(entry.key, entry.module);
  }

  /** The entry key of a module: its lowering's version, file, marker and text. */
  key(file: string, marker: string | undefined, source: string): string {
    const hash = sha256.create();
    hash.update(encoder.encode(`oxidevm-transform-cache:${String(TRANSFORM_CACHE_FORMAT)}\0${file}\0${marker ?? ""}\0`));
    hash.update(encoder.encode(source));
    return bytesToHex(hash.digest());
  }

  /** A module's bindings: from its entry, whose text is left empty because `lower` answers from the entry too. */
  bindings(key: string, analyze: () => ModuleBindings): ModuleBindings {
    const known = this.#known.get(key);
    if (known !== undefined) {
      this.#used.add(key);
      return { ...known.shape, code: "", map: "", implementation: { code: "", map: "" } };
    }
    const bindings = analyze();
    this.#pending.set(key, bindings);
    return bindings;
  }

  /** A module's two lowered parts: from its entry, or lowered from the bindings `bindings` made and then kept. */
  lower(key: string, bindings: ModuleBindings, lowerParts: (bindings: ModuleBindings) => Pick<LoweredModule, "registration" | "implementation">): Pick<LoweredModule, "registration" | "implementation"> {
    const known = this.#known.get(key);
    if (known !== undefined) return known;
    const parts = lowerParts(bindings);
    const analyzed = this.#pending.get(key);
    this.#pending.delete(key);
    if (analyzed !== undefined && size(parts) <= TRANSFORM_CACHE_ENTRY_MAX_CHARACTERS) {
      const module: LoweredModule = { shape: shapeOf(analyzed), ...parts };
      this.#known.set(key, module);
      this.#used.add(key);
      this.#fresh.push({ key, module });
      this.#schedule();
    }
    return parts;
  }

  /** Sends what is new now; a process that ends soon after lowering would otherwise lose it. */
  flush(): void {
    this.#scheduled = false;
    if (this.#fresh.length === 0) return;
    const entries = this.#fresh;
    this.#fresh = [];
    this.publish({ entries, used: [...this.#used] });
  }

  #schedule(): void {
    if (this.#scheduled) return;
    this.#scheduled = true;
    delay(() => { this.flush(); }, PUBLISH_DELAY_MS);
  }
}

function shapeOf(bindings: ModuleBindings): ModuleShape {
  const { imports, exports, forwards, stars, dependencies, runtimeName, factoryName, topLevelAwait } = bindings;
  return { imports, exports, forwards, stars, dependencies, runtimeName, factoryName, topLevelAwait };
}

function size(parts: Pick<LoweredModule, "registration" | "implementation">): number {
  return parts.registration.code.length + parts.registration.map.length + parts.implementation.code.length + parts.implementation.map.length;
}

/** Approximate UTF-8 footprint of one cached module entry for bounded in-memory pooling. */
export function estimateTransformEntryBytes(entry: TransformCacheEntry): number {
  return size(entry.module) + 512;
}

/** Encodes a versioned transform-cache file envelope; a format bump rejects older files cleanly. */
export function encodeTransformCacheEnvelope(entries: readonly TransformCacheEntry[]): Uint8Array<ArrayBuffer> {
  return new Uint8Array(encoder.encode(JSON.stringify({ version: TRANSFORM_CACHE_FORMAT, entries })));
}

/** Decodes either a versioned envelope or a legacy bare entry array; rejects mismatched versions or extra keys. */
export function decodeTransformCachePayload(value: unknown): TransformCacheEntry[] {
  if (Array.isArray(value)) return decodeTransformCacheEntries(value);
  const envelope = record(value, "transform cache envelope");
  exactKeys(envelope, ["version", "entries"]);
  const version = integer(envelope["version"], "transform cache format version", 1);
  if (version !== TRANSFORM_CACHE_FORMAT) {
    throw new TypeError(`Unsupported transform cache format version: ${String(version)}`);
  }
  return decodeTransformCacheEntries(envelope["entries"]);
}

/** Entries as the runtime sends them at process start; a malformed one fails the start, never a module. */
export function decodeTransformCacheEntries(value: unknown): TransformCacheEntry[] {
  if (!Array.isArray(value)) throw new TypeError("Transform cache entries must be an array");
  return value.map((item: unknown) => decodeTransformCacheEntry(item));
}

export function decodeTransformCacheEntry(value: unknown): TransformCacheEntry {
  const input = record(value, "transform cache entry");
  exactKeys(input, ["key", "module"]);
  const key = string(input["key"], "transform cache key");
  if (!/^[0-9a-f]{64}$/u.test(key)) throw new TypeError("Invalid transform cache key");
  const module = record(input["module"], "lowered module");
  exactKeys(module, ["shape", "registration", "implementation"]);
  return { key, module: { shape: decodeShape(module["shape"]), registration: decodeSource(module["registration"]), implementation: decodeSource(module["implementation"]) } };
}

function decodeSource(value: unknown): TransformedSource {
  const input = record(value, "lowered source");
  exactKeys(input, ["code", "map"]);
  return { code: string(input["code"], "lowered code"), map: string(input["map"], "lowered source map") };
}

function list<T>(value: unknown, label: string, item: (entry: Readonly<Record<string, unknown>>) => T): T[] {
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array`);
  return value.map((entry: unknown) => item(record(entry, label)));
}

function stringList(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new TypeError(`${label} list must be an array`);
  return value.map((entry: unknown) => string(entry, label));
}

const nullableString =(value: unknown, label: string): string | null => (value === null ? null : string(value, label));

function decodeShape(value: unknown): ModuleShape {
  const input = record(value, "module shape");
  exactKeys(input, ["imports", "exports", "forwards", "stars", "dependencies", "runtimeName", "factoryName", "topLevelAwait"]);
  return {
    imports: list(input["imports"], "module import", entry => { exactKeys(entry, ["source", "imported", "local"]); return { source: string(entry["source"], "import source"), imported: nullableString(entry["imported"], "imported name"), local: string(entry["local"], "import local") }; }),
    exports: list(input["exports"], "module export", entry => { exactKeys(entry, ["exported", "local"]); return { exported: string(entry["exported"], "exported name"), local: string(entry["local"], "export local") }; }),
    forwards: list(input["forwards"], "module forward", entry => { exactKeys(entry, ["source", "imported", "exported"]); return { source: string(entry["source"], "forward source"), imported: nullableString(entry["imported"], "forwarded name"), exported: string(entry["exported"], "forward exported") }; }),
    stars: stringList(input["stars"], "star source"),
    dependencies: list(input["dependencies"], "module dependency", entry => {
      exactKeys(entry, ["source", "attributes"]);
      const attributes = record(entry["attributes"], "dependency attributes");
      return { source: string(entry["source"], "dependency source"), attributes: Object.fromEntries(Object.entries(attributes).map(([name, attribute]) => [name, string(attribute, "dependency attribute")])) };
    }),
    runtimeName: string(input["runtimeName"], "runtime name"),
    factoryName: string(input["factoryName"], "factory name"),
    topLevelAwait: boolean(input["topLevelAwait"], "top-level await"),
  };
}
