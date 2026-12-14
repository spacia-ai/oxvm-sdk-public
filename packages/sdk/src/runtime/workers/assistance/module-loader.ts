import { ExecutableSources, normalizeExecutableSource } from "./executable-sources.ts";
import { FunctionSources } from "./function-sources.ts";
import { record, string } from "../../decode.ts";
import { VMError } from "../../errors.ts";
import { type AssistanceCompiler, transformSource } from "./compiler.ts";
import { lowerModuleBindings, type ModuleBindings } from "./module-bindings.ts";
import { commonJSView, createModuleRecord, linkModuleGraph, type ModuleRecord } from "./module-records.ts";
import { instantiateModule } from "./module-execution.ts";
import { lowerScriptWithCompiler } from "./script-imports.ts";
import { lowerEvaluatedSource } from "./evaluated-sources.ts";
import type { ModuleTransforms } from "./transform-cache.ts";
import { createCommonJSLoader, isNodeBuiltin } from "./commonjs.ts";
import { commonJSNames, commonJSSource, commonJSValues } from "./commonjs-namespace.ts";
import { importAttributes, validateImportAttributes } from "./import-attributes.ts";
import { createNodeUrl } from "./node-url.ts";
import { typelessPackageWarning } from "./module-detection.ts";
import { moduleLocation, moduleURL, readDataModule, type LocalModuleFiles, type ModuleFormat, type ModuleSource } from "./module-files.ts";
import { realmEvaluator } from "./node-vm.ts";
import { installModuleApi } from "./node-module-api.ts";
import { createModuleHooks } from "./node-module-hooks.ts";
import { createModulePaths, ModuleLookup } from "./node-module-paths.ts";
import { RegisteredHooks } from "./node-module-register.ts";
import { ask, createRegisteredLoading, walkLater, walkNow, type Walk } from "./node-module-register-loader.ts";
import { unavailableNodeApi } from "./node-capability.ts";
export type { LocalModuleFiles } from "./module-files.ts";

export interface LocalModuleLoaderOptions {
  readonly onNextMemoryException?: (path: string) => void;
  /** The pinned runtime's exports of each built-in: a named ESM import of one this layer lacks
   * fails before the graph runs, as a late failure the engine remembers (ADR 0026). */
  readonly realExports?: Readonly<Record<string, readonly string[]>>;
  /** The process as the `module` built-in sees it: `globalPaths` from the environment and `execPath`, `runMain()`'s
   * default entry, and where `stripTypeScriptTypes` warns. Without it the environment is empty. */
  readonly process?: ModuleProcess;
  /** An admitted file's text as Linux holds it. A `module.register()` load hook that asks the loader for a
   * TypeScript file gets it from here; without it that request is refused like any TypeScript load. */
  readonly readSource?: (path: string) => string;
  /** Set by the loader itself for its second instance, the one `module.register()` hooks modules load in. */
  readonly hooksRealm?: HooksRealm;
  /** Lowered ES modules of earlier runs, and where new ones go (transform-cache.ts). Without it every module is lowered. */
  readonly transforms?: ModuleTransforms;
}
/** What the hooks' own loader shares with the program's: the registered hooks, and the sources stack traces map. */
export interface HooksRealm { readonly registry: RegisteredHooks; readonly sources: ExecutableSources; readonly functionSources: FunctionSources }
interface HooksLoader {
  requireHooks(specifier: string, parent: string | undefined): unknown;
  import(specifier: unknown, parent?: string, options?: unknown): Promise<Record<string, unknown>>;
}
type LoaderArguments = [compiler: AssistanceCompiler, systemSource: string, files: LocalModuleFiles, builtinValues: Readonly<Record<string, object>>, cwd: string | (() => string), options: LocalModuleLoaderOptions];
function createHooksLoader(...input: LoaderArguments): HooksLoader { return createLocalModuleLoader(...input); }
interface WalkScope { get(path: string): ModuleRecord | undefined; set(path: string, module: ModuleRecord): void }
export interface ModuleProcess {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly execPath: string;
  readonly argv: readonly unknown[];
  emitWarning(message: string, type: string): void;
}

// Capture before installing the application-facing generated-code adapter.
const Evaluator = Function, syntaxErrorPrototype = SyntaxError.prototype, prototypeOf = Object.getPrototypeOf;

