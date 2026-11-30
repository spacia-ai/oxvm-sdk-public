/**
 * Node's `Request` and `Response` (undici) keep every header they are given. A browser's drop the names a page may
 * not set: `cookie`, `host`, `origin`, `referer` and others on a request, `set-cookie` on a response. A server written
 * against the web classes, which run here as the browser's own, then never sees a visitor's cookies and can never set
 * one: React Router, Remix and Hono build the `Request` of a handler from the incoming Node message and answer with a
 * `Response`, so a login set no cookie.
 *
 * The realm keeps the browser's classes. Each `Request` and `Response` made through them carries a `Headers` of its
 * own that holds everything it was given, plus what the platform added itself (the content type of a text body), and
 * its `headers` and `clone` members answer from that. A `Headers` that belongs to no request or response drops
 * nothing in a browser either, so that class is the platform's. Prototypes, subclasses and `instanceof` are the
 * browser's own, because the replacement is a proxy over the same constructor.
 *
 * Not covered: a browser API that reads the platform's own header list of such an object (`cache.put`) sees the
 * shortened one.
 */
type Constructor = abstract new (...args: never[]) => unknown;
const isObject = (value: unknown): value is object => (typeof value === "object" || typeof value === "function") && value !== null;
const isConstructor = (value: unknown): value is Constructor => typeof value === "function";

/** A change to the kept list reaches the platform's own list as well, which the platform's body readers consult (a
 * content type set before `formData()`). The platform keeps out the names a page may not set without complaint, and
 * refuses every change once its list is immutable; the kept list takes the change either way. */
function writeThrough(own: Headers, platform: Headers): void {
  const set = own.set.bind(own), append = own.append.bind(own), remove = own.delete.bind(own);
  const mirror = (change: () => void): void => { try { change(); } catch { /* The platform's list is immutable. */ } };
  Object.defineProperties(own, {
    set: { configurable: true, writable: true, value: (name: string, value: string): void => { set(name, value); mirror(() => { platform.set(name, value); }); } },
    append: { configurable: true, writable: true, value: (name: string, value: string): void => { append(name, value); mirror(() => { platform.append(name, value); }); } },
    delete: { configurable: true, writable: true, value: (name: string): void => { remove(name); mirror(() => { platform.delete(name); }); } },
  });
}

/** Makes the realm's `Request` and `Response` keep all their headers; returns the undo. */
export function installNodeHeaders(target: unknown): () => void {
  if (!isObject(target)) throw new TypeError("Invalid realm");
  const HeadersClass: unknown = Reflect.get(target, "Headers");
  if (!isConstructor(HeadersClass)) return () => undefined;
  const kept = new WeakMap<object, Headers>();
  const list = (source: unknown): Headers => {
    const made: unknown = Reflect.construct(HeadersClass, source === undefined || source === null ? [] : [source]);
    if (!(made instanceof Headers)) throw new TypeError("The realm's Headers is not the platform's");
    return made;
  };
  /** `copied` is the kept list of the object `made` copies or clones: it carries over exactly, so a header deleted
   * from it stays deleted, and only the content type the platform made for a new body (`newBody`) joins it. Otherwise
   * what the platform added itself joins what the object was given. */
  const dress = (made: unknown, given: unknown, copied?: Headers, newBody = false): object => {
    if (!isObject(made)) throw new TypeError("The constructor returned no object");
    const own = list(copied ?? given), platform: unknown = Reflect.get(made, "headers"), clone: unknown = Reflect.get(made, "clone");
    if (platform instanceof Headers) {
      if (copied === undefined) platform.forEach((value, name) => { if (!own.has(name)) own.set(name, value); });
      else if (newBody) { const type = platform.get("content-type"); if (type !== null && !own.has("content-type")) own.set("content-type", type); }
      writeThrough(own, platform);
    }
    kept.set(made, own);
    Object.defineProperty(made, "headers", { configurable: true, enumerable: true, get: () => own });
    if (typeof clone === "function") Object.defineProperty(made, "clone", { configurable: true, writable: true, value: (): unknown => dress(Reflect.apply(clone, made, []), undefined, own) });
    return made;
  };
  const headersOf = (init: unknown): unknown => isObject(init) ? Reflect.get(init, "headers") : undefined;
  /** Reads the headers of the init at `index` once, before the platform does: a one-time iterable (a generator) would
   * otherwise reach the platform, which drops what a page may not set, and leave nothing for the kept list. The platform
   * then gets a copy through an init that inherits every other member. Headers that can be read twice (a `Headers`, a
   * record, a plain array) reach the platform with the init as given, which may itself be a `Request`. */
  const snapshot = (args: unknown[], index: number): { readonly args: unknown[]; readonly given: unknown } => {
    const init = args[index], headers = headersOf(init);
    if (!isObject(init) || !isObject(headers) || headers instanceof Headers || !(Symbol.iterator in headers)
      || Array.isArray(headers) && Reflect.get(headers, Symbol.iterator) === Reflect.get(Array.prototype, Symbol.iterator)) return { args, given: headers };
    const given = list(headers), copy = [...args];
    copy[index] = Object.create(init, { headers: { configurable: true, enumerable: true, writable: true, value: list(given) } });
    return { args: copy, given };
  };
  const restore: (() => void)[] = [];
  const replace = (name: "Request" | "Response"): void => {
    const native: unknown = Reflect.get(target, name), previous = Object.getOwnPropertyDescriptor(target, name);
    if (!isConstructor(native) || previous === undefined || previous.configurable !== true) return;
    const proxy: unknown = new Proxy(native, {
      construct(constructor, args: unknown[], newTarget) {
        const { args: passed, given } = snapshot(args, 1);
        const made: unknown = Reflect.construct(constructor, passed, newTarget === proxy ? constructor : newTarget);
        // A request made from another one takes that one's headers unless it is given its own.
        const copied = given === undefined && name === "Request" && isObject(args[0]) ? kept.get(args[0]) : undefined;
        const body: unknown = isObject(args[1]) ? Reflect.get(args[1], "body") : undefined;
        return dress(made, given, copied, body !== undefined && body !== null);
      },
      get(constructor, key, receiver) {
        const value: unknown = Reflect.get(constructor, key, receiver === proxy ? constructor : receiver);
        if (name !== "Response" || typeof value !== "function" || (key !== "json" && key !== "redirect" && key !== "error")) return value;
        return (...args: unknown[]): unknown => {
          const { args: passed, given } = key === "json" ? snapshot(args, 1) : { args, given: undefined };
          return dress(Reflect.apply(value, constructor, passed), given);
        };
      },
    });
    Object.defineProperty(target, name, { ...previous, value: proxy });
    restore.push(() => { Object.defineProperty(target, name, previous); });
  };
  replace("Request"); replace("Response");
  return () => { for (const reset of restore.reverse()) reset(); restore.length = 0; };
}
