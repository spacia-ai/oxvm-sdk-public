import { expect, it } from "vitest";
import { decodeJSProcessTrace } from "../../../js-process-diagnostics.js";
import { LinuxError, Writer, type LinuxOperation } from "../../js-process/codec.js";
import {
  compoundFileOperations as compound,
  MAX_MODULE_CANDIDATES,
  MAX_MODULE_INLINE_FILE_BYTES,
} from "../../js-process/compound-files.js";
import { files } from "../../js-process/file-operations.js";
import {
  decodeJSSubmitImmediate,
  encodeJSRequest,
  JS_SUBMIT_FLAG_INLINE_COMPLETION,
  JS_SUBMIT_FLAG_TASK_ACTIVE,
} from "../../js-process/native-abi.js";
import { linuxErrnoCode } from "../../linux-errno.js";
import { createGuestModules } from "../assistance/guest-modules.js";
import { nodeResult } from "../assistance/node-file-operations.js";
import { callUserspaceU32 as call } from "../userspace-exports.js";
import { readFileRecord } from "../userspace-files.js";
import { fixture, operations } from "./bridge-fixture.test-support.js";

const UTF8_ENCODE = new TextEncoder();
const UTF8_DECODE = new TextDecoder();

type Session = Awaited<ReturnType<typeof fixture>>;

function immediateSender(f: Session) {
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
    if (reply.errno !== 0) throw new LinuxError(reply.errno);
    return op.decode({ value: reply.value, bytes: reply.payload });
  };
}

function writeUtf8(send: <T>(op: LinuxOperation<T>) => T, path: string, content: string): void {
  const bytes = UTF8_ENCODE.encode(content);
  expect(send(compound.writeFile(path, 0o1101, 0o644, false, bytes))).toEqual({ kind: "complete", written: bytes.byteLength });
}

it("reduces cold module resolution IPC calls by >=70% over live Userspace Wasm with exact Node parity (OBL-09)", async () => {
  const f = await fixture();
  try {
    expect(call(f.runtime.instance, "oxidevm_userspace_run", 16, 0)).toBe(0);
    const send = immediateSender(f);
    for (const dir of [
      "/workspace/app",
      "/workspace/app/src",
      "/workspace/app/src/routes",
      "/workspace/app/node_modules",
      "/workspace/app/node_modules/@scope",
      "/workspace/app/node_modules/@scope/pkg",
      "/workspace/app/node_modules/@scope/pkg/dist",
      "/workspace/app/node_modules/@scope/pkg/dist/nested",
      "/workspace/app/node_modules/dep-a",
      "/workspace/app/node_modules/dep-a/lib",
      "/workspace/app/node_modules/dep-b",
    ]) {
      send(files.mkdir(dir));
    }
    writeUtf8(send, "/workspace/app/package.json", '{"name":"app","type":"module"}');
    writeUtf8(send, "/workspace/app/src/routes/home.js", "export const home = 1;");
    writeUtf8(send, "/workspace/app/node_modules/@scope/pkg/package.json", '{"name":"@scope/pkg","type":"commonjs"}');
    writeUtf8(send, "/workspace/app/node_modules/@scope/pkg/dist/nested/entry.js", "module.exports = 1;");
    writeUtf8(send, "/workspace/app/node_modules/dep-a/package.json", '{"name":"dep-a","main":"./lib/index"}');
    writeUtf8(send, "/workspace/app/node_modules/dep-a/lib/index.js", "module.exports = 'a';");
    writeUtf8(send, "/workspace/app/node_modules/dep-a/lib/helper.json", '{"ok":true}');
    writeUtf8(send, "/workspace/app/node_modules/dep-b/package.json", '{"name":"dep-b","exports":{".":"./esm.mjs"}}');
    writeUtf8(send, "/workspace/app/node_modules/dep-b/esm.mjs", "export const b = 2;");

    const identity = {
      generation: 1n,
      profile: "node24-bun1-v1",
      roots: [{ kind: "dependencies", path: "/workspace/app/node_modules" }],
      runtime: "node",
      moduleSearchPaths: [],
    } as const;

    function runWorkload(useBatched: boolean): { readonly ipcs: number; readonly resolved: readonly string[]; readonly formats: readonly string[] } {
      let ipcs = 0;
      const countedSend = <T>(op: LinuxOperation<T>): T => {
        ipcs += 1;
        return send(op);
      };
      const readFileSync = (path: string): string => {
        const res = countedSend(compound.readFile(path, 0));
        if (res.kind === "complete") return UTF8_DECODE.decode(res.bytes);
        if (res.kind === "error") {
          return nodeResult({ kind: "error", errno: res.errno, code: linuxErrnoCode(res.errno), syscall: "open", path, destination: null });
        }
        throw new Error("Unexpected fallback read");
      };
      const pathInfo = (path: string) => {
        try {
          const info = countedSend(files.pathInfo(path));
          return { path: info.path, mode: info.stat.mode };
        } catch (error) {
          if (error instanceof LinuxError) {
            return nodeResult({ kind: "error", errno: error.errno, code: linuxErrnoCode(error.errno), syscall: "stat", path, destination: null });
          }
          throw error;
        }
      };
      const moduleCandidates = useBatched
        ? { resolve: (candidates: readonly string[], opts?: Parameters<typeof compound.resolveModuleCandidates>[1]) => countedSend(compound.resolveModuleCandidates(candidates, opts)) }
        : undefined;
      const modules = createGuestModules(
        {
          readFileSync,
          statSync: () => { throw new Error("Unexpected statSync"); },
          realpathSync: () => { throw new Error("Unexpected realpathSync"); },
        },
        identity,
        undefined,
        useBatched ? undefined : pathInfo,
        [],
        undefined,
        undefined,
        moduleCandidates,
      );
      const queries: readonly (readonly [string, string, "require" | "import"])[] = [
        ["dep-a", "/workspace/app/node_modules/@scope/pkg/dist/nested/entry.js", "require"],
        ["dep-b", "/workspace/app/node_modules/@scope/pkg/dist/nested/entry.js", "import"],
        ["./helper", "/workspace/app/node_modules/dep-a/lib/index.js", "require"],
        ["dep-a", "/workspace/app/node_modules/dep-b/esm.mjs", "require"],
        ["dep-b", "/workspace/app/src/routes/home.js", "import"],
      ];
      const resolved = queries.map(([spec, parent, kind]) => modules.resolve(spec, parent, kind));
      const formats = [
        modules.read("/workspace/app/node_modules/@scope/pkg/dist/nested/entry.js").format,
        modules.read("/workspace/app/node_modules/dep-a/lib/index.js").format,
        modules.read("/workspace/app/node_modules/dep-b/esm.mjs").format,
        modules.read("/workspace/app/src/routes/home.js").format,
      ];
      return { ipcs, resolved, formats };
    }

    const legacy = runWorkload(false);
    const batched = runWorkload(true);
    expect(batched.resolved).toEqual(legacy.resolved);
    expect(batched.formats).toEqual(legacy.formats);
    const reduction = 1 - batched.ipcs / legacy.ipcs;
    expect(reduction).toBeGreaterThanOrEqual(0.7);
  } finally {
    await f.runtime.jitRuntime.dispose();
  }
});

