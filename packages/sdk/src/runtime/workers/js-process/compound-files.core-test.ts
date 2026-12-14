import { expect, it } from "vitest";
import { decodeJSProcessTrace } from "../../../js-process-diagnostics.js";
import { Writer, type LinuxOperation } from "../../js-process/codec.js";
import { compoundFileOperations as compound } from "../../js-process/compound-files.js";
import { files } from "../../js-process/file-operations.js";
import {
  decodeJSSubmitImmediate, encodeJSRequest, JS_SUBMIT_FLAG_INLINE_COMPLETION, JS_SUBMIT_FLAG_TASK_ACTIVE,
  JS_SUBMIT_FLAG_HAS_MORE_RECONCILE, JS_SUBMIT_FLAG_NEEDS_WAKE,
} from "../../js-process/native-abi.js";
import { callUserspaceU32 as call } from "../userspace-exports.js";
import { readFileRecord } from "../userspace-files.js";
import { fixture, operations } from "./bridge-fixture.test-support.js";

type Session = Awaited<ReturnType<typeof fixture>>;

function immediate(f: Session) {
  let sequence = 0;
  return <T>(op: LinuxOperation<T>): T => {
    sequence += 1;
    const bytes = encodeJSRequest(f.request, sequence, op.number, op.payload);
    f.stage(bytes);
    expect(call(f.runtime.instance, "oxidevm_userspace_js_submit_immediate", bytes.byteLength)).toBe(0);
    const result = decodeJSSubmitImmediate(readFileRecord(f.runtime));
    expect(result.submitErrno).toBe(0);
    expect(result.flags).toBe(JS_SUBMIT_FLAG_INLINE_COMPLETION | JS_SUBMIT_FLAG_TASK_ACTIVE);
    const reply = result.inlineCompletion;
    if (reply === undefined) throw new Error("Missing inline completion");
    expect(reply).toMatchObject({ generation: f.request.generation, id: f.request.id, sequence, pid: f.pid, errno: 0 });
    return op.decode({ value: reply.value, bytes: reply.payload });
  };
}

for (const delivery of ["queued", "immediate"]) {
  it("round-trips OXJR 6 with " + delivery + " delivery and a single-node removal budget", async () => {
    const f = await fixture();
    try {
      // Advance the proxy to its blocked wait before expecting a completion with no wake.
      expect(call(f.runtime.instance, "oxidevm_userspace_run", 16, 0)).toBe(0);
      const send = delivery === "queued" ? operations(f).send : immediate(f);
      const root = "/tmp/tree", sub = root + "/dir", file = sub + "/data";
      send(files.mkdir(root));
      send(files.mkdir(sub));
      const body = Uint8Array.of(0, 0xff, 0, 1, 2, 3);
      expect(send(compound.writeFile(file, 0o1101, 0o644, false, body))).toEqual({ kind: "complete", written: body.length });
      expect(send(compound.readFile(file, 0, body.length))).toEqual({ kind: "complete", bytes: body });
      const read = send(compound.readFile(file, 0, body.length - 1));
      if (read.kind !== "fallback") throw new Error("Expected an open file descriptor");
      try { expect(send(files.read(read.fd, 32))).toEqual(body); }
      finally { send(files.close(read.fd)); }

      const all = send(compound.readDir(sub));
      if (all.kind !== "complete") throw new Error("Expected a complete directory");
      const first = send(compound.readDir(sub, 24));
      if (first.kind !== "partial") throw new Error("Expected a partial directory");
      try {
        expect([...first.entries, ...send(files.getdents(first.fd))]).toEqual(all.entries);
        expect(send(files.getdents(first.fd))).toEqual([]);
      } finally { send(files.close(first.fd)); }
      for (const kind of ["more", "more", "complete"]) {
        expect(send(compound.removeTree(root, true, false, 1))).toEqual({ kind, removed: 1 });
      }
      expect(send(compound.readFile(file, 0))).toEqual({ kind: "error", stage: "open", errno: 2 });
      expect(f.completion()).toBeUndefined();
    } finally { await f.runtime.jitRuntime.dispose(); }
  });
}

