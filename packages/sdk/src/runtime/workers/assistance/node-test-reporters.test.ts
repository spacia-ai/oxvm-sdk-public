import { describe, expect, it } from "vitest";
import { dot, eventsToAsyncIterable, junit, lcov, spec, tap, type TestEvent } from "./node-test-reporters.ts";

const SAMPLE_EVENTS: readonly TestEvent[] = [
  { type: "test:start", data: { name: "adds", nesting: 0 } },
  { type: "test:pass", data: { name: "adds", nesting: 0, testNumber: 1, details: { duration_ms: 1.25 } } },
  { type: "test:pass", data: { name: "skipped", nesting: 0, testNumber: 2, details: { duration_ms: 0 }, skip: "later" } },
  { type: "test:fail", data: { name: "fails", nesting: 0, testNumber: 3, details: { duration_ms: 2.5, error: new Error("boom") } } },
  { type: "test:summary", data: { success: false, counts: { tests: 3, suites: 0, passed: 1, failed: 1, cancelled: 0, skipped: 1, todo: 0, topLevel: 3 }, duration_ms: 4.0 } },
];

async function collect(gen: AsyncIterable<string>): Promise<string> {
  let out = "";
  for await (const chunk of gen) out += chunk;
  return out;
}

const streamEvents = (): AsyncIterable<TestEvent> => eventsToAsyncIterable(SAMPLE_EVENTS);

describe("node:test/reporters", () => {
  it("formats TAP v13, spec, dot, junit, and lcov streams", async () => {
    const tapOut = await collect(tap(streamEvents()));
    expect(tapOut).toContain("TAP version 13\n");
    expect(tapOut).toContain("ok 1 - adds\n");
    expect(tapOut).toContain("ok 2 - skipped # SKIP later\n");
    expect(tapOut).toContain("not ok 3 - fails\n");
    expect(tapOut).toContain("# fail 1\n");

    const specOut = await collect(spec(streamEvents()));
    expect(specOut).toContain("✔ adds");
    expect(specOut).toContain("✖ fails");
    expect(specOut).toContain("✖ failing tests:");

    const dotOut = await collect(dot(streamEvents()));
    expect(dotOut).toBe(".sX\n");

    const junitOut = await collect(junit(streamEvents()));
    expect(junitOut).toContain("<testsuites>");
    expect(junitOut).toContain('<testcase name="adds"');
    expect(junitOut).toContain("<skipped/>");
    expect(junitOut).toContain("<failure ");

    const lcovOut = await collect(lcov(streamEvents()));
    expect(lcovOut).toBe("");
  });
});
