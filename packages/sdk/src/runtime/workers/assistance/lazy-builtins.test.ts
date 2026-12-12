import { expect, it, vi } from "vitest";
import { createLazyBuiltins } from "./lazy-builtins.ts";

it("materializes lazy built-ins once, preserves descriptor copies, and reports missing real exports lazily", () => {
  const createHttp = vi.fn(() => ({ createServer: () => undefined }));
  const createCrypto = vi.fn(() => ({ randomUUID: () => "id" }));
  const processObj: Record<string, unknown> = { pid: 42 };
  const { builtins, touched } = createLazyBuiltins({
    process: { kind: "eager", value: processObj, guardNow: true },
    http: { kind: "lazy", create: createHttp },
    crypto: { kind: "lazy", create: createCrypto },
  }, {
    process: ["pid", "dlopen"],
    http: ["createServer", "METHODS"],
    crypto: ["randomUUID", "fips"],
  });

  // Descriptor copy preserves own enumerable keys without materializing lazy factories.
  const copied: Record<string, object> = Object.defineProperties({}, Object.getOwnPropertyDescriptors(builtins));
  expect(Object.keys(copied)).toEqual(["process", "http", "crypto"]);
  expect(Object.hasOwn(copied, "http")).toBe(true);
  expect(createHttp).not.toHaveBeenCalled();
  expect(createCrypto).not.toHaveBeenCalled();

  // Eagerly guarded process reports missing export immediately without requiring "process".
  expect(Reflect.get(processObj, "dlopen")).toBeUndefined();
  expect(touched()).toEqual({ kind: "unavailable-builtin", detail: "node:process.dlopen" });

  // Accessing via copied descriptor or original shares one singleton and guards lazily.
  const http1 = copied["http"];
  const http2 = builtins["http"];
  expect(http1).toBe(http2);
  expect(createHttp).toHaveBeenCalledTimes(1);
  expect(createCrypto).not.toHaveBeenCalled();
  expect("METHODS" in (http1 ?? {})).toBe(true);
});

it("records the first missing export read on a lazily materialized built-in", () => {
  const { builtins, touched } = createLazyBuiltins({
    http: { kind: "lazy", create: () => ({ createServer: () => undefined }) },
  }, { http: ["createServer", "METHODS"] });
  expect(touched()).toBeUndefined();
  const http = builtins["http"];
  expect(http).toBeDefined();
  expect(Reflect.get(http ?? {}, "METHODS")).toBeUndefined();
  expect(touched()).toEqual({ kind: "unavailable-builtin", detail: "node:http.METHODS" });
});
