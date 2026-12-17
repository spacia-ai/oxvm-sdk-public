import { Buffer } from "buffer";
import { Z_OK, Z_STREAM_END, Z_NEED_DICT, Z_BUF_ERROR, Z_FINISH } from "pako";
import type { FastZlibEngine } from "./fast-codecs-wasm.ts";
import { unavailableNodeApi } from "./node-capability.ts";
import { crc32 } from "./node-zlib-crc32.ts";
import { ZlibCodec, compressionBytes, compressionLimit, type CompressionMode } from "./zlib-codec.ts";

/** Synchronous calls drain the same codec used by streaming operations. */
function compress(mode: CompressionMode, value: unknown, options?: unknown, fastZlib?: FastZlibEngine): Buffer {
  const input = compressionBytes(value);
  const codec = new ZlibCodec(mode, options, `zlib.${mode}Sync`, { ...(fastZlib === undefined ? {} : { fastZlib }), sync: true });
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (const chunk of codec.write(input, codec.finishFlush)) {
      length += chunk.length;
      if (length > codec.maxOutputLength) throw compressionLimit(codec.maxOutputLength);
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, length);
  } finally { codec.close(); }
}

export function createNodeZlibSync(fastZlib?: FastZlibEngine) {
  return {
    deflateSync: (input: unknown, options?: unknown) => compress("deflate", input, options, fastZlib),
    deflateRawSync: (input: unknown, options?: unknown) => compress("deflateRaw", input, options, fastZlib),
    gzipSync: (input: unknown, options?: unknown) => compress("gzip", input, options, fastZlib),
    inflateSync: (input: unknown, options?: unknown) => compress("inflate", input, options, fastZlib),
    inflateRawSync: (input: unknown, options?: unknown) => compress("inflateRaw", input, options, fastZlib),
    gunzipSync: (input: unknown, options?: unknown) => compress("gunzip", input, options, fastZlib),
    unzipSync: (input: unknown, options?: unknown) => compress("unzip", input, options, fastZlib),
  };
}

export const nodeZlibSync = createNodeZlibSync();

const unavailable = Object.fromEntries([
  "BrotliCompress", "BrotliDecompress",
  "createBrotliCompress", "createBrotliDecompress", "brotliCompress", "brotliDecompress", "brotliCompressSync", "brotliDecompressSync",
  "ZstdCompress", "ZstdDecompress", "createZstdCompress", "createZstdDecompress", "zstdCompress", "zstdDecompress", "zstdCompressSync", "zstdDecompressSync",
].map(api => [api, function (): never { return unavailableNodeApi(`zlib.${api}`); }]));

