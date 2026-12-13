import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, dirname } from "node:path";
import * as native from "node:zlib";
import { Buffer } from "buffer";
import { expect, it, onTestFinished } from "vitest";
import { createAsyncContext } from "./async-context.ts";
import { createFastBrotli } from "./brotli-codec.ts";
import { createNodeStreamModule } from "./node-streams.ts";
import { ProcessScheduler } from "./process-scheduler.ts";

const require = createRequire(import.meta.url);
const brotliWasmPath = join(dirname(require.resolve("brotli-wasm")), "pkg.web/brotli_wasm_bg.wasm");
const brotliModule = new WebAssembly.Module(readFileSync(brotliWasmPath));

function fixture() {
  const context = createAsyncContext();
  const failures: unknown[] = [];
  let references = 0;
  const scheduler = new ProcessScheduler(context, error => { failures.push(error); });
  const retain = () => { references++; return () => { references--; }; };
  const streams = createNodeStreamModule(context, retain, scheduler.nextTick);
  onTestFinished(() => { streams.restore(); scheduler.dispose(); expect(failures).toEqual([]); });
  return {
    context,
    brotli: createFastBrotli(brotliModule, context, scheduler, retain),
    get references() { return references; },
  };
}

it("interoperates byte-for-byte with Node 24 brotliCompressSync and brotliDecompressSync across qualities", () => {
  const f = fixture();
  const samples = [
    Buffer.alloc(0),
    Buffer.from("hello brotli"),
    Buffer.from("OxideVM fast-path Brotli 世界 0123456789\n".repeat(2500)),
  ];
  for (const sample of samples) {
    for (const quality of [0, 4, 6, 11]) {
      const encoded = f.brotli.brotliCompressSync(sample, { params: { [native.constants.BROTLI_PARAM_QUALITY]: quality } });
      expect(Buffer.isBuffer(encoded)).toBe(true);
      expect(Buffer.from(native.brotliDecompressSync(encoded)).equals(sample)).toBe(true);
      const nativeEncoded = native.brotliCompressSync(sample, { params: { [native.constants.BROTLI_PARAM_QUALITY]: quality } });
      const decoded = f.brotli.brotliDecompressSync(nativeEncoded);
      expect(Buffer.isBuffer(decoded)).toBe(true);
      expect(decoded.equals(sample)).toBe(true);
    }
  }
});

it("enforces maxOutputLength, rejects truncated/invalid streams, and validates Brotli params", () => {
  const f = fixture();
  const payload = Buffer.alloc(100_000, 65);
  const compressed = native.brotliCompressSync(payload);
  expect(() => f.brotli.brotliDecompressSync(compressed, { maxOutputLength: 99_999 })).toThrow(expect.objectContaining({ code: "ERR_BUFFER_TOO_LARGE" }));
  expect(f.brotli.brotliDecompressSync(compressed, { maxOutputLength: 100_000 }).length).toBe(100_000);
  expect(() => f.brotli.brotliDecompressSync(compressed.subarray(0, 4))).toThrow(expect.objectContaining({ code: "Z_BUF_ERROR" }));
  expect(() => f.brotli.brotliDecompressSync(Buffer.from("not-valid-brotli"))).toThrow();
  expect(() => f.brotli.brotliCompressSync("hi", { params: { 99: 1 } })).toThrow(expect.objectContaining({ code: "ERR_BROTLI_INVALID_PARAM" }));
  expect(() => f.brotli.brotliDecompressSync(compressed, { params: { 2: 1 } })).toThrow(expect.objectContaining({ code: "ERR_ZLIB_INITIALIZATION_FAILED" }));
});

it("runs async brotliCompress/brotliDecompress preserving AsyncLocalStorage and event-loop retention", async () => {
  const f = fixture();
  const store = new f.context.AsyncLocalStorage<string>();
  const input = Buffer.from("async brotli payload ".repeat(500));
  const compressed = await store.run("compress-ctx", () => new Promise<Buffer>((resolve, reject) => {
    f.brotli.brotliCompress(input, { params: { [native.constants.BROTLI_PARAM_QUALITY]: 4 } }, (error: unknown, data: unknown) => {
      if (error !== null) { reject(error instanceof Error ? error : new Error("Unexpected Brotli error")); return; }
      expect(store.getStore()).toBe("compress-ctx");
      if (!Buffer.isBuffer(data)) { reject(new Error("Expected Buffer")); return; }
      resolve(data);
    });
  }));
  const decompressed = await store.run("decompress-ctx", () => new Promise<Buffer>((resolve, reject) => {
    f.brotli.brotliDecompress(compressed, (error: unknown, data: unknown) => {
      if (error !== null) { reject(error instanceof Error ? error : new Error("Unexpected Brotli error")); return; }
      expect(store.getStore()).toBe("decompress-ctx");
      if (!Buffer.isBuffer(data)) { reject(new Error("Expected Buffer")); return; }
      resolve(data);
    });
  }));
  expect(decompressed.equals(input)).toBe(true);
  expect(f.references).toBe(0);
});

it("streams createBrotliCompress and createBrotliDecompress in-process matching Node 24 output", async () => {
  const f = fixture();
  const input = Buffer.from("streaming brotli chunk 世界\n".repeat(4000));
  const encoder = f.brotli.createBrotliCompress({ params: { [native.constants.BROTLI_PARAM_QUALITY]: 4 } });
  const encodedChunks: Buffer[] = [];
  encoder.on("data", (chunk: unknown) => {
    if (!(chunk instanceof Uint8Array)) throw new Error("Expected bytes");
    encodedChunks.push(Buffer.from(chunk));
  });
  const encodedDone = new Promise<void>((resolve, reject) => {
    encoder.on("error", reject);
    encoder.on("end", () => { resolve(); });
  });
  for (let offset = 0; offset < input.length; offset += 8192) {
    encoder.write(input.subarray(offset, offset + 8192));
  }
  encoder.end();
  await encodedDone;
  const encoded = Buffer.concat(encodedChunks);
  expect(Buffer.from(native.brotliDecompressSync(encoded)).equals(input)).toBe(true);
  expect(encoder.bytesWritten).toBe(input.length);

  const decoder = f.brotli.createBrotliDecompress();
  const decodedChunks: Buffer[] = [];
  decoder.on("data", (chunk: unknown) => {
    if (!(chunk instanceof Uint8Array)) throw new Error("Expected bytes");
    decodedChunks.push(Buffer.from(chunk));
  });
  const decodedDone = new Promise<void>((resolve, reject) => {
    decoder.on("error", reject);
    decoder.on("end", () => { resolve(); });
  });
  for (let offset = 0; offset < encoded.length; offset += 512) {
    decoder.write(encoded.subarray(offset, offset + 512));
  }
  decoder.end();
  await decodedDone;
  expect(Buffer.concat(decodedChunks).equals(input)).toBe(true);
});
