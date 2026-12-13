import { afterEach, describe, expect, it } from "vitest";
import { servePreviewSession, type PreviewRuntimePort } from "./workers/preview-http.js";
import { decodePreviewFetchRequest, decodePreviewFetchResponse, fetchPreviewSession } from "./preview-fetch.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanups.splice(0)) close();
});

function mockHttpRuntime(responseText: string): PreviewRuntimePort {
  const bytes = new TextEncoder().encode(responseText);
  let sent = false;
  return {
    request: async operation => {
      await Promise.resolve();
      if (operation.kind === "open") return { kind: "opened", generation: 1n, process: 1, connection: 1 };
      if (operation.kind === "write") return { kind: "written", bytes: operation.bytes.byteLength };
      if (operation.kind === "read") {
        if (sent) return { kind: "read", bytes: new Uint8Array(), eof: true };
        sent = true;
        return { kind: "read", bytes, eof: false };
      }
      if (operation.kind === "close") return { kind: "closed" };
      return { kind: "ready" };
    },
  };
}

describe("preview loopback HTTP fetch", () => {
  it("fetches status, headers, and body directly over servePreviewSession without spawning a guest process", async () => {
    const channel = new MessageChannel();
    const stop = servePreviewSession(channel.port1, 3000, mockHttpRuntime(
      "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: 19\r\n\r\n<h1>Site Ready</h1>",
    ));
    cleanups.push(() => { stop(); channel.port2.close(); });

    const decoded = decodePreviewFetchRequest("/", { method: "GET" }, "INVALID_ARGUMENT");
    const response = await fetchPreviewSession(channel.port2, decoded);
    expect(response.status).toBe(200);
    expect(response.statusText).toBe("OK");
    expect(new TextDecoder().decode(response.body)).toBe("<h1>Site Ready</h1>");
    expect(decodePreviewFetchResponse(response)).toEqual(response);
  });

  it("rejects malformed paths and headers with INVALID_ARGUMENT or PROTOCOL_ERROR", () => {
    expect(() => decodePreviewFetchRequest("no-slash", undefined, "INVALID_ARGUMENT")).toThrow(/must start with \//u);
    expect(() => decodePreviewFetchRequest("/\r\nInjected: 1", undefined, "PROTOCOL_ERROR")).toThrow(/control characters/u);
    expect(() => decodePreviewFetchRequest("/", { method: "BAD METHOD" }, "INVALID_ARGUMENT")).toThrow(/method is invalid/u);
    expect(() => decodePreviewFetchRequest("/", { headers: { "x-bad": "a\r\nb" } }, "INVALID_ARGUMENT")).toThrow(/invalid preview fetch header/u);
  });
});
