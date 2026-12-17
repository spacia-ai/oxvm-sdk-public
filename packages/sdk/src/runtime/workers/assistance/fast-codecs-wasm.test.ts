import assert from "node:assert/strict";
import * as nodeCrypto from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as nodeZlib from "node:zlib";
import { describe, expect, it, onTestFinished } from "vitest";
import { createAsyncContext } from "./async-context.ts";
import { createFastCodecsEngine, isFastDigestName } from "./fast-codecs-wasm.ts";
import { createCryptoKdf } from "./node-crypto-kdf.ts";
import { createCryptoMisc } from "./node-crypto-misc.ts";
import { createNodeStreamModule } from "./node-streams.ts";
import { createNodeZlibSync } from "./node-zlib.ts";
import { createNodeZlib } from "./node-zlib-stream.ts";
import { ProcessScheduler } from "./process-scheduler.ts";

const fastCodecsWasmPath = join(import.meta.dirname, "../../../../assets/codecs/fast-codecs.wasm");
const fastCodecsModule = new WebAssembly.Module(readFileSync(fastCodecsWasmPath));

function createScheduler() {
  const queue: (() => void)[] = [];
  return {
    enqueue(task: () => void): void { queue.push(task); },
    drain(): void {
      while (queue.length > 0) queue.shift()?.();
    },
  };
}

