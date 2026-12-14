import type { NativeAddonLoader } from "./node-addon-initializer.js";
import { VMError } from "../../errors.ts";
import { moduleIdentity, type LocalModuleFiles, type ModuleCandidatesPort, type ModuleDependencyIdentity, type ModulePathInfo, type ModuleSource } from "./module-files.ts";
import { ModuleResolutionCache } from "./module-resolution-cache.ts";
import { eraseTypes } from "./node-module-typescript.ts";
import { hasModuleSyntax } from "./module-detection.ts";
import { createNodePath } from "./node-path.ts";
import { fileURLToPath } from "./node-url.ts";
import { resolvePackageTarget } from "./package-target.ts";
import { isNodeBuiltin } from "./commonjs.ts";
import { lateFailureError } from "../../js-process/late-failure.ts";
import { ModuleLookup, type FoundModulePath, type LocatedModulePath } from "./node-module-paths.ts";

interface GuestModuleFiles {
  readFileSync(path: string, encoding: "utf8"): unknown;
  statSync(path: string): { isFile(): boolean; isDirectory(): boolean } | undefined;
  realpathSync(path: string): string;
}

interface ModuleBuildProperty {
  readonly value: object;
}

interface ModuleBuild {
  readonly nodeVersion: string;
  readonly processBuild?: { readonly config: ModuleBuildProperty; readonly features: ModuleBuildProperty };
}

/** Only a Node 24 build with its type stripper compiled in and active can erase image code.
 * Read the trusted launch metadata before a guest can mutate its process features. */
function stripsTypes(build: ModuleBuild | undefined): boolean {
  if (build?.processBuild === undefined || !/^24\.\d+\.\d+$/u.test(build.nodeVersion)) return false;
  const { config, features } = build.processBuild;
  const variables: unknown = Object.hasOwn(config.value, "variables") ? Reflect.get(config.value, "variables") : undefined;
  return typeof variables === "object" && variables !== null && Object.hasOwn(variables, "node_use_amaro")
    && Reflect.get(variables, "node_use_amaro") === true && Object.hasOwn(features.value, "typescript")
    && Reflect.get(features.value, "typescript") === "strip";
}

/** Entries Rust freezes in each root; other dot-entries such as `.vite` or `.cache` stay live. */
function frozenEntry(name: string): boolean {
  return name !== "" && (!name.startsWith(".") || name === ".pnpm" || name === ".bun" || name === ".bin");
}

/** Linux owns lookups. Rust publishes the frozen roots (ADR 0026); only metadata inside their
 * frozen entries survives a call, and installed code outside every root is refused. */
