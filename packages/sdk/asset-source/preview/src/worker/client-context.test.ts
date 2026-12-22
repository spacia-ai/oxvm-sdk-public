import { expect, it } from "vitest";

import { previewRequestHeaders, requestClient } from "./client-context";

const ORIGIN = "https://0123456789abcdef0123456789abcdef.oxvm.test";
const PARENT = "https://ide.test:4473";

it("names the hosting page as the embedder of the session's own framed page", () => {
  expect(requestClient({ navigate: false, destination: "", referrer: "", client: { frameType: "nested" } }, ORIGIN, PARENT))
    .toEqual({ frame: "nested", ancestor: PARENT, navigate: false });
  // Without a hosting page only the preview itself may frame its pages.
  expect(requestClient({ navigate: false, destination: "", referrer: "", client: { frameType: "nested" } }, ORIGIN, null))
    .toEqual({ frame: "nested", ancestor: ORIGIN, navigate: false });
  // A browser that names the embedder is believed.
  expect(requestClient({ navigate: false, destination: "", referrer: "", client: { frameType: "nested", ancestorOrigins: ["https://ide.test:4473"] } }, ORIGIN, PARENT))
    .toEqual({ frame: "nested", ancestor: "https://ide.test:4473", navigate: false });
});

it("treats a frame navigation as the session's own only when one of the session's pages started it", () => {
  // A page of the preview posts a form or follows a link inside its frame: its same-origin referrer says so.
  expect(requestClient({ navigate: true, destination: "iframe", referrer: `${ORIGIN}/login`, client: undefined }, ORIGIN, PARENT))
    .toEqual({ frame: "nested", ancestor: PARENT, navigate: true });
  // A foreign page posting into a frame at the preview's address: no referrer, or its own.
  expect(requestClient({ navigate: true, destination: "iframe", referrer: "", client: undefined }, ORIGIN, PARENT))
    .toEqual({ frame: "nested", ancestor: null, navigate: true });
  expect(requestClient({ navigate: true, destination: "iframe", referrer: "https://evil.test/", client: undefined }, ORIGIN, PARENT))
    .toEqual({ frame: "nested", ancestor: null, navigate: true });
  // The frame type of a navigation is its destination, whichever page is open elsewhere.
  expect(requestClient({ navigate: true, destination: "document", referrer: "", client: { frameType: "nested" } }, ORIGIN, PARENT))
    .toEqual({ frame: "top", ancestor: null, navigate: true });
});

it("knows nothing about a request without its own client", () => {
  expect(requestClient({ navigate: false, destination: "", referrer: `${ORIGIN}/`, client: undefined }, ORIGIN, PARENT))
    .toEqual({ frame: "none", ancestor: null, navigate: false });
  expect(requestClient({ navigate: false, destination: "", referrer: "", client: { frameType: "top-level" } }, ORIGIN, PARENT))
    .toEqual({ frame: "top", ancestor: null, navigate: false });
});

it("restores a missing origin only for the isolated session's own native POST", () => {
  const post = {
    method: "POST", mode: "navigate", destination: "iframe", referrer: `${ORIGIN}/account?private=1`, headers: new Headers({ host: "ignored" }),
  } as const;
  expect(previewRequestHeaders(post, ORIGIN)).toEqual([["origin", ORIGIN]]);
  expect(previewRequestHeaders({ ...post, destination: "document" }, ORIGIN)).toEqual([["origin", ORIGIN]]);
  expect(previewRequestHeaders(post, null)).toEqual([]);
  expect(previewRequestHeaders({ ...post, method: "GET" }, ORIGIN)).toEqual([]);
  expect(previewRequestHeaders({ ...post, mode: "cors" }, ORIGIN)).toEqual([]);
  for (const referrer of ["", "about:client", PARENT, `${ORIGIN}:8080/`, `${ORIGIN}.other.test/`, `blob:${ORIGIN}/id`]) {
    expect(previewRequestHeaders({ ...post, referrer }, ORIGIN)).toEqual([]);
  }
  for (const origin of ["null", PARENT, ORIGIN]) {
    const headers = new Headers({ Origin: origin });
    expect(previewRequestHeaders({ ...post, headers }, ORIGIN)).toEqual([["origin", origin]]);
  }
  for (const site of ["cross-site", "same-site", "none"]) {
    const headers = new Headers({ "Sec-Fetch-Site": site });
    expect(previewRequestHeaders({ ...post, headers }, ORIGIN)).toEqual([["sec-fetch-site", site]]);
  }
});
