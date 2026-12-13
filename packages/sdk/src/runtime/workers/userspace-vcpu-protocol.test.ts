import { describe, expect, it } from "vitest";
import { resolveUserspaceCpus } from "./userspace-settings.js";
import {
  USERSPACE_VCPU_PROTOCOL_VERSION,
  decodeUserspaceVcpuAttach,
  decodeUserspaceVcpuEvent,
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

  it("decodes valid vCPU attach and event messages and rejects malformed inputs", () => {
    const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true });
    const wake = new Int32Array(new SharedArrayBuffer(4));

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
    };
    expect(decodeUserspaceVcpuAttach(attach)).toEqual(attach);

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
  });
});