describe("fast-codecs Wasm engine", () => {
  it("matches Node zlib across all 7 sync modes, large multi-chunk inputs, dictionaries, and error cases", () => {
    const engine = createFastCodecsEngine(fastCodecsModule);
    const sync = createNodeZlibSync(engine.zlib);

    const payload = Buffer.alloc(1_048_576);
    for (let index = 0; index < payload.length; index++) payload[index] = (index * 31 + (index >>> 8)) & 0xff;

    for (const [encode, decode] of [
      ["deflateSync", "inflateSync"],
      ["deflateRawSync", "inflateRawSync"],
      ["gzipSync", "gunzipSync"],
    ] as const) {
      const fastCompressed = sync[encode](payload, { level: 6 });
      expect(nodeZlib[decode](fastCompressed).equals(payload)).toBe(true);
      const nativeCompressed = nodeZlib[encode](payload, { level: 6 });
      expect(Buffer.from(sync[decode](nativeCompressed)).equals(payload)).toBe(true);
      expect(Buffer.from(sync[decode](fastCompressed)).equals(payload)).toBe(true);
    }

    expect(Buffer.from(sync.unzipSync(nodeZlib.gzipSync(payload))).equals(payload)).toBe(true);
    expect(Buffer.from(sync.unzipSync(nodeZlib.deflateSync(payload))).equals(payload)).toBe(true);
    expect(Buffer.from(sync.gunzipSync(sync.gzipSync(""))).length).toBe(0);
    expect(Buffer.from(sync.inflateSync(nodeZlib.deflateSync(payload), { windowBits: 0 })).equals(payload)).toBe(true);

    // Concatenated gzip members + trailing zero bytes
    const concat = Buffer.concat([nodeZlib.gzipSync("alpha-"), nodeZlib.gzipSync("beta"), Buffer.alloc(4, 0)]);
    expect(sync.gunzipSync(concat).toString("utf8")).toBe("alpha-beta");
    expect(sync.unzipSync(concat).toString("utf8")).toBe("alpha-beta");

    // Dictionary round-trip + bad/missing dictionary errors
    const dictionary = Buffer.from("oxidevm-fast-codecs-dictionary");
    const dictInput = Buffer.from("oxidevm-fast-codecs-dictionary-payload-123456");
    const dictCompressed = sync.deflateSync(dictInput, { dictionary });
    expect(nodeZlib.inflateSync(dictCompressed, { dictionary }).equals(dictInput)).toBe(true);
    expect(Buffer.from(sync.inflateSync(dictCompressed, { dictionary })).equals(dictInput)).toBe(true);
    assert.throws(() => sync.inflateSync(dictCompressed), { code: "Z_NEED_DICT" });
    assert.throws(() => sync.inflateSync(dictCompressed, { dictionary: Buffer.from("wrong") }), { code: "Z_NEED_DICT" });

    // Bounds, truncation, and data corruption errors
    const compressedSmall = sync.deflateSync(Buffer.alloc(100_000, 97));
    assert.throws(() => sync.inflateSync(compressedSmall, { maxOutputLength: 99_999 }), { code: "ERR_BUFFER_TOO_LARGE" });
    expect(sync.inflateSync(compressedSmall, { maxOutputLength: 100_000 }).length).toBe(100_000);
    assert.throws(() => sync.inflateSync(compressedSmall.subarray(0, -2)), { code: "Z_BUF_ERROR" });
    assert.throws(() => sync.inflateSync(Buffer.from("not-zlib")), { code: "Z_DATA_ERROR" });
    assert.throws(() => sync.gunzipSync(Buffer.alloc(0)), { code: "Z_BUF_ERROR" });

    const partial = nodeZlib.deflateSync(dictInput).subarray(0, -4);
    expect(Buffer.from(sync.inflateSync(partial, { finishFlush: nodeZlib.constants.Z_SYNC_FLUSH })).equals(dictInput)).toBe(true);
  });

  it("streams gzip/gunzip chunks, reset, and _processChunk through fast-codecs", async () => {
    const engine = createFastCodecsEngine(fastCodecsModule);
    const context = createAsyncContext();
    const failures: unknown[] = [];
    const scheduler = new ProcessScheduler(context, error => { failures.push(error); });
    const streams = createNodeStreamModule(context, () => () => undefined, scheduler.nextTick);
    onTestFinished(() => { streams.restore(); scheduler.dispose(); expect(failures).toEqual([]); });
    const zlib = createNodeZlib(context, scheduler, engine.zlib);

    const payload = Buffer.alloc(400_000);
    for (let index = 0; index < payload.length; index++) payload[index] = index & 0xff;

    const gzip = zlib.createGzip();
    const gunzip = zlib.createGunzip();
    const outChunks: Uint8Array[] = [];
    const done = new Promise<void>((resolve, reject) => {
      gzip.on("error", reject);
      gunzip.on("error", reject);
      gunzip.on("end", () => resolve());
    });
    gzip.on("data", (chunk: unknown) => {
      if (chunk instanceof Uint8Array) gunzip.write(chunk);
    });
    gzip.on("end", () => { gunzip.end(); });
    gunzip.on("data", (chunk: unknown) => {
      if (chunk instanceof Uint8Array) outChunks.push(chunk);
    });
    for (let offset = 0; offset < payload.length; offset += 65_536) {
      gzip.write(payload.subarray(offset, offset + 65_536));
    }
    gzip.end();
    await done;
    expect(Buffer.concat(outChunks).equals(payload)).toBe(true);

    const deflater = zlib.createDeflate();
    deflater.reset();
    const processed = deflater._processChunk(Buffer.from("reset-check"), nodeZlib.constants.Z_FINISH);
    expect(nodeZlib.inflateSync(processed).toString("utf8")).toBe("reset-check");
  });

  it("matches Node SHA-1/SHA-2, HMAC, hash(), and PBKDF2 bit-for-bit", () => {
    const engine = createFastCodecsEngine(fastCodecsModule);
    const scheduler = createScheduler();
    const ports = { retain: () => () => undefined, dispatch: (callback: () => void) => { scheduler.enqueue(callback); } };
    const misc = createCryptoMisc(ports, { fastCrypto: engine.crypto });
    const kdf = createCryptoKdf(ports, { fastCrypto: engine.crypto });

    const big = Buffer.alloc(600_000, 65);
    const algorithms = ["sha1", "sha224", "sha256", "sha384", "sha512", "sha512-224", "sha512-256"] as const;
    for (const alg of algorithms) {
      expect(isFastDigestName(alg)).toBe(true);
      const expected = nodeCrypto.createHash(alg).update(big).digest("hex");
      const h = misc.createHash(alg);
      h.update(big.subarray(0, 123_456));
      const cloned = h.copy();
      h.update(big.subarray(123_456));
      cloned.update(big.subarray(123_456));
      expect(h.digest("hex")).toBe(expected);
      expect(cloned.digest("hex")).toBe(expected);
      expect(misc.hash(alg, big, "hex")).toBe(expected);

      // HMAC with short key and key > SCRATCH_IN_BYTES
      for (const key of [Buffer.from("secret-key"), Buffer.alloc(300_000, 0x33)]) {
        const expectedMac = nodeCrypto.createHmac(alg, key).update(big.subarray(0, 70_000)).digest("hex");
        const mac = misc.createHmac(alg, key).update(big.subarray(0, 30_000)).update(big.subarray(30_000, 70_000)).digest("hex");
        expect(mac).toBe(expectedMac);
      }

      // PBKDF2 sync & async
      const expectedDk = nodeCrypto.pbkdf2Sync("password", "salt", 256, 48, alg);
      expect(Buffer.from(kdf.pbkdf2Sync("password", "salt", 256, 48, alg)).equals(expectedDk)).toBe(true);
    }

    // PBKDF2 with inputs larger than scratch buffer
    const bigPass = Buffer.alloc(200_000, 0x50);
    const bigSalt = Buffer.alloc(200_000, 0x53);
    const expectedBigDk = nodeCrypto.pbkdf2Sync(bigPass, bigSalt, 2, 64, "sha256");
    expect(Buffer.from(kdf.pbkdf2Sync(bigPass, bigSalt, 2, 64, "sha256")).equals(expectedBigDk)).toBe(true);

    // Async PBKDF2 callback
    let asyncResult: Buffer | undefined;
    kdf.pbkdf2("password", "salt", 100, 32, "sha256", (error: unknown, derived: unknown) => {
      expect(error).toBeNull();
      if (derived instanceof Uint8Array) asyncResult = Buffer.from(derived);
    });
    scheduler.drain();
    expect(asyncResult?.equals(nodeCrypto.pbkdf2Sync("password", "salt", 100, 32, "sha256"))).toBe(true);
  });
});
