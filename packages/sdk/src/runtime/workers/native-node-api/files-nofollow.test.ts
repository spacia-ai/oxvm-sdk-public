import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LinuxError, type LinuxOperation, Reader } from "../../js-process/codec.js";
import { createAsyncContext } from "../assistance/async-context.js";
import { createAsyncFiles, createSyncFiles } from "../assistance/node-files.js";
import { createNativeFileService } from "./files.js";

const modes = { copy: 10, noFollow: true } as const;
const noFollow = 0o400000;
const truncate = 0o1101;

function fixture() {
  const requests: { path: string; flags: number; mode: number }[] = [];
  function open<T>(operation: LinuxOperation<T>): T {
    if (operation.number !== 2) throw new Error("Expected a single Linux open");
    const reader = new Reader(operation.payload);
    const path = new TextDecoder().decode(reader.blob(4095)), flags = Number(reader.u64()), mode = Number(reader.u64());
    reader.end();
    requests.push({ path, flags, mode });
    let fd: number;
    try { fd = openSync(path, flags, mode); }
    catch (error) {
      if (!(error instanceof Error) || !("errno" in error) || typeof error.errno !== "number") throw error;
      throw new LinuxError(-error.errno);
    }
    try { return operation.decode({ value: BigInt(fd), bytes: new Uint8Array() }); }
    finally { closeSync(fd); }
  }
  const linux = createNativeFileService({ sync: open, call: operation => Promise.resolve().then(() => open(operation)) });
  return {
    requests,
    sync: createSyncFiles(request => linux.callSync(request), () => "/", modes),
    async: createAsyncFiles(request => linux.call(request), () => "/", createAsyncContext(), () => () => {}, undefined, { openModes: modes }),
    system: createSyncFiles(request => linux.callSync(request), () => "/"),
  };
}

describe("native Node O_NOFOLLOW", () => {
  it("passes create and truncate through one atomic open and never truncates a final symlink", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oxidevm-open-"));
    try {
      const { requests, sync, async } = fixture(), path = join(dir, "target"), link = join(dir, "link");
      const flags = noFollow | truncate;
      writeFileSync(path, "keep");
      symlinkSync(path, link);
      expect(() => sync.openSync(link, flags, 0o600)).toThrow(expect.objectContaining({ code: "ELOOP", errno: -40 }));
      await expect(async.promises.open(link, noFollow)).rejects.toMatchObject({ code: "ELOOP", errno: -40 });
      expect(readFileSync(path, "utf8")).toBe("keep");
      await new Promise<void>((resolve, reject) => {
        async.open(path, flags, 0o640, (error: unknown) => { if (error !== null && error !== undefined) reject(error instanceof Error ? error : new Error("open failed")); else resolve(); });
      });
      expect(readFileSync(path).length).toBe(0);
      const file = join(dir, "new");
      expect(sync.openSync(file, flags, 0o600)).toBeGreaterThanOrEqual(0);
      expect(readFileSync(file).length).toBe(0);
      await expect(async.promises.open(link, flags | 0o200)).rejects.toMatchObject({ code: "EEXIST" });
      expect(requests).toEqual([
        { path: link, flags, mode: 0o600 }, { path: link, flags: noFollow, mode: 0o666 },
        { path, flags, mode: 0o640 }, { path: file, flags, mode: 0o600 }, { path: link, flags: flags | 0o200, mode: 0o666 },
      ]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("does not send unnegotiated or unsupported flags or a directory preflight", () => {
    const { requests, system, sync } = fixture();
    for (const flags of [noFollow | 0o200000, noFollow | 0o4000, noFollow | 1, noFollow | 0o40000]) {
      expect(() => sync.openSync("link", flags)).toThrow(/not supported/u);
    }
    for (const flags of [noFollow, noFollow | truncate]) expect(() => system.openSync("link", flags)).toThrow(/not supported/u);
    expect(requests).toEqual([]);
  });
});
