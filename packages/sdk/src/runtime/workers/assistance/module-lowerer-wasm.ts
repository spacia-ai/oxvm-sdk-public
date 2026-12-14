import { boolean, exactKeys, integer, record, string } from "../../decode.js";
import { VMError } from "../../errors.js";
import type { AssistanceCompiler, LoweredModuleOutput, LoweredScriptOutput, LowerScriptOptions, ScriptBindings, TransformedSource } from "./compiler.js";
import type { ModuleExport, ModuleForward, ModuleImport } from "./module-bindings.js";
import type { ModuleShape } from "./transform-cache.js";

export const JS_LOWERER_ABI_VERSION = 1;

const OP_LOWER_MODULE = 1;
const OP_LOWER_SCRIPT = 2;
const OP_HAS_DYNAMIC_IMPORT = 3;
const OP_SCRIPT_BINDINGS = 4;
const OP_STRIP_TYPESCRIPT = 5;

const STATUS_OK = 0;
const STATUS_SYNTAX_ERROR = 1;
const STATUS_UNSUPPORTED_TYPESCRIPT = 2;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

interface RawLowererExports {
  readonly memory: WebAssembly.Memory;
  readonly abiVersion: () => number;
  readonly alloc: (len: number) => number;
  readonly dealloc: (ptr: number, len: number) => void;
  readonly run: (op: number, ptr: number, len: number) => number;
  readonly resultPtr: () => number;
  readonly resultLen: () => number;
}

function protocolError(message: string, detail?: Readonly<Record<string, unknown>>): never {
  throw new VMError("PROTOCOL_ERROR", message, detail);
}

function exportFunction(exports: WebAssembly.Exports, name: string): (...args: number[]) => number {
  const value: unknown = exports[name];
  if (typeof value !== "function") protocolError(`JS lowerer Wasm is missing export ${name}`);
  return (...args: number[]): number => {
    const out: unknown = Reflect.apply(value, undefined, args);
    return typeof out === "number" ? out : 0;
  };
}

function bindExports(instance: WebAssembly.Instance): RawLowererExports {
  const exports = instance.exports;
  const memory: unknown = exports["memory"];
  if (!(memory instanceof WebAssembly.Memory)) protocolError("JS lowerer Wasm is missing exported memory");
  const abiVersion = exportFunction(exports, "oxjl_abi_version");
  const actualVersion = abiVersion();
  if (actualVersion !== JS_LOWERER_ABI_VERSION) {
    protocolError("JS lowerer Wasm ABI version mismatch", { expected: JS_LOWERER_ABI_VERSION, actual: actualVersion });
  }
  const deallocFn = exportFunction(exports, "oxjl_dealloc");
  return {
    memory,
    abiVersion,
    alloc: exportFunction(exports, "oxjl_alloc"),
    dealloc: (ptr, len) => { deallocFn(ptr, len); },
    run: exportFunction(exports, "oxjl_run"),
    resultPtr: exportFunction(exports, "oxjl_result_ptr"),
    resultLen: exportFunction(exports, "oxjl_result_len"),
  };
}

function decodeUtf8(bytes: Uint8Array): string {
  try {
    return decoder.decode(bytes);
  } catch {
    protocolError("JS lowerer Wasm returned invalid UTF-8");
  }
}

function parseJson(text: string, label: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    protocolError(`JS lowerer Wasm returned malformed ${label} JSON`);
  }
}

function decodeErrorMessage(bytes: Uint8Array): string {
  const payload = record(parseJson(decodeUtf8(bytes), "error"), "JS lowerer error");
  return string(payload["message"], "JS lowerer error message");
}

