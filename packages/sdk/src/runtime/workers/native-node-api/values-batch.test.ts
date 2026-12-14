import { describe, expect, it } from "vitest";
import { servedOperationSet } from "./codec.js";
import { NativeValues } from "./values.js";
import { NATIVE_OPERATION_SET, nativeSetFourOperation } from "./versions.js";

const encoder = new TextEncoder();
const HANDLE_SENTINEL = 0xffff_ffff;
const callbackId = (slot: bigint, generation = 1n): bigint => (generation << 12n) | slot;

function packStrings(entries: readonly (string | null)[]): Uint8Array {
  const encoded = entries.map(item => (item === null ? null : encoder.encode(item)));
  let total = 0;
  for (const item of encoded) total += 4 + (item === null ? 0 : item.byteLength);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  let offset = 0;
  for (const item of encoded) {
    if (item === null) {
      view.setUint32(offset, HANDLE_SENTINEL, true);
      offset += 4;
    } else {
      view.setUint32(offset, item.byteLength, true);
      offset += 4;
      out.set(item, offset);
      offset += item.byteLength;
    }
  }
  return out;
}

function makeValues(operationSet = NATIVE_OPERATION_SET, runtime: "node" | "bun" = "node"): {
  readonly values: NativeValues;
  readonly calls: { readonly callback: bigint; readonly receiver: unknown; readonly args: readonly unknown[] }[];
} {
  const calls: { readonly callback: bigint; readonly receiver: unknown; readonly args: readonly unknown[] }[] = [];
  const values = new NativeValues(
    (callback, receiver, _target, args) => {
      calls.push({ callback, receiver, args });
      return callback * 10n;
    },
    () => undefined,
    () => undefined,
    0,
    error => { throw error; },
    { claim: () => undefined, retire: () => undefined, operationSet, runtime, callbackSlots: 4096 },
  );
  values.registerEnvironment(1n, 10);
  return { values, calls };
}

