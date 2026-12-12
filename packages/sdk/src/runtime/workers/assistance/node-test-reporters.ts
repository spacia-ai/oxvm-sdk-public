export interface TestEventDetails {
  readonly duration_ms: number;
  readonly error?: unknown;
  readonly type?: "suite";
}

export interface TestSummaryCounts {
  readonly tests: number;
  readonly suites: number;
  readonly passed: number;
  readonly failed: number;
  readonly cancelled: number;
  readonly skipped: number;
  readonly todo: number;
  readonly topLevel: number;
}

export type TestEvent =
  | { readonly type: "test:enqueue"; readonly data: { readonly name: string; readonly nesting: number; readonly file?: string } }
  | { readonly type: "test:dequeue"; readonly data: { readonly name: string; readonly nesting: number; readonly file?: string } }
  | { readonly type: "test:start"; readonly data: { readonly name: string; readonly nesting: number; readonly file?: string } }
  | { readonly type: "test:pass"; readonly data: { readonly name: string; readonly nesting: number; readonly testNumber: number; readonly details: TestEventDetails; readonly skip?: string | boolean; readonly todo?: string | boolean; readonly file?: string } }
  | { readonly type: "test:fail"; readonly data: { readonly name: string; readonly nesting: number; readonly testNumber: number; readonly details: TestEventDetails; readonly skip?: string | boolean; readonly todo?: string | boolean; readonly file?: string } }
  | { readonly type: "test:diagnostic"; readonly data: { readonly message: string; readonly nesting: number; readonly file?: string } }
  | { readonly type: "test:plan"; readonly data: { readonly count: number; readonly nesting: number; readonly file?: string } }
  | { readonly type: "test:stdout"; readonly data: { readonly message: string; readonly file?: string } }
  | { readonly type: "test:stderr"; readonly data: { readonly message: string; readonly file?: string } }
  | { readonly type: "test:summary"; readonly data: { readonly success: boolean; readonly counts: TestSummaryCounts; readonly duration_ms: number; readonly file?: string } };

/** Wraps a synchronous array of events as an `AsyncIterable` without needing an empty async generator. */
export function eventsToAsyncIterable(events: readonly TestEvent[]): AsyncIterable<TestEvent> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<TestEvent> {
      let index = 0;
      return {
        next(): Promise<IteratorResult<TestEvent>> {
          const item = events[index++];
          return Promise.resolve(item === undefined ? { value: undefined, done: true } : { value: item, done: false });
        },
      };
    },
  };
}

function formatError(error: unknown): string {
  if (error instanceof Error) return error.stack ?? `${error.name}: ${error.message}`;
  if (typeof error === "string") return error;
  if (typeof error === "number" || typeof error === "boolean" || typeof error === "bigint" || error === null || error === undefined) return String(error);
  return Object.prototype.toString.call(error);
}

function escapeXml(text: string): string {
  return text
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&apos;");
}

function directive(skip: string | boolean | undefined, todo: string | boolean | undefined): string {
  if (skip !== undefined && skip !== false) return typeof skip === "string" && skip !== "" ? ` # SKIP ${skip}` : " # SKIP";
  if (todo !== undefined && todo !== false) return typeof todo === "string" && todo !== "" ? ` # TODO ${todo}` : " # TODO";
  return "";
}

/** TAP version 13 reporter matching `node:test/reporters` `tap`. */
export async function* tap(source: AsyncIterable<TestEvent>): AsyncGenerator<string> {
  yield "TAP version 13\n";
  let topLevelCount = 0;
  for await (const event of source) {
    switch (event.type) {
      case "test:pass": {
        const indent = "    ".repeat(event.data.nesting);
        if (event.data.nesting === 0) topLevelCount++;
        yield `${indent}ok ${String(event.data.testNumber)} - ${event.data.name}${directive(event.data.skip, event.data.todo)}\n`;
        yield `${indent}  ---\n${indent}  duration_ms: ${event.data.details.duration_ms.toFixed(6)}\n${indent}  ...\n`;
        break;
      }
      case "test:fail": {
        const indent = "    ".repeat(event.data.nesting);
        if (event.data.nesting === 0) topLevelCount++;
        yield `${indent}not ok ${String(event.data.testNumber)} - ${event.data.name}${directive(event.data.skip, event.data.todo)}\n`;
        yield `${indent}  ---\n${indent}  duration_ms: ${event.data.details.duration_ms.toFixed(6)}\n`;
        if (event.data.details.error !== undefined) {
          const msg = formatError(event.data.details.error).replace(/\n/gu, `\n${indent}    `);
          yield `${indent}  error: |\n${indent}    ${msg}\n`;
        }
        yield `${indent}  ...\n`;
        break;
      }
      case "test:plan": {
        const indent = "    ".repeat(event.data.nesting);
        yield `${indent}1..${String(event.data.count)}\n`;
        break;
      }
      case "test:diagnostic": {
        const indent = "    ".repeat(event.data.nesting);
        yield `${indent}# ${event.data.message}\n`;
        break;
      }
      case "test:summary": {
        const c = event.data.counts;
        yield `1..${String(Math.max(topLevelCount, c.topLevel))}\n`;
        yield `# tests ${String(c.tests)}\n# suites ${String(c.suites)}\n# pass ${String(c.passed)}\n# fail ${String(c.failed)}\n# cancelled ${String(c.cancelled)}\n# skipped ${String(c.skipped)}\n# todo ${String(c.todo)}\n# duration_ms ${event.data.duration_ms.toFixed(6)}\n`;
        break;
      }
      case "test:enqueue": case "test:dequeue": case "test:start": case "test:stdout": case "test:stderr":
        break;
    }
  }
}