it("requests a wake for the runnable proxy and defers the next completion behind a caught signal", async () => {
  const f = await fixture();
  try {
    const op = compound.readFile("/tmp/absent", 0);
    function submit(sequence: number) {
      const request = encodeJSRequest(f.request, sequence, op.number, op.payload);
      f.stage(request);
      expect(call(f.runtime.instance, "oxidevm_userspace_js_submit_immediate", request.byteLength)).toBe(0);
      return decodeJSSubmitImmediate(readFileRecord(f.runtime));
    }
    const first = submit(1);
    expect(first.flags).toBe(JS_SUBMIT_FLAG_INLINE_COMPLETION | JS_SUBMIT_FLAG_TASK_ACTIVE | JS_SUBMIT_FLAG_NEEDS_WAKE);
    expect(first.inlineCompletion).toMatchObject({ sequence: 1, pid: f.pid });
    expect(f.completion()).toBeUndefined();
    expect(f.submit(2, 65550, Uint8Array.of(2, 2, 0b10))).toBe(0);
    expect(f.completion()).toMatchObject({ sequence: 2, errno: 0 });
    expect(call(f.runtime.instance, "oxidevm_userspace_process_signal", f.pid, 2)).toBe(0);
    expect(call(f.runtime.instance, "oxidevm_userspace_run", 10_000, 0)).toBe(0);
    const pending = submit(3);
    expect(pending.submitErrno).toBe(0);
    expect(pending.inlineCompletion).toBeUndefined();
    expect(pending.flags).toBe(JS_SUBMIT_FLAG_TASK_ACTIVE | JS_SUBMIT_FLAG_NEEDS_WAKE | JS_SUBMIT_FLAG_HAS_MORE_RECONCILE);
    expect(f.notice()).toMatchObject({ pid: f.pid, signal: 2 });
    expect(f.notice()).toBeNull();
    expect(f.completion()).toMatchObject({ sequence: 3, errno: 0 });
    expect(f.completion()).toBeUndefined();
  } finally { await f.runtime.jitRuntime.dispose(); }
});

it("tests the exact file limit and aligned 24-byte directory entries on both sides of OXJR", async () => {
  const f = await fixture();
  try {
    const { send } = operations(f);
    const max = 1024 * 1024;
    for (const limit of [0, max + 1]) {
      expect(() => compound.readDir("/tmp", limit)).toThrow();
      expect(() => compound.readFile("/tmp/file", 0, limit)).toThrow();
      for (const [number, writer] of [
        [65562, new Writer().path("/tmp")], [65560, new Writer().path("/tmp/file").u64(0)],
      ] as const) {
        const bytes = encodeJSRequest(f.request, 1, number, writer.u32(limit).finish());
        f.stage(bytes);
        expect(call(f.runtime.instance, "oxidevm_userspace_js_submit_immediate", bytes.byteLength)).toBe(1);
      }
    }
    send(files.mkdir("/tmp/empty"));
    for (const limit of [1, 23]) {
      expect(send(compound.readDir("/tmp/empty", limit))).toEqual({ kind: "error", stage: "scandir", errno: 22 });
    }
    const slice = send(compound.readDir("/tmp/empty", 24));
    if (slice.kind !== "partial") throw new Error("Missing first dirent");
    expect(slice.entries.map(entry => entry.name)).toEqual(["."]);
    try { expect(send(files.getdents(slice.fd)).map(entry => entry.name)).toEqual([".."]); }
    finally { send(files.close(slice.fd)); }
    for (const limit of [48, max]) {
      const both = send(compound.readDir("/tmp/empty", limit));
      if (both.kind !== "complete") throw new Error("Exact directory fit incorrectly retained the descriptor");
      expect(both.entries.map(entry => entry.name)).toEqual([".", ".."]);
    }
    for (const length of [0, 1, max]) {
      const body = new Uint8Array(length).fill(0xa5);
      const file = "/tmp/file";
      expect(send(compound.writeFile(file, 0o1101, 0o600, false, body))).toEqual({ kind: "complete", written: length });
      const result = send(compound.readFile(file, 0, Math.max(length, 1)));
      if (result.kind !== "complete") throw new Error("Missing exact-length file");
      expect(Buffer.compare(result.bytes, body)).toBe(0);
    }
    expect(f.completion()).toBeUndefined();
  } finally { await f.runtime.jitRuntime.dispose(); }
});

it("rejects malformed OXJR input before sequence consumption and leaves the target untouched", async () => {
  const f = await fixture();
  try {
    const path = "/tmp/rejected";
    const file = compound.writeFile(path, 0o1101, 0o600, false, Uint8Array.of(1));
    const valid = encodeJSRequest(f.request, 1, file.number, file.payload);
    const bad = (bytes: Uint8Array) => {
      for (const submit of ["oxidevm_userspace_js_submit", "oxidevm_userspace_js_submit_immediate"]) {
        f.stage(bytes);
        expect(call(f.runtime.instance, submit, bytes.byteLength)).toBe(1);
        expect(f.completion()).toBeUndefined();
      }
    };
    for (const [offset, byte] of [[0, 0], [4, 5], [4, 6], [35, 255], [valid.length - 6, 2], [valid.length - 5, 2]] as const) {
      const wrong = valid.slice();
      wrong[offset] = byte;
      bad(wrong);
    }
    bad(valid.slice(0, -1));
    bad(Uint8Array.from([...valid, 0]));
    for (const [recursive, force, count] of [[2, 0, 1], [1, 2, 1], [1, 0, 0], [1, 0, 4097]] as const) {
      bad(encodeJSRequest(f.request, 1, 65563, new Writer().path(path).u8(recursive).u8(force).u32(count).finish()));
    }
    const tooLong = "/".repeat(4096);
    expect(() => compound.readDir(tooLong)).toThrow();
    bad(encodeJSRequest(f.request, 1, 65562, new Writer().blob(new TextEncoder().encode(tooLong)).u32(2048).finish()));
    const { send } = operations(f);
    expect(send(compound.readFile(path, 0))).toEqual({ kind: "error", stage: "open", errno: 2 });
    expect(send(compound.readDir(tooLong.slice(1))).kind).toBe("complete");
  } finally { await f.runtime.jitRuntime.dispose(); }
});

