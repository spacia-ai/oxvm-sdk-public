import { afterEach, expect, it } from "vitest";
import { Readable } from "node:stream";
import { installNodeBodies } from "./node-web-bodies.js";
import { installNodeHeaders } from "./node-web-headers.js";

/** A browser's Request and Response drop the header names a page may not set: `cookie`, `host`, `origin` and
 * `referer` among others on a request, `set-cookie` on a response. Node's keep them all. */
function browserRealm() {
  const strip = (headers: Headers, names: readonly string[]): void => { for (const name of names) headers.delete(name); };
  class Request extends globalThis.Request {
    constructor(input: RequestInfo | URL, init?: RequestInit) { super(input, init); strip(this.headers, ["cookie", "host", "origin", "referer", "connection", "accept-encoding"]); }
    override clone(): Request { return new Request(super.clone()); }
  }
  class Response extends globalThis.Response {
    constructor(body?: BodyInit | null, init?: ResponseInit) { super(body, init); strip(this.headers, ["set-cookie", "set-cookie2"]); }
    override clone(): Response { const copy = super.clone(); return new Response(copy.body, { status: copy.status, statusText: copy.statusText, headers: copy.headers }); }
    static override json(value: unknown, init?: ResponseInit): Response { return new Response(JSON.stringify(value), { ...init, headers: { "content-type": "application/json", ...Object.fromEntries(new Headers(init?.headers)) } }); }
    static override redirect(url: string | URL, status = 302): Response { return new Response(null, { status, headers: { location: String(url) } }); }
  }
  return { Request, Response, Headers };
}
type Realm = ReturnType<typeof browserRealm>;
let restore: (() => void) | undefined;
afterEach(() => { restore?.(); restore = undefined; });
const installed = (): Realm => { const realm = browserRealm(); restore = installNodeHeaders(realm); return realm; };

it("the browser realm of this test drops the headers, so the checks below mean something", () => {
  const realm = browserRealm();
  expect(new realm.Response(null, { headers: { "set-cookie": "a=1" } }).headers.getSetCookie()).toEqual([]);
  expect(new realm.Request("http://localhost/", { headers: { cookie: "a=1" } }).headers.get("cookie")).toBeNull();
});

it("a response keeps its cookies, as Node's does", async () => {
  const realm = installed();
  const headers = new realm.Headers({ location: "/me" }); headers.append("set-cookie", "a=1; Path=/; HttpOnly"); headers.append("set-cookie", "b=2");
  const response = new realm.Response("moved", { status: 302, headers });
  expect(response).toBeInstanceOf(realm.Response);
  expect(response.status).toBe(302);
  expect(response.headers.getSetCookie()).toEqual(["a=1; Path=/; HttpOnly", "b=2"]);
  expect(response.headers.get("location")).toBe("/me");
  // what the platform adds itself stays
  expect(response.headers.get("content-type")).toBe("text/plain;charset=UTF-8");
  response.headers.append("set-cookie", "c=3");
  expect(response.clone().headers.getSetCookie()).toEqual(["a=1; Path=/; HttpOnly", "b=2", "c=3"]);
  expect(await response.text()).toBe("moved");
});

it("Response.json and Response.redirect keep their headers too", () => {
  const realm = installed();
  const json = realm.Response.json({ ok: true }, { headers: { "set-cookie": "a=1" } });
  expect(json.headers.getSetCookie()).toEqual(["a=1"]);
  expect(json.headers.get("content-type")).toBe("application/json");
  expect(realm.Response.redirect("http://localhost/me", 303).headers.get("location")).toBe("http://localhost/me");
});

it("a request keeps the headers a server receives, also through a copy and a clone", () => {
  const realm = installed();
  const request = new realm.Request("http://localhost:3001/me", { headers: { cookie: "a=1", host: "localhost:3001", origin: "http://localhost:3001", accept: "*/*" } });
  expect(request).toBeInstanceOf(realm.Request);
  expect(Object.fromEntries(request.headers)).toEqual({ accept: "*/*", cookie: "a=1", host: "localhost:3001", origin: "http://localhost:3001" });
  expect(new realm.Request(request).headers.get("cookie")).toBe("a=1");
  expect(request.clone().headers.get("cookie")).toBe("a=1");
  // headers given with a copy replace the original's, as the platform does
  expect(new realm.Request(request, { headers: { "x-one": "1" } }).headers.get("cookie")).toBeNull();
  const posted = new realm.Request("http://localhost:3001/login", { method: "POST", body: "name=ada", headers: { cookie: "a=1", "content-type": "application/x-www-form-urlencoded" } });
  expect(posted.headers.get("content-type")).toBe("application/x-www-form-urlencoded");
});

it("subclasses are dressed as well, and the undo puts the platform's classes back", () => {
  const realm = browserRealm(), Native = realm.Response;
  const undo = installNodeHeaders(realm);
  class Reply extends realm.Response {}
  expect(new Reply(null, { headers: { "set-cookie": "a=1" } }).headers.getSetCookie()).toEqual(["a=1"]);
  undo();
  expect(realm.Response).toBe(Native);
});