it("invalidates mutable workspace caches on create, write, rename, and unlink via VFS mutation_generation (OBL-10)", async () => {
  const f = await fixture([], "vm");
  try {
    const { send } = operations(f);
    send(files.mkdir("/workspace/live"));
    send(files.mkdir("/workspace/live/sub"));
    writeUtf8(send, "/workspace/live/package.json", '{"type":"module"}');

    const chain = ["/workspace/live/sub/package.json", "/workspace/live/package.json"];
    const first = send(compound.resolveModuleCandidates(chain, { stopAtFirst: true, includeBytes: true }));
    expect(first.entries[0]).toEqual({ kind: "missing" });
    expect(first.entries[1]).toMatchObject({ kind: "file-bytes", canonical: "/workspace/live/package.json" });
    if (first.entries[1]?.kind === "file-bytes") {
      expect(UTF8_DECODE.decode(first.entries[1].bytes)).toBe('{"type":"module"}');
    }

    // Unchanged VFS: ifGeneration hits FILE_UNCHANGED with zero byte copy.
    const cached = send(compound.resolveModuleCandidates(chain, {
      stopAtFirst: true,
      includeBytes: true,
      ifGeneration: first.generation,
    }));
    expect(cached.generation).toBe(first.generation);
    expect(cached.entries[1]).toMatchObject({ kind: "file-unchanged", canonical: "/workspace/live/package.json" });

    // 1. Write mutation bumps generation and serves fresh bytes.
    writeUtf8(send, "/workspace/live/package.json", '{"type":"commonjs"}');
    const afterWrite = send(compound.resolveModuleCandidates(chain, {
      stopAtFirst: true,
      includeBytes: true,
      ifGeneration: first.generation,
    }));
    expect(afterWrite.generation).toBeGreaterThan(first.generation);
    expect(afterWrite.entries[1]?.kind).toBe("file-bytes");
    if (afterWrite.entries[1]?.kind === "file-bytes") {
      expect(UTF8_DECODE.decode(afterWrite.entries[1].bytes)).toBe('{"type":"commonjs"}');
    }

    // 2. Create mutation in closer directory shadows parent immediately.
    writeUtf8(send, "/workspace/live/sub/package.json", '{"type":"module"}');
    const afterCreate = send(compound.resolveModuleCandidates(chain, {
      stopAtFirst: true,
      includeBytes: true,
      ifGeneration: afterWrite.generation,
    }));
    expect(afterCreate.generation).toBeGreaterThan(afterWrite.generation);
    expect(afterCreate.entries).toHaveLength(1);
    expect(afterCreate.entries[0]).toMatchObject({ kind: "file-bytes", canonical: "/workspace/live/sub/package.json" });

    // 3. Rename mutation removes closer package.json and restores parent immediately.
    send(files.rename("/workspace/live/sub/package.json", "/workspace/live/sub/package.json.bak"));
    const afterRename = send(compound.resolveModuleCandidates(chain, {
      stopAtFirst: true,
      includeBytes: true,
      ifGeneration: afterCreate.generation,
    }));
    expect(afterRename.generation).toBeGreaterThan(afterCreate.generation);
    expect(afterRename.entries[0]).toEqual({ kind: "missing" });
    expect(afterRename.entries[1]).toMatchObject({ kind: "file-bytes", canonical: "/workspace/live/package.json" });

    // 4. Unlink mutation clears parent package.json immediately.
    send(files.unlink("/workspace/live/package.json"));
    const afterUnlink = send(compound.resolveModuleCandidates(chain, {
      stopAtFirst: true,
      includeBytes: true,
      ifGeneration: afterRename.generation,
    }));
    expect(afterUnlink.generation).toBeGreaterThan(afterRename.generation);
    expect(afterUnlink.entries).toEqual([{ kind: "missing" }, { kind: "missing" }]);

    // Verify OXJT 27 trace recorded compound-resolve-module cleanly.
    expect(call(f.runtime.instance, "oxidevm_userspace_js_trace")).toBe(0);
    const traceBytes = readFileRecord(f.runtime);
    expect(new DataView(traceBytes.buffer, traceBytes.byteOffset).getUint32(4, true)).toBe(27);
    const trace = decodeJSProcessTrace(traceBytes);
    const resolveEvents = trace.events.filter(event => event.operation.kind === "compound-resolve-module");
    expect(resolveEvents.length).toBeGreaterThanOrEqual(12);
  } finally {
    await f.runtime.jitRuntime.dispose();
  }
});

