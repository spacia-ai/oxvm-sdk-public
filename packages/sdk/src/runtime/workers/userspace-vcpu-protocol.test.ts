import { describe, expect, it } from "vitest";
import { resolveUserspaceCpus } from "./userspace-settings.js";
import {
  USERSPACE_VCPU_PROTOCOL_VERSION,
  decodeUserspaceVcpuAttach,
  decodeUserspaceVcpuCommand,
  decodeUserspaceVcpuEvent,
  wasmModuleContentKey,
} from "./userspace-vcpu-protocol.js";

describe("Userspace ADR 0032 vCPU worker protocol & CPU sizing", () => {
  it("validates explicit CPU counts and refuses explicit SMP without shared memory", () => {
    expect(resolveUserspaceCpus(1, false)).toBe(1);
    expect(resolveUserspaceCpus(1, true)).toBe(1);
    expect(resolveUserspaceCpus(4, true)).toBe(4);
    expect(resolveUserspaceCpus(8, true)).toBe(8);
    expect(resolveUserspaceCpus(undefined, false)).toBe(1);
    expect(() => resolveUserspaceCpus(2, false)).toThrow(
      expect.objectContaining({ code: "FEATURE_NOT_AVAILABLE" }),
    );
  });

  it("decodes valid vCPU attach, shared-module commands, and events while rejecting malformed inputs", () => {
    const wasmBytes = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
    const module = new WebAssembly.Module(wasmBytes);
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true });
    const wake = new Int32Array(new SharedArrayBuffer(4));
    const moduleEpoch = new Int32Array(new SharedArrayBuffer(4));

    const key = wasmModuleContentKey(wasmBytes);
    expect(key).toBe(wasmModuleContentKey(new Uint8Array(wasmBytes)));
    expect(key).not.toBe(wasmModuleContentKey(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 1])));

    const attach = {
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "attach",
      vcpu: 1,
      module,
      memory,
      source: "/oxidevm_userspace_shared.wasm",
      target: "android-arm64",
      jitTier: "tier2",
      wake,
      moduleEpoch,
    };
    expect(decodeUserspaceVcpuAttach(attach)).toEqual(attach);
    expect(decodeUserspaceVcpuCommand(attach)).toEqual(attach);

    expect(decodeUserspaceVcpuCommand({
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "shared-module",
      key,
      module,
    })).toEqual({
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "shared-module",
      key,
      module,
    });

    const key2 = wasmModuleContentKey(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 1]));
    expect(decodeUserspaceVcpuCommand({
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "shared-module-batch",
      keys: [key, key2],
      module,
      linkedBytes: 64,
    })).toEqual({
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "shared-module-batch",
      keys: [key, key2],
      module,
      linkedBytes: 64,
    });
    expect(() => decodeUserspaceVcpuCommand({
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "shared-module-batch",
      keys: [key],
      module,
      linkedBytes: 64,
    })).toThrow(expect.objectContaining({ code: "PROTOCOL_ERROR" }));

    expect(() => decodeUserspaceVcpuAttach({ ...attach, version: 1 })).toThrow(
      expect.objectContaining({ code: "PROTOCOL_ERROR" }),
    );
    expect(() => decodeUserspaceVcpuAttach({ ...attach, version: 5 })).toThrow(
      expect.objectContaining({ code: "PROTOCOL_ERROR" }),
    );
    const attachWithPhase3 = {
      ...attach,
      guestMemory64: memory,
      threadedTier0Module: module,
    };
    expect(decodeUserspaceVcpuAttach(attachWithPhase3)).toEqual(attachWithPhase3);
    expect(() => decodeUserspaceVcpuAttach({
      ...attach,
      guestMemory64: new WebAssembly.Memory({ initial: 1 }),
    })).toThrow(expect.objectContaining({ code: "PROTOCOL_ERROR" }));
    expect(() => decodeUserspaceVcpuAttach({
      ...attach,
      threadedTier0Module: "not-a-module",
    })).toThrow(expect.objectContaining({ code: "PROTOCOL_ERROR" }));
    expect(() => decodeUserspaceVcpuAttach({ ...attach, moduleEpoch: new Int32Array(1) })).toThrow(
      expect.objectContaining({ code: "PROTOCOL_ERROR" }),
    );
    expect(() => decodeUserspaceVcpuAttach({ ...attach, vcpu: 0 })).toThrow(
      expect.objectContaining({ code: "PROTOCOL_ERROR" }),
    );
    expect(() => decodeUserspaceVcpuAttach({ ...attach, vcpu: 8 })).toThrow(
      expect.objectContaining({ code: "PROTOCOL_ERROR" }),
    );
    expect(() => decodeUserspaceVcpuAttach({
      ...attach,
      memory: new WebAssembly.Memory({ initial: 1 }),
    })).toThrow(expect.objectContaining({ code: "PROTOCOL_ERROR" }));

    expect(decodeUserspaceVcpuEvent({
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "started",
      vcpu: 2,
    })).toEqual({ version: USERSPACE_VCPU_PROTOCOL_VERSION, type: "started", vcpu: 2 });

    expect(decodeUserspaceVcpuEvent({
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "detached",
      vcpu: 2,
    })).toEqual({ version: USERSPACE_VCPU_PROTOCOL_VERSION, type: "detached", vcpu: 2 });

    expect(decodeUserspaceVcpuEvent({
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "wake",
      vcpu: 3,
    })).toEqual({ version: USERSPACE_VCPU_PROTOCOL_VERSION, type: "wake", vcpu: 3 });

    expect(decodeUserspaceVcpuEvent({
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "shared-module",
      vcpu: 1,
      key,
      module,
    })).toEqual({
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "shared-module",
      vcpu: 1,
      key,
      module,
    });

    expect(decodeUserspaceVcpuEvent({
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "shared-module-batch",
      vcpu: 2,
      keys: [key, key2],
      module,
      linkedBytes: 128,
    })).toEqual({
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "shared-module-batch",
      vcpu: 2,
      keys: [key, key2],
      module,
      linkedBytes: 128,
    });

    expect(() => decodeUserspaceVcpuEvent({
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "shared-module",
      vcpu: 1,
      key: "",
      module,
    })).toThrow(expect.objectContaining({ code: "PROTOCOL_ERROR" }));

    expect(decodeUserspaceVcpuEvent({
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "failed",
      vcpu: 1,
      phase: "engine",
      errorName: "RuntimeError",
      reason: "unreachable",
    })).toEqual({
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "failed",
      vcpu: 1,
      phase: "engine",
      errorName: "RuntimeError",
      reason: "unreachable",
    });

    expect(() => decodeUserspaceVcpuEvent({
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "failed",
      vcpu: 1,
      phase: "unknown",
      errorName: "Error",
      reason: "bad",
    })).toThrow(expect.objectContaining({ code: "PROTOCOL_ERROR" }));

    expect(decodeUserspaceVcpuEvent({
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "sync-modules",
      vcpu: 2,
      fromIndex: 12,
    })).toEqual({
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "sync-modules",
      vcpu: 2,
      fromIndex: 12,
    });
    expect(() => decodeUserspaceVcpuEvent({
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "sync-modules",
      vcpu: 2,
      fromIndex: -1,
    })).toThrow(expect.objectContaining({ code: "PROTOCOL_ERROR" }));

    expect(decodeUserspaceVcpuCommand({
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "shared-module-delta",
      entries: [
        { kind: "standalone", key, module },
        { kind: "linked", keys: [key, key2], module, linkedBytes: 64 },
      ],
      nextIndex: 2,
    })).toEqual({
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "shared-module-delta",
      entries: [
        { kind: "standalone", key, module },
        { kind: "linked", keys: [key, key2], module, linkedBytes: 64 },
      ],
      nextIndex: 2,
    });
    expect(() => decodeUserspaceVcpuCommand({
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "shared-module-delta",
      entries: [{ kind: "unknown", key, module }],
      nextIndex: 1,
    })).toThrow(expect.objectContaining({ code: "PROTOCOL_ERROR" }));

    // Protocol v5 AOT catalog & pack broadcast commands + loud v4 skew rejection.
    expect(() => decodeUserspaceVcpuAttach({
      ...attach,
      version: USERSPACE_VCPU_PROTOCOL_VERSION - 1,
    })).toThrow(expect.objectContaining({ code: "PROTOCOL_ERROR" }));

    const indexBytes = new Uint8Array(64);
    indexBytes.set([0x4f, 0x58, 0x41, 0x49]);
    expect(decodeUserspaceVcpuCommand({
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "aot-index-ready",
      isa: "aarch64",
      catalogGeneration: 2n,
      indexBytes,
    })).toEqual({
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "aot-index-ready",
      isa: "aarch64",
      catalogGeneration: 2n,
      indexBytes,
    });
    expect(() => decodeUserspaceVcpuCommand({
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "aot-index-ready",
      isa: "riscv64",
      catalogGeneration: 1n,
      indexBytes,
    })).toThrow(expect.objectContaining({ code: "PROTOCOL_ERROR" }));

    const sha = "ab".repeat(32);
    expect(decodeUserspaceVcpuCommand({
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "aot-pack-ready",
      isa: "x86_64",
      sha256: sha,
      sourceSha256: sha,
      phase: "command",
      bytes: 1024,
      memberCount: 4,
      score: 12.5,
      module,
    })).toEqual({
      version: USERSPACE_VCPU_PROTOCOL_VERSION,
      type: "aot-pack-ready",
      isa: "x86_64",
      sha256: sha,
      sourceSha256: sha,
      phase: "command",
      bytes: 1024,
      memberCount: 4,
      score: 12.5,
      module,
    });
  });
});
