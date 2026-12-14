import { preserveEmptyAsyncFunctions } from "./async-intrinsics.js";
import type { ModuleShape } from "./transform-cache.js";

export interface LoweredModuleOutput {
  readonly shape: ModuleShape;
  readonly registration: TransformedSource;
  readonly implementation: TransformedSource;
}

export interface EvalLiteralSpan {
  readonly start: number;
  readonly end: number;
  readonly value: string;
}

export interface LowerScriptOptions {
  readonly format?: "commonjs" | "module" | "script";
  readonly rewriteImport?: boolean;
  readonly lowerAsync?: boolean;
  readonly inputSourceMap?: string;
  readonly collectEvalLiterals?: boolean;
}

export interface LoweredScriptOutput extends TransformedSource {
  readonly importName: string;
  readonly rewritten: boolean;
  readonly requiresAsyncLowering: boolean;
  readonly evalLiterals: readonly EvalLiteralSpan[];
}

/** A pinned compiler's callable boundary; dependency values never escape unchecked. */
export interface AssistanceCompiler {
  transform(source: string, options: Readonly<Record<string, unknown>>): TransformedSource;
  hasDynamicImport(source: string): boolean;
  /** Whether a script creates global bindings when it runs as a Script (ADR 0026, 2.12): any
   * top-level declaration, and `var` or a function declaration outside function and class
   * bodies. `unparsed` when the compiler cannot parse it. */
  scriptBindings(source: string): ScriptBindings;
  /** Optional single-pass Rust/Wasm ESM lowerer replacing Babel + double-SWC. */
  readonly lowerModule?: (source: string, filename: string, sourceMarker?: string) => LoweredModuleOutput;
  /** Optional single-pass Rust/Wasm CommonJS/script lowerer with in-AST empty-async preservation. */
  readonly lowerScript?: (source: string, filename: string, options?: LowerScriptOptions) => LoweredScriptOutput;
  /** Optional direct TypeScript transform pass. */
  readonly stripTypeScript?: (source: string, sourceUrl?: string) => TransformedSource;
}

export type ScriptBindings = "none" | "global" | "unparsed";

/** Syntax nodes whose bodies are their own variable scope. */
const OWN_SCOPES: ReadonlySet<unknown> = new Set(["FunctionExpression", "ArrowFunctionExpression", "ClassExpression", "ClassDeclaration", "MethodProperty", "GetterProperty", "SetterProperty"]);

export interface TransformedSource {
  readonly code: string;
  readonly map: string;
}

/** Instantiate only the compiler module supplied by the trusted bootstrap. */
export function initializeCompiler(namespace: unknown, module: WebAssembly.Module): AssistanceCompiler {
  if (typeof namespace !== "object" || namespace === null ||
      !("initSync" in namespace) || typeof namespace.initSync !== "function") {
    throw new TypeError("assistance compiler is missing its synchronous initializer");
  }
  const compiler = decodeCompiler(namespace);
  Reflect.apply(namespace.initSync, namespace, [{ module }]);
  return compiler;
}

/** Validate the compiler boundary eagerly, but defer SWC Wasm instantiation until first use so
 * scripts that never transform ESM/async syntax skip the Wasm instantiation cost entirely. */
export function createLazyCompiler(namespace: unknown, module: WebAssembly.Module): AssistanceCompiler {
  if (!(module instanceof WebAssembly.Module)) throw new TypeError("assistance compiler requires a WebAssembly.Module");
  if (typeof namespace !== "object" || namespace === null ||
      !("initSync" in namespace) || typeof namespace.initSync !== "function") {
    throw new TypeError("assistance compiler is missing its synchronous initializer");
  }
  const initSync = namespace.initSync;
  const compiler = decodeCompiler(namespace);
  let ready = false;
  const ensure = (): AssistanceCompiler => {
    if (!ready) {
      Reflect.apply(initSync, namespace, [{ module }]);
      ready = true;
    }
    return compiler;
  };
  return {
    transform: (source, options) => ensure().transform(source, options),
    hasDynamicImport: source => ensure().hasDynamicImport(source),
    scriptBindings: source => ensure().scriptBindings(source),
  };
}

