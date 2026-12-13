import { describe, expect, it } from "vitest";
import { copyKey } from "../runtime/protocol/userspace-module-files.js";
import type { LaunchDescriptor } from "./runner/descriptor.js";
import { readMissingFiles } from "./module-supply.js";

function pin(name: string, digit: string, bytes: number) {
  return { url: `https://app.test/.oxvm/modules/${name}`, sha256: digit.repeat(64), bytes };
}

function descriptor(): LaunchDescriptor {
  return {
    v: 1,
    release: "0".repeat(64),
    manifest: {
      schemaVersion: 1,
      id: "multi",
      version: "1.0.0",
      abi: "emscripten",
      process: { kind: "service" },
      expose: { api: { kind: "tcp", port: 5432, protocol: "test" } },
      requires: { host: ["files.sync"] },
      adapter: { api: 1, sha256: "1".repeat(64), bytes: 4 },
      artifacts: [
        { name: "a.wasm", sha256: "2".repeat(64), bytes: 4 },
        { name: "b.wasm", sha256: "3".repeat(64), bytes: 4 },
        { name: "c.data", sha256: "4".repeat(64), bytes: 4 },
        { name: "d.txt", sha256: "5".repeat(64), bytes: 4 },
      ],
      license: { spdx: "MIT" },
    },
    options: {},
    adapter: pin("adapter.mjs", "1", 4),
    artifacts: {
      "a.wasm": pin("a.wasm", "2", 4),
      "b.wasm": pin("b.wasm", "3", 4),
      "c.data": pin("c.data", "4", 4),
      "d.txt": pin("d.txt", "5", 4),
    },
  };
}

describe("module-supply bounded parallel fetch", () => {
  it("fetches missing artifacts concurrently up to the concurrency bound", async () => {
    const desc = descriptor();
    const keys = [
      copyKey(desc.adapter),
      ...Object.values(desc.artifacts).map(copyKey),
    ];
    let inFlight = 0, peak = 0;
    const supplied = await readMissingFiles(desc, keys, undefined, async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise(resolve => { setTimeout(resolve, 15); });
      inFlight -= 1;
      return new Response(Uint8Array.of(1, 2, 3, 4));
    });
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
    expect(Object.keys(supplied).sort()).toEqual([...keys].sort());
  });

  it("cancels sibling in-flight fetches and reports deterministic first-file failure", async () => {
    const desc = descriptor();
    const keys = [copyKey(desc.adapter), ...Object.values(desc.artifacts).map(copyKey)];
    let abortedSiblings = 0;
    await expect(readMissingFiles(desc, keys, undefined, (url, init) => {
      if (url.endsWith("a.wasm")) return Promise.resolve(new Response(null, { status: 404 }));
      return new Promise<Response>((_resolve, reject) => {
        init.signal.addEventListener("abort", () => {
          abortedSiblings += 1;
          reject(new DOMException("aborted", "AbortError"));
        }, { once: true });
      });
    })).rejects.toMatchObject({ code: "CORE_LOAD_FAILED", detail: { reason: "wasm-module-artifact", file: "a.wasm" } });
    expect(abortedSiblings).toBeGreaterThan(0);
  });
});