describe("N-API operation set 4 batched property/class marshaling (SL-15)", () => {
  it("exposes NATIVE_OPERATION_SET === 4 and rejects operation set 5 on skew", () => {
    expect(NATIVE_OPERATION_SET).toBe(4);
    expect(() => servedOperationSet(4)).not.toThrow();
    expect(() => servedOperationSet(5)).toThrow(/operation set/u);
    expect(nativeSetFourOperation("oxvm_define_properties_batch")).toBe(true);
    expect(nativeSetFourOperation("oxvm_define_class_batch")).toBe(true);
    expect(nativeSetFourOperation("oxvm_get_named_properties_batch")).toBe(true);
    expect(nativeSetFourOperation("oxvm_set_named_properties_batch")).toBe(true);
    expect(nativeSetFourOperation("napi_define_properties")).toBe(false);
  });

  it("refuses all operation set 4 batch ops on an operationSet 3 host", () => {
    const { values } = makeValues(3);
    values.withEnvironment(1n, () => {
      const obj = values.add({});
      for (const op of [
        "oxvm_define_properties_batch",
        "oxvm_define_class_batch",
        "oxvm_get_named_properties_batch",
        "oxvm_set_named_properties_batch",
      ]) {
        expect(() => values.dispatch(op, [obj, 0n], new Uint8Array())).toThrow(/Unsupported Node-API operation/u);
      }
    });
  });

  it("defines 10 mixed inline UTF-8 and Symbol properties in ONE oxvm_define_properties_batch dispatch", () => {
    const { values, calls } = makeValues(4);
    values.withEnvironment(1n, () => {
      const target: Record<PropertyKey, unknown> = {};
      const objHandle = values.add(target);
      const sym = Symbol("symKey");
      const symHandle = values.add(sym);
      const valHandles: bigint[] = [];
      for (let i = 0; i < 8; i += 1) valHandles.push(values.add(i * 100));

      // 8 data props (inline utf8) + 1 method (inline utf8) + 1 Symbol handle data prop = 10 props in 1 call
      const names: (string | null)[] = ["p0", "p1", "p2", "p3", "p4", "p5", "p6", "p7", "compute", null];
      const args: bigint[] = [objHandle, 10n];
      for (let i = 0; i < 8; i += 1) {
        args.push(0n, 0n, 0n, 0n, valHandles[i] ?? 0n, 7n); // writable | enumerable | configurable
      }
      const methodCb = callbackId(1n);
      args.push(0n, methodCb, 0n, 0n, 0n, 7n); // method callback id
      args.push(symHandle, 0n, 0n, 0n, values.add("sym-val"), 7n);

      const res = values.dispatch("oxvm_define_properties_batch", args, packStrings(names));
      expect(res.status).toBe(0);
      expect(values.get(res.args[0] ?? 0n)).toBe(target);
      for (let i = 0; i < 8; i += 1) expect(target[`p${String(i)}`]).toBe(i * 100);
      expect(target[sym]).toBe("sym-val");
      const fn = target["compute"];
      expect(typeof fn).toBe("function");
      if (typeof fn !== "function") throw new Error("expected compute function");
      expect(Reflect.apply(fn, target, [])).toBe(methodCb * 10n);
      expect(calls).toHaveLength(1);
    });
  });

  it("defines a class with constructor, prototype method, and static field in ONE oxvm_define_class_batch dispatch", () => {
    const { values, calls } = makeValues(4);
    values.withEnvironment(1n, () => {
      const staticVal = values.add("v1");
      const ctorCb = callbackId(2n);
      const renderCb = callbackId(3n);
      // args: [ctorCb, count=2, prop0(proto method renderCb), prop1(static prop, attr 1024 | 7)]
      const args: bigint[] = [
        ctorCb, 2n,
        0n, renderCb, 0n, 0n, 0n, 7n,
        0n, 0n, 0n, 0n, staticVal, 1024n | 7n,
      ];
      const bytes = packStrings(["Widget", "render", "VERSION"]);
      const res = values.dispatch("oxvm_define_class_batch", args, bytes);
      expect(res.status).toBe(0);
      const ctor = values.get(res.args[0] ?? 0n);
      expect(typeof ctor).toBe("function");
      if (typeof ctor !== "function") throw new Error("expected constructor function");
      expect(ctor.name).toBe("Widget");
      expect(Reflect.get(ctor, "VERSION")).toBe("v1");
      const proto: unknown = Reflect.get(ctor, "prototype");
      if (typeof proto !== "object" || proto === null) throw new Error("expected prototype object");
      const render: unknown = Reflect.get(proto, "render");
      if (typeof render !== "function") throw new Error("expected render method");
      expect(render.name).toBe("render");
      const instance: unknown = Reflect.construct(ctor, []);
      expect(Reflect.apply(render, instance, [])).toBe(renderCb * 10n);
      expect(calls.map(c => c.callback)).toEqual([ctorCb, renderCb]);
    });
  });

  it("batches named reads and writes via oxvm_get/set_named_properties_batch and rejects malformed payloads", () => {
    const { values } = makeValues(4);
    values.withEnvironment(1n, () => {
      const target: Record<string, unknown> = { a: 1, b: "two", c: true };
      const obj = values.add(target);

      // Batch get 3 properties in 1 dispatch
      const got = values.dispatch("oxvm_get_named_properties_batch", [obj, 3n], packStrings(["a", "b", "c"]));
      expect(got.status).toBe(0);
      expect(got.args).toHaveLength(3);
      expect(got.args.map(h => values.get(h))).toEqual([1, "two", true]);

      // Batch set 3 properties in 1 dispatch
      const setRes = values.dispatch(
        "oxvm_set_named_properties_batch",
        [obj, values.add(10), values.add("twenty"), values.add(false)],
        packStrings(["x", "y", "z"]),
      );
      expect(setRes.status).toBe(0);
      expect(target["x"]).toBe(10);
      expect(target["y"]).toBe("twenty");
      expect(target["z"]).toBe(false);

      // Strict malformed payload rejections
      expect(() => values.dispatch("oxvm_get_named_properties_batch", [obj, 1n], new Uint8Array([1, 0]))).toThrow(/Truncated/u);
      expect(() => values.dispatch("oxvm_get_named_properties_batch", [obj, 1n], packStrings([null]))).toThrow(/sentinel/u);
      expect(() => values.dispatch("oxvm_get_named_properties_batch", [obj, 1n], new Uint8Array([...packStrings(["a"]), 0]))).toThrow(/Trailing/u);
      expect(() => values.dispatch("oxvm_define_properties_batch", [obj, 1n, obj, 0n, 0n, 0n, 0n, 7n], packStrings(["bad"]))).toThrow(/inline property key handle/u);
    });
  });
});
