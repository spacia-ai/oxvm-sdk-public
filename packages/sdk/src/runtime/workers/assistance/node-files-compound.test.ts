import { describe, expect, it } from "vitest";
import { createAsyncContext } from "./async-context.js";
import { keepingDependencyWrites } from "./dependency-writes.js";
import { createAsyncFiles, createSyncFiles } from "./node-files.js";
import type { CompoundFilePort, CompoundFileReply, CompoundFileStep } from "./node-file-operations.js";
import type { AssistanceOperation } from "../../protocol/assistance.js";
import type { AssistanceResult } from "../../protocol/assistance-reply.js";

describe("compound VFS port in node:fs", () => {
  it("executes readFile, writeFile, appendFile and rm through CompoundFilePort in 1 step each (sync and async)", async () => {
    const steps: CompoundFileStep[] = [];
    const baseOps: AssistanceOperation[] = [];
    const compound: CompoundFilePort = {
      callSync(step) {
        steps.push(step);
        if (step.kind === "compound-read-file") return { kind: "compound-read-complete", bytes: new TextEncoder().encode("hello") };
        if (step.kind === "compound-write-file") return { kind: "compound-write-complete", written: step.bytes.byteLength };
        return { kind: "compound-remove-done", removed: 12 };
      },
      call(step) { return Promise.resolve(this.callSync(step)); },
    };
    const baseCall = (op: AssistanceOperation): AssistanceResult => { baseOps.push(op); return { kind: "unit" }; };
    const sync = createSyncFiles(baseCall, () => "/workspace", undefined, undefined, compound);
    const asyncFs = createAsyncFiles(op => Promise.resolve(baseCall(op)), () => "/workspace", createAsyncContext(), () => () => {}, undefined, { compound });

    expect(sync.readFileSync("/tmp/a.txt", "utf8")).toBe("hello");
    sync.writeFileSync("/tmp/b.txt", "world", { flush: true });
    sync.appendFileSync("/tmp/b.txt", "!");
    sync.rmSync("/tmp/tree", { recursive: true, force: true });

    expect(await asyncFs.promises.readFile("/tmp/a.txt", "utf8")).toBe("hello");
    await asyncFs.promises.writeFile("/tmp/b.txt", "world");
    await asyncFs.promises.rm("/tmp/tree", { recursive: true, force: true });

    expect(baseOps).toEqual([]);
    expect(steps.map(s => s.kind)).toEqual([
      "compound-read-file", "compound-write-file", "compound-write-file", "compound-remove-tree",
      "compound-read-file", "compound-write-file", "compound-remove-tree",
    ]);
  });

  it("falls back seamlessly to streaming read + close when ReadFile returns a fallback descriptor", () => {
    const ops: AssistanceOperation[] = [];
    const compound: CompoundFilePort = {
      callSync: () => ({ kind: "compound-read-fallback", fd: 9 }),
      call: () => Promise.resolve({ kind: "compound-read-fallback", fd: 9 }),
    };
    let reads = 0;
    const sync = createSyncFiles(op => {
      ops.push(op);
      if (op.kind === "read") return { kind: "data", bytes: reads++ === 0 ? new TextEncoder().encode("big-file") : new Uint8Array() };
      return { kind: "unit" };
    }, () => "/workspace", undefined, undefined, compound);

    expect(sync.readFileSync("/tmp/big.bin", "utf8")).toBe("big-file");
    expect(ops.map(op => op.kind)).toEqual(["read", "read", "close"]);
  });

  it("loops on compound remove-tree continuations, reports ERR_FS_EISDIR when non-recursive, and records EROFS dependency writes", () => {
    let calls = 0;
    const writes = keepingDependencyWrites();
    const raw: CompoundFilePort = {
      callSync(step): CompoundFileReply {
        if (step.path === "/tmp/huge") {
          return ++calls < 3 ? { kind: "compound-remove-more", removed: 4096 } : { kind: "compound-remove-done", removed: 5 };
        }
        if (step.kind === "compound-remove-tree" && step.path === "/tmp/dir" && !step.recursive) {
          return { kind: "error", errno: 21, code: "EISDIR", syscall: "rm", path: "/tmp/dir", destination: null };
        }
        return { kind: "error", errno: 30, code: "EROFS", syscall: "unlink", path: "/workspace/app/node_modules/pkg/index.js", destination: null };
      },
      call(step) { return Promise.resolve(this.callSync(step)); },
    };
    const sync = createSyncFiles(() => ({ kind: "unit" }), () => "/workspace", undefined, undefined, writes.compound(raw));

    sync.rmSync("/tmp/huge", { recursive: true, force: true });
    expect(calls).toBe(3);

    expect(() => sync.rmSync("/tmp/dir")).toThrow(expect.objectContaining({ code: "ERR_FS_EISDIR", errno: 21, syscall: "rm", path: "/tmp/dir" }));

    expect(() => sync.rmSync("/workspace/app", { recursive: true, force: true })).toThrow(expect.objectContaining({ code: "EROFS", path: "/workspace/app/node_modules/pkg/index.js" }));
    expect(writes.refused()).toEqual({ kind: "read-only-dependencies", detail: "/workspace/app/node_modules/pkg/index.js" });
  });

  it("preserves exact UTF-8 byte order in readdirSort including supplementary characters and BMP >= 0xE000", () => {
    const names = ["b", "a", "\u{1f600}", "\ue000", "z", "a0", "a10", "a2"];
    const sync = createSyncFiles(
      () => ({ kind: "names", names }),
      () => "/workspace",
    );
    const expected = [...names].sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
    expect(sync.readdirSync("/tmp")).toEqual(expected);
  });
});
