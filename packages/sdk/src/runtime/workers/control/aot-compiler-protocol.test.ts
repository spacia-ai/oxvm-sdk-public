import { describe, expect, it } from "vitest";

import {
  AOT_COMPILER_PROTOCOL_VERSION,
  decodeAotCompilerRequest,
  decodeAotCompilerResponse,
} from "./aot-compiler-protocol.js";

const digest = "ab".repeat(32);

describe("AOT compiler protocol", () => {
  it("strictly decodes a bounded compile request with executionMode, isa, sharedMemory, and cacheScope", () => {
    expect(decodeAotCompilerRequest({
      version: AOT_COMPILER_PROTOCOL_VERSION,
      type: "compile",
      id: 1,
      runtimeEpoch: 2,
      catalogGeneration: 3n,
      executionMode: "userspace",
      isa: "aarch64",
      sharedMemory: true,
      cacheScope: { engineReleaseId: "rel-1", jitApiVersion: 165, cpuKey: "userspace-arm64-shared" },
      url: "https://example.test/aot/pack.wasm",
      byteLength: 1024,
      sha256: digest,
      sourceSha256: digest,
      memberCount: 4,
    })).toMatchObject({
      id: 1,
      runtimeEpoch: 2,
      catalogGeneration: 3n,
      executionMode: "userspace",
      isa: "aarch64",
      sharedMemory: true,
    });
  });

  it("rejects untrusted URLs, protocol version skew, invalid ISA/modes, non-boolean sharedMemory, and extra request fields", () => {
    const request = {
      version: AOT_COMPILER_PROTOCOL_VERSION,
      type: "compile",
      id: 1,
      runtimeEpoch: 1,
      catalogGeneration: 1n,
      executionMode: "system",
      isa: "x86_64",
      sharedMemory: false,
      cacheScope: null,
      url: "file:///tmp/pack.wasm",
      byteLength: 1,
      sha256: digest,
      sourceSha256: digest,
      memberCount: 1,
    };
    expect(() => decodeAotCompilerRequest(request)).toThrow(/HTTP/u);
    expect(() => decodeAotCompilerRequest({
      ...request,
      version: AOT_COMPILER_PROTOCOL_VERSION - 1,
      url: "https://example.test/pack.wasm",
    })).toThrow(/version/u);
    expect(() => decodeAotCompilerRequest({
      ...request,
      url: "https://example.test/pack.wasm",
      isa: "riscv64",
    })).toThrow(/ISA/u);
    expect(() => decodeAotCompilerRequest({
      ...request,
      url: "https://example.test/pack.wasm",
      executionMode: "kernel",
    })).toThrow(/execution mode/u);
    expect(() => decodeAotCompilerRequest({
      ...request,
      url: "https://example.test/pack.wasm",
      sharedMemory: "yes",
    })).toThrow(/shared memory/u);
    expect(() => decodeAotCompilerRequest({
      ...request,
      url: "https://example.test/pack.wasm",
      unchecked: true,
    })).toThrow(/unexpected protocol field/u);
  });

  it("requires a real transferable WebAssembly module", () => {
    const response = {
      version: AOT_COMPILER_PROTOCOL_VERSION,
      type: "compiled",
      id: 1,
      runtimeEpoch: 1,
      catalogGeneration: 1n,
      sha256: digest,
      module: {},
      fetchMilliseconds: 1,
      hashMilliseconds: 1,
      compileMilliseconds: 1,
    };
    expect(() => decodeAotCompilerResponse(response)).toThrow(/module/u);
    expect(decodeAotCompilerResponse({
      ...response,
      module: new WebAssembly.Module(new Uint8Array([
        0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
      ])),
    }).type).toBe("compiled");
  });
});