it("a header deleted after construction stays deleted in a clone and a copy", () => {
  const realm = installed();
  const request = new realm.Request("http://localhost/", { headers: { authorization: "Bearer secret", cookie: "a=1" } });
  request.headers.delete("authorization");
  expect(request.clone().headers.get("authorization")).toBeNull();
  expect(new realm.Request(request).headers.get("authorization")).toBeNull();
  expect(request.clone().headers.get("cookie")).toBe("a=1");
  const response = new realm.Response("body", { headers: { "content-encoding": "gzip" } });
  response.headers.delete("content-encoding"); response.headers.delete("content-type");
  expect(Object.fromEntries(response.clone().headers)).toEqual({});
});

it("a header set after construction reaches the platform's own readers of the body", async () => {
  const realm = installed();
  const request = new realm.Request("http://localhost/login", { method: "POST", body: "name=ada" });
  request.headers.set("content-type", "application/x-www-form-urlencoded");
  expect((await request.formData()).get("name")).toBe("ada");
  const response = new realm.Response("name=ada");
  response.headers.set("content-type", "application/x-www-form-urlencoded");
  expect((await response.formData()).get("name")).toBe("ada");
  // A name the platform keeps out of its own list stays in the kept one only.
  const answer = new realm.Response(null);
  answer.headers.append("set-cookie", "a=1");
  expect(answer.headers.getSetCookie()).toEqual(["a=1"]);
});

it("a copy given a new body keeps the content type the platform made for that body", async () => {
  const realm = installed();
  const copy = new realm.Request(new realm.Request("http://localhost/submit", { method: "POST", headers: { cookie: "a=1" } }), { body: new URLSearchParams({ name: "ada" }) });
  expect(copy.headers.get("content-type")).toBe("application/x-www-form-urlencoded;charset=UTF-8");
  expect(copy.headers.get("cookie")).toBe("a=1");
  expect((await copy.formData()).get("name")).toBe("ada");
  // A plain copy or clone still carries the kept list exactly.
  const plain = new realm.Request("http://localhost/", { method: "POST", body: "x" });
  plain.headers.delete("content-type");
  expect(new realm.Request(plain).headers.has("content-type")).toBe(false);
});

/** Header pairs a constructor can read once, as from a generator, typed as the pair list `HeadersInit` names. */
class OneShot extends Array<[string, string]> {
  #read = false;
  override [Symbol.iterator](): ArrayIterator<[string, string]> { const pairs = this.#read ? [] : [...this.values()]; this.#read = true; return pairs.values(); }
}
const once = (...pairs: [string, string][]): OneShot => { const list = new OneShot(); list.push(...pairs); return list; };

it("headers given as a one-time iterable are kept in full", () => {
  const realm = installed();
  const response = new realm.Response(null, { status: 302, headers: once(["set-cookie", "a=1"], ["location", "/me"]) });
  expect(response.headers.getSetCookie()).toEqual(["a=1"]);
  expect(response.headers.get("location")).toBe("/me");
  expect(realm.Response.json({ ok: true }, { headers: once(["set-cookie", "b=2"]) }).headers.getSetCookie()).toEqual(["b=2"]);
  expect(new realm.Request("http://localhost/", { headers: once(["cookie", "c=3"]) }).headers.get("cookie")).toBe("c=3");
});

it("a request given as the init of another one, to change its address, keeps working", async () => {
  const realm = installed();
  const original = new realm.Request("http://localhost/old", { method: "POST", body: "name=ada", headers: { cookie: "a=1", "content-type": "application/x-www-form-urlencoded" } });
  const moved = new realm.Request("http://localhost/new", original);
  expect(moved.url).toBe("http://localhost/new");
  expect(moved.method).toBe("POST");
  expect(moved.headers.get("cookie")).toBe("a=1");
  expect((await moved.formData()).get("name")).toBe("ada");
});

it("headers given once and a Node stream body go through both adapters, as the fast path installs them", async () => {
  const realm = { ...browserRealm(), ReadableStream }, bodies = installNodeBodies(realm), headers = installNodeHeaders(realm);
  try {
    // A Node stream is no BodyInit to the DOM types, so the request is built as a program on the fast path builds it.
    const request: unknown = Reflect.construct(realm.Request, ["http://localhost/login", { method: "POST", duplex: "half", body: Readable.from([new TextEncoder().encode("name=ada")]), headers: once(["cookie", "a=1"], ["content-type", "application/x-www-form-urlencoded"]) }]);
    if (!(request instanceof realm.Request)) throw new Error("No request");
    expect(request.method).toBe("POST");
    expect(request.headers.get("cookie")).toBe("a=1");
    expect(await request.text()).toBe("name=ada");
  } finally { headers(); bodies(); }
});

it("behaves like the platform's own headers at the edges", () => {
  const realm = installed();
  // An immutable list stays immutable.
  expect(() => { realm.Response.redirect("http://localhost/", 302).headers.set("set-cookie", "a=1"); }).toThrow(TypeError);
  expect(() => { realm.Response.error().headers.append("x-a", "1"); }).toThrow(TypeError);
  // Missing arguments are refused, not stored as "undefined".
  const headers = new realm.Response("x").headers;
  expect(() => { Reflect.apply(headers.set.bind(headers), undefined, ["x-a"]); }).toThrow(TypeError);
  expect(() => { Reflect.apply(headers.delete.bind(headers), undefined, []); }).toThrow(TypeError);
  // `headers` is no enumerable own member.
  expect(Object.keys(new realm.Response("x"))).toEqual([]);
  expect(JSON.stringify(new realm.Request("http://localhost/"))).toBe("{}");
});