/** Human-readable spec reporter matching `node:test/reporters` `spec`. */
export async function* spec(source: AsyncIterable<TestEvent>): AsyncGenerator<string> {
  const failures: { readonly name: string; readonly error: unknown }[] = [];
  for await (const event of source) {
    switch (event.type) {
      case "test:pass": {
        const indent = "  ".repeat(event.data.nesting);
        const mark = event.data.skip !== undefined && event.data.skip !== false ? "﹣" : event.data.todo !== undefined && event.data.todo !== false ? "ℹ" : "✔";
        const suffix = directive(event.data.skip, event.data.todo);
        yield `${indent}${mark} ${event.data.name} (${event.data.details.duration_ms.toFixed(3)}ms)${suffix}\n`;
        break;
      }
      case "test:fail": {
        const indent = "  ".repeat(event.data.nesting);
        failures.push({ name: event.data.name, error: event.data.details.error });
        yield `${indent}✖ ${event.data.name} (${event.data.details.duration_ms.toFixed(3)}ms)\n`;
        break;
      }
      case "test:diagnostic":
        yield `ℹ ${event.data.message}\n`;
        break;
      case "test:summary": {
        const c = event.data.counts;
        yield `ℹ tests ${String(c.tests)}\nℹ suites ${String(c.suites)}\nℹ pass ${String(c.passed)}\nℹ fail ${String(c.failed)}\nℹ cancelled ${String(c.cancelled)}\nℹ skipped ${String(c.skipped)}\nℹ todo ${String(c.todo)}\nℹ duration_ms ${event.data.duration_ms.toFixed(6)}\n`;
        if (failures.length > 0) {
          yield "\n✖ failing tests:\n\n";
          for (const item of failures) {
            yield `test '${item.name}':\n${formatError(item.error)}\n\n`;
          }
        }
        break;
      }
      case "test:enqueue": case "test:dequeue": case "test:start": case "test:plan": case "test:stdout": case "test:stderr":
        break;
    }
  }
}

/** Dot reporter matching `node:test/reporters` `dot`. */
export async function* dot(source: AsyncIterable<TestEvent>): AsyncGenerator<string> {
  let count = 0;
  for await (const event of source) {
    if (event.type === "test:pass") {
      yield event.data.skip !== undefined && event.data.skip !== false ? "s" : ".";
      if (++count % 20 === 0) yield "\n";
    } else if (event.type === "test:fail") {
      yield "X";
      if (++count % 20 === 0) yield "\n";
    } else if (event.type === "test:summary") {
      yield "\n";
    }
  }
}

/** JUnit XML reporter matching `node:test/reporters` `junit`. */
export async function* junit(source: AsyncIterable<TestEvent>): AsyncGenerator<string> {
  yield '<?xml version="1.0" encoding="utf-8"?>\n<testsuites>\n';
  for await (const event of source) {
    if (event.type === "test:pass" && event.data.details.type !== "suite") {
      const time = (event.data.details.duration_ms / 1000).toFixed(6);
      const skipped = event.data.skip !== undefined && event.data.skip !== false;
      yield skipped
        ? `\t<testcase name="${escapeXml(event.data.name)}" time="${time}"><skipped/></testcase>\n`
        : `\t<testcase name="${escapeXml(event.data.name)}" time="${time}"/>\n`;
    } else if (event.type === "test:fail" && event.data.details.type !== "suite") {
      const time = (event.data.details.duration_ms / 1000).toFixed(6);
      const msg = escapeXml(formatError(event.data.details.error));
      yield `\t<testcase name="${escapeXml(event.data.name)}" time="${time}"><failure message="${msg}">${msg}</failure></testcase>\n`;
    }
  }
  yield "</testsuites>\n";
}

/** LCOV reporter stub matching `node:test/reporters` `lcov` (no V8 coverage active). */
export async function* lcov(source: AsyncIterable<TestEvent>): AsyncGenerator<string> {
  for await (const event of source) {
    void event;
  }
  yield "";
}

export const nodeTestReporters = Object.freeze({
  spec,
  tap,
  dot,
  junit,
  lcov,
  default: spec,
});