it("rejects skewed OXJR 6 and out-of-bounds ResolveModuleCandidates frames before sequence consumption", async () => {
  const f = await fixture();
  try {
    const validOp = compound.resolveModuleCandidates(["/tmp/a"]);
    const valid = encodeJSRequest(f.request, 1, validOp.number, validOp.payload);
    const bad = (bytes: Uint8Array) => {
      for (const submit of ["oxidevm_userspace_js_submit", "oxidevm_userspace_js_submit_immediate"]) {
        f.stage(bytes);
        expect(call(f.runtime.instance, submit, bytes.byteLength)).toBe(1);
        expect(f.completion()).toBeUndefined();
      }
    };
    // Skewed OXJR 6 version byte must fail loudly.
    const skewedV6 = valid.slice();
    skewedV6[4] = 6;
    bad(skewedV6);
    // Unknown flag bit, empty candidate list, >64 candidates, non-zero maxFileBytes without INCLUDE_BYTES, oversized maxFileBytes.
    bad(encodeJSRequest(f.request, 1, 65564, new Writer().u8(0b100).u32(0).u64(0n).u32(1).path("/tmp/a").finish()));
    bad(encodeJSRequest(f.request, 1, 65564, new Writer().u8(1).u32(0).u64(0n).u32(0).finish()));
    bad(encodeJSRequest(f.request, 1, 65564, new Writer().u8(1).u32(16).u64(0n).u32(1).path("/tmp/a").finish()));
    bad(encodeJSRequest(f.request, 1, 65564, new Writer().u8(3).u32(MAX_MODULE_INLINE_FILE_BYTES + 1).u64(0n).u32(1).path("/tmp/a").finish()));
    const tooMany = new Writer().u8(1).u32(0).u64(0n).u32(MAX_MODULE_CANDIDATES + 1);
    for (let i = 0; i <= MAX_MODULE_CANDIDATES; i += 1) tooMany.path(`/tmp/c${i}`);
    bad(encodeJSRequest(f.request, 1, 65564, tooMany.finish()));

    // Sequence 1 must still be unconsumed and succeed on a valid request!
    const { send } = operations(f);
    expect(send(validOp).entries).toEqual([{ kind: "missing" }]);
  } finally {
    await f.runtime.jitRuntime.dispose();
  }
});
