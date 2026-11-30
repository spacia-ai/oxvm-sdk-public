import { expect, it } from "vitest";

import { requestClient } from "./client-context";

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
