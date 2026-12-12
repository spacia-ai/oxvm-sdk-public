import { VMError } from "./errors.js";

/**
 * How the frame is isolated. `separate-origin` (ADR 0012, native execution) loads a document of another origin with
 * `allow-same-origin`, so it keeps that origin. `opaque` (ADR 0028, the module frame) loads a document of the opener's own
 * origin into `sandbox="allow-scripts"` only: the sandbox gives it an opaque origin, so it reaches none of the opener's
 * storage, and the bootstrap is posted to any origin, the only target an opaque document has.
 */
export type ExecutionFrameIsolation = "separate-origin" | "opaque";
/** How long a frame may take to load and answer its bootstrap. */
export const EXECUTION_BOOTSTRAP_MS = 10_000;

/** Shared ADR 0012 bootstrap: one isolated document and one origin-bound, one-use port. */
export async function openExecutionFrame<Result>(url: URL, bootstrap: (port: MessagePort, nonce: string) => object | Promise<object>, decode: (input: unknown, nonce: string) => Result, signal?: AbortSignal, isolation: ExecutionFrameIsolation = "separate-origin"): Promise<{ readonly frame: HTMLIFrameElement; readonly port: MessagePort; readonly receipt: Result; dispose(): void }> {
  if (isolation === "separate-origin" && url.origin === location.origin) throw new VMError("INVALID_ARGUMENT", "JavaScript execution requires a separate origin");
  if (isolation === "opaque" && url.origin !== location.origin) throw new VMError("INVALID_ARGUMENT", "An opaque execution frame is served from its opener's own origin");
  const frame = document.createElement("iframe"), channel = new MessageChannel(), nonce = crypto.randomUUID(), ready = Promise.withResolvers<Result>();
  const loaded = Promise.withResolvers<Window>();
  let sent = false, disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const dispose = () => { if (disposed) return; disposed = true; channel.port1.close(); channel.port2.close(); frame.remove(); };
  // Keep a minimal viewport-intersecting box (never hidden / display:none) so mobile Chromium keeps
  // native-process and opaque module-frame renderers in cpuset:/foreground with full V8 optimization.
  // Inside an already near-transparent host frame, keep opacity:1 so combined alpha stays >= 1/255.
  const nested = typeof window !== "undefined" && window.self !== window.top;
  frame.setAttribute("aria-hidden", "true");
  frame.tabIndex = -1;
  frame.style.cssText = `position:fixed;left:0;top:0;width:2px;height:2px;border:0;opacity:${nested ? "1" : "0.01"};pointer-events:none;`;
  frame.allow = "cross-origin-isolated";
  if (isolation === "opaque") frame.sandbox.add("allow-scripts"); else frame.sandbox.add("allow-scripts", "allow-same-origin");
  frame.src = url.href;
  frame.onload = () => {
    if (frame.contentWindow !== null) loaded.resolve(frame.contentWindow);
  };
  frame.onerror = () => loaded.reject(new VMError("CORE_LOAD_FAILED", "Execution document failed to load"));
  // The navigation can fail while the bootstrap assets are still loading.
  void loaded.promise.catch(() => undefined);
  channel.port1.onmessageerror = () => ready.reject(new VMError("PROTOCOL_ERROR", "Execution bootstrap message failed"));
  channel.port1.onmessage = (event: MessageEvent<unknown>) => { try { if (!sent) throw new VMError("PROTOCOL_ERROR", "Execution bootstrap preceded admission"); ready.resolve(decode(event.data, nonce)); } catch (error) { ready.reject(error); } };
  channel.port1.start();
  const abort = () => ready.reject(new VMError("ABORTED", "Execution startup was aborted"));
  signal?.addEventListener("abort", abort, { once: true });
  const stopped = () => disposed || signal?.aborted === true;
  const send = async (): Promise<void> => {
    const message = await bootstrap(channel.port2, nonce);
    if (stopped()) return;
    // The bootstrap gets its own deadline once its assets are available.
    timer = setTimeout(() => ready.reject(bootstrapTimeout(url.origin, sent)), EXECUTION_BOOTSTRAP_MS);
    const target = await loaded.promise;
    if (stopped()) return;
    sent = true;
    target.postMessage(message, isolation === "opaque" ? "*" : url.origin, [channel.port2]);
  };
  try {
    if (signal?.aborted === true) abort(); else {
      document.body.append(frame);
      void send().catch(ready.reject);
    }
    const receipt = await ready.promise; channel.port1.onmessage = null; channel.port1.onmessageerror = null;
    return { frame, port: channel.port1, receipt, dispose };
  } catch (error) { dispose(); throw error; }
  finally { clearTimeout(timer); signal?.removeEventListener("abort", abort); frame.onload = null; frame.onerror = null; }
}

/**
 * The bootstrap deadline as a typed failure that names the execution origin. A browser fires `load`, not `error`,
 * for a document its own `frame-ancestors` policy refuses, and drops the bootstrap message, so a refused document
 * and a slow one both end here; the ancestors (where the browser exposes them) tell the two apart for the reader.
 */
function bootstrapTimeout(origin: string, loaded: boolean): VMError {
  const ancestors = "ancestorOrigins" in location ? { ancestors: Array.from(location.ancestorOrigins) } : {};
  return loaded
    ? new VMError("CORE_LOAD_FAILED", `Execution document at ${origin} loaded but did not answer its bootstrap within ten seconds. A document refused by its Content-Security-Policy frame-ancestors looks the same: every ancestor of this page must be permitted to frame ${origin}`, { reason: "execution-document-silent", origin, ...ancestors })
    : new VMError("CORE_LOAD_FAILED", `Execution document at ${origin} did not load within ten seconds`, { reason: "execution-document-not-loaded", origin, ...ancestors });
}