function decodeFramedFields(buffer: ArrayBuffer, ptr: number, len: number, expectedCount: number): readonly string[] {
  if (len < 4 || ptr < 0 || ptr + len > buffer.byteLength) protocolError("JS lowerer Wasm returned truncated frame");
  const view = new DataView(buffer, ptr, len);
  const count = view.getUint32(0, true);
  if (count !== expectedCount) protocolError("JS lowerer Wasm returned unexpected field count", { expected: expectedCount, actual: count });
  const fields: string[] = [];
  let offset = 4;
  for (let index = 0; index < count; index++) {
    if (offset + 4 > len) protocolError("JS lowerer Wasm returned truncated field header");
    const fieldLen = view.getUint32(offset, true);
    offset += 4;
    if (offset + fieldLen > len) protocolError("JS lowerer Wasm returned truncated field body");
    fields.push(decodeUtf8(new Uint8Array(buffer, ptr + offset, fieldLen)));
    offset += fieldLen;
  }
  if (offset !== len) protocolError("JS lowerer Wasm returned trailing frame bytes");
  return fields;
}

function decodeList<T>(value: unknown, label: string, item: (entry: Readonly<Record<string, unknown>>) => T): T[] {
  if (!Array.isArray(value)) protocolError(`${label} must be an array`);
  return value.map((entry: unknown) => item(record(entry, label)));
}

function decodeNullableString(value: unknown, label: string): string | null {
  return value === null ? null : string(value, label);
}

function decodeAttributes(value: unknown): Readonly<Record<string, string>> {
  const attrs = record(value, "dependency attributes");
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(attrs)) out[key] = string(entry, `attribute ${key}`);
  return out;
}

function decodeModuleShape(value: unknown): ModuleShape {
  const input = record(value, "module shape");
  exactKeys(input, ["imports", "exports", "forwards", "stars", "dependencies", "runtimeName", "factoryName", "topLevelAwait"]);
  const imports: ModuleImport[] = decodeList(input["imports"], "module import", entry => {
    exactKeys(entry, ["source", "imported", "local"]);
    return { source: string(entry["source"], "import source"), imported: decodeNullableString(entry["imported"], "imported name"), local: string(entry["local"], "local name") };
  });
  const exports: ModuleExport[] = decodeList(input["exports"], "module export", entry => {
    exactKeys(entry, ["exported", "local"]);
    return { exported: string(entry["exported"], "exported name"), local: string(entry["local"], "local name") };
  });
  const forwards: ModuleForward[] = decodeList(input["forwards"], "module forward", entry => {
    exactKeys(entry, ["source", "imported", "exported"]);
    return { source: string(entry["source"], "forward source"), imported: decodeNullableString(entry["imported"], "forward imported"), exported: string(entry["exported"], "forward exported") };
  });
  if (!Array.isArray(input["stars"])) protocolError("module stars must be an array");
  const stars = input["stars"].map((entry: unknown) => string(entry, "star export"));
  const dependencies = decodeList(input["dependencies"], "module dependency", entry => {
    exactKeys(entry, ["source", "attributes"]);
    return { source: string(entry["source"], "dependency source"), attributes: decodeAttributes(entry["attributes"]) };
  });
  return {
    imports,
    exports,
    forwards,
    stars,
    dependencies,
    runtimeName: string(input["runtimeName"], "runtimeName"),
    factoryName: string(input["factoryName"], "factoryName"),
    topLevelAwait: boolean(input["topLevelAwait"], "topLevelAwait"),
  };
}

class RawJsLowererClient {
  readonly #wasm: RawLowererExports;

  constructor(module: WebAssembly.Module) {
    let instance: WebAssembly.Instance;
    try {
      instance = new WebAssembly.Instance(module, {});
    } catch (error) {
      protocolError("Failed to instantiate JS lowerer Wasm", { reason: error instanceof Error ? error.message : String(error) });
    }
    this.#wasm = bindExports(instance);
  }