export function decodeCompiler(value: unknown): AssistanceCompiler {
  if (typeof value !== "object" || value === null || !("transformSync" in value)) {
    throw new TypeError("assistance compiler is missing transformSync");
  }
  const transform = value.transformSync;
  if (typeof transform !== "function") {
    throw new TypeError("assistance compiler transformSync must be callable");
  }
  const parseScript = (source: string): object => {
    if (!("parseSync" in value) || typeof value.parseSync !== "function") {
      throw new TypeError("assistance compiler is missing parseSync");
    }
    const tree: unknown = Reflect.apply(value.parseSync, value, [source, { syntax: "ecmascript", isModule: false }]);
    if (typeof tree !== "object" || tree === null || !("type" in tree) || tree.type !== "Script") {
      throw new TypeError("assistance compiler returned an invalid script tree");
    }
    return tree;
  };
  return {
    scriptBindings(source) {
      let tree: object;
      try { tree = parseScript(source); } catch { return "unparsed"; }
      const body: unknown = Reflect.get(tree, "body");
      if (!Array.isArray(body)) return "unparsed";
      const top: readonly unknown[] = body;
      const pending: { readonly node: unknown; readonly top: boolean }[] = top.map(node => ({ node, top: true }));
      for (let visited = 0; pending.length !== 0;) {
        if (++visited > 1_000_000) return "unparsed";
        const item = pending.pop();
        if (item === undefined || typeof item.node !== "object" || item.node === null) continue;
        const node = item.node, type: unknown = Reflect.get(node, "type");
        if (type === "VariableDeclaration" && (item.top || Reflect.get(node, "kind") === "var")) return "global";
        if (type === "FunctionDeclaration" || item.top && type === "ClassDeclaration") return "global";
        if (OWN_SCOPES.has(type)) continue;
        const children: readonly unknown[] = Array.isArray(node) ? node : Object.values(node);
        for (const child of children) pending.push({ node: child, top: false });
      }
      return "none";
    },
    hasDynamicImport(source) {
      const tree = parseScript(source);
      const pending: unknown[] = [tree];
      let visited = 0;
      while (pending.length !== 0) {
        if (++visited > 1_000_000) throw new RangeError("script syntax tree exceeds admission limit");
        const node = pending.pop();
        if (typeof node !== "object" || node === null) continue;
        if ("type" in node && node.type === "Import") return true;
        const children: readonly unknown[] = Array.isArray(node) ? node : Object.values(node);
        for (const child of children) pending.push(child);
      }
      return false;
    },
    transform(source, options) {
      const result: unknown = Reflect.apply(transform, value, [source, options]);
      if (
        typeof result !== "object" || result === null ||
        !("code" in result) || typeof result.code !== "string" ||
        !("map" in result) || typeof result.map !== "string"
      ) {
        throw new TypeError("assistance compiler returned invalid code/source map");
      }
      return { code: result.code, map: result.map };
    },
  };
}

/** Node-compatible evaluation happens later, in the isolated process evaluator. */
export function transformSource(
  compiler: AssistanceCompiler,
  source: string,
  format: "commonjs" | "module",
  filename: string,
  inputSourceMap?: string,
): TransformedSource {
  if (compiler.lowerScript !== undefined && format === "commonjs") {
    const lowered = compiler.lowerScript(source, filename, {
      format: "commonjs",
      rewriteImport: false,
      lowerAsync: true,
      ...(inputSourceMap === undefined ? {} : { inputSourceMap }),
    });
    return { code: lowered.code, map: lowered.map };
  }
  const prepared = preserveEmptyAsyncFunctions(source, filename, format, inputSourceMap);
  source = prepared.code;
  inputSourceMap = prepared.map;
  const common = { filename, sourceMaps: true, swcrc: false, configFile: false };
  const lowered = format === "module"
    ? compiler.transform(source, {
        ...common,
        ...(inputSourceMap === undefined ? {} : { inputSourceMap }),
        jsc: { parser: { syntax: "ecmascript" }, target: "esnext" },
        module: { type: "systemjs" },
      })
    : undefined;
  // Module lowering can introduce async execute() for top-level await. Running
  // this pass last is required even if the original input has no async function.
  return prepared.restore(compiler.transform(lowered?.code ?? source, {
    ...common,
    isModule: format === "module",
    ...((lowered?.map ?? inputSourceMap) === undefined ? {} : { inputSourceMap: lowered?.map ?? inputSourceMap }),
    // A CommonJS file is a function body to Node, so a top-level `return` is legal (webpack-cli's bin uses one),
    // as Babel's parse of the same script already allows.
    jsc: { parser: { syntax: "ecmascript", ...(format === "commonjs" ? { allowReturnOutsideFunction: true } : {}) } },
    env: { targets: { chrome: "141" }, include: ["transform-async-to-generator", "transform-async-generator-functions"] },
  }));
}
