/**
 * Where a request to the preview comes from, for SameSite evaluation in the runtime's cookie jar: a top-level page, a
 * frame and its embedder, or neither. The jar treats a frame under the page that hosts the VM as same-site, so the
 * embedder is named only when the request is positively one of the session's own:
 *
 * - a subresource request names its own client (`FetchEvent.clientId`), a page of this origin that the browser showed
 *   only after `frame-ancestors` admitted its embedder: the hosting page, or the preview itself when there is none;
 * - a navigation has no client yet. It is the session's own when its referrer is a page of this origin, which only
 *   the preview's own pages send (their referrer policy is `same-origin`) and no other page can forge. A foreign page
 *   posting a form into a frame at the preview's address stays cross-site: `frame-ancestors` refuses to show the
 *   answer, but only after the guest handled the request.
 */
export interface RequestClient {
  readonly frame: "top" | "nested" | "none";
  readonly ancestor: string | null;
  readonly navigate: boolean;
}

export interface RequestFacts {
  readonly navigate: boolean;
  /** `Request.destination`: `iframe` or `frame` for a navigation inside a frame, `document` for a top-level one. */
  readonly destination: string;
  readonly referrer: string;
  /** The window client of this origin that made a subresource request, if the browser named one. */
  readonly client: { readonly frameType: string; readonly ancestorOrigins?: unknown } | undefined;
}

function ownPage(referrer: string, origin: string): boolean {
  if (!URL.canParse(referrer)) return false;
  const page = new URL(referrer);
  return (page.protocol === "https:" || page.protocol === "http:") && page.origin === origin;
}

/** Firefox can omit Origin on a native POST even when the browser supplied
 * the submitting page's same-origin referrer. Restore only that origin for
 * isolated sessions. Never substitute the target URL or forward a page path. */
export function previewRequestHeaders(
  request: Pick<Request, "headers" | "method" | "mode" | "destination" | "referrer">,
  sessionOrigin: string | null,
): [string, string][] {
  const headers = [...request.headers].filter(([name]) => name.toLowerCase() !== "host");
  const site = request.headers.get("sec-fetch-site");
  if (sessionOrigin !== null && request.method === "POST" && request.mode === "navigate" &&
      (request.destination === "document" || request.destination === "iframe" || request.destination === "frame") &&
      !request.headers.has("origin") && (site === null || site === "same-origin") && ownPage(request.referrer, sessionOrigin)) {
    headers.push(["origin", sessionOrigin]);
  }
  return headers;
}

export function requestClient(facts: RequestFacts, origin: string, parent: string | null): RequestClient {
  const navigate = facts.navigate;
  if (navigate) {
    const frame = facts.destination === "iframe" || facts.destination === "frame" ? "nested" : facts.destination === "document" ? "top" : "none";
    const own = ownPage(facts.referrer, origin);
    return { frame, ancestor: frame === "nested" && own ? parent ?? origin : null, navigate };
  }
  const client = facts.client;
  if (client === undefined) return { frame: "none", ancestor: null, navigate };
  const frame = client.frameType === "nested" ? "nested" : client.frameType === "top-level" || client.frameType === "auxiliary" ? "top" : "none";
  if (frame !== "nested") return { frame, ancestor: null, navigate };
  const named = client.ancestorOrigins;
  const ancestor = Array.isArray(named) && typeof named[0] === "string" ? named[0] : parent ?? origin;
  return { frame, ancestor, navigate };
}
