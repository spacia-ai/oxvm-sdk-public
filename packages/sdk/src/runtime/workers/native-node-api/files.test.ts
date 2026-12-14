import { expect, it } from "vitest";
import { LinuxError, type LinuxOperation } from "../../js-process/codec.js";
import { createNativeFileService, nativeModulePathInfo } from "./files.js";
import { encodeAddress } from "../../js-process/sockets.js";

it("cancels a pending connect through Rust and closes its descriptor without the aborted signal", async () => {
  const abort = new AbortController(), submitted: { number: number; signal: AbortSignal | undefined }[] = [];
  const service = createNativeFileService({
    sync() { throw new Error("Unexpected synchronous request"); },
    call(operation, signal) {
      submitted.push({ number: operation.number, signal });
      if (operation.number === 41) return Promise.resolve(operation.decode({ value: 8n, bytes: new Uint8Array() }));
      if (operation.number === 42) return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => { reject(new LinuxError(125)); }, { once: true });
        abort.abort();
      });
      if (operation.number === 3) {
        expect(signal).toBeUndefined();
        return Promise.resolve(operation.decode({ value: 0n, bytes: new Uint8Array() }));
      }
      throw new Error(`Unexpected operation ${operation.number}`);
    },
  });
  const result = await service.call({ kind: "socket-connect-local", address: { address: "::1", port: 8080 } }, abort.signal);
  expect(result).toMatchObject({ kind: "error", errno: 125, code: "ECANCELED" });
  expect(submitted.map(request => request.number)).toEqual([41, 42, 3]);
  expect(submitted.slice(0, 2).every(request => request.signal === abort.signal)).toBe(true);
});

it.each([[2, "ENOENT"], [20, "ENOTDIR"], [13, "EACCES"]])("maps combined module metadata errno %s into the existing Node error contract", (errno, code) => {
  const client = { sync() { throw new LinuxError(errno); } };
  let failure: unknown;
  try { nativeModulePathInfo(client, "./missing/package.json"); } catch (error) { failure = error; }
  expect(failure).toMatchObject({ code, errno: -errno, syscall: "stat", path: "./missing/package.json" });
  const failed = new Error("transport retired");
  expect(() => nativeModulePathInfo({ sync() { throw failed; } }, "path")).toThrow(failed);
});

it("retains EPROTONOSUPPORT as a Linux errno in both socket option call styles", async () => {
  const service = createNativeFileService({ sync() { throw new LinuxError(93); }, call() { return Promise.reject(new LinuxError(93)); } });
  const request = { kind: "socket-nodelay", fd: 7, enabled: true } as const;
  const expected = { kind: "error", errno: 93, code: "EPROTONOSUPPORT", syscall: "socket-nodelay", path: null, destination: null };
  expect(service.callSync(request)).toEqual(expected);
  expect(await service.call(request)).toEqual(expected);
});

it("shares positioned I/O framing between async and sync calls and retains Linux errors", async () => {
  const submitted: LinuxOperation<unknown>[] = [];
  const service = createNativeFileService({
    sync(operation) { submitted.push(operation); return operation.decode({ value: 3n, bytes: Uint8Array.of(65, 66, 67) }); },
    call(operation) { submitted.push(operation); if (operation.number === 90) return Promise.reject(new LinuxError(13)); return Promise.resolve(operation.decode({ value: 3n, bytes: Uint8Array.of(65, 66, 67) })); },
  });
  const request = { kind: "read", fd: 8, length: 8, offset: 17n } as const;
  expect(service.callSync(request)).toEqual({ kind: "data", bytes: Uint8Array.of(65, 66, 67) });
  expect(await service.call(request)).toEqual({ kind: "data", bytes: Uint8Array.of(65, 66, 67) });
  expect(submitted.map(operation => operation.number)).toEqual([17, 17]);
  expect(submitted[0]?.payload).toEqual(submitted[1]?.payload);
  expect(await service.call({ kind: "chmod", path: "./private", mode: 0o600 })).toMatchObject({ kind: "error", errno: 13, code: "EACCES", path: "./private" });
});

