import { Duplex } from "readable-stream";
import { Buffer } from "buffer";
import { VMError } from "../../errors.js";
import { ASSISTANCE_LIMITS } from "../../protocol/assistance.js";
import type { AsyncContext } from "./async-context.js";
import type { createNativeChildren, PipedChildHandle } from "./node-children.js";
import type { NodeSocket } from "./node-socket.js";
import { bindAsyncEvents, bindAsyncWritable, isEventListener, streamError } from "./node-streams.js";
import type { ProcessScheduler } from "./process-scheduler.js";
import { copyOptions, present, refuseSetOptions, truthy, UNSUPPORTED_CONNECT_OPTIONS, type SetTests } from "./node-connect-options.js";
import { connectHints, ipFamily, lookupHost, type LookupRequest } from "./node-socket-connect.js";
import { validateFunction } from "./node-util-validators.js";
import { TLS_CLIENT_CA_BYTES, tlsGuestArguments } from "./node-tls-guest.js";
import { readTlsFrame, tlsControl, tlsData, type TlsAddressInfo, type TlsControl, type TlsFrame, type TlsSecureInfo } from "./node-tls-wire.js";
import { unavailableNodeApi } from "./node-capability.ts";
import { createTlsCertificates, requireTlsVerifier, type TlsCertificatePorts } from "./node-tls-certificates.ts";
import { convertALPNProtocols, type createSecureContext, type SecureContext, secureContextOptions, tlsContextFactories, TLS_CIPHERS, TLS_DEFAULTS } from "./node-tls-context.ts";
import { checkServerIdentity } from "./node-tls-identity.ts";
import type { TlsPeerCertificate } from "./node-tls-server-wire.ts";

type Completion = (error?: Error | null) => void;
export type TlsSocket = NodeSocket & {
  readonly encrypted: true; readonly authorized: boolean; readonly authorizationError: string | null;
  readonly alpnProtocol: string | false; readonly servername: string | false | null;
  readonly secureConnecting: boolean;
  getProtocol(): string | null; getCipher(): TlsSecureInfo["cipher"] | undefined;
  getPeerCertificate(detailed?: unknown): object;
};

/** What a server-side socket asks of the TLS server that accepted its connection. */
export type TlsServerLink = {
  /** Resolves when the guest's TLS stream has taken the bytes. */
  write(bytes: Uint8Array): Promise<void>;
  /** Resolves when the guest's TLS stream has finished its writable side. */
  finish(): Promise<void>;
  /** The program took `count` bytes: the guest may read as many more. */
  acknowledge(count: number): void;
  command(control: Extract<TlsControl, { kind: "no-delay" | "keep-alive" | "timeout" }>): void;
  destroy(): void;
};
export type TlsServerSide = { readonly socket: TlsSocket; data(bytes: Buffer | null): void; timeout(): void };
/** Builds the TLSSocket of an accepted connection; without `secure` the handshake failed and the socket is only an event argument. */
export type TlsServerAccept = (link: TlsServerLink, info: { readonly secure?: TlsSecureInfo; readonly peer: TlsPeerCertificate | null; readonly allowHalfOpen: boolean; readonly server: object }) => TlsServerSide;
const SERVER_SIDE = Symbol("server-side TLS socket");
const accepting = new WeakMap<object, TlsServerAccept>();
/** The server-side constructor of a `tls` module's TLSSocket class. It is not an export of the module. */
export function tlsServerSockets(tls: { readonly TLSSocket: object }): TlsServerAccept {
  const accept = accepting.get(tls.TLSSocket);
  if (accept === undefined) throw new VMError("INVALID_ARGUMENT", "Not the assisted TLSSocket class");
  return accept;
}

/** Linux Node owns TLS and certificate validation. Its stdout carries bounded
 * plaintext frames, stderr carries control frames, and the pinned Duplex owns
 * application buffering. Paused reads never obstruct write acknowledgements. */