  #call(op: number, meta: Readonly<Record<string, unknown>>, source: string, expectedFields: number): readonly string[] {
    const metaBytes = encoder.encode(JSON.stringify(meta));
    const sourceBytes = encoder.encode(source);
    const total = 4 + metaBytes.byteLength + sourceBytes.byteLength;
    const ptr = this.#wasm.alloc(total);
    if (ptr === 0) protocolError("JS lowerer Wasm failed to allocate request buffer");
    let status: number;
    try {
      const mem = this.#wasm.memory.buffer;
      new DataView(mem, ptr, total).setUint32(0, metaBytes.byteLength, true);
      const u8 = new Uint8Array(mem, ptr, total);
      u8.set(metaBytes, 4);
      u8.set(sourceBytes, 4 + metaBytes.byteLength);
      status = this.#wasm.run(op, ptr, total);
    } finally {
      this.#wasm.dealloc(ptr, total);
    }
    const resultPtr = this.#wasm.resultPtr();
    const resultLen = this.#wasm.resultLen();
    const buffer = this.#wasm.memory.buffer;
    if (status === STATUS_OK) {
      return decodeFramedFields(buffer, resultPtr, resultLen, expectedFields);
    }
    const errBytes = resultPtr >= 0 && resultLen >= 0 && resultPtr + resultLen <= buffer.byteLength
      ? new Uint8Array(buffer, resultPtr, resultLen)
      : new Uint8Array(0);
    const message = decodeErrorMessage(errBytes);
    if (status === STATUS_SYNTAX_ERROR) throw new SyntaxError(message);
    if (status === STATUS_UNSUPPORTED_TYPESCRIPT) {
      throw Object.assign(new SyntaxError(message), { code: "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX" });
    }
    protocolError(message, { status, op });
  }

  lowerModule(source: string, filename: string, sourceMarker?: string): LoweredModuleOutput {
    const meta: Record<string, unknown> = { filename, ...(sourceMarker === undefined ? {} : { sourceMarker }) };
    const [shapeJson, regCode, regMap, implCode, implMap] = this.#call(OP_LOWER_MODULE, meta, source, 5);
    if (shapeJson === undefined || regCode === undefined || regMap === undefined || implCode === undefined || implMap === undefined) {
      protocolError("JS lowerer Wasm omitted module fields");
    }
    return {
      shape: decodeModuleShape(parseJson(shapeJson, "module shape")),
      registration: { code: regCode, map: regMap },
      implementation: { code: implCode, map: implMap },
    };
  }

  lowerScript(source: string, filename: string, options: LowerScriptOptions = {}): LoweredScriptOutput {
    const meta: Record<string, unknown> = {
      filename,
      format: options.format ?? "commonjs",
      rewriteImport: options.rewriteImport ?? false,
      lowerAsync: options.lowerAsync ?? true,
      ...(options.inputSourceMap === undefined ? {} : { inputSourceMap: options.inputSourceMap }),
      collectEvalLiterals: options.collectEvalLiterals ?? false,
    };
    const [metaJson, code, map] = this.#call(OP_LOWER_SCRIPT, meta, source, 3);
    if (metaJson === undefined || code === undefined || map === undefined) {
      protocolError("JS lowerer Wasm omitted script fields");
    }
    const decoded = record(parseJson(metaJson, "script metadata"), "script metadata");
    exactKeys(decoded, ["importName", "rewritten", "requiresAsyncLowering", "evalLiterals"]);
    const evalLiterals = decodeList(decoded["evalLiterals"], "eval literal", entry => {
      exactKeys(entry, ["start", "end", "value"]);
      return {
        start: integer(entry["start"], "eval start", 0),
        end: integer(entry["end"], "eval end", 0),
        value: string(entry["value"], "eval value"),
      };
    });
    return {
      code,
      map,
      importName: string(decoded["importName"], "importName"),
      rewritten: boolean(decoded["rewritten"], "rewritten"),
      requiresAsyncLowering: boolean(decoded["requiresAsyncLowering"], "requiresAsyncLowering"),
      evalLiterals,
    };
  }

  hasDynamicImport(source: string): boolean {
    const [metaJson] = this.#call(OP_HAS_DYNAMIC_IMPORT, {}, source, 1);
    if (metaJson === undefined) protocolError("JS lowerer Wasm omitted dynamic import flag");
    const decoded = record(parseJson(metaJson, "dynamic import"), "dynamic import");
    exactKeys(decoded, ["hasDynamicImport"]);
    return boolean(decoded["hasDynamicImport"], "hasDynamicImport");
  }

  scriptBindings(source: string): ScriptBindings {
    const [metaJson] = this.#call(OP_SCRIPT_BINDINGS, {}, source, 1);
    if (metaJson === undefined) protocolError("JS lowerer Wasm omitted script bindings");
    const decoded = record(parseJson(metaJson, "script bindings"), "script bindings");
    exactKeys(decoded, ["bindings"]);
    const value = decoded["bindings"];
    if (value === "none" || value === "global" || value === "unparsed") return value;
    protocolError("JS lowerer Wasm returned unknown scriptBindings value");
  }

  stripTypeScript(source: string, sourceUrl?: string): TransformedSource {
    const meta: Record<string, unknown> = { mode: "transform", ...(sourceUrl === undefined ? {} : { sourceUrl }) };
    const [code, map] = this.#call(OP_STRIP_TYPESCRIPT, meta, source, 2);
    if (code === undefined || map === undefined) protocolError("JS lowerer Wasm omitted TypeScript output");
    return { code, map };
  }

  transform(source: string, options: Readonly<Record<string, unknown>>): TransformedSource {
    const jsc: unknown = options["jsc"];
    const parser: unknown = typeof jsc === "object" && jsc !== null ? Reflect.get(jsc, "parser") : undefined;
    const syntax: unknown = typeof parser === "object" && parser !== null ? Reflect.get(parser, "syntax") : undefined;
    const filename = typeof options["filename"] === "string" ? options["filename"] : "";
    if (syntax === "typescript") {
      return this.stripTypeScript(source, filename);
    }
    const format = options["isModule"] === true ? "module" : "commonjs";
    const inputSourceMap = typeof options["inputSourceMap"] === "string" ? options["inputSourceMap"] : undefined;
    const lowered = this.lowerScript(source, filename, {
      format,
      rewriteImport: false,
      lowerAsync: true,
      ...(inputSourceMap === undefined ? {} : { inputSourceMap }),
    });
    return { code: lowered.code, map: lowered.map };
  }
}