it("keeps nontruncating write-create private to the native adapter", async () => {
  const flags: bigint[] = [];
  const service = createNativeFileService({
    sync(operation) { const view = new DataView(operation.payload.buffer, operation.payload.byteOffset, operation.payload.byteLength); flags.push(view.getBigUint64(operation.payload.length - 16, true)); return operation.decode({ value: 8n, bytes: new Uint8Array() }); },
    call(operation) { const view = new DataView(operation.payload.buffer, operation.payload.byteOffset, operation.payload.byteLength); flags.push(view.getBigUint64(operation.payload.length - 16, true)); return Promise.resolve(operation.decode({ value: 8n, bytes: new Uint8Array() })); },
  });
  const request = { kind: "open", path: "output", flags: 10, mode: 0o600 } as const;
  expect(service.callSync(request)).toEqual({ kind: "opened", fd: 8 });
  expect(await service.call(request)).toEqual({ kind: "opened", fd: 8 });
  expect(flags).toEqual([0o101n, 0o101n]);
});

it.each([false, true])("reports accepted peers and only treats ENOTCONN as a listener (async=%s)", async asynchronous => {
  let failure: Error | undefined;
  const local = { family: "ipv4", address: "127.0.0.1", port: 3000 } as const;
  const peer = { family: "ipv4", address: "127.0.0.1", port: 4567 } as const;
  function reply<Result>(operation: LinuxOperation<Result>): Result {
    if (operation.number === 52 && failure !== undefined) throw failure;
    expect([51, 52]).toContain(operation.number);
    const address = encodeAddress(operation.number === 51 ? local : peer), bytes = new Uint8Array(132);
    bytes.set(address); new DataView(bytes.buffer).setUint32(128, address.length, true);
    return operation.decode({ value: 0n, bytes });
  }
  const service = createNativeFileService({ sync: reply, call: operation => Promise.resolve().then(() => reply(operation)) });
  const query = () => asynchronous ? service.call({ kind: "socket-address", fd: 8 }) : Promise.resolve(service.callSync({ kind: "socket-address", fd: 8 }));
  const result = await query();
  expect(result).toEqual({ kind: "socket", fd: 8, local: { address: local.address, port: local.port }, peer: { address: peer.address, port: peer.port } });
  failure = new LinuxError(107);
  expect(await query()).toEqual({ ...result, peer: null });
  failure = new LinuxError(9);
  expect(await query()).toMatchObject({ kind: "error", errno: 9, code: "EBADF" });
  failure = new Error("transport lost");
  await expect(Promise.resolve().then(query)).rejects.toBe(failure);
});

it("sets file times through utimensat_at: the path, the link itself, or the descriptor with AT_EMPTY_PATH", async () => {
  const submitted: LinuxOperation<unknown>[] = [];
  const service = createNativeFileService({
    sync(operation) { submitted.push(operation); return operation.decode({ value: 0n, bytes: new Uint8Array() }); },
    call(operation) { submitted.push(operation); return Promise.resolve(operation.decode({ value: 0n, bytes: new Uint8Array() })); },
  });
  const u64 = (value: bigint) => { const bytes = new Uint8Array(8); new DataView(bytes.buffer).setBigUint64(0, BigInt.asUintN(64, value), true); return [...bytes]; };
  const path = (value: string) => { const text = new TextEncoder().encode(value); return [text.length, 0, 0, 0, ...text]; };
  const AT_FDCWD = u64(-100n), UTIME_NOW = 0x3fff_ffffn, UTIME_OMIT = 0x3fff_fffen;
  expect(service.callSync({ kind: "utime", path: "./file", atime: 1_123_456_789n, mtime: -1n })).toEqual({ kind: "unit" });
  expect(await service.call({ kind: "lutime", path: "/link", atime: "now", mtime: "omit" })).toEqual({ kind: "unit" });
  expect(service.callSync({ kind: "futime", fd: 7, atime: 7_250_000_000n, mtime: 8_750_000_000n })).toEqual({ kind: "unit" });
  expect(submitted.map(operation => operation.number)).toEqual([65551, 65551, 65551]);
  expect(submitted.map(operation => [...operation.payload])).toEqual([
    [...AT_FDCWD, ...path("./file"), ...u64(1n), ...u64(123_456_789n), ...u64(-1n), ...u64(999_999_999n), ...u64(0n)],
    [...AT_FDCWD, ...path("/link"), ...u64(0n), ...u64(UTIME_NOW), ...u64(0n), ...u64(UTIME_OMIT), ...u64(0x100n)],
    [...u64(7n), ...path(""), ...u64(7n), ...u64(250_000_000n), ...u64(8n), ...u64(750_000_000n), ...u64(0x1000n)],
  ]);
});