/** One loader per process: module instances are never shared between workers. */
export function createLocalModuleLoader(
  compiler: AssistanceCompiler,
  systemSource: string,
  files: LocalModuleFiles,
  builtinValues: Readonly<Record<string, object>> = {},
  cwd: string | (() => string) = "/",
  options: LocalModuleLoaderOptions = {},
) {
  const { onNextMemoryException, realExports, process: owner, readSource, hooksRealm, transforms } = options;
  /** Each lowered module's cache key; a module without one is lowered as before. */
  const transformKeys = new WeakMap<ModuleRecord, string>();
  // Preserve own lazy getter descriptors from `builtinValues` so unused built-ins never materialize at startup.
  const builtins: Record<string, object> = Object.defineProperties({}, Object.getOwnPropertyDescriptors(builtinValues));
  const modules = new Map<string, ModuleRecord>();
  let mainIdentity: string | undefined;
  /** Identities with a query or fragment that `resolve` answered with: SystemJS hands them back to be resolved again. */
  const issued = new Set<string>();
  const currentDirectory = typeof cwd === "string" ? () => cwd : cwd;
  const urls = createNodeUrl(currentDirectory);
  const href = (identity: string): string => moduleURL(identity, file => urls.pathToFileURL(file).href);
  const sources = hooksRealm?.sources ?? new ExecutableSources(path => files.read(path).source, currentDirectory);
  const functionSources = hooksRealm?.functionSources ?? new FunctionSources();
  const registry = hooksRealm?.registry ?? new RegisteredHooks();
  interface SystemRuntime {
    readonly system: Readonly<Record<string, unknown>>;
    readonly register: (...args: unknown[]) => unknown;
    readonly getRegister: () => unknown;
    readonly importModule: (...args: unknown[]) => unknown;
  }
  let systemRuntime: SystemRuntime | undefined;
  function ensureSystem(): SystemRuntime {
    if (systemRuntime !== undefined) return systemRuntime;
    const environment: Record<string, unknown> = {};
    // Fixed, bundled SystemJS artifact. Production callers live only in the
    // isolated process worker; neither the IDE nor control worker evaluates code.
    const bootstrap = new Evaluator("self", "global", systemSource);
    Reflect.apply(bootstrap, undefined, [environment, environment]);
    const system = record(environment["System"], "SystemJS runtime");
    const register = callable(system["register"], "register");
    const getRegister = callable(system["getRegister"], "getRegister");
    const importModule = callable(system["import"], "import");
    // SystemJS asks again for what `prepare` resolved: the answer is the prepared record, so a resolve hook runs once.
    Object.defineProperty(system, "resolve", { value: (specifier: unknown, parent?: string) => {
      if (typeof specifier === "string") {
        if (parent === undefined && modules.has(specifier)) return specifier;
        const dependency = parent === undefined ? undefined : modules.get(parent)?.dependencies.get(specifier);
        if (dependency !== undefined) return dependency.path;
      }
      return resolve(specifier, parent, "import");
    } });
    Object.defineProperty(system, "instantiate", { value: instantiate });
    systemRuntime = { system, register, getRegister, importModule };
    return systemRuntime;
  }

  function resolve(value: unknown, parent = `${currentDirectory().replace(/\/$/u, "")}/entry.cjs`, kind: "require" | "import" = "require"): string {
    const specifier = string(value, "module specifier");
    if (issued.has(specifier)) return specifier;
    // NUL separates an identity's file from its query; a program's own specifier never carries one.
    if (specifier.includes("\0")) throw Object.assign(new TypeError("A module specifier must be a string without null bytes"), { code: "ERR_INVALID_ARG_VALUE" });
    parent = moduleLocation(parent).path;
    if (kind === "import" && specifier.startsWith("data:")) {
      readDataModule(specifier);
      return specifier;
    }
    const builtin = specifier.startsWith("node:") ? specifier.slice(5) : specifier;
    if (Object.hasOwn(builtins, builtin)) return `node:${builtin}`;
    if (kind === "import" && parent.startsWith("data:") && !isNodeBuiltin(specifier) && !specifier.startsWith("file:")) {
      if (specifier.startsWith("node:")) throw Object.assign(new Error(`No such built-in module: ${specifier}`), { code: "ERR_UNKNOWN_BUILTIN_MODULE" });
      const absolute = URL.parse(specifier);
      if (absolute !== null) throw Object.assign(new Error(`Only URLs with a scheme in: file and data are supported by the default ESM loader. Received protocol '${absolute.protocol}'`), { code: "ERR_UNSUPPORTED_ESM_URL_SCHEME" });
      throw Object.assign(new TypeError(`Failed to resolve module specifier "${specifier}" from "${parent}": Invalid relative URL or base scheme is not hierarchical.`), { code: "ERR_UNSUPPORTED_RESOLVE_REQUEST" });
    }
    if (specifier.startsWith("node:") || isNodeBuiltin(specifier)) throw unsupportedBuiltin(specifier, parent);
    if (files.dependencies === undefined && !(specifier.startsWith("/") || specifier.startsWith("./") || specifier.startsWith("../") || (kind === "import" && specifier.startsWith("file:")))) {
      throw unsupported(specifier, "installed-package and builtin resolution is not available", parent);
    }
    const path = files.resolve(specifier, parent, kind);
    if (path.startsWith("node:")) {
      if (Object.hasOwn(builtins, path.slice(5))) return path;
      throw unsupportedBuiltin(path, parent);
    }
    const location = moduleLocation(path);
    admit(location.path);
    if (location.suffix !== "") {
      if (kind !== "import") throw new VMError("PROTOCOL_ERROR", "Guest returned a module URL identity for require");
      issued.add(path);
    }
    return path;
  }

  function admit(path: string): void {
    if (!path.startsWith("/") || (path.includes("\0") || /[\r\n]/u.test(path))) {
      throw new VMError("PROTOCOL_ERROR", "Guest returned an invalid module path");
    }
    if (files.dependencies === undefined && path.split("/").includes("node_modules")) throw unsupported(path, "installed-package execution is not available");
  }

  const hooks = createModuleHooks({
    files, resolve,
    accept(identity) {
      const location = moduleLocation(identity);
      admit(location.path);
      if (location.suffix !== "") issued.add(identity);
    },
    pathToFileURL: path => urls.pathToFileURL(path).href,
    fileURLToPath: url => urls.fileURLToPath(url),
    buffer(text) {
      const buffer: unknown = Reflect.get(builtins["buffer"] ?? {}, "Buffer"), from: unknown = typeof buffer === "function" ? Reflect.get(buffer, "from") : undefined;
      const made: unknown = typeof from === "function" ? Reflect.apply(from, buffer, [text]) : new TextEncoder().encode(text);
      return made;
    },
    unhooked: path => { loading.unhooked(path); },
    unsupportedFormat: format => unavailableNodeApi(`module.register: a load hook's "${format}" format`),
  });
  /** `module.register()` hooks modules load in a loader of their own, as on Node's loader thread; its own
   * registrations load in itself. Built-ins and the global object are the program's. */
  let hooksLoader: HooksLoader | undefined;
  const hooksOwn = (): HooksLoader => hooksRealm === undefined
    ? hooksLoader ??= createHooksLoader(compiler, systemSource, files, builtinValues, cwd, { ...options, hooksRealm: { registry, sources, functionSources } })
    : { requireHooks, import: importLocal };
  const loading = createRegisteredLoading({
    registry, hooks, files, readSource, hooksRealm: hooksRealm !== undefined,
    fileURLToPath: url => urls.fileURLToPath(url),
    buffer(text) {
      const buffer: unknown = Reflect.get(builtins["buffer"] ?? {}, "Buffer"), from: unknown = typeof buffer === "function" ? Reflect.get(buffer, "from") : undefined;
      const made: unknown = typeof from === "function" ? Reflect.apply(from, buffer, [text]) : new TextEncoder().encode(text);
      return made;
    },
    loadHooks: { now: (specifier, parent) => hooksOwn().requireHooks(specifier, parent), later: (specifier, parent) => hooksOwn().import(specifier, parent) },
  });
  function requireHooks(specifier: string, parent: string | undefined): unknown {
    const identity = hooks.resolve(specifier, parent, "import");
    if (identity.startsWith("node:")) return builtins[identity.slice(5)];
    const file = moduleLocation(identity).path;
    return file.startsWith("data:") || files.read(file, "import").format === "module" ? requireModule(identity, parent) : commonjs.require(file, parent ?? file);
  }
  const lookup: unknown = Reflect.get(files, "lookup");
  const modulePaths = createModulePaths({
    cwd: currentDirectory, env: () => owner?.env ?? {}, execPath: () => owner?.execPath ?? "/usr/local/bin/node",
    isBuiltin: isNodeBuiltin, lookup: lookup instanceof ModuleLookup ? lookup : undefined,
  });
  /** The file an imported CommonJS module is run from: the loader's own `require` of it is not the program's. */
  let ownRequire: string | undefined;
  const commonjs = createCommonJSLoader({ ...files, read: (path, kind) => hooks.read(path, kind) }, builtins, (request, parent) => {
    // An imported CommonJS module is already resolved and admitted: its identity is its file.
    if (ownRequire !== undefined && request === ownRequire) { const own = ownRequire; ownRequire = undefined; return own; }
    if (parent?.endsWith("/__oxidevm_resolve__.cjs") === true) return resolve(request, parent);
    return hooks.resolve(request, parent, "require");
  }, admit, (sourceText, path, module, require) => {
    let script = lowerScriptWithCompiler(compiler, sourceText, path, files, code => lowerEvaluatedSource(compiler, code, path));
    sources.registerApplication(path, sourceText);
    if (script.memoryException) onNextMemoryException?.(path);
    const compile = (body: string) => new Evaluator("exports", "require", "module", "__filename", "__dirname", script.importName, body);
    let original = false;
    if (!script.requiresAsyncLowering && script.map === undefined) {
      try {
        // Parsing executes no application code. Unsupported syntax retains the existing compiler path.
        compile(normalizeExecutableSource(script.code));
        original = true;
      } catch (error) {
        if (prototypeOf(error) !== syntaxErrorPrototype) throw error;
        if (script.bypassed) script = lowerScriptWithCompiler(compiler, sourceText, path, files, code => lowerEvaluatedSource(compiler, code, path), true);
      }
    }
    const body = original ? sources.emitScript(script.code, path, "commonjs")
      : sources.emit(transformSource(compiler, script.code, "commonjs", path, script.map), path, "commonjs");
    // ADR 0012: this evaluator is private to the isolated process worker.
    const evaluate = compile(body);
    const result: unknown = Reflect.apply(evaluate, module.exports, [module.exports, require, module, path, path.slice(0, path.lastIndexOf("/")) || "/",
      (specifier: unknown, options?: unknown) => importLocal(specifier, path, options)]);
    return result;
  }, {
    cwd: currentDirectory, sources, loadModule: (path, requirer) => requireModule(path, requirer), paths: modulePaths,
    isModule: path => files.read(path).format === "module", mainArgument: () => owner?.argv[1],
    // Node imports an ES module entry asynchronously; a failure is the process's unhandled rejection.
    importMain: path => { void importLocal(path); },
  });
  /** Each evaluated built-in's way to read its exports into its ES module bindings again. */
  const builtinSyncs = new Map<string, () => void>();
  installModuleApi(commonjs.Module, {
    paths: modulePaths, registerHooks: value => hooks.registerHooks(value),
    register: (specifier, base, data, transferList) => { loading.register(specifier, base, data, transferList); },
    syncBuiltinESMExports: () => { for (const sync of builtinSyncs.values()) sync(); },
    typescript: { warn: (message, type) => { owner?.emitWarning(message, type); }, transform: (source, options) => compiler.transform(source, options) },
  });
  // Node's `module` builtin is the CommonJS Module class itself: packages patch
  // `Module.prototype.require` and `Module._resolveFilename` (Next's require
  // hook aliases React through them), and every nested require routes through
  // `module.require` and `Module._resolveFilename`, so the patches take effect.
  builtins["module"] = commonjs.Module;

  // Node warns once per package.json whose missing "type" made it reparse an imported file as a module.
  const typelessPackages = new Set<string>();
  function warnTypelessPackage(path: string, packageJSON: string): void {
    if (typelessPackages.has(packageJSON)) return;
    typelessPackages.add(packageJSON);
    const process: unknown = Reflect.get(globalThis, "process");
    const emit: unknown = typeof process === "object" && process !== null ? Reflect.get(process, "emitWarning") : undefined;
    if (typeof emit === "function") Reflect.apply(emit, process, [typelessPackageWarning(urls.pathToFileURL(path).href, packageJSON), { code: "MODULE_TYPELESS_PACKAGE_JSON" }]);
  }

  function requireOwn(path: string): unknown {
    if (path === mainIdentity) return commonjs.importMain(path);
    ownRequire = path;
    try { return commonjs.require(path, path); } finally { ownRequire = undefined; }
  }

  function moduleMeta(identity: string) {
    const { path } = moduleLocation(identity);
    if (path.startsWith("node:")) return { url: path };
    const data = path.startsWith("data:");
    const meta = {
      ...(data ? {} : { dirname: path.slice(0, path.lastIndexOf("/")) || "/", filename: path }),
      main: identity === mainIdentity,
      resolve(specifier: unknown) {
        const name = String(specifier);
        const unhookedData = data && !hooks.active && !loading.active;
        const absolute = unhookedData ? URL.parse(name) : null;
        if (absolute !== null && absolute.protocol !== "file:") return absolute.href;
        if (unhookedData && isNodeBuiltin(name)) return `node:${name}`;
        try { return href(loading.metaResolve(name, path)); }
        catch (error) {
          // Node returns the file URL even when the file does not exist or names a directory.
          if (absolute?.protocol === "file:" && error instanceof Error && "code" in error &&
            (error.code === "ERR_MODULE_NOT_FOUND" || error.code === "ERR_UNSUPPORTED_DIR_IMPORT")) return absolute.href;
          throw error;
        }
      },
      url: href(identity),
    };
    Object.setPrototypeOf(meta, null);
    return meta;
  }

  function analyzeModule(source: string, file: string, marker: string | undefined): ModuleBindings {
    if (compiler.lowerModule !== undefined) {
      const lowered = compiler.lowerModule(source, file, marker);
      return {
        ...lowered.shape,
        code: "",
        map: "",
        implementation: { code: "", map: "" },
        prelowered: { registration: lowered.registration, implementation: lowered.implementation },
      };
    }
    return lowerModuleBindings(source, file, marker);
  }

  /** Makes a module's record and those of its imports. Each question to the hooks is a step: `require` answers it
   * at once, and an `import` under `module.register()` hooks awaits it. */
  function* walk(path: string, attributes: Readonly<Record<string, string>>, scope: WalkScope): Walk<ModuleRecord> {
    const existing = scope.get(path);
    if (existing !== undefined) {
      // Node's loaded-module identity uses the type attribute (implicit
      // "javascript" for JS), so an existing job skips load-time validation.
      const type = Object.hasOwn(attributes, "type") ? attributes["type"] : "javascript";
      if (type === (existing.format === "json" ? "json" : "javascript")) return existing;
      validateImportAttributes(attributes, existing.format, path);
      return existing;
    }
    // `path` is the module's identity; `file` is what is read, compiled and resolved against.
    const file = moduleLocation(path).path;
    const check = (format: ModuleFormat): void => { validateImportAttributes(attributes, format, file); };
    let input: ModuleSource;
    if (path.startsWith("node:")) {
      yield* ask(awaited => awaited ? loading.builtin(path, attributes) : undefined);
      input = { source: builtinSource(builtins[path.slice(5)] ?? {}), format: "module" };
      check(input.format);
    } else input = yield* ask(awaited => awaited ? loading.read(path, attributes, check) : hooks.read(path, "import", attributes, check));
    if (input.typelessPackage !== undefined) warnTypelessPackage(file, input.typelessPackage);
    if (input.format === "module" && !path.startsWith("node:")) sources.registerApplication(file, input.source);
    const source = input.format === "commonjs"
      ? commonJSSource(commonJSNames(file, input.source, files, resolve))
      : input.format === "json" ? commonJSSource(["default"]) : input.source;
    // Only a module's own text is kept: the wrappers written here for CommonJS, JSON and built-ins have no functions to report.
    const marker = input.format === "module" && !path.startsWith("node:") ? functionSources.register(source) : undefined;
    // Lowering reads only this text, so the wrappers written above for built-ins, CommonJS and JSON are kept too.
    const key = transforms?.key(file, marker, source);
    const bindings = key === undefined || transforms === undefined ? analyzeModule(source, file, marker) : transforms.bindings(key, () => analyzeModule(source, file, marker));
    const module = createModuleRecord(path, bindings, input.format,
      input.format === "json" ? commonjs.importJSON(file, input.source) : undefined);
    if (key !== undefined) transformKeys.set(module, key);
    scope.set(path, module);
    for (const dependency of module.definition.dependencies) {
      const target = yield* ask(awaited => awaited ? loading.resolve(dependency.source, path, dependency.attributes) : hooks.resolve(dependency.source, path, "import"));
      module.dependencies.set(dependency.source, yield* walk(target, dependency.attributes, scope));
    }
    return module;
  }
  function prepare(path: string, created: string[] = [], attributes: Readonly<Record<string, string>> = {}): ModuleRecord {
    return walkNow(walk(path, attributes, { get: at => modules.get(at), set(at, module) { modules.set(at, module); created.push(at); } }));
  }
  /** An awaited walk's records join the loader's at once, when all are made: a load that ran meanwhile never saw
   * half a graph, and a module it made first is the one kept. */
  async function prepareAwaited(path: string, attributes: Readonly<Record<string, string>>): Promise<ModuleRecord> {
    const fresh = new Map<string, ModuleRecord>(), replaced = new Map<ModuleRecord, ModuleRecord>();
    const root = await walkLater(walk(path, attributes, { get: at => modules.get(at) ?? fresh.get(at), set(at, module) { fresh.set(at, module); } }));
    for (const [at, module] of fresh) {
      const winner = modules.get(at);
      if (winner === undefined) modules.set(at, module); else replaced.set(module, winner);
    }
    if (replaced.size !== 0) for (const module of fresh.values()) for (const [name, dependency] of module.dependencies) module.dependencies.set(name, replaced.get(dependency) ?? dependency);
    return replaced.get(root) ?? root;
  }

  async function importLocal(specifier: unknown, parent?: string, options?: unknown, isMain = false): Promise<Record<string, unknown>> {
    if (typeof specifier === "symbol") throw new TypeError("Cannot convert a Symbol value to a string");
    const request = String(specifier);
    const attributes = importAttributes(options);
    // Registrations `module.register()` could not finish before it returned apply to this import.
    const waiting = loading.waiting();
    if (waiting !== undefined) await waiting;
    const awaited = loading.active, path = awaited ? await loading.resolve(request, parent, attributes) : hooks.resolve(request, parent, "import");
    if (isMain && !modules.has(path)) mainIdentity = path;
    const created: string[] = [];
    let module: ModuleRecord;
    if (awaited) module = await prepareAwaited(path, attributes);
    else {
      try {
        module = prepare(path, created, attributes);
      } catch (error) {
        for (const added of created) modules.delete(added);
        throw error;
      }
    }
    const graph = new Set<ModuleRecord>();
    function visit(record: ModuleRecord): void {
      if (graph.has(record)) return;
      graph.add(record);
      for (const dependency of record.dependencies.values()) visit(dependency);
    }
    visit(module);
    linkModuleGraph(graph, (dependency, name, importer) => dependency.path.startsWith("node:") &&
      realExports?.[dependency.path.slice(5)]?.includes(name) === true ? unsupportedExport(dependency.path, name, importer.path) : undefined);
    const { system, importModule } = ensureSystem();
    await Reflect.apply(importModule, system, [path]);
    return record(module.namespace, "module namespace");
  }

  /** A module's compiled registration and its body, made once: SystemJS and the synchronous evaluator share them. */
  const declarations = new WeakMap<ModuleRecord, { readonly dependencies: string[]; readonly setters: unknown; readonly execute: () => unknown }>();
  function declaration(module: ModuleRecord) {
    const known = declarations.get(module);
    if (known !== undefined) return known;
    const { system, register, getRegister } = ensureSystem();
    const { path } = moduleLocation(module.path);
    const lowerParts = (definition: ModuleRecord["definition"]) => definition.prelowered ?? ({
      registration: transformSource(compiler, definition.code, "module", path, definition.map),
      implementation: transformSource(compiler, definition.implementation.code, "commonjs", path, definition.implementation.map),
    });
    const key = transformKeys.get(module);
    const { registration: source, implementation: loweredImplementation } = key === undefined || transforms === undefined
      ? lowerParts(module.definition) : transforms.lower(key, module.definition, lowerParts);
    const evaluateImplementation = new Evaluator("__oxidevm_builtin", "__oxidevm_commonjs", `${sources.emit(loweredImplementation, path, "module-implementation")}\nreturn ${module.definition.factoryName};`);
    const implementationFactory = callable(Reflect.apply(evaluateImplementation, undefined,
      [path.startsWith("node:") ? builtins[path.slice(5)] : undefined,
        path.startsWith("node:") ? (sync: unknown) => { if (typeof sync === "function") builtinSyncs.set(path, () => { Reflect.apply(sync, undefined, []); }); }
          : () => module.format === "json" ? [module.jsonValue]
            : commonJSValues(requireOwn(path), module.definition.exports.map(binding => binding.exported))]), "implementation factory");
    // No browser URL resolution or script loading: only admitted guest bytes.
    const evaluate = new Evaluator("System", sources.emit(source, path, "module-registration"));
    Reflect.apply(evaluate, undefined, [{ register: (...args: unknown[]) => Reflect.apply(register, system, args) }]);
    const registration: unknown = Reflect.apply(getRegister, system, []);
    if (!Array.isArray(registration) || registration.length !== 3 ||
        !Array.isArray(registration[0]) || !registration[0].every((value: unknown) => typeof value === "string") ||
        typeof registration[1] !== "function" || registration[2] !== undefined) {
      throw new VMError("PROTOCOL_ERROR", "Compiler did not register an ESM module", { path });
    }
    const dependencies: string[] = registration[0].map((value: unknown) => string(value, "module dependency"));
    const declare = callable(registration[1], "declare");
    let factory: unknown;
    const declared = record(Reflect.apply(declare, undefined, [
      (name: unknown, value: unknown) => {
        if (name !== module.definition.factoryName || typeof value !== "function") throw new TypeError("Invalid module factory registration");
        factory = value;
        return value;
      },
      { meta: {}, import: (specifier: unknown, options?: unknown) => importLocal(specifier, path, options) },
    ]), "SystemJS declaration");
    const registeredFactory = callable(factory, "registered factory");
    const execute = instantiateModule(module, (runtime: unknown) => registeredFactory({
      ...record(runtime, "module runtime"),
      dynamicImport: (specifier: unknown, options?: unknown) => importLocal(specifier, path, options),
      meta: moduleMeta(module.path),
    }, implementationFactory));
    const made = { dependencies, setters: declared["setters"], execute };
    declarations.set(module, made);
    return made;
  }
  /** Runs a module's body once. Its dependencies already ran: SystemJS or `evaluateSynchronously` ordered them. */
  function runBody(module: ModuleRecord): unknown {
    const state = module.evaluation;
    if (state.status === "evaluated") return undefined;
    if (state.status === "failed") throw state.error;
    if (state.status === "pending") return state.promise;
    module.evaluation = { status: "evaluating" };
    let result: unknown;
    try { result = declaration(module).execute(); } catch (error) {
      module.evaluation = { status: "failed", error };
      throw error;
    }
    if (!(result instanceof Promise)) {
      module.evaluation = { status: "evaluated" };
      return undefined;
    }
    const promise = result.then(() => { module.evaluation = { status: "evaluated" }; }, (error: unknown) => {
      module.evaluation = { status: "failed", error };
      throw error;
    });
    module.evaluation = { status: "pending", promise };
    return promise;
  }
  const instantiate = (pathValue: unknown): unknown => {
    const path = typeof pathValue === "string" && modules.has(pathValue) ? pathValue : resolve(pathValue, undefined, "import");
    const module = modules.get(path) ?? prepare(path);
    const declared = declaration(module);
    return [declared.dependencies, (publish: unknown) => {
      const exportCell = callable(publish, "export");
      for (const [name, cell] of module.exports) exportCell(name, cell);
      return { setters: declared.setters, execute: () => runBody(module) };
    }, undefined];
  };

  /** Node 24's `require()` of an ES module: the graph links and runs synchronously, in dependency order. A graph
   * with an unevaluated top-level `await`, or a module this same evaluation has not finished, is refused with
   * Node's errors before any of its modules runs. */
  function requireModule(path: string, requirer: string | undefined): unknown {
    const created: string[] = [];
    let module: ModuleRecord;
    try {
      module = prepare(path, created);
    } catch (error) {
      for (const added of created) modules.delete(added);
      throw error;
    }
    const graph = new Set<ModuleRecord>();
    const visit = (entry: ModuleRecord): void => {
      if (graph.has(entry)) return;
      graph.add(entry);
      for (const dependency of entry.dependencies.values()) visit(dependency);
    };
    visit(module);
    linkModuleGraph(graph, (dependency, name, importer) => dependency.path.startsWith("node:") &&
      realExports?.[dependency.path.slice(5)]?.includes(name) === true ? unsupportedExport(dependency.path, name, importer.path) : undefined);
    if (module.evaluation.status === "evaluating") {
      throw Object.assign(new Error(`Cannot require() ES Module ${path} in a cycle. (from ${String(module.requiredBy ?? requirer)})`), { code: "ERR_REQUIRE_CYCLE_MODULE" });
    }
    if (module.evaluation.status === "pending" || [...graph].some(entry => entry.evaluation.status === "new" && entry.definition.topLevelAwait)) {
      throw Object.assign(new Error("require() cannot be used on an ESM graph with top-level await. Use import() instead. To see where the " +
        `top-level await comes from, use --experimental-print-required-tla.\n  From ${String(requirer)} \n  Requiring ${path} `), { code: "ERR_REQUIRE_ASYNC_MODULE" });
    }
    module.requiredBy ??= requirer;
    evaluateSynchronously(module);
    return commonJSView(module);
  }
  function evaluateSynchronously(module: ModuleRecord): void {
    const state = module.evaluation;
    if (state.status === "evaluated" || state.status === "evaluating") return;
    if (state.status === "failed") throw state.error;
    if (state.status === "pending") throw new TypeError(`ES module ${module.path} is still evaluating asynchronously`);
    module.evaluation = { status: "evaluating" };
    try {
      for (const dependency of module.dependencies.values()) evaluateSynchronously(dependency);
    } catch (error) {
      module.evaluation = { status: "failed", error };
      throw error;
    }
    runBody(module);
  }
  return {
    sources,
    functionSources,
    require: commonjs.require,
    requireHooks,
    preload: commonjs.preload,
    import: importLocal,
    async importPreloads(urls: readonly string[]): Promise<void> {
      const parent = currentDirectory().replace(/\/?$/u, "/");
      for (const url of urls) await importLocal(url, parent);
    },
    importMain: (path: string) => importLocal(urls.pathToFileURL(path).href, undefined, undefined, true),
    evaluateScript(source: string, install: (name: string, value: unknown) => void, filename = "[worker eval]"): unknown {
      const entry = commonjs.createEvalEntry(filename);
      for (const [name, value] of Object.entries(entry)) install(name, value);
      try {
        const script = lowerScriptWithCompiler(compiler, source, entry.__filename);
        if (script.map !== undefined) install(script.importName, (specifier: unknown, options?: unknown) => importLocal(specifier, entry.module.filename, options));
        // Eval uses script grammar and its original UTF16 text, without Function's wrapper.
        const code = script.map === undefined ? sources.emitScript(script.code, entry.__filename)
          : sources.emit({ code: script.code, map: script.map }, entry.__filename, "script");
        return realmEvaluator()(code, entry.__filename);
      } catch (error) {
        // V8 indirect eval omits the script name when parsing fails.
        if (error instanceof SyntaxError && typeof error.stack === "string" && !error.stack.includes(entry.__filename)) error.stack = `${entry.__filename}\n${error.stack}`;
        throw error;
      }
    },
    async evaluateModule(source: string, filename = "[eval1]"): Promise<Record<string, unknown>> {
      const waiting = loading.waiting();
      if (waiting !== undefined) await waiting;
      const evalPath = `${currentDirectory().replace(/\/$/u, "")}/${filename}`;
      sources.registerApplication(evalPath, source);
      const marker = functionSources.register(source);
      const root = createModuleRecord(evalPath, analyzeModule(source, evalPath, marker), "module");
      const created: string[] = [evalPath];
      modules.set(evalPath, root);
      try {
        const awaited = loading.active;
        for (const dependency of root.definition.dependencies) {
          if (awaited) {
            const target = await loading.resolve(dependency.source, evalPath, dependency.attributes);
            root.dependencies.set(dependency.source, await prepareAwaited(target, dependency.attributes));
          } else {
            const target = hooks.resolve(dependency.source, evalPath, "import");
            root.dependencies.set(dependency.source, prepare(target, created, dependency.attributes));
          }
        }
      } catch (error) {
        for (const added of created) modules.delete(added);
        throw error;
      }
      const graph = new Set<ModuleRecord>();
      const visit = (entry: ModuleRecord): void => {
        if (graph.has(entry)) return;
        graph.add(entry);
        for (const dependency of entry.dependencies.values()) visit(dependency);
      };
      visit(root);
      linkModuleGraph(graph, (dependency, name, importer) => dependency.path.startsWith("node:") &&
        realExports?.[dependency.path.slice(5)]?.includes(name) === true ? unsupportedExport(dependency.path, name, importer.path) : undefined);
      const { system, importModule } = ensureSystem();
      await Reflect.apply(importModule, system, [evalPath]);
      return record(root.namespace, "module namespace");
    },
  };
}

