/** An explicit process.dlopen can give the Node-API environment a different filename, or none. */
export interface NativeAddonModule { readonly filename: string | undefined }
export type NativeAddonLoader = (path: string, initialExports: object, module?: NativeAddonModule) => unknown;

const toObject: (value: unknown) => object = Object;
const get = Reflect.get, set = Reflect.set;

export function addonObject(value: unknown): object {
  if (value === null || value === undefined) throw new TypeError("Cannot convert undefined or null to object");
  return toObject(value);
}

/** Set module.exports only when the initializer returns a different JavaScript value. */
export function initializeNativeAddon(module: object, path: string, load: NativeAddonLoader): void {
  const initial = addonObject(get(module, "exports"));
  const result = load(path, initial);
  if (result !== initial) set(module, "exports", result);
}
