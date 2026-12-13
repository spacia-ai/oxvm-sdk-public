import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as nodeZlib from "node:zlib";
import { Buffer } from "buffer";
import { describe, expect, it } from "vitest";
import { createAsyncContext } from "./async-context.ts";
import { createFastZstd } from "./zstd-codec.ts";
import { nodeZlib as assistanceZlib } from "./node-zlib.ts";

const require = createRequire(import.meta.url);
const zstdWasmPath = require.resolve("@tootallnate/zstd-wasm/zstd.wasm");
const zstdModule = new WebAssembly.Module(readFileSync(zstdWasmPath));

function setup() {
  const context = createAsyncContext();
  const scheduler = { enqueue: (fn: () => void) => { queueMicrotask(fn); } };
  let active = 0;
  const retain = () => {
    active += 1;
    return () => { active -= 1; };
  };
  return {
    zstd: createFastZstd(zstdModule, context, scheduler, retain),
    getActive: () => active,
  };
}

describe("node:zlib Zstd fast path", () => {
  it("exposes all Node 24 ZSTD_* constants on zlib.constants", () => {
    expect(assistanceZlib.constants.ZSTD_e_continue).toBe(0);
    expect(assistanceZlib.constants.ZSTD_e_flush).toBe(1);
    expect(assistanceZlib.constants.ZSTD_e_end).toBe(2);
    expect(assistanceZlib.constants.ZSTD_c_compressionLevel).toBe(100);
    expect(assistanceZlib.constants.ZSTD_CLEVEL_DEFAULT).toBe(3);
    expect(assistanceZlib.constants.ZSTD_error_prefix_unknown).toBe(10);
    expect(assistanceZlib.constants.ZSTD_error_corruption_detected).toBe(20);
  });

  it("round-trips sync, async, and cross-interoperates with real Node 24 zlib.zstd*", async () => {
    const { zstd, getActive } = setup();
    const payload = Buffer.from("OxVM Zstandard fast-path verification payload! ".repeat(500));

    // Sync round-trip and real Node 24 interop.
    const compressed = zstd.zstdCompressSync(payload);
    expect(compressed.byteLength).toBeLessThan(payload.byteLength / 10);
    expect(zstd.zstdDecompressSync(compressed).equals(payload)).toBe(true);
    expect(nodeZlib.zstdDecompressSync(compressed).equals(payload)).toBe(true);

    // Decompress frames produced by real Node 24 at different levels.
    const nodeCompressed = nodeZlib.zstdCompressSync(payload, { params: { [nodeZlib.constants.ZSTD_c_compressionLevel]: 9 } });
    expect(zstd.zstdDecompressSync(nodeCompressed).equals(payload)).toBe(true);

    // Custom compression level param.
    const high = zstd.zstdCompressSync(payload, { params: { [assistanceZlib.constants.ZSTD_c_compressionLevel]: 12 } });
    expect(nodeZlib.zstdDecompressSync(high).equals(payload)).toBe(true);

    // Empty input edge cases.
    const emptyCompressed = zstd.zstdCompressSync(Buffer.alloc(0));
    expect(zstd.zstdDecompressSync(emptyCompressed).byteLength).toBe(0);
    expect(zstd.zstdDecompressSync(Buffer.alloc(0)).byteLength).toBe(0);

    // Async callback path retains/releases activity cleanly.
    const asyncCompressed = await new Promise<Buffer>((resolve, reject) => {
      zstd.zstdCompress(payload, (error: Error | null, result?: Buffer) => {
        if (error !== null || result === undefined) reject(error ?? new Error("Missing result"));
        else resolve(result);
      });
    });
    const asyncDecompressed = await new Promise<Buffer>((resolve, reject) => {
      zstd.zstdDecompress(asyncCompressed, (error: Error | null, result?: Buffer) => {
        if (error !== null || result === undefined) reject(error ?? new Error("Missing result"));
        else resolve(result);
      });
    });
    expect(asyncDecompressed.equals(payload)).toBe(true);
    expect(getActive()).toBe(0);
  });

  it("supports streaming ZstdCompress and ZstdDecompress with flush and concurrent streams", async () => {
    const { zstd } = setup();
    const parts = Array.from({ length: 12 }, (_, idx) => Buffer.from(`chunk-${String(idx)}:${"x".repeat(4096)}\n`));
    const expected = Buffer.concat(parts);

    const runStream = async (level: number): Promise<Buffer> => {
      const comp = zstd.createZstdCompress({ params: { [assistanceZlib.constants.ZSTD_c_compressionLevel]: level } });
      const decomp = zstd.createZstdDecompress();
      const out: Buffer[] = [];
      const done = new Promise<Buffer>((resolve, reject) => {
        decomp.on("data", (chunk: unknown) => {
          if (chunk instanceof Uint8Array) out.push(Buffer.from(chunk));
        });
        decomp.on("end", () => { resolve(Buffer.concat(out)); });
        decomp.on("error", reject);
        comp.on("error", reject);
      });
      comp.pipe(decomp);
      for (let i = 0; i < parts.length; i += 1) {
        comp.write(parts[i]);
        if (i === 5) {
          await new Promise<void>((resolve, reject) => {
            comp.flush(assistanceZlib.constants.ZSTD_e_flush, error => { if (error) reject(error); else resolve(); });
          });
        }
      }
      comp.end();
      const result = await done;
      expect(comp.bytesWritten).toBe(expected.byteLength);
      return result;
    };

    const [a, b] = await Promise.all([runStream(1), runStream(6)]);
    expect(a.equals(expected)).toBe(true);
    expect(b.equals(expected)).toBe(true);
  });

  it("reports corruption, maxOutputLength, and unqualified option refusals explicitly", () => {
    const { zstd } = setup();
    expect(() => zstd.zstdDecompressSync(Buffer.from([0xde, 0xad, 0xbe, 0xef])))
      .toThrow(expect.objectContaining({ code: "ZSTD_error_prefix_unknown" }));
    const compressed = zstd.zstdCompressSync(Buffer.from("a".repeat(1024)));
    expect(() => zstd.zstdDecompressSync(compressed, { maxOutputLength: 32 }))
      .toThrow(expect.objectContaining({ name: "RangeError", code: "ERR_BUFFER_TOO_LARGE" }));
    expect(() => zstd.zstdCompressSync(Buffer.from("hi"), { info: true }))
      .toThrow(/unavailable/u);
    expect(() => zstd.zstdCompressSync(Buffer.from("hi"), { dictionary: Buffer.from("dict") }))
      .toThrow(/unavailable/u);
    expect(() => zstd.zstdCompressSync(Buffer.from("hi"), { params: { [assistanceZlib.constants.ZSTD_c_checksumFlag]: 1 } }))
      .toThrow(/unavailable/u);
  });
});
