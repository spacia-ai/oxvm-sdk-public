import { loadApplicationSourceMap } from "./application-source-map.ts";
import { createNodeUrl } from "./node-url.ts";
import { VMError } from "../../errors.ts";
import type { TransformedSource } from "./compiler.ts";
import { SourceMap } from "./node-source-map.ts";

export type ExecutableRole = "commonjs" | "module-implementation" | "module-registration" | "generated-function" | "script";
type ExecutableMapping = { readonly path: string; readonly role: ExecutableRole; readonly characters: number } & (
  { readonly kind: "identity"; readonly application: SourceMap | undefined; readonly wrapperLines: number } |
  { readonly kind: "mapped"; readonly map: SourceMap; readonly application: SourceMap | undefined; readonly wrapperLines: number } |
  /** A large map kept as text: decoded the first time a stack frame in its body is mapped. */
  { readonly kind: "deferred"; readonly text: string; readonly application: SourceMap | undefined; readonly wrapperLines: number } |
  /** A deferred map that did not decode. */
  { readonly kind: "unmapped"; readonly application: SourceMap | undefined; readonly wrapperLines: number }
);

/**
 * A map at least this long is neither decoded nor inlined when its body is emitted. Decoding a bundle's map, then
 * writing it again as an inline URL, took about 2 s of a phone's start for a 1.5 MB server bundle (2026-12-04), while
 * only a mapped stack frame reads it. Smaller maps keep the inline URL developer tools read.
 */
export const DEFERRED_MAP_CHARACTERS = 256 * 1024;

interface ApplicationMap { readonly map: SourceMap; readonly characters: number }

/** One process owns the maps for its evaluated bodies. Compilation identities
 * remain distinct across ESM lowering passes and require.cache invalidation. */
export class ExecutableSources {
  /** In the order they were emitted, which is the order they are forgotten in. */
  readonly #maps = new Map<string, ExecutableMapping>();
  #mapCharacters = 0;
  #emitted = 0;
  readonly #budget: number;
  /** A program's own source maps by file identity, oldest first; each slot knows what it was charged. */
  readonly #application = new Map<string, { module: ApplicationMap | undefined; generated: ApplicationMap | undefined }>();
  readonly #read: (path: string) => string;
  #support = support(false, false, false);
  readonly #urls: ReturnType<typeof createNodeUrl>;

  constructor(read: (path: string) => string = () => { throw new VMError("FEATURE_NOT_AVAILABLE", "Source-map reads need the Linux file owner"); }, cwd: () => string = () => "/", budget = 64 * 1024 * 1024) {
    this.#read = read;
    this.#budget = budget;
    this.#urls = createNodeUrl(cwd);
  }