export type NodeTls = {
  connect: (...args: unknown[]) => TlsSocket; TLSSocket: new (...args: unknown[]) => TlsSocket;
  CLIENT_RENEG_LIMIT: number; CLIENT_RENEG_WINDOW: number; DEFAULT_CIPHERS: string; DEFAULT_ECDH_CURVE: string; DEFAULT_MIN_VERSION: string; DEFAULT_MAX_VERSION: string;
  getCiphers: () => string[]; readonly rootCertificates: readonly string[];
  getCACertificates: (type?: unknown) => readonly string[]; setDefaultCACertificates: (certs: unknown) => void;
  convertALPNProtocols: typeof convertALPNProtocols; checkServerIdentity: typeof checkServerIdentity;
  createSecureContext: typeof createSecureContext; SecureContext: typeof SecureContext;
};
/** Without ports there is no image to read a CA bundle from: the lists are empty. */
const NO_CERTIFICATES: TlsCertificatePorts = { readFile: () => undefined, env: () => ({}) };
/** `autoSelectFamily` is net.getDefaultAutoSelectFamily: whether a lookup asks for every address, as net does. */
export function createNodeTls(children: Pick<ReturnType<typeof createNativeChildren>, "spawnService">, context: AsyncContext, retain: () => () => void, scheduler?: ProcessScheduler, ports: TlsCertificatePorts = NO_CERTIFICATES, autoSelectFamily: () => boolean = () => true): NodeTls {
  const certificates = createTlsCertificates(ports);
  /** The CA list a program installed with setDefaultCACertificates, as the `ca` of a connection that names none. */
  const installed = (): string | undefined => {
    const list = certificates.userCertificates();
    if (list === undefined) return undefined;
    const bundle = list.join("");
    return bundle === "" ? "\n" : bundle;
  };
  class TLSSocket extends Duplex {
    readonly encrypted = true;
    #applicationFailed = false;
    #deliver<T>(callback: () => T): Promise<T> {
      const run = () => { try { return callback(); } catch (error) { this.#applicationFailed = true; throw error; } };
      return scheduler === undefined ? Promise.resolve(undefined).then(run) : scheduler.execute(run);
    }
    readonly #ready = Promise.withResolvers<undefined>();
    readonly #retired = Promise.withResolvers<undefined>();
    readonly #remoteEnd = Promise.withResolvers<undefined>();
    #child: PipedChildHandle | undefined;
    #address: TlsAddressInfo | undefined;
    #secure: TlsSecureInfo | undefined;
    #release: (() => void) | undefined;
    #referenced = true;
    #verifyCertificate = true;
    #closing = false;
    #end = false;
    #finished = false;
    #closeFrame = false;
    #remoteError = false;
    #demand: PromiseWithResolvers<undefined> | undefined;
    #writeReply: { count: number; completion: PromiseWithResolvers<undefined> } | undefined;
    #finishReply: PromiseWithResolvers<undefined> | undefined;
    #writtenBytes = 0;
    #readBytes = 0;
    #link: TlsServerLink | undefined;
    #peer: TlsPeerCertificate | null = null;
    #unacknowledged = 0;
    timeout: number | undefined;
    static {
      const read: unknown = Reflect.get(TLSSocket.prototype, "getPeerCertificate");
      if (typeof read === "function") Object.defineProperty(read, "length", { value: 1, configurable: true });
      accepting.set(TLSSocket, (link, info) => {
        const socket = new TLSSocket(SERVER_SIDE, info.allowHalfOpen);
        socket.#link = link; socket.#address = info.secure; socket.#secure = info.secure; socket.#peer = info.peer;
        Object.defineProperty(socket, "server", { value: info.server, writable: true, enumerable: true, configurable: true });
        if (info.secure === undefined) socket.destroy();
        else { socket.#ready.resolve(undefined); socket.#release = retain(); }
        return { socket, data: bytes => { socket.#incoming(bytes); }, timeout: () => { if (!socket.destroyed) socket.emit("timeout"); } };
      });
    }
    constructor(...args: unknown[]) {
      if (args.length !== 0 && args[0] !== SERVER_SIDE) throw new VMError("FEATURE_NOT_AVAILABLE", "tls.TLSSocket wrapping an existing socket is unavailable", { api: "tls.TLSSocket" });
      super({ highWaterMark: ASSISTANCE_LIMITS.chunk, autoDestroy: true, allowHalfOpen: args[0] === SERVER_SIDE && args[1] === true,
        read: () => { this.#demand?.resolve(undefined); this.#acknowledge(); },
        write: (bytes, _encoding, done) => { void this.#write(bytes, done); },
        final: done => { void this.#finish(done); },
        destroy: (error, done) => { void this.#destroy(error, done); },
      });
      bindAsyncEvents(this, context); bindAsyncWritable(this, context);
      void this.#ready.promise.catch(() => {}); void this.#remoteEnd.promise.catch(() => {});
    }
    get connecting(): boolean { return this.#child !== undefined && this.#address === undefined && !this.destroyed; }
    /** True from a client's start until its handshake completes, as Node's TLSSocket keeps it. */
    get secureConnecting(): boolean { return this.#link === undefined && this.#secure === undefined; }
    get pending(): boolean { return this.#address === undefined; }
    get authorized(): boolean { return this.#secure?.authorized ?? false; }
    get authorizationError(): string | null { return this.#secure?.authorizationError ?? null; }
    get alpnProtocol(): string | false { return this.#secure?.alpnProtocol ?? false; }
    get servername(): string | false | null { return this.#secure?.servername ?? null; }
    get bytesRead(): number { return this.#readBytes; }
    get bytesWritten(): number { return this.#writtenBytes + this.writableLength; }
    get localAddress(): string | undefined { return this.#address?.localAddress; }
    get localPort(): number | undefined { return this.#address?.localPort; }
    get localFamily(): string | undefined { return this.#address?.localFamily; }
    get remoteAddress(): string | undefined { return this.#address?.remoteAddress; }
    get remotePort(): number | undefined { return this.#address?.remotePort; }
    get remoteFamily(): string | undefined { return this.#address?.remoteFamily; }
    getProtocol(): string | null { return this.#secure?.protocol ?? null; }
    getCipher(): TlsSecureInfo["cipher"] | undefined { return this.#secure === undefined ? undefined : { ...this.#secure.cipher }; }
    /** The certificate the guest's Node saw. Only a server-side socket carries one; a client socket's stays in Linux. */
    getPeerCertificate(): object {
      if (this.#link === undefined) unavailableNodeApi("tls.TLSSocket.getPeerCertificate");
      return this.#peer === null ? {} : { ...this.#peer };
    }
    address(): object { return this.#address === undefined ? {} : { address: this.localAddress, port: this.localPort, family: this.localFamily }; }
    ref(): this { this.#referenced = true; if ((this.#child !== undefined || this.#link !== undefined) && !this.destroyed) this.#release ??= retain(); return this; }
    unref(): this { this.#referenced = false; this.#release?.(); this.#release = undefined; return this; }
    connect(...args: unknown[]): this {
      if (this.#child !== undefined || this.#link !== undefined || this.destroyed) throw failure("ERR_SOCKET_CLOSED", "TLS socket is already connected or closed");
      const { options, timeout, callback, resolve } = connectArguments(args, installed, autoSelectFamily);
      requireTlsVerifier(ports.kind, "tls.connect");
      if (callback !== undefined) this.once("secureConnect", callback);
      this.#verifyCertificate = options["rejectUnauthorized"] !== false;
      const child = children.spawnService("/usr/bin/node", tlsGuestArguments(resolve === undefined ? options : { ...options, resolve: true })); this.#child = child;
      if (this.#referenced) this.#release = retain();
      // Node arms a truthy timeout before it connects; the helper reads this frame first, so the timer covers the handshake too.
      if (timeout !== undefined) this.setTimeout(timeout);
      child.on("error", error => this.destroy(streamError(error)));
      child.stdin.on("error", error => this.destroy(streamError(error)));
      child.on("close", (code, signal) => {
        this.#retired.resolve(undefined);
        if (!this.#closing && (code !== 0 || signal !== null || !this.#closeFrame)) this.destroy(failure("ERR_TLS_BRIDGE_EXIT", "Native TLS service exited before completion"));
      });
      void this.#control(child); void this.#data(child);
      if (resolve !== undefined) this.#resolve(resolve);
      return this;
    }
    /** Runs the program's lookup here, as net's lookupAndConnect would, and hands the guest's TLS the addresses it
     * answered; the hostname stays the guest's `host`, so the certificate is checked against it, as in Node. */
    #resolve(request: LookupRequest): void {
      const controller = new AbortController(); this.once("close", () => { controller.abort(); });
      const emit = (name: string, ...values: unknown[]) => { this.emit(name, ...values); };
      const answer = (addresses: readonly { address: string; family: 4 | 6 }[]) => { this.#command({ kind: "addresses", addresses: addresses.slice(0, TLS_LOOKUP_ADDRESSES) }); };
      void lookupHost(request, { signal: controller.signal, emit }, answer).catch((error: unknown) => { if (!this.destroyed) this.destroy(streamError(error)); });
    }
    setNoDelay(enabled: unknown = true): this { this.#command({ kind: "no-delay", enabled: Boolean(enabled) }); return this; }
    setKeepAlive(enabled: unknown = false, delay = 0): this {
      if (typeof delay !== "number") throw new TypeError("TLS keepalive delay must be a number");
      this.#command({ kind: "keep-alive", enabled: Boolean(enabled), delay: Number.isFinite(delay) ? delay : 0 }); return this;
    }
    setTimeout(value: unknown, callback?: unknown): this {
      const duration = timeoutDuration(value);
      if (callback !== undefined && !isEventListener(callback)) throw new TypeError("TLS timeout requires a callback");
      if (callback !== undefined) { if (duration === 0) this.removeListener("timeout", callback); else this.once("timeout", callback); }
      this.timeout = duration; this.#command({ kind: "timeout", duration }); return this;
    }
    #command(command: TlsControl): void {
      if (this.destroyed) return;
      if (this.#link !== undefined) { if (command.kind === "no-delay" || command.kind === "keep-alive" || command.kind === "timeout") this.#link.command(command); return; }
      if (this.#child === undefined) throw failure("ERR_SOCKET_CLOSED", "TLS socket is not connected");
      this.#child.stdin.write(tlsControl(command), error => { if (error) this.destroy(error); });
    }
    async #send(bytes: Uint8Array): Promise<void> {
      const child = this.#child;
      if (child === undefined || this.destroyed) throw failure("ERR_SOCKET_CLOSED", "TLS socket is closed");
      await new Promise<void>((resolve, reject) => child.stdin.write(bytes, error => error ? reject(error) : resolve()));
    }
    async #write(value: unknown, done: Completion): Promise<void> {
      try {
        if (!(value instanceof Uint8Array)) throw new TypeError("TLS requires binary or string writes");
        if (this.#link !== undefined) { await this.#link.write(value); this.#writtenBytes += value.length; await this.#deliver(() => done()); return; }
        if (this.#child === undefined) throw failure("ERR_SOCKET_CLOSED", "TLS socket is not connected");
        await this.#ready.promise;
        for (let offset = 0; offset < value.length; offset += 65536) {
          const part = value.subarray(offset, offset + 65536); const completion = Promise.withResolvers<undefined>();
          this.#writeReply = { count: part.length, completion }; void completion.promise.catch(() => {});
          await this.#send(tlsData(part)); await completion.promise; this.#writtenBytes += part.length;
        }
        await this.#deliver(() => done());
      } catch (error) { if (this.#applicationFailed) throw error; await this.#deliver(() => done(streamError(error))); }
    }
    async #finish(done: Completion): Promise<void> {
      try {
        if (this.#link !== undefined) { await this.#link.finish(); this.#finished = true; await this.#deliver(() => done()); return; }
        if (this.#child === undefined) throw failure("ERR_SOCKET_CLOSED", "TLS socket is not connected");
        await this.#ready.promise;
        if (this.#finished) { await this.#deliver(() => done()); return; }
        const completion = Promise.withResolvers<undefined>(); this.#finishReply = completion; void completion.promise.catch(() => {});
        if (!this.#end) { await this.#send(tlsControl({ kind: "end" })); this.#child.stdin.end(); }
        await completion.promise;
        await this.#deliver(() => done());
      } catch (error) { if (this.#applicationFailed) throw error; await this.#deliver(() => done(streamError(error))); }
    }
    async #control(child: PipedChildHandle): Promise<void> {
      try {
        for (;;) {
          const frame = await readTlsFrame(child.stderr); if (frame === null) break;
          if (this.#closeFrame) throw protocol();
          await this.#event(frame);
        }
        if (!this.#closeFrame && !this.#closing) throw protocol();
      } catch (error) { if (this.#applicationFailed) throw error; if (!this.#closing) await this.#deliver(() => { this.destroy(streamError(error)); }); }
    }
    async #event(frame: TlsFrame): Promise<void> {
      if (this.#closing) return;
      switch (frame.kind) {
        case "connect":
          if (this.#address !== undefined) throw protocol();
          this.#address = frame; await this.#deliver(() => { this.emit("connect"); this.emit("ready"); }); return;
        case "secure":
          if (this.#address === undefined || this.#secure !== undefined || (this.#verifyCertificate && !frame.authorized)) throw protocol();
          for (const key of ["localAddress", "localPort", "remoteAddress", "remotePort"] as const) if (frame[key] !== this.#address[key]) throw protocol();
          this.#secure = frame; this.#ready.resolve(undefined); await this.#deliver(() => { this.emit("secureConnect"); }); return;
        case "written": {
          const pending = this.#writeReply; if (pending === undefined || pending.count !== frame.count) throw protocol();
          this.#writeReply = undefined; pending.completion.resolve(undefined); return;
        }
        case "finished":
          if (this.#finished) throw protocol();
          this.#finished = true; this.#finishReply?.resolve(undefined); this.#finishReply = undefined; return;
        case "end":
          if (this.#end || this.#secure === undefined) throw protocol();
          this.#end = true; this.#remoteEnd.resolve(undefined); this.#child?.stdin.end(); return;
        case "timeout": await this.#deliver(() => { this.emit("timeout"); }); return;
        case "error": this.#remoteError = true; await this.#deliver(() => { this.destroy(failure(frame.code, frame.message)); }); return;
        case "close": if (frame.hadError !== this.#remoteError) throw protocol(); this.#closeFrame = true; return;
        case "data": throw protocol();
      }
    }
    async #data(child: PipedChildHandle): Promise<void> {
      try {
        await this.#ready.promise;
        for (;;) {
          const frame = await readTlsFrame(child.stdout); if (frame === null) break;
          if (frame.kind !== "data") throw protocol();
          if (this.destroyed) continue;
          this.#readBytes += frame.bytes.length;
          const demand = Promise.withResolvers<undefined>(); this.#demand = demand;
          const accepted = await this.#deliver(() => this.push(frame.bytes));
          if (!accepted) await demand.promise;
          this.#demand = undefined;
        }
        await this.#remoteEnd.promise;
        if (!this.destroyed) await this.#deliver(() => { this.push(null); });
      } catch (error) { if (this.#applicationFailed) throw error; if (!this.#closing) await this.#deliver(() => { this.destroy(streamError(error)); }); }
    }
    /** Server side: plaintext of this connection, in the process's dispatch. Bytes the stream does not take are acknowledged when it asks for more. */
    #incoming(bytes: Buffer | null): void {
      if (this.destroyed || this.#end) return;
      // As net.Socket does at EOF: an empty stream ends even when the program is not reading.
      if (bytes === null) { this.#end = true; this.push(null); this.read(0); return; }
      this.#readBytes += bytes.length;
      if (this.push(bytes)) this.#link?.acknowledge(bytes.length); else this.#unacknowledged += bytes.length;
    }
    #acknowledge(): void {
      const count = this.#unacknowledged;
      if (count === 0 || this.destroyed) return;
      this.#unacknowledged = 0; this.#link?.acknowledge(count);
    }
    async #destroy(error: Error | null, done: Completion): Promise<void> {
      this.#closing = true;
      const reason = error ?? failure("ERR_SOCKET_CLOSED", "TLS socket closed");
      this.#ready.reject(reason); this.#remoteEnd.reject(reason); this.#writeReply?.completion.reject(reason); this.#finishReply?.reject(reason); this.#demand?.resolve(undefined);
      if (this.#child !== undefined) {
        if (error !== null || !this.#end || !this.#finished) this.#child.kill("SIGKILL");
        await this.#retired.promise;
      }
      this.#link?.destroy();
      this.#release?.(); this.#release = undefined;
      await this.#deliver(() => done(error));
    }
  }
  // Node's `exports.getCiphers` is an anonymous function that hands out a fresh list.
  const [getCiphers] = [(): string[] => [...TLS_CIPHERS]];
  const module = { ...TLS_DEFAULTS, getCiphers, get rootCertificates(): readonly string[] { return certificates.rootCertificates(); }, getCACertificates: certificates.getCACertificates, setDefaultCACertificates: certificates.setDefaultCACertificates,
    convertALPNProtocols, checkServerIdentity, ...tlsContextFactories(ports.kind), TLSSocket, connect: (...args: unknown[]) => new TLSSocket().connect(...args) };
  // The bundle is read from the image on first use, and the property has only a getter, as in Node.
  Object.defineProperty(module, "rootCertificates", { configurable: false, enumerable: true, get: certificates.rootCertificates });
  return module;
}
/**
 * The arguments as Node's tls.connect normalizes them: net's normalizeArgs takes an options object, a pipe path (a string
 * that is not a port number) or a port with an optional host; a second argument that is an object, else the third,
 * is then assigned over them, so its port and host win over positional ones.
 */
function connectArguments(args: unknown[], installed: () => string | undefined, autoSelectFamily: () => boolean): { options: Record<string, unknown>; timeout: number | undefined; callback?: (...args: unknown[]) => void; resolve?: LookupRequest } {
  const values = [...args]; const last = values.at(-1); const callback = isEventListener(last) ? last : undefined;
  if (callback !== undefined) values.pop();
  const [first, second, third] = values;
  const options = typeof first === "object" && first !== null ? copyOptions(first)
    : typeof first === "string" && !(Number(first) >= 0) ? copyOptions({ path: first })
      : copyOptions(typeof second === "string" ? { port: first, host: second } : { port: first });
  Object.assign(options, typeof second === "object" && second !== null ? second : third);
  useSecureContext(options);
  if (!truthy(options["ca"])) { const ca = installed(); if (ca !== undefined) options["ca"] = ca; }
  refuseSetOptions(options, UNSUPPORTED_TLS_CONNECT_OPTIONS, "tls.connect", "tls.connect");
  const host = truthy(options["host"]) ? options["host"] : "localhost";
  if (typeof host !== "string" || host.includes("\0") || Buffer.byteLength(host) > 4096) throw new TypeError("Invalid TLS host");
  const port = typeof options["port"] === "string" && /^\d+$/u.test(options["port"]) ? Number(options["port"]) : options["port"];
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) throw failure("ERR_SOCKET_BAD_PORT", "Invalid TLS port");
  const timeout = truthy(options["timeout"]) ? timeoutDuration(options["timeout"]) : undefined;
  // net's lookupAndConnect: a lookup that is set must be a function, and a hostname that is not an IP address is
  // resolved through it. Without one, the guest's Node resolves the name with the hints given.
  const lookup = options["lookup"];
  if (lookup !== undefined && lookup !== null) validateFunction(lookup, "options.lookup");
  const hints = connectHints(options["hints"]);
  const auto = typeof options["autoSelectFamily"] === "boolean" ? options["autoSelectFamily"] : autoSelectFamily();
  const resolve: LookupRequest | undefined = typeof lookup === "function" && ipFamily(host) === 0
    ? { host, family: 0, hints, auto, lookup: (name, settings, done) => { const value: unknown = Reflect.apply(lookup, undefined, [name, settings, done]); return value; } } : undefined;
  const guestHints = resolve === undefined && options["hints"] !== undefined && options["hints"] !== null ? { hints } : {};
  return { options: { host, port, ...tlsOptions(options), ...guestHints }, timeout, ...(callback === undefined ? {} : { callback }), ...(resolve === undefined ? {} : { resolve }) };
}
/** The keys Node takes from a secure context and not from the connection's own options when one is given. */
const CONTEXT_OPTION_NAMES = ["allowPartialTrustChain", "ca", "cert", "ciphers", "clientCertEngine", "crl", "dhparam", "ecdhCurve", "key", "passphrase", "pfx", "privateKeyIdentifier", "privateKeyEngine",
  "sessionIdContext", "sessionTimeout", "sigalgs", "ticketKeys", "honorCipherOrder", "minVersion", "maxVersion", "secureProtocol", "secureOptions"] as const;
/**
 * A context from `tls.createSecureContext` whose options the guest's TLS takes (ca, minVersion, maxVersion) stands
 * in for those options, as in Node, where the connection's own are then not read. A context holding anything else,
 * or a foreign object, stays in `options` and is refused with the other unsupported keys.
 */
function useSecureContext(options: Record<string, unknown>): void {
  const held = secureContextOptions(options["secureContext"]);
  if (held === undefined || Object.keys(UNSUPPORTED_TLS_OPTIONS).some(name => UNSUPPORTED_TLS_OPTIONS[name]?.(held[name]) === true)) return;
  for (const name of CONTEXT_OPTION_NAMES) Reflect.deleteProperty(options, name);
  Reflect.deleteProperty(options, "secureContext");
  for (const name of ["ca", "minVersion", "maxVersion"] as const) if (held[name] !== undefined) options[name] = held[name];
}
function timeoutDuration(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw failure("ERR_OUT_OF_RANGE", "TLS timeout must be a nonnegative finite number");
  return value;
}
function failure(code: string, message: string): Error { return Object.assign(new Error(message), { code }); }
function protocol(): VMError { return new VMError("PROTOCOL_ERROR", "Invalid native TLS lifecycle"); }

/** The addresses one lookup hands the guest: a bounded control frame holds this many IPv6 addresses. */
const TLS_LOOKUP_ADDRESSES = 64;
export const TLS_OPTION_NAMES = ["ca", "servername", "rejectUnauthorized", "ALPNProtocols", "minVersion", "maxVersion"] as const;
/**
 * Keys tls.connect reads that the guest TLS helper does not take, each with Node's own test. https.request,
 * https.Agent and tls.connect refuse them when set; plain http never reads them. configSecureContext reads
 * allowPartialTrustChain, cert and key when truthy, ecdhCurve unless undefined, and the rest unless null or
 * undefined; createSecureContext reads honorCipherOrder, secureOptions and secureProtocol when truthy; connect
 * and TLSSocket read secureContext, session, enableTrace, pskCallback, requestOCSP and an existing socket when
 * truthy, and checkServerIdentity and minDHSize in place of their defaults. Not here: passphrase and
 * privateKeyEngine only qualify a key, pfx or privateKeyIdentifier; a client's requestCert is fixed; and
 * connect never passes pskIdentityHint on.
 */
export const UNSUPPORTED_TLS_OPTIONS: SetTests = {
  allowPartialTrustChain: Boolean, cert: Boolean, key: Boolean, ecdhCurve: value => value !== undefined,
  ciphers: present, sigalgs: present, privateKeyIdentifier: present, dhparam: present, crl: present, sessionIdContext: present,
  pfx: present, clientCertEngine: present, ticketKeys: present, sessionTimeout: present,
  honorCipherOrder: Boolean, secureOptions: Boolean, secureProtocol: Boolean,
  secureContext: Boolean, session: Boolean, enableTrace: Boolean, pskCallback: Boolean, requestOCSP: Boolean, socket: Boolean,
  checkServerIdentity: present, minDHSize: present,
};
/** Keys tls.connect reads that the guest TLS helper does not take: the shared connection keys, a Unix socket path,
 * the socket's abort signal, and the TLS keys. A truthy timeout it honors, as Node does. */
const UNSUPPORTED_TLS_CONNECT_OPTIONS: SetTests = { ...UNSUPPORTED_CONNECT_OPTIONS, path: Boolean, signal: Boolean, ...UNSUPPORTED_TLS_OPTIONS };
type Version = "TLSv1" | "TLSv1.1" | "TLSv1.2" | "TLSv1.3";
export type TlsOptions = {
  readonly ca?: string; readonly servername?: string; readonly rejectUnauthorized?: boolean;
  readonly ALPNProtocols?: readonly string[]; readonly minVersion?: Version; readonly maxVersion?: Version;
};
/** Capture every supported handshake input before agent admission. The same
 * immutable values feed connection identity and the guest TLS invocation.
 * Null means unset, as it does for each of these keys in Node; so does any falsy
 * ca, which Node tests with `if (ca)`. */
export function tlsOptions(input: Readonly<Record<string, unknown>>): TlsOptions {
  const result: { ca?: string; servername?: string; rejectUnauthorized?: boolean; ALPNProtocols?: string[]; minVersion?: Version; maxVersion?: Version } = {};
  for (const name of TLS_OPTION_NAMES) {
    const value = input[name]; if (name === "ca" ? !truthy(value) : !present(value)) continue;
    if (name === "ca" || name === "servername") {
      const text = name === "ca" ? caBundle(value) : value;
      if (typeof text !== "string" || text.includes("\0") || (name === "servername" && Buffer.byteLength(text) > 4096)) throw new TypeError(`Invalid TLS ${name}`);
      if (name === "ca" && Buffer.byteLength(text) > TLS_CLIENT_CA_BYTES) unavailableNodeApi("tls.connect", { reason: "ca-argument-too-large", maximumBytes: TLS_CLIENT_CA_BYTES });
      result[name] = text;
    } else if (name === "rejectUnauthorized") {
      if (typeof value !== "boolean") throw new TypeError("Invalid TLS rejectUnauthorized");
      result.rejectUnauthorized = value;
    } else if (name === "ALPNProtocols") {
      if (!Array.isArray(value) || value.length > 32) throw new TypeError("Invalid TLS ALPNProtocols");
      result.ALPNProtocols = value.map((entry: unknown) => {
        if (typeof entry !== "string" || Buffer.byteLength(entry) === 0 || Buffer.byteLength(entry) > 255) throw new TypeError("Invalid TLS ALPN protocol");
        return entry;
      });
    } else {
      if (value !== "TLSv1" && value !== "TLSv1.1" && value !== "TLSv1.2" && value !== "TLSv1.3") throw new TypeError(`Invalid TLS ${name}`);
      result[name] = value;
    }
  }
  return result;
}

/**
 * A ca as one PEM bundle for the guest's Node, which trusts every certificate in it: Node adds each entry of an
 * array (addCACerts) and every PEM certificate of each entry (SecureContext::SetCACert). A truthy ca that holds no
 * text (an empty list, a list of empty entries, an empty Buffer) makes Node trust no CA at all; it becomes a
 * bundle without a certificate, never the empty string, which the guest's Node would read as the default roots.
 */
function caBundle(value: unknown): string {
  const entries: readonly unknown[] = Array.isArray(value) ? value : [value];
  const texts = entries.map(entry => {
    const text = entry instanceof Uint8Array ? new TextDecoder("utf-8", { fatal: true }).decode(entry) : entry;
    if (typeof text !== "string") throw new TypeError("Invalid TLS ca");
    return text;
  });
  const joined = texts.join("\n");
  return joined === "" ? "\n" : joined;
}