function builtinSource(exports: object): string {
  const declarations = Object.keys(exports).filter((name) => name !== "default").map((name, index) => {
    if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(name)) throw new TypeError(`Invalid builtin export: ${name}`);
    return `let binding${index} = __oxidevm_builtin[${JSON.stringify(name)}]; export { binding${index} as ${name} };`;
  });
  // `module.syncBuiltinESMExports()` runs this to read the built-in's (possibly replaced) properties again.
  const sync = Object.keys(exports).filter((name) => name !== "default").map((name, index) => `binding${index} = __oxidevm_builtin[${JSON.stringify(name)}];`);
  return `export default __oxidevm_builtin;\n${declarations.join("\n")}\n__oxidevm_commonjs(() => { ${sync.join(" ")} });`;
}

function callable(value: unknown, name: string): (...args: unknown[]) => unknown {
  if (typeof value !== "function") throw new TypeError(`SystemJS is missing ${name}`);
  return function (this: unknown, ...args: unknown[]): unknown { return Reflect.apply(value, this, args); };
}

function unsupported(path: string, operation: string, importer?: string): VMError {
  return new VMError("FEATURE_NOT_AVAILABLE", operation, { path, backend: "assisted-node", ...(importer === undefined ? {} : { importer }) });
}

/** A real export of a provided built-in the browser layer lacks, imported by name (ADR 0026). */
function unsupportedExport(path: string, name: string, importer: string): VMError {
  return new VMError("FEATURE_NOT_AVAILABLE", "builtin export is not supported", { path, backend: "assisted-node", importer, lateFailure: "unavailable-builtin", subject: `${path}.${name}` });
}

/** A Node built-in the browser layer lacks: Linux has it, so a late failure is remembered (ADR 0026). */
function unsupportedBuiltin(specifier: string, importer: string): VMError {
  const name = specifier.startsWith("node:") ? specifier : `node:${specifier}`;
  return new VMError("FEATURE_NOT_AVAILABLE", "builtin is not supported", { path: specifier, backend: "assisted-node", importer, lateFailure: "unavailable-builtin", subject: name });
}
