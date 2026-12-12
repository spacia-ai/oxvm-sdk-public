import { expect, it } from "vitest";
import { decodeCapturedNativeFrame, decodeNativeFrame, encodeNativeFrame, NATIVE_MAX_FRAME, type NativeFrame, servedOperationSet } from "./codec.js";
import { NATIVE_OPERATION_SET } from "./versions.js";
import { JS_MAILBOX_BYTES } from "../../js-process/codec.js";

it("carries a large native payload without increasing Linux mailbox transfer bounds", () => {
  const frame: NativeFrame = { kind: 3, sequence: 1, scope: 1n, environment: 0n, operation: "napi_create_string_utf8", status: 0, args: [], bytes: new Uint8Array(JS_MAILBOX_BYTES + 1).fill(120) };
  const encoded = encodeNativeFrame(frame);
  expect(new DataView(encoded.buffer).getUint32(8, true)).toBe(19);
  // A process whose host helper speaks bridge 15 (no `bridge` row in its profile) writes and reads version 15 frames.
  const fifteen = encodeNativeFrame(frame, 15);
  expect(new DataView(fifteen.buffer).getUint32(8, true)).toBe(15);
  expect(decodeNativeFrame(fifteen.subarray(4), 15).operation).toBe(frame.operation);
  expect(() => decodeNativeFrame(fifteen.subarray(4))).toThrow(/version/u);
  const decoded = decodeNativeFrame(encoded.subarray(4));
  const { bytes: payload, ...fields } = decoded, { bytes: expectedPayload, ...expected } = frame;
  expect(fields).toEqual(expected);
  expect(payload.byteLength).toBe(expectedPayload.byteLength);
  expect(payload.every((byte, index) => byte === expectedPayload[index])).toBe(true);
  for (const version of [12, 13, 14, 15, 16, 17, 18, 20]) {
    const wrongVersion = encoded.slice(4); new DataView(wrongVersion.buffer).setUint32(4, version, true);
    expect(() => decodeNativeFrame(wrongVersion)).toThrow(/version/u);
  }
  expect(() => encodeNativeFrame({ ...frame, bytes: new Uint8Array(NATIVE_MAX_FRAME) })).toThrow(/exceeds/u);
});

it("checks the bridge 19 load boundary when it writes or reads a frame", () => {
  const frame: NativeFrame = { kind: 1, sequence: 1, scope: 1n, environment: 0n, operation: "load", status: 0, args: [1n, 2n], bytes: Uint8Array.of(47, 97, 47, 98) };
  const encoded = encodeNativeFrame(frame, 19);
  expect(decodeNativeFrame(encoded.subarray(4), 19)).toEqual(frame);
  for (const invalid of [[47, 0xc2, 47, 98], [47, 97, 47, 0xc0, 0xaf], [47, 97, 47, 0xed, 0xa0, 0x80], [47, 97, 47, 0xf4, 0x90, 0x80, 0x80]]) {
    expect(() => encodeNativeFrame({ ...frame, bytes: Uint8Array.from(invalid) }, 19)).toThrow(/UTF-8/u);
  }
  for (const version of [15, 16, 17, 18] as const) {
    expect(() => encodeNativeFrame(frame, version)).toThrow();
    const body = encoded.slice(4);
    new DataView(body.buffer).setUint32(4, version, true);
    expect(() => decodeCapturedNativeFrame(body, version)).toThrow();
  }
  for (const args of [[], [0n, 2n], [1n, 0n], [1n, 1n], [1n, 5n], [1n, 0x1_0000_0002n], [1n, 2n, 2n]]) {
    expect(() => encodeNativeFrame({ ...frame, args })).toThrow();
  }
  for (const bytes of [Uint8Array.of(47, 0), Uint8Array.of(47, 97, 47, 0)]) {
    expect(() => encodeNativeFrame({ ...frame, bytes })).toThrow();
  }
});

it("preserves module identity only on Node-API request and response frames", () => {
  const frame: NativeFrame = { kind: 3, sequence: 1, scope: 1n, environment: 0x25_0000_0001n, operation: "napi_get_undefined", status: 0, args: [], bytes: new Uint8Array() };
  expect(decodeNativeFrame(encodeNativeFrame(frame).subarray(4))).toEqual(frame);
  expect(() => encodeNativeFrame({ ...frame, kind: 1 })).toThrow(/environment/u);
  expect(() => encodeNativeFrame({ ...frame, environment: -1n })).toThrow(/environment/u);
  expect(() => encodeNativeFrame({ ...frame, environment: 0x8000_0000_0000_0000n })).toThrow(/environment/u);
});

it("accepts the complete stable status range and rejects unknown statuses", () => {
  const frame: NativeFrame = { kind: 4, sequence: 1, scope: 1n, environment: 0n, operation: "napi_create_external_buffer", status: 0, args: [], bytes: new Uint8Array() };
  for (const status of [22, 23]) expect(decodeNativeFrame(encodeNativeFrame({ ...frame, status }).subarray(4)).status).toBe(status);
  expect(() => encodeNativeFrame({ ...frame, status: 24 })).toThrow(/status/u);
});

it("decodes historical frames only through the explicit captured-version boundary", () => {
  const frame: NativeFrame = { kind: 4, sequence: 1, scope: 1n, environment: 1n, operation: "register-environment", status: 0, args: [0n], bytes: new Uint8Array() };
  const bytes = encodeNativeFrame(frame).slice(4); new DataView(bytes.buffer).setUint32(4, 13, true);
  expect(decodeCapturedNativeFrame(bytes, 13)).toEqual(frame);
  expect(() => decodeNativeFrame(bytes)).toThrow(/version/u);
  expect(() => decodeCapturedNativeFrame(bytes, 14)).toThrow(/version/u);
  new DataView(bytes.buffer).setUint32(4, 12, true);
  expect(() => decodeCapturedNativeFrame(bytes, 13)).toThrow(/version/u);
});

it("serves no host newer than this origin's operation set (ADR 0026, 2.8)", () => {
  expect(() => { servedOperationSet(NATIVE_OPERATION_SET); }).not.toThrow();
  expect(() => { servedOperationSet(NATIVE_OPERATION_SET + 1); }).toThrow(/operation set/u);
});