  getSourceMapsSupport() { return this.#support; }

  setSourceMapsSupport(enabled: unknown, options: unknown = {}): void {
    if (typeof enabled !== "boolean" || typeof options !== "object" || options === null || Array.isArray(options)) throw invalidSupport();
    const nodeModules: unknown = Reflect.get(options, "nodeModules");
    const generatedCode: unknown = Reflect.get(options, "generatedCode");
    if ((nodeModules !== undefined && typeof nodeModules !== "boolean") || (generatedCode !== undefined && typeof generatedCode !== "boolean")) throw invalidSupport();
    this.#support = support(enabled, nodeModules ?? false, generatedCode ?? false);
  }

  registerApplication(path: string, content: string, generated = false): void {
    if (!this.#support.enabled || (!this.#support.nodeModules && path.split("/").includes("node_modules"))
      || (generated && !this.#support.generatedCode)) return;
    let alias: string | undefined;
    for (const match of content.matchAll(/\/[/*]#\s+sourceURL=(\S+)/gu)) alias = match[1];
    if (generated && alias === undefined) return;
    const key = path.startsWith("data:") ? path : this.#urls.pathToFileURL(path).href;
    const map = loadApplicationSourceMap(generated && alias !== undefined ? this.#key(alias) : path, content, this.#read);
    const identities = alias === undefined ? [key] : [key, this.#key(alias)];
    // Whatever these identities held is replaced: a reloaded file's earlier map is not counted beside its new one.
    for (const identity of identities) {
      const entry = this.#application.get(identity), slot = generated ? entry?.generated : entry?.module;
      if (entry === undefined || slot === undefined) continue;
      this.#mapCharacters -= slot.characters;
      if (generated) entry.generated = undefined; else entry.module = undefined;
      if (entry.module === undefined && entry.generated === undefined) this.#application.delete(identity);
    }
    if (map === undefined) return;
    const characters = JSON.stringify(map.payload).length;
    if (characters > this.#budget || !this.#room(characters, identities.length)) {
      throw new VMError("QUOTA_EXCEEDED", "Application source-map registry budget exhausted", { path });
    }
    this.#mapCharacters += characters;
    // The map is charged once, to its first identity.
    for (const [index, identity] of identities.entries()) {
      const entry = this.#application.get(identity) ?? { module: undefined, generated: undefined }, slot = { map, characters: index === 0 ? characters : 0 };
      if (generated) entry.generated = slot; else entry.module = slot;
      this.#application.set(identity, entry);
    }
  }

  findSourceMap(path: unknown): SourceMap | undefined {
    if (this.#application.size === 0) return undefined;
    if (typeof path !== "string" || path.startsWith("node:")
      || (!this.#support.nodeModules && path.split("/").includes("node_modules"))) return undefined;
    const entry = this.#application.get(this.#key(path));
    return entry?.module?.map ?? entry?.generated?.map;
  }

  #key(path: string): string {
    return URL.canParse(path) ? path : this.#urls.pathToFileURL(path).href;
  }

  /**
   * Makes room for `characters` more, and for `identities` more application entries. What is oldest is forgotten first:
   * loaded bodies, then the program's own source maps. A program that keeps loading code (a development server
   * reloading its bundles) keeps running; a stack frame in a forgotten body is reported by its compiled location, and
   * one whose source map was forgotten by the position in the file that ran.
   */
  #room(characters: number, identities = 0): boolean {
    const fits = (): boolean => this.#mapCharacters + characters <= this.#budget;
    for (const [url, oldest] of this.#maps) {
      if (this.#maps.size < 65_536 && fits()) break;
      this.#maps.delete(url); this.#mapCharacters -= oldest.characters;
    }
    for (const [identity, oldest] of this.#application) {
      if (this.#application.size + identities <= 65_536 && fits()) break;
      this.#application.delete(identity); this.#mapCharacters -= (oldest.module?.characters ?? 0) + (oldest.generated?.characters ?? 0);
    }
    return fits();
  }

  /** The identity of one more loaded body. A body that could never fit is refused. */
  #admit(characters: number, path: string, role: ExecutableRole): string {
    if (characters > this.#budget || !this.#room(characters)) throw new VMError("QUOTA_EXCEEDED", "Executable source-map budget exhausted", { path, role });
    return `oxidevm:compiled/${String(++this.#emitted)}/${encodeURIComponent(path)}`;
  }

  emitScript(source: string, path: string, role: "script" | "commonjs" = "script"): string {
    const url = this.#admit(source.length, path, role);
    this.#maps.set(url, { path, role, characters: source.length, kind: "identity", application: role === "commonjs" ? this.findSourceMap(path) : undefined, wrapperLines: role === "commonjs" ? 2 : 0 });
    this.#mapCharacters += source.length;
    return `${role === "commonjs" ? normalizeExecutableSource(source) : source}\n//# sourceURL=${url}`;
  }

  emit(source: TransformedSource, path: string, role: ExecutableRole): string {
    if (source.map.length > this.#budget) throw new VMError("QUOTA_EXCEEDED", "Executable source-map budget exhausted", { path, role });
    const wrapperLines = role === "script" ? 0 : 2;
    if (source.map.length >= DEFERRED_MAP_CHARACTERS) {
      const url = this.#admit(source.map.length, path, role);
      this.#maps.set(url, { path, role, characters: source.map.length, kind: "deferred", text: source.map, application: this.findSourceMap(path), wrapperLines });
      this.#mapCharacters += source.map.length;
      return `${normalizeExecutableSource(source.code)}\n//# sourceURL=${url}`;
    }
    const payload: unknown = JSON.parse(source.map);
    let map: SourceMap;
    try { map = new SourceMap(payload); }
    catch (error) {
      if (error instanceof VMError) throw new VMError(error.code, error.message, { ...error.detail, path, role });
      throw error;
    }
    const url = this.#admit(source.map.length, path, role);
    this.#maps.set(url, { path, role, characters: source.map.length, kind: "mapped", map, application: this.findSourceMap(path), wrapperLines });
    this.#mapCharacters += source.map.length;
    // Function's implicit wrapper adds two lines. Keep its map in original
    // compiler coordinates and account for that wrapper only during lookup.
    const inlineMap = JSON.stringify({ version: 3, sections: [{ offset: { line: wrapperLines, column: 0 }, map: payload }] });
    return `${normalizeExecutableSource(source.code)}\n//# sourceURL=${url}\n//# sourceMappingURL=data:application/json;charset=utf-8,${encodeURIComponent(inlineMap)}`;
  }

  /** A deferred map, decoded once; one that does not decode maps no frame, as an unreadable map would not. */
  #decoded(url: string, entry: Extract<ExecutableMapping, { readonly kind: "deferred" }>): ExecutableMapping {
    let map: SourceMap | undefined;
    try { map = new SourceMap(JSON.parse(entry.text)); } catch { map = undefined; }
    const rest = { path: entry.path, role: entry.role, characters: entry.characters, application: entry.application, wrapperLines: entry.wrapperLines };
    const decoded: ExecutableMapping = map === undefined ? { ...rest, kind: "unmapped" } : { ...rest, kind: "mapped", map };
    this.#maps.set(url, decoded);
    return decoded;
  }

  find(url: string, line: number, column: number): { readonly path: string; readonly role: ExecutableRole; readonly origin: ReturnType<SourceMap["findEntry"]> } | undefined {
    const known = this.#maps.get(url);
    if (known === undefined) return undefined;
    const entry = known.kind === "deferred" ? this.#decoded(url, known) : known;
    const originalLine = line - 1 - entry.wrapperLines;
    let origin: ReturnType<SourceMap["findEntry"]> = entry.kind === "identity"
      ? originalLine < 0 ? {} : { originalSource: entry.path, generatedLine: originalLine, generatedColumn: column - 1, originalLine, originalColumn: column - 1 }
      : entry.kind === "mapped" ? entry.map.findEntry(originalLine, column - 1) : {};
    if (this.#support.enabled && entry.application !== undefined
      && (this.#support.nodeModules || !entry.path.split("/").includes("node_modules"))
      && origin.originalLine !== undefined && origin.originalColumn !== undefined) {
      const application = entry.application.findEntry(origin.originalLine, origin.originalColumn);
      if (typeof application.originalSource === "string") origin = application;
    }
    return { path: entry.path, role: entry.role, origin };
  }
}

const sliceSource: unknown = Reflect.get(String.prototype, "slice"), applySource = Reflect.apply;
/** Keep hashbang normalization independent of application string and regexp hooks. */
export function normalizeExecutableSource(source: string): string {
  if (source.length < 2 || source[0] !== "#" || source[1] !== "!") return source;
  if (typeof sliceSource !== "function") throw new TypeError("Missing executable source normalizer");
  const tail: unknown = applySource(sliceSource, source, [2]);
  if (typeof tail !== "string") throw new TypeError("Invalid executable source normalization");
  return "//" + tail;
}

function support(enabled: boolean, nodeModules: boolean, generatedCode: boolean) {
  const value = { enabled, nodeModules, generatedCode };
  Object.setPrototypeOf(value, null);
  return Object.freeze(value);
}
function invalidSupport(): TypeError {
  return Object.assign(new TypeError("Source-map support requires boolean enabled/options"), { code: "ERR_INVALID_ARG_TYPE" });
}
