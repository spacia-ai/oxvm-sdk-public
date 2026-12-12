import { lateFailureError } from "../../js-process/late-failure.js";
import { addonObject, initializeNativeAddon, type NativeAddonLoader } from "./node-addon-initializer.js";

const get = Reflect.get;
const string = String;
const int32 = Int32Array;
const set = Reflect.set;
const lazy = 1; // RTLD_LAZY for the admitted Linux and Android helpers.

function unsupported(form: string): never {
  throw lateFailureError("unavailable-builtin", `The native helper cannot serve ${form} for process.dlopen`, "node:process dlopen");
}

/** Node converts an explicit flag with V8's Int32Value before reading module.exports. */
function loaderFlags(value: unknown): number {
  const word = new int32(1);
  try { set(word, 0, value); }
  catch { throw Object.assign(new TypeError("flag argument must be an integer."), { code: "ERR_INVALID_ARG_TYPE" }); }
  return word[0] ?? 0;
}

export function createProcessDlopen(load: NativeAddonLoader) {
  return function dlopen(module?: unknown, filename?: unknown, flags?: unknown): void {
    if (arguments.length < 2) throw Object.assign(new TypeError("process.dlopen needs at least 2 arguments"), { code: "ERR_MISSING_ARGS" });
    if (arguments.length > 2 && loaderFlags(flags) !== lazy) unsupported("these loader flags");
    const target = addonObject(module);
    const path = string(filename);
    if (!path.startsWith("/") || path.includes("\0")) unsupported("this library search");
    initializeNativeAddon(target, path, (file, initial) => load(file, initial, {
      // The worker checks Rust's allowed paths before it reads the module filename.
      get filename() {
        const field: unknown = get(target, "filename");
        if (typeof field === "string" && (!field.startsWith("/") || field.includes("\0"))) unsupported("this module filename");
        return typeof field === "string" ? field : undefined;
      },
    }));
  };
}
