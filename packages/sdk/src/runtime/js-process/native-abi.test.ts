import { expect, it } from "vitest";
import { decodeJSIdentity, Reader, Writer } from "./codec.js";
import {
  decodeJSSubmitImmediate,
  encodeJSRequest,
  JS_SUBMIT_FLAG_HAS_MORE_RECONCILE,
  JS_SUBMIT_FLAG_INLINE_COMPLETION,
  JS_SUBMIT_FLAG_NEEDS_WAKE,
  JS_SUBMIT_FLAG_TASK_ACTIVE,
} from "./native-abi.js";

it("marks compound-capable native requests with OXJR6 before any operation payload", () => {
  const bytes = encodeJSRequest(decodeJSIdentity(1n, 2n), 3, 65548, Uint8Array.of(65));
  const reader = new Reader(bytes);
  expect(reader.raw(8)).toEqual(Uint8Array.of(79, 88, 74, 82, 6, 0, 0, 0));
  expect([reader.u64(), reader.u64(), reader.u64(), reader.u32()]).toEqual([1n, 2n, 3n, 65548]);
  expect(reader.raw(1)).toEqual(Uint8Array.of(65)); reader.end();
});

it("decodes immediate submit headers with optional inline OXJP completions and rejects malformed frames", () => {
  const pending = new Writer().u32(0).u32(JS_SUBMIT_FLAG_NEEDS_WAKE | JS_SUBMIT_FLAG_TASK_ACTIVE).finish();
  expect(decodeJSSubmitImmediate(pending)).toEqual({
    submitErrno: 0,
    flags: JS_SUBMIT_FLAG_NEEDS_WAKE | JS_SUBMIT_FLAG_TASK_ACTIVE,
    inlineCompletion: undefined,
  });

  const completion = new Writer()
    .raw(new TextEncoder().encode("OXJP"))
    .u32(1)
    .u64(1n)
    .u64(2n)
    .u64(9n)
    .u32(4)
    .u32(0)
    .u64(3n)
    .blob(Uint8Array.of(0, 1, 2))
    .finish();
  const inline = new Writer()
    .u32(0)
    .u32(JS_SUBMIT_FLAG_INLINE_COMPLETION | JS_SUBMIT_FLAG_TASK_ACTIVE)
    .raw(completion)
    .finish();
  const decoded = decodeJSSubmitImmediate(inline);
  expect(decoded.submitErrno).toBe(0);
  expect(decoded.flags).toBe(JS_SUBMIT_FLAG_INLINE_COMPLETION | JS_SUBMIT_FLAG_TASK_ACTIVE);
  expect(decoded.inlineCompletion).toEqual({
    generation: 1n,
    id: 2n,
    sequence: 9,
    pid: 4,
    errno: 0,
    value: 3n,
    payload: Uint8Array.of(0, 1, 2),
  });

  // Rejects truncated header, unknown flag bits, errno+inline conflict, and trailing garbage.
  expect(() => decodeJSSubmitImmediate(new Uint8Array(7))).toThrow();
  expect(() => decodeJSSubmitImmediate(new Writer().u32(0).u32(1 << 4).finish())).toThrow();
  expect(() => decodeJSSubmitImmediate(new Writer().u32(2).u32(JS_SUBMIT_FLAG_INLINE_COMPLETION).raw(completion).finish())).toThrow();
  expect(() => decodeJSSubmitImmediate(new Writer().u32(0).u32(JS_SUBMIT_FLAG_HAS_MORE_RECONCILE).u8(1).finish())).toThrow();
});