it("allows RemoveTree to expand depth 255 and reports the exact directory at 256", async () => {
  const f = await fixture();
  try {
    const { send } = operations(f);
    const root = "/tmp/deep";
    send(files.mkdir(root));
    let path = root;
    for (let depth = 1; depth <= 256; depth += 1) {
      path += "/d";
      send(files.mkdir(path));
    }
    for (const budget of [1, 4096]) {
      expect(send(compound.removeTree(root, true, false, budget))).toEqual({
        kind: "error", stage: "scandir", errno: 40, path,
      });
    }
    // A failed descent must leave the entire prefix and the leaf in place.
    expect(send(compound.removeTree(path, true, false, 1))).toEqual({ kind: "complete", removed: 1 });
    expect(send(compound.removeTree(root, true, false, 4096))).toEqual({ kind: "complete", removed: 256 });
    expect(send(compound.readDir(root))).toEqual({ kind: "error", stage: "open", errno: 2 });
    expect(f.completion()).toBeUndefined();
  } finally { await f.runtime.jitRuntime.dispose(); }
}, 30_000);

for (const budget of [1, 4096]) {
  it("counts every removal once across the 4096-node boundary with budget " + String(budget), async () => {
    const f = await fixture();
    try {
      const { send, failure } = operations(f);
      const root = "/tmp/wide";
      const other = "/tmp/unrelated";
      send(files.mkdir(other));
      const inode = send(files.stat(other)).inode;
      for (const nodes of [1, 4096, 4097]) {
        send(files.mkdir(root));
        let parent = root;
        for (let n = 0; n < nodes - 1; n += 1) {
          if (n % 64 === 0) {
            parent = root + "/" + String(n);
            send(files.mkdir(parent));
          } else {
            const file = parent + "/" + String(n);
            const write = send(compound.writeFile(file, 0o1101, 0o600, false, new Uint8Array()));
            expect(write).toEqual({ kind: "complete", written: 0 });
          }
        }
        let remaining = nodes;
        while (remaining > 0) {
          const result = send(compound.removeTree(root, true, false, budget));
          if (result.kind === "error") throw new Error("Removal failed at " + result.path);
          expect(result.removed).toBeGreaterThan(0);
          expect(result.removed).toBeLessThanOrEqual(Math.min(remaining, budget));
          remaining -= result.removed;
          expect(result.kind).toBe(remaining === 0 ? "complete" : "more");
          expect(send(files.stat(other)).inode).toBe(inode);
        }
        expect(failure(files.stat(root))).toBe(2);
      }
      expect(f.completion()).toBeUndefined();
    } finally { await f.runtime.jitRuntime.dispose(); }
  }, 120_000);
}

it("reconciles successful, failed and continued compound requests in a real OXJT 26 trace", async () => {
  const f = await fixture([], "vm");
  try {
    const { send } = operations(f);
    const root = "/tmp/traced", file = root + "/file";
    send(files.mkdir(root));
    expect(send(compound.readFile(file, 0))).toEqual({ kind: "error", stage: "open", errno: 2 });
    expect(send(compound.writeFile(file, 0o1101, 0o644, false, Uint8Array.of(7)))).toEqual({ kind: "complete", written: 1 });
    expect(send(compound.readFile(file, 0))).toEqual({ kind: "complete", bytes: Uint8Array.of(7) });
    expect(send(compound.readDir(root)).kind).toBe("complete");
    for (const kind of ["more", "complete"]) {
      expect(send(compound.removeTree(root, true, false, 1))).toEqual({ kind, removed: 1 });
    }
    expect(call(f.runtime.instance, "oxidevm_userspace_js_trace")).toBe(0);
    const bytes = readFileRecord(f.runtime);
    expect(new DataView(bytes.buffer, bytes.byteOffset).getUint32(4, true)).toBe(26);
    const trace = decodeJSProcessTrace(bytes);
    expect(trace.dropped).toBe(0n);
    const names = ["compound-read-file", "compound-write-file", "compound-read-file",
      "compound-read-dir", "compound-remove-tree", "compound-remove-tree"];
    const events = trace.events.filter(event => event.operation.kind.startsWith("compound-"));
    expect(events).toHaveLength(2 * names.length);
    for (const [index, kind] of names.entries()) {
      const expected = {
        pid: f.pid, generation: f.request.generation, incarnationId: f.request.id,
        requestId: BigInt(index + 2), operation: { kind },
      };
      expect(events[2 * index]).toMatchObject({ ...expected, transition: "admitted" });
      expect(events[2 * index + 1]).toMatchObject({ ...expected, transition: "completed" });
    }
    const future = bytes.slice();
    new DataView(future.buffer).setUint32(4, 29, true);
    expect(() => decodeJSProcessTrace(future)).toThrow(/version/u);
  } finally { await f.runtime.jitRuntime.dispose(); }
});