export function createGuestModules(files: GuestModuleFiles, selected?: ModuleDependencyIdentity, loadNative?: NativeAddonLoader, pathInfo?: (path: string) => ModulePathInfo,
  conditions: readonly string[] = [], build?: ModuleBuild, stripTypesOption?: boolean, moduleCandidates?: ModuleCandidatesPort): LocalModuleFiles & { readonly lookup: ModuleLookup } {
  const dependencies = selected === undefined ? undefined : Object.freeze({ ...selected });
  const roots = dependencies !== undefined && "profile" in dependencies ? dependencies.roots : undefined;
  const node = dependencies === undefined || !("profile" in dependencies) || dependencies.runtime === "node";
  const stripTypesEnabled = node && stripsTypes(build) && stripTypesOption !== false;
  const paths = createNodePath(() => "/");
  /** The first entry name below the root that holds `path`; roots never overlap. */
  function entry(path: string) {
    const root = roots?.find(candidate => path === candidate.path || path.startsWith(candidate.path + "/"));
    return root === undefined ? undefined : { root, name: path.slice(root.path.length + 1).split("/")[0] ?? "" };
  }
  function frozen(path: string): boolean {
    const found = entry(path);
    return found !== undefined && (found.root.kind === "image" || frozenEntry(found.name));
  }
  /** The live tool-cache directory holding `path`, without a further node_modules below it. */
  function liveCache(path: string): string | undefined {
    const found = entry(path);
    if (found === undefined || found.root.kind === "image" || frozenEntry(found.name) || found.name.length < 2) return undefined;
    const cache = `${found.root.path}/${found.name}`;
    return path.slice(cache.length).split("/").includes("node_modules") ? undefined : cache;
  }
  function immutable(path: string): boolean {
    return (pathInfo !== undefined || moduleCandidates !== undefined) && paths.normalize(path) === path && frozen(path);
  }
  function admit(path: string): void {
    if (path.includes("\0") || /[\r\n]/u.test(path)) throw new TypeError("Invalid module path");
    const installed = path.split("/").includes("node_modules");
    if (roots !== undefined && !installed && !path.startsWith("/workspace/") && !frozen(paths.normalize(path))) throw unadmitted(path, "module is outside the admitted code roots");
    if (dependencies === undefined && installed) throw unsupported(path, "installed-package execution is unavailable", "installed packages");
    if (roots !== undefined && installed) {
      const normalized = paths.normalize(path), cacheDirectory = liveCache(normalized);
      if (!frozen(normalized) && (cacheDirectory === undefined || path.endsWith(".node") || normalized === cacheDirectory)) throw unadmitted(path, "installed module is outside the admitted dependency generation");
    }
    if (path.endsWith(".node") && loadNative === undefined) throw unsupported(path, "native addons are unavailable", "native add-ons");
  }
  const absolute = (specifier: string, parent: string) => paths.resolve(paths.dirname(parent), specifier);
  function readUtf8(canonicalPath: string): string {
    const value = files.readFileSync(canonicalPath, "utf8");
    if (typeof value !== "string") throw new VMError("PROTOCOL_ERROR", "Guest module read did not return UTF-8 text");
    return value;
  }
  function validateCanonical(path: string, result: string): string {
    if (!result.startsWith("/") || result.includes("\0")) throw new VMError("PROTOCOL_ERROR", "Invalid canonical module path");
    // Rust classified every link of the frozen roots; a target must still be admissible code.
    admit(path);
    admit(result);
    return result;
  }
  const hasNativeInfo = moduleCandidates !== undefined || pathInfo !== undefined;
  const resolution = new ModuleResolutionCache({
    ...(moduleCandidates === undefined ? {} : { port: moduleCandidates }),
    ...(pathInfo === undefined ? {} : { pathInfo }),
    readFileUtf8: (path: string): string => readUtf8(hasNativeInfo ? path : canonical(path)),
    isImmutable: immutable,
    validateCanonical,
    admit,
    invalidMetadata,
    missing,
  });
  function source(path: string): string {
    return readUtf8(canonical(path));
  }
  function metadata(path: string, turnPackages?: ReadonlyMap<string, Record<string, unknown>>): Record<string, unknown> | undefined {
    return resolution.readPackageJson(path, turnPackages);
  }
  function stat(path: string) {
    try {
      if (!resolution.hasNativeInfo) return files.statSync(path);
      const info = resolution.inspect(path);
      if (info === undefined) return undefined;
      return { isFile: () => (info.mode & 0o170000) === 0o100000, isDirectory: () => (info.mode & 0o170000) === 0o040000, canonical: info.path };
    } catch (error) { if (missing(error)) return undefined; throw error; }
  }
  function packagePath(path: string): void {
    if (liveCache(paths.normalize(path)) !== undefined && stat(path)?.isDirectory() === true) throw unsupported(path, "project caches cannot serve as installed package roots", "a project cache as a package root");
  }
  function canonical(path: string): string {
    return !resolution.hasNativeInfo ? validateCanonical(path, files.realpathSync(path)) : resolution.requireInfo(path).path;
  }
  function file(path: string): string | undefined {
    if (resolution.hasNativeInfo) {
      return resolution.resolveFileAndDir([path, `${path}.js`, `${path}.json`, `${path}.node`]).file;
    }
    for (const candidate of [path, `${path}.js`, `${path}.json`, `${path}.node`]) {
      const info = stat(candidate);
      if (info?.isFile() === true) {
        admit(candidate);
        return "canonical" in info ? info.canonical : canonical(candidate);
      }
    }
    return undefined;
  }
  function commonjs(path: string, directoryOnly = false): string | undefined {
    let isDir: boolean;
    if (!directoryOnly) {
      if (resolution.hasNativeInfo) {
        const probed = resolution.resolveFileAndDir([path, `${path}.js`, `${path}.json`, `${path}.node`]);
        if (probed.file !== undefined) return probed.file;
        isDir = probed.firstIsDir;
      } else {
        const direct = file(path);
        if (direct !== undefined) return direct;
        isDir = stat(path)?.isDirectory() === true;
      }
    } else {
      isDir = stat(path)?.isDirectory() === true;
    }
    if (!isDir) return undefined;
    const main = metadata(`${path}/package.json`)?.["main"];
    if (typeof main === "string" && main.length !== 0) {
      const target = absolute(main, `${path}/package.json`);
      const resolved = file(target) ?? file(`${target}/index`);
      if (resolved !== undefined) return resolved;
    }
    return file(`${path}/index`);
  }
  function ancestorPackageJsons(startDirectory: string): { readonly dirs: readonly string[]; readonly files: readonly string[] } {
    const dirs: string[] = [];
    const pkgFiles: string[] = [];
    for (let root = startDirectory; ; root = paths.dirname(root)) {
      if (paths.basename(root) === "node_modules") break;
      dirs.push(root);
      pkgFiles.push(paths.join(root, "package.json"));
      if (root === "/") break;
    }
    return { dirs, files: pkgFiles };
  }
  function scope(parent: string): { root: string; info: Record<string, unknown> } | undefined {
    const ancestors = ancestorPackageJsons(paths.dirname(parent));
    const found = resolution.resolveFirstPackageJson(ancestors.files);
    if (found === undefined) return undefined;
    const root = ancestors.dirs[found.index];
    return root === undefined ? undefined : { root, info: found.info };
  }
  function exact(path: string, kind: "require" | "import"): string | undefined {
    const value = stat(path);
    if (value?.isFile() === true) return "canonical" in value ? value.canonical : canonical(path);
    if (kind === "import" && value?.isDirectory() === true) throw Object.assign(new Error(`Directory import is unsupported: ${path}`), { code: "ERR_UNSUPPORTED_DIR_IMPORT" });
    return undefined;
  }
  function mapped(root: string, map: unknown, key: string, kind: "require" | "import", internal: boolean, depth: number): string | undefined {
    const target = resolvePackageTarget(map, key, kind, internal, conditions);
    if (!target.startsWith("./")) {
      const result = resolve(target, paths.join(root, "package.json"), kind, depth + 1);
      // Node 24's CJS imports-map path requires a file URL even for builtin targets.
      if (kind === "require" && result.startsWith("node:")) throw Object.assign(new Error("Package import requires a file URL"), { code: "ERR_INVALID_URL_SCHEME" });
      return result;
    }
    return exact(paths.resolve(root, decodeURIComponent(target.split(/[?#]/u)[0] ?? "")), kind);
  }
  function packageRoot(root: string, subpath: string, kind: "require" | "import", depth: number): string | undefined {
    packagePath(root);
    const info = metadata(paths.join(root, "package.json"));
    if (info?.["exports"] !== undefined && info["exports"] !== null) return mapped(root, info["exports"], subpath, kind, false, depth);
    const path = paths.join(root, subpath);
    return kind === "require" || subpath === "." ? commonjs(path) : exact(path, kind);
  }
  function resolve(specifier: string, parent: string, kind: "require" | "import", depth = 0): string {
    if (depth > 64) throw unsupported(specifier, "package import map recursion exceeds its bound", "package imports nested deeper than 64");
    if (kind === "import" && specifier.startsWith("file:")) {
      const url = new URL(specifier);
      if (/%2f|%5c/iu.test(url.pathname)) throw Object.assign(new Error("Encoded path separator in file URL"), { code: "ERR_INVALID_MODULE_SPECIFIER" });
      const found = resolve(fileURLToPath(url), parent, kind, depth + 1);
      return found.startsWith("node:") ? found : moduleIdentity(found, url.search + url.hash);
    }
    if (isNodeBuiltin(specifier)) return specifier.startsWith("node:") ? specifier : `node:${specifier}`;
    // CommonJS also takes "." and ".." as relative: the requiring file's directory and its parent.
    const relative = specifier.startsWith("/") || specifier.startsWith("./") || specifier.startsWith("../") || (kind === "require" && (specifier === "." || specifier === ".."));
    if (!relative) {
      if (dependencies === undefined) throw unsupported(specifier, "installed-package resolution is unavailable", "installed packages");
      const own = scope(parent);
      if (specifier.startsWith("#")) {
        if (specifier === "#" || specifier.startsWith("#/")) throw Object.assign(new Error(`Invalid module specifier ${specifier}`), { code: "ERR_INVALID_MODULE_SPECIFIER" });
        if (own === undefined || own.info["imports"] === undefined) throw Object.assign(new Error(`Package does not define ${specifier}`), { code: "ERR_PACKAGE_IMPORT_NOT_DEFINED" });
        const result = mapped(own.root, own.info["imports"], specifier, kind, true, depth);
        if (result !== undefined) return result;
      } else {
        const parts = specifier.split("/");
        const count = specifier.startsWith("@") ? 2 : 1;
        const name = parts.slice(0, count).join("/");
        if (parts.length < count || parts.slice(0, count).some(part => part === "" || part === "." || part === "..") || /[%\\\0]/u.test(name)) {
          throw Object.assign(new Error(`Invalid package name ${name}`), { code: "ERR_INVALID_MODULE_SPECIFIER" });
        }
        const subpath = parts.length === count ? "." : `./${parts.slice(count).join("/")}`;
        if (own?.info["name"] === name && own.info["exports"] !== undefined && own.info["exports"] !== null) {
          packagePath(own.root);
          const result = mapped(own.root, own.info["exports"], subpath, kind, false, depth);
          if (result !== undefined) return result;
        } else {
          const candidateRoots: string[] = [];
          for (let directory = paths.dirname(parent); ; directory = paths.dirname(directory)) {
            if (paths.basename(directory) !== "node_modules") {
              candidateRoots.push(paths.join(directory, "node_modules", name));
            }
            if (directory === "/") break;
          }
          const turnPackages = resolution.prefetchBareRoots(candidateRoots, subpath, kind);
          for (const root of candidateRoots) {
            packagePath(root);
            const info = metadata(paths.join(root, "package.json"), turnPackages);
            if (info?.["exports"] !== undefined && info["exports"] !== null) {
              const result = mapped(root, info["exports"], subpath, kind, false, depth);
              if (result !== undefined) return result;
              break;
            }
            const path = paths.join(root, subpath);
            const result = kind === "require" || subpath === "." ? commonjs(path) : exact(path, kind);
            if (result !== undefined) return result;
          }
          if ("profile" in dependencies && (kind === "require" || dependencies.runtime === "bun")) {
            for (const directory of dependencies.moduleSearchPaths) {
              const result = packageRoot(paths.join(directory, name), subpath, kind, depth);
              if (result !== undefined) return result;
            }
          }
        }
      }
    } else {
      const path = absolute(specifier, parent);
      admit(path);
      const result = kind === "require" ? commonjs(path) : exact(path, kind);
      if (result !== undefined) return result;
    }
    throw Object.assign(new Error(`Cannot find module '${specifier}' from '${parent}'`), {
      code: kind === "require" ? "MODULE_NOT_FOUND" : "ERR_MODULE_NOT_FOUND",
    });
  }
  /** `Module._findPath` for one search directory: the steps `resolve` takes for a `require`, without its walk. */
  function findPath(request: string, directory: string, directoryOnly: boolean): FoundModulePath | undefined {
    const named = directory === "" ? null : /^((?:@[^/\\%]+\/)?[^./\\%][^/\\%]*)(\/.*)?$/u.exec(request);
    if (named !== null && named[1] !== undefined) {
      const root = paths.join(directory, named[1]);
      const info = metadata(paths.join(root, "package.json"));
      if (info?.["exports"] !== undefined && info["exports"] !== null) {
        packagePath(root);
        const subpath = `.${named[2] ?? ""}`;
        try {
          const found = mapped(root, info["exports"], subpath, "require", false, 0);
          return found === undefined ? undefined : { path: found, exports: true };
        } catch (error) {
          // Node's wording, which a caller of `Module._findPath` reads.
          if (error instanceof Error && "code" in error && error.code === "ERR_PACKAGE_PATH_NOT_EXPORTED") error.message = `Package subpath '${subpath}' is not defined by "exports" in ${root}/package.json`;
          throw error;
        }
      }
    }
    const found = commonjs(paths.resolve(directory === "" ? "/" : directory, request), directoryOnly);
    return found === undefined ? undefined : { path: found, exports: false };
  }
  function locate(path: string): LocatedModulePath | undefined {
    const info = stat(path);
    if (info?.isDirectory() === true) return { kind: "directory", path };
    if (info?.isFile() !== true) return undefined;
    return { kind: "file", path: "canonical" in info ? info.canonical : files.realpathSync(path) };
  }
  return {
    lookup: new ModuleLookup(findPath, locate),
    ...(loadNative === undefined ? {} : { loadNative }),
    ...(dependencies === undefined ? {} : { dependencies }),
    resolve,
    read(path, kind) {
      admit(path);
      const typed = typeScriptFile(path, kind, node);
      if (typed) {
        if (!stripTypesEnabled || paths.normalize(path) !== path) {
          throw lateFailureError("unavailable-builtin", "TypeScript type stripping is unavailable in browser-assisted processes", "TypeScript type stripping");
        }
        if (path.split("/").includes("node_modules") || canonical(path).split("/").includes("node_modules")) {
          throw Object.assign(new Error(`Stripping types is currently unsupported for files under node_modules, for "${path}"`),
            { code: "ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING" });
        }
      }
      const text = typed ? eraseTypes(source(path)) : source(path);
      if (path.endsWith(".json")) return { source: text, format: "json" };
      if (path.endsWith(".mjs") || (typed && path.endsWith(".mts"))) return { source: text, format: "module" };
      if (path.endsWith(".cjs") || (typed && path.endsWith(".cts"))) return { source: text, format: "commonjs" };
      // Without a "type", Node 24 detects module syntax in the remaining JavaScript after stripping.
      const detected = (typelessPackage?: string): ModuleSource => {
        const extension = paths.extname(path);
        if ((!typed && extension !== ".js" && extension !== "") || !hasModuleSyntax(text, path)) return { source: text, format: "commonjs" };
        return { source: text, format: "module", ...(typelessPackage === undefined ? {} : { typelessPackage }) };
      };
      const ancestors = ancestorPackageJsons(paths.dirname(path));
      const found = resolution.resolveFirstPackageJson(ancestors.files);
      if (found !== undefined) {
        if (found.info["type"] === "module") return { source: text, format: "module" };
        if (found.info["type"] === "commonjs") return { source: text, format: "commonjs" };
        return detected(path.split("/").includes("node_modules") ? undefined : found.path);
      }
      return detected();
    },
  };
}

/** Node treats an imported .tsx as an unknown extension and require reads it as JavaScript.
 * Bun needs a separate transpiler. A basename consisting only of an extension has no suffix. */
function typeScriptFile(path: string, kind: "require" | "import" | undefined, node: boolean): boolean {
  const typed = /[^/]\.[cm]?ts$/u.test(path);
  const jsx = /[^/]\.tsx$/u.test(path);
  if (!node && (typed || jsx)) {
    throw lateFailureError("unavailable-builtin", "TypeScript transpilation is unavailable in browser-assisted processes", "TypeScript transpilation");
  }
  if (kind === "import" && jsx) {
    throw Object.assign(new TypeError(`Unknown file extension ".tsx" for ${path}`), { code: "ERR_UNKNOWN_FILE_EXTENSION" });
  }
  return typed;
}
function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");
}
function invalidMetadata(path: string): Error {
  return Object.assign(new Error(`Invalid package config ${path}.`), { code: "ERR_INVALID_PACKAGE_CONFIG" });
}
/** A module real Linux would load from a folder this launch did not capture: a limitation the next run remembers. */
function unadmitted(path: string, reason: string): VMError {
  return new VMError("FEATURE_NOT_AVAILABLE", reason, { path, backend: "assisted-node", lateFailure: "unadmitted-module", subject: path });
}
/** A fast-path limitation, typed so that the process is remembered and its next run uses full Linux, also
 * when the program catches the error and fails in its own words (ESLint does, for a query in an import URL). */
function unsupported(path: string, reason: string, subject: string): VMError {
  return new VMError("FEATURE_NOT_AVAILABLE", reason, { path, backend: "assisted-node", lateFailure: "unavailable-builtin", subject });
}
