import { expect, it } from "vitest";
import { instantiateRuntime } from "./userspace-runtime.js";
import { USERSPACE_API_VERSION } from "../userspace-abi.js";

it("rejects older APIs and requires alias provenance exports under the current API", async () => {
  for (const version of [146, 147, 149, 151, 155, 159, USERSPACE_API_VERSION]) {
    const name = new TextEncoder().encode("oxidevm_userspace_api_version");
    const exports = [2, 6, ...new TextEncoder().encode("memory"), 2, 0, name.length, ...name, 0, 0];
    const module = new WebAssembly.Module(new Uint8Array([
      0, 97, 115, 109, 1, 0, 0, 0,
      1, 5, 1, 96, 0, 1, 127, 3, 2, 1, 0, 5, 3, 1, 0, 1,
      7, exports.length, ...exports,
      10, 7, 1, 5, 0, 65, (version & 127) | 128, 1, 11,
    ]));
    await expect(instantiateRuntime(module, "alias-api.wasm", { kind: "disabled" })).rejects.toMatchObject({
      code: "CORE_LOAD_FAILED",
      message: version !== USERSPACE_API_VERSION ? "Userspace Wasm API is unsupported" : "Userspace JIT alias exports are missing",
    });
  }
});