it("reports a refused file time by Node's syscall name, with the path the caller spelled", async () => {
  const service = createNativeFileService({ sync() { throw new LinuxError(2); }, call() { return Promise.reject(new LinuxError(9)); } });
  expect(service.callSync({ kind: "lutime", path: "gone", atime: 0n, mtime: 0n })).toEqual({ kind: "error", errno: 2, code: "ENOENT", syscall: "lutime", path: "gone", destination: null });
  expect(await service.call({ kind: "futime", fd: 999, atime: 0n, mtime: 0n })).toEqual({ kind: "error", errno: 9, code: "EBADF", syscall: "futime", path: null, destination: null });
});

it("serves readdir via compound ReadDir (65562) and streams fallback getdents + close when partial", async () => {
  const dirent = (name: string, type: number): Uint8Array => {
    const encoded = new TextEncoder().encode(name);
    const length = Math.ceil((19 + encoded.byteLength + 1) / 8) * 8;
    const record = new Uint8Array(length);
    const view = new DataView(record.buffer);
    view.setBigUint64(0, 1n, true); view.setBigUint64(8, 1n, true); view.setUint16(16, length, true); view.setUint8(18, type);
    record.set(encoded, 19);
    return record;
  };
  const d1 = dirent("a.txt", 8), d2 = dirent("b.txt", 8), dot = dirent(".", 4);
  const first = new Uint8Array(1 + dot.byteLength + d1.byteLength);
  first[0] = 1; first.set(dot, 1); first.set(d1, 1 + dot.byteLength);
  const submitted: number[] = [];
  let getdentsCalls = 0;
  function reply<Result>(operation: LinuxOperation<Result>): Result {
    submitted.push(operation.number);
    if (operation.number === 65562) return operation.decode({ value: 5n, bytes: first });
    if (operation.number === 217) {
      return operation.decode(getdentsCalls++ === 0 ? { value: BigInt(d2.byteLength), bytes: d2 } : { value: 0n, bytes: new Uint8Array() });
    }
    if (operation.number === 3) return operation.decode({ value: 0n, bytes: new Uint8Array() });
    throw new Error(`Unexpected operation ${operation.number}`);
  }
  const service = createNativeFileService({ sync: reply, call: operation => Promise.resolve().then(() => reply(operation)) });
  expect(service.callSync({ kind: "readdir", path: "/tmp/dir" })).toEqual({ kind: "names", names: ["a.txt", "b.txt"] });
  expect(submitted).toEqual([65562, 217, 217, 3]);
  getdentsCalls = 0; submitted.length = 0;
  expect(await service.call({ kind: "readdir-entries", path: "/tmp/dir" })).toEqual({
    kind: "entries",
    entries: [{ name: "a.txt", mode: 8 << 12 }, { name: "b.txt", mode: 8 << 12 }],
  });
  expect(submitted).toEqual([65562, 217, 217, 3]);
});


it.each([5, 125])("preserves getdents error %i when closing its transferred descriptor also fails", async errno => {
  const submitted: number[] = [];
  const abort = new AbortController();
  const service = createNativeFileService({
    sync() { throw new Error("unexpected synchronous request"); },
    call(operation, signal) {
      submitted.push(operation.number);
      if (operation.number === 65562) return Promise.resolve(operation.decode({ value: 8n, bytes: Uint8Array.of(1) }));
      if (operation.number === 217) {
        expect(signal).toBe(abort.signal);
        if (errno === 125) abort.abort();
        return Promise.reject(new LinuxError(errno));
      }
      expect(operation.number).toBe(3);
      expect(signal).toBeUndefined();
      return Promise.reject(new LinuxError(9));
    },
  });
  const result = await service.call({ kind: "readdir", path: "/tmp/dir" }, abort.signal);
  expect(submitted).toEqual([65562, 217, 3]);
  expect(result).toMatchObject({ kind: "error", errno });
});
