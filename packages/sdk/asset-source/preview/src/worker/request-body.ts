/** Matches the network worker's independent limit for a complete preview request. */
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const MAX_PENDING_READS = 4;
const READ_TIMEOUT_MS = 30_000;

type Failure = "large" | "invalid" | "busy" | "timeout" | "cancelled" | "unsupported";

export class PreviewBodyError extends Error {
  readonly reason: Failure;

  constructor(reason: Failure) {
    super("Preview request body unavailable");
    this.reason = reason;
  }
}

function declaredBytes(request: Request): number | undefined {
  const value = request.headers.get("content-length");
  if (value === null) return undefined;
  if (!/^[0-9]+$/u.test(value)) throw new PreviewBodyError("invalid");
  const size = Number(value);
  if (size > MAX_BODY_BYTES) throw new PreviewBodyError("large");
  return size;
}

let reading = 0;

// The browser cannot cancel blob() on demand. A timed-out read keeps its slot
// until it settles, so repeated cancellations cannot start unlimited reads.
async function readBlob(request: Request): Promise<Blob> {
  if (reading >= MAX_PENDING_READS) throw new PreviewBodyError("busy");
  reading++;
  try {
    return await request.blob();
  } catch {
    throw new PreviewBodyError("invalid");
  } finally {
    reading--;
  }
}

async function boundedWait(request: Request): Promise<Blob> {
  const stopped = Promise.withResolvers<never>();
  const cancel = (): void => stopped.reject(new PreviewBodyError("cancelled"));
  const timer = setTimeout(() => stopped.reject(new PreviewBodyError("timeout")), READ_TIMEOUT_MS);
  request.signal.addEventListener("abort", cancel, { once: true });
  try {
    return await Promise.race([readBlob(request), stopped.promise]);
  } finally {
    clearTimeout(timer);
    request.signal.removeEventListener("abort", cancel);
  }
}

function checkCancellation(signal: AbortSignal): void {
  if (signal.aborted) throw new PreviewBodyError("cancelled");
}

// lib.webworker declares this member unconditionally, unlike Firefox.
function streamOf(request: Partial<Pick<Request, "body">>): ReadableStream<Uint8Array> | null | undefined {
  return request.body;
}

/** Keep streaming browsers on the original, backpressured path. Firefox may
 * expose neither Request.body nor Content-Length. Obtain an opaque Blob in
 * that case and validate its actual size before opening any guest connection.
 * Never decode multipart boundaries, convert bytes to text, or retry a write. */
export async function previewRequestBody(request: Request): Promise<ReadableStream<Uint8Array> | null> {
  if (request.method === "GET" || request.method === "HEAD") return null;
  const body = streamOf(request);
  if (body !== undefined) return body;
  checkCancellation(request.signal);
  if (request.bodyUsed) throw new PreviewBodyError("invalid");
  if (typeof request.blob !== "function") throw new PreviewBodyError("unsupported");

  const declared = declaredBytes(request);
  const blob = await boundedWait(request);
  checkCancellation(request.signal);
  if (blob.size > MAX_BODY_BYTES) throw new PreviewBodyError("large");
  if (declared !== undefined && declared !== blob.size) throw new PreviewBodyError("invalid");
  if (blob.size === 0) return null;
  if (typeof blob.stream !== "function") throw new PreviewBodyError("unsupported");
  return blob.stream();
}