function asCompiler(client: RawJsLowererClient): AssistanceCompiler {
  return {
    transform: (source, options) => client.transform(source, options),
    hasDynamicImport: source => client.hasDynamicImport(source),
    scriptBindings: source => client.scriptBindings(source),
    lowerModule: (source, filename, sourceMarker) => client.lowerModule(source, filename, sourceMarker),
    lowerScript: (source, filename, options) => client.lowerScript(source, filename, options),
    stripTypeScript: (source, sourceUrl) => client.stripTypeScript(source, sourceUrl),
  };
}

/** Eagerly instantiates the zero-import Rust/Wasm JS lowerer and validates its ABI version. */
export function initializeJsLowererCompiler(module: WebAssembly.Module): AssistanceCompiler {
  if (!(module instanceof WebAssembly.Module)) throw new TypeError("JS lowerer compiler requires a WebAssembly.Module");
  return asCompiler(new RawJsLowererClient(module));
}

/** Validates the Wasm module eagerly, deferring instantiation until the first lowering call. */
export function createLazyJsLowererCompiler(module: WebAssembly.Module): AssistanceCompiler {
  if (!(module instanceof WebAssembly.Module)) throw new TypeError("JS lowerer compiler requires a WebAssembly.Module");
  let instance: AssistanceCompiler | undefined;
  const ensure = (): AssistanceCompiler => (instance ??= asCompiler(new RawJsLowererClient(module)));
  return {
    transform: (source, options) => ensure().transform(source, options),
    hasDynamicImport: source => ensure().hasDynamicImport(source),
    scriptBindings: source => ensure().scriptBindings(source),
    lowerModule: (source, filename, sourceMarker) => {
      const lower = ensure().lowerModule;
      if (lower === undefined) protocolError("JS lowerer missing lowerModule");
      return lower(source, filename, sourceMarker);
    },
    lowerScript: (source, filename, options) => {
      const lower = ensure().lowerScript;
      if (lower === undefined) protocolError("JS lowerer missing lowerScript");
      return lower(source, filename, options);
    },
    stripTypeScript: (source, sourceUrl) => {
      const strip = ensure().stripTypeScript;
      if (strip === undefined) protocolError("JS lowerer missing stripTypeScript");
      return strip(source, sourceUrl);
    },
  };
}