// Published zlib numeric ABI and Node's option defaults; no codec state lives here.
const constants = Object.freeze({
  Z_NO_FLUSH: 0, Z_PARTIAL_FLUSH: 1, Z_SYNC_FLUSH: 2, Z_FULL_FLUSH: 3, Z_FINISH, Z_BLOCK: 5,
  Z_OK, Z_STREAM_END, Z_NEED_DICT, Z_ERRNO: -1, Z_STREAM_ERROR: -2, Z_DATA_ERROR: -3, Z_MEM_ERROR: -4, Z_BUF_ERROR, Z_VERSION_ERROR: -6,
  Z_NO_COMPRESSION: 0, Z_BEST_SPEED: 1, Z_BEST_COMPRESSION: 9, Z_DEFAULT_COMPRESSION: -1,
  Z_FILTERED: 1, Z_HUFFMAN_ONLY: 2, Z_RLE: 3, Z_FIXED: 4, Z_DEFAULT_STRATEGY: 0,
  Z_MIN_WINDOWBITS: 8, Z_MAX_WINDOWBITS: 15, Z_DEFAULT_WINDOWBITS: 15,
  Z_MIN_CHUNK: 64, Z_MAX_CHUNK: Infinity, Z_DEFAULT_CHUNK: 16384,
  Z_MIN_MEMLEVEL: 1, Z_MAX_MEMLEVEL: 9, Z_DEFAULT_MEMLEVEL: 8, Z_MIN_LEVEL: -1, Z_MAX_LEVEL: 9, Z_DEFAULT_LEVEL: -1,
  BROTLI_OPERATION_PROCESS: 0, BROTLI_OPERATION_FLUSH: 1, BROTLI_OPERATION_FINISH: 2, BROTLI_OPERATION_EMIT_METADATA: 3,
  BROTLI_PARAM_MODE: 0, BROTLI_PARAM_QUALITY: 1, BROTLI_PARAM_LGWIN: 2, BROTLI_PARAM_LGBLOCK: 3,
  BROTLI_PARAM_DISABLE_LITERAL_CONTEXT_MODELING: 4, BROTLI_PARAM_SIZE_HINT: 5, BROTLI_PARAM_LARGE_WINDOW: 6,
  BROTLI_PARAM_NPOSTFIX: 7, BROTLI_PARAM_NDIRECT: 8,
  BROTLI_MODE_GENERIC: 0, BROTLI_MODE_TEXT: 1, BROTLI_MODE_FONT: 2,
  BROTLI_DECODER_PARAM_DISABLE_RING_BUFFER_REALLOCATION: 0, BROTLI_DECODER_PARAM_LARGE_WINDOW: 1,
  ZSTD_COMPRESS: 10, ZSTD_DECOMPRESS: 11,
  ZSTD_e_continue: 0, ZSTD_e_flush: 1, ZSTD_e_end: 2,
  ZSTD_fast: 1, ZSTD_dfast: 2, ZSTD_greedy: 3, ZSTD_lazy: 4, ZSTD_lazy2: 5, ZSTD_btlazy2: 6, ZSTD_btopt: 7, ZSTD_btultra: 8, ZSTD_btultra2: 9,
  ZSTD_c_compressionLevel: 100, ZSTD_c_windowLog: 101, ZSTD_c_hashLog: 102, ZSTD_c_chainLog: 103, ZSTD_c_searchLog: 104,
  ZSTD_c_minMatch: 105, ZSTD_c_targetLength: 106, ZSTD_c_strategy: 107,
  ZSTD_c_enableLongDistanceMatching: 160, ZSTD_c_ldmHashLog: 161, ZSTD_c_ldmMinMatch: 162, ZSTD_c_ldmBucketSizeLog: 163, ZSTD_c_ldmHashRateLog: 164,
  ZSTD_c_contentSizeFlag: 200, ZSTD_c_checksumFlag: 201, ZSTD_c_dictIDFlag: 202,
  ZSTD_c_nbWorkers: 400, ZSTD_c_jobSize: 401, ZSTD_c_overlapLog: 402,
  ZSTD_d_windowLogMax: 100, ZSTD_CLEVEL_DEFAULT: 3,
  ZSTD_error_no_error: 0, ZSTD_error_GENERIC: 1, ZSTD_error_prefix_unknown: 10, ZSTD_error_version_unsupported: 12,
  ZSTD_error_frameParameter_unsupported: 14, ZSTD_error_frameParameter_windowTooLarge: 16,
  ZSTD_error_corruption_detected: 20, ZSTD_error_checksum_wrong: 22, ZSTD_error_literals_headerWrong: 24,
  ZSTD_error_dictionary_corrupted: 30, ZSTD_error_dictionary_wrong: 32, ZSTD_error_dictionaryCreation_failed: 34,
  ZSTD_error_parameter_unsupported: 40, ZSTD_error_parameter_combination_unsupported: 41, ZSTD_error_parameter_outOfBound: 42,
  ZSTD_error_tableLog_tooLarge: 44, ZSTD_error_maxSymbolValue_tooLarge: 46, ZSTD_error_maxSymbolValue_tooSmall: 48,
  ZSTD_error_stabilityCondition_notRespected: 50, ZSTD_error_stage_wrong: 60, ZSTD_error_init_missing: 62,
  ZSTD_error_memory_allocation: 64, ZSTD_error_workSpace_tooSmall: 66, ZSTD_error_dstSize_tooSmall: 70,
  ZSTD_error_srcSize_wrong: 72, ZSTD_error_dstBuffer_null: 74, ZSTD_error_noForwardProgress_destFull: 80,
  ZSTD_error_noForwardProgress_inputEmpty: 82,
});
/** Node's translation table for zlib return codes: each name to its number and each number back to its name. */
const codes: Record<string, string | number> = {
  Z_OK: constants.Z_OK, Z_STREAM_END: constants.Z_STREAM_END, Z_NEED_DICT: constants.Z_NEED_DICT, Z_ERRNO: constants.Z_ERRNO, Z_STREAM_ERROR: constants.Z_STREAM_ERROR,
  Z_DATA_ERROR: constants.Z_DATA_ERROR, Z_MEM_ERROR: constants.Z_MEM_ERROR, Z_BUF_ERROR: constants.Z_BUF_ERROR, Z_VERSION_ERROR: constants.Z_VERSION_ERROR,
};
for (const key of Object.keys(codes)) codes[String(codes[key])] = key;
Object.freeze(codes);
export const nodeZlib = { ...unavailable, ...nodeZlibSync, crc32, ...constants, constants, codes };
Object.defineProperty(nodeZlib, "codes", { writable: false, configurable: false });
