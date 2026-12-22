import { describe, expect, it, vi } from "vitest";
import { previewRequestBody } from "./request-body";

const url = "https://preview.example/";
const limit = 16 * 1024 * 1024;

function firefox(body?: BodyInit, options: RequestInit = {}): Request {
  const request = new Request(url, { method: "POST", ...options, ...(body === undefined ? {} : { body }) });
  Object.defineProperty(request, "body", { value: undefined });
  return request;
}

async function bytes(request: Request): Promise<Uint8Array> {
  const stream = await previewRequestBody(request);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

describe("preview request bodies", () => {
  it("does not read GET or HEAD, with or without a body property", async () => {
    for (const method of ["GET", "HEAD"]) {
      const request = firefox(undefined, { method });
      const read = vi.spyOn(request, "blob");
      expect(await previewRequestBody(request)).toBeNull();
      expect(read).not.toHaveBeenCalled();
    }
  });

  it("uses a supported stream unchanged and keeps null distinct from an absent API", async () => {
    const request = new Request(url, { method: "POST", body: "body" });
    const read = vi.spyOn(request, "blob");
    expect(await previewRequestBody(request)).toBe(request.body);
    expect(await previewRequestBody(new Request(url, { method: "POST" }))).toBeNull();
    expect(read).not.toHaveBeenCalled();
    expect(request.bodyUsed).toBe(false);
  });

  it("forwards a Firefox form without Content-Length and never decodes or re-encodes it", async () => {
    const form = new URLSearchParams([["name", "Łukasz + café"], ["value", "a&b"], ["value", "two"]]);
    const request = firefox(form);
    const raw = vi.spyOn(request, "arrayBuffer");
    expect(request.headers.has("content-length")).toBe(false);
    expect(await bytes(request)).toEqual(new TextEncoder().encode(form.toString()));
    expect(raw).not.toHaveBeenCalled();
    expect(request.bodyUsed).toBe(true);
    await expect(previewRequestBody(request)).rejects.toMatchObject({ reason: "invalid" });
  });

  it("keeps multipart boundaries, file bytes and binary payloads across chunk boundaries", async () => {
    const data = new Uint8Array(130_000).map((_, index) => index % 256);
    const form = new FormData();
    form.set("image", new Blob([data]), "image.bin");
    for (const body of [form, data]) {
      const request = firefox(body, { method: "PUT" });
      const original = new Uint8Array(await request.clone().arrayBuffer());
      const forwarded = await bytes(request);
      expect(forwarded.byteLength).toBe(original.byteLength);
      expect(forwarded.every((byte, index) => byte === original[index])).toBe(true);
    }
    expect(await previewRequestBody(firefox())).toBeNull();
  });

  it("refuses oversized or malformed declared lengths before reading a blob", async () => {
    for (const value of ["-1", "1.5", "1, 1", "1e2", String(limit + 1)]) {
      const request = firefox("x", { headers: { "Content-Length": value } });
      await expect(previewRequestBody(request)).rejects.toMatchObject({ reason: value === String(limit + 1) ? "large" : "invalid" });
      expect(request.bodyUsed).toBe(false);
    }
  });

  it("checks actual size even if the declared length is absent or misleading", async () => {
    const blob = new Blob([new Uint8Array(limit + 1)]);
    for (const headers of [new Headers(), new Headers({ "content-length": "12" })]) {
      const request = firefox(blob, { headers });
      await expect(previewRequestBody(request)).rejects.toMatchObject({ reason: "large" });
    }
    const short = firefox("x", { headers: { "content-length": "2" } });
    await expect(previewRequestBody(short)).rejects.toMatchObject({ reason: "invalid" });
    const exact = firefox(blob.slice(0, limit));
    expect((await bytes(exact)).byteLength).toBe(limit);
  });

  it("propagates cancellation and read errors without fabricating an empty request", async () => {
    const cancelled = firefox("x", { signal: AbortSignal.abort() });
    await expect(previewRequestBody(cancelled)).rejects.toMatchObject({ reason: "cancelled" });
    expect(cancelled.bodyUsed).toBe(false);
    const bad = firefox("x");
    vi.spyOn(bad, "blob").mockRejectedValue(new Error("private message"));
    await expect(previewRequestBody(bad)).rejects.toMatchObject({ reason: "invalid" });
    const unsupported = firefox("x");
    Object.defineProperty(unsupported, "blob", { value: undefined });
    await expect(previewRequestBody(unsupported)).rejects.toMatchObject({ reason: "unsupported" });
  });

  it("does not submit a late body after the caller cancelled", async () => {
    const control = new AbortController();
    const deferred = Promise.withResolvers<Blob>();
    const request = firefox("sample", { signal: control.signal });
    const read = vi.spyOn(request, "blob").mockReturnValue(deferred.promise);
    const pending = previewRequestBody(request);
    control.abort();
    await expect(pending).rejects.toMatchObject({ reason: "cancelled" });
    const late = new Blob(["sample"]);
    const stream = vi.spyOn(late, "stream");
    deferred.resolve(late);
    await deferred.promise;
    expect(read).toHaveBeenCalledOnce();
    expect(stream).not.toHaveBeenCalled();
  });

  it("bounds pending reads, including native reads left behind after a timeout", async () => {
    vi.useFakeTimers();
    const deferred = Promise.withResolvers<Blob>();
    try {
      const reads = Array.from({ length: 4 }, () => {
        const request = firefox("x");
        vi.spyOn(request, "blob").mockReturnValue(deferred.promise);
        return expect(previewRequestBody(request)).rejects.toMatchObject({ reason: "timeout" });
      });
      const next = firefox("next");
      await expect(previewRequestBody(next)).rejects.toMatchObject({ reason: "busy" });
      await vi.advanceTimersByTimeAsync(30_000);
      await Promise.all(reads);
      await expect(previewRequestBody(next)).rejects.toMatchObject({ reason: "busy" });
      expect(next.bodyUsed).toBe(false);
      deferred.resolve(new Blob(["finished"]));
      await vi.advanceTimersByTimeAsync(0);
      expect(await bytes(next)).toEqual(new TextEncoder().encode("next"));
    } finally {
      deferred.resolve(new Blob());
      vi.useRealTimers();
    }
  });
});
