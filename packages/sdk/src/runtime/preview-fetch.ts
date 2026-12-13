import type { PreviewFetchResponse } from "../contracts.js";
import { exactKeys, integer, record, string } from "./decode.js";
import { VMError } from "./errors.js";

const CHUNK_BYTES = 64 * 1024;
const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const MAX_HEADERS = 128;
const METHOD_PATTERN = /^[A-Z]{1,16}$/u;
const HEADER_NAME_PATTERN = /^[!#$%&'*+.^_`|~0-9a-z-]+$/u;

export interface DecodedPreviewFetchRequest {
  readonly path: string;
  readonly method: string;
  readonly headers: ReadonlyArray<readonly [string, string]>;
  readonly body?: Uint8Array<ArrayBuffer>;
  readonly signal?: AbortSignal;
}

export function decodePreviewFetchRequest(
  pathInput: unknown,
  optionsInput: unknown,
  code: "INVALID_ARGUMENT" | "PROTOCOL_ERROR",
): DecodedPreviewFetchRequest {
  const path = requireString(pathInput, "preview fetch path", code);
  if (!path.startsWith("/") || path.length > 8192 || /[\r\n\0]/u.test(path)) {
    throw new VMError(code, "preview fetch path must start with / and contain no control characters");
  }
  if (optionsInput === undefined) return { path, method: "GET", headers: [] };
  const options = requireRecord(optionsInput, "preview fetch options", code);
  exactKeysFor(options, ["method", "headers", "body", "signal"], code);
  const methodRaw = options["method"];
  const method = methodRaw === undefined ? "GET" : requireString(methodRaw, "preview fetch method", code).toUpperCase();
  if (!METHOD_PATTERN.test(method)) throw new VMError(code, "preview fetch method is invalid");
  const headers = decodeHeaders(options["headers"], code);
  const bodyRaw = options["body"];
  let body: Uint8Array<ArrayBuffer> | undefined;
  if (bodyRaw !== undefined) {
    if (!(bodyRaw instanceof Uint8Array)) throw new VMError(code, "preview fetch body must be a Uint8Array");
    if (bodyRaw.byteLength > MAX_REQUEST_BYTES) throw new VMError("QUOTA_EXCEEDED", "preview fetch body exceeds its bound");
    body = new Uint8Array(bodyRaw);
  }
  const signal = options["signal"];
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw new VMError(code, "preview fetch signal must be an AbortSignal");
  return {
    path,
    method,
    headers,
    ...(body === undefined ? {} : { body }),
    ...(signal === undefined ? {} : { signal }),
  };
}

export function decodePreviewFetchResponse(value: unknown): PreviewFetchResponse {
  const input = record(value, "preview fetch response");
  exactKeys(input, ["status", "statusText", "headers", "body"]);
  const status = integer(input["status"], "preview fetch status", 100, 599);
  const statusText = string(input["statusText"], "preview fetch statusText");
  const rawHeaders = input["headers"];
  if (!Array.isArray(rawHeaders) || rawHeaders.length > 256) throw new VMError("PROTOCOL_ERROR", "preview fetch headers are invalid");
  const headers = rawHeaders.map((entry: unknown) => {
    if (!Array.isArray(entry) || entry.length !== 2) throw new VMError("PROTOCOL_ERROR", "preview fetch header entry is invalid");
    return [string(entry[0], "preview fetch header name"), string(entry[1], "preview fetch header value")] as const;
  });
  const body = input["body"];
  if (!(body instanceof Uint8Array) || body.byteLength > MAX_RESPONSE_BYTES) {
    throw new VMError("PROTOCOL_ERROR", "preview fetch response body is invalid");
  }
  return { status, statusText, headers, body: new Uint8Array(body) };
}

/**
 * Executes one bounded HTTP/1.1 exchange over a `servePreviewSession` transport port connected directly
 * to the network worker's loopback guest transport (no Service Worker, no guest process spawn).
 */
export async function fetchPreviewSession(
  sessionPort: MessagePort,
  request: DecodedPreviewFetchRequest,
): Promise<PreviewFetchResponse> {
  const isAborted = (): boolean => request.signal?.aborted === true;
  if (isAborted()) throw new VMError("ABORTED", "preview fetch cancelled");
  const channel = new MessageChannel();
  const port = channel.port1;
  const hasBody = request.body !== undefined && request.body.byteLength > 0;
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let head: { readonly status: number; readonly statusText: string; readonly headers: ReadonlyArray<readonly [string, string]> } | undefined;
  let expectedDataSequence = 1;
  let ackWaiter: (() => void) | undefined;
  const settled = Promise.withResolvers<PreviewFetchResponse>();

  const finish = (outcome: { readonly ok: true; readonly value: PreviewFetchResponse } | { readonly ok: false; readonly error: Error }): void => {
    request.signal?.removeEventListener("abort", onAbort);
    port.onmessage = null;
    port.onmessageerror = null;
    port.close();
    if (outcome.ok) settled.resolve(outcome.value);
    else settled.reject(outcome.error);
  };
  const onAbort = (): void => {
    try { port.postMessage({ kind: "cancel" }); } catch { /* port may already be closed */ }
    finish({ ok: false, error: new VMError("ABORTED", "preview fetch cancelled") });
  };
  request.signal?.addEventListener("abort", onAbort, { once: true });

  port.onmessageerror = () => {
    finish({ ok: false, error: new VMError("PROTOCOL_ERROR", "preview fetch message could not be decoded") });
  };
  port.onmessage = (event: MessageEvent<unknown>) => {
    try {
      const message = record(event.data, "preview fetch event");
      const kind = string(message["kind"], "preview fetch event kind");
      if (kind === "body-ack") {
        const wake = ackWaiter;
        ackWaiter = undefined;
        wake?.();
        return;
      }
      if (kind === "response") {
        const status = integer(message["status"], "preview response status", 100, 599);
        const statusText = string(message["statusText"], "preview response statusText");
        const rawHeaders = message["headers"];
        if (!Array.isArray(rawHeaders)) throw new VMError("PROTOCOL_ERROR", "preview response headers are invalid");
        const headers = rawHeaders.map((entry: unknown) => {
          if (!Array.isArray(entry) || entry.length !== 2) throw new VMError("PROTOCOL_ERROR", "preview response header is invalid");
          return [string(entry[0], "header name"), string(entry[1], "header value")] as const;
        });
        head = { status, statusText, headers };
        return;
      }
      if (kind === "data") {
        if (head === undefined) throw new VMError("PROTOCOL_ERROR", "preview response data arrived before headers");
        const sequence = integer(message["sequence"], "preview response sequence", 1);
        if (sequence !== expectedDataSequence) throw new VMError("PROTOCOL_ERROR", "preview response sequence mismatch");
        expectedDataSequence += 1;
        const bytes = message["bytes"];
        if (!(bytes instanceof Uint8Array)) throw new VMError("PROTOCOL_ERROR", "preview response chunk is invalid");
        totalBytes += bytes.byteLength;
        if (totalBytes > MAX_RESPONSE_BYTES) throw new VMError("QUOTA_EXCEEDED", "preview response exceeds its bound");
        chunks.push(bytes);
        port.postMessage({ kind: "response-ack", sequence });
        return;
      }
      if (kind === "end") {
        if (head === undefined) throw new VMError("PROTOCOL_ERROR", "preview response ended before headers");
        const body = new Uint8Array(totalBytes);
        let offset = 0;
        for (const chunk of chunks) {
          body.set(chunk, offset);
          offset += chunk.byteLength;
        }
        finish({ ok: true, value: { ...head, body } });
        return;
      }
      if (kind === "error") {
        const reason = typeof message["reason"] === "string" ? message["reason"] : "channel";
        const phase = typeof message["code"] === "string" ? message["code"] : "unknown";
        finish({
          ok: false,
          error: reason === "abort"
            ? new VMError("ABORTED", "preview fetch cancelled")
            : new VMError("RELAY_ERROR", `preview fetch failed during ${phase}: ${reason}`, { phase, reason }),
        });
        return;
      }
      throw new VMError("PROTOCOL_ERROR", `unexpected preview fetch event: ${kind}`);
    } catch (error: unknown) {
      finish({ ok: false, error: error instanceof Error ? error : new VMError("PROTOCOL_ERROR", "preview fetch failed") });
    }
  };
  port.start();

  sessionPort.postMessage(
    {
      kind: "request",
      port: channel.port2,
      method: request.method,
      path: request.path,
      headers: request.headers,
      hasBody,
      client: { frame: "none", ancestor: null, navigate: false },
    },
    [channel.port2],
  );

  let sendSequence = 1;
  if (request.body !== undefined && request.body.byteLength > 0) {
    for (let offset = 0; offset < request.body.byteLength; offset += CHUNK_BYTES) {
      if (isAborted()) break;
      const chunk = request.body.slice(offset, offset + CHUNK_BYTES);
      const acknowledged = new Promise<void>(resolve => { ackWaiter = resolve; });
      port.postMessage({ kind: "body", sequence: sendSequence++, bytes: chunk }, [chunk.buffer]);
      await Promise.race([acknowledged, settled.promise.then(() => undefined, () => undefined)]);
    }
  }
  if (!isAborted()) {
    try { port.postMessage({ kind: "end", sequence: sendSequence }); } catch { /* response may already have completed */ }
  }
  return settled.promise;
}

function decodeHeaders(input: unknown, code: "INVALID_ARGUMENT" | "PROTOCOL_ERROR"): ReadonlyArray<readonly [string, string]> {
  if (input === undefined) return [];
  const raw = requireRecord(input, "preview fetch headers", code);
  const entries = Object.entries(raw);
  if (entries.length > MAX_HEADERS) throw new VMError(code, "preview fetch headers exceed limit");
  return entries.map(([key, value]) => {
    const name = key.toLowerCase();
    const text = requireString(value, `preview fetch header ${key}`, code);
    if (!HEADER_NAME_PATTERN.test(name) || /[\r\n\0]/u.test(text)) throw new VMError(code, `invalid preview fetch header ${key}`);
    return [name, text] as const;
  });
}

function requireRecord(value: unknown, label: string, code: "INVALID_ARGUMENT" | "PROTOCOL_ERROR"): Readonly<Record<string, unknown>> {
  try { return record(value, label); }
  catch (error: unknown) { throw new VMError(code, error instanceof Error ? error.message : `${label} must be an object`); }
}

function requireString(value: unknown, label: string, code: "INVALID_ARGUMENT" | "PROTOCOL_ERROR"): string {
  try { return string(value, label); }
  catch (error: unknown) { throw new VMError(code, error instanceof Error ? error.message : `${label} must be a string`); }
}

function exactKeysFor(object: Readonly<Record<string, unknown>>, optional: readonly string[], code: "INVALID_ARGUMENT" | "PROTOCOL_ERROR"): void {
  try { exactKeys(object, [], optional); }
  catch (error: unknown) { throw new VMError(code, error instanceof Error ? error.message : "unexpected option"); }
}
