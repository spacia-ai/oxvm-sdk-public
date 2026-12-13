import { describe, expect, it } from "vitest";
import { createNodeUtil } from "./node-util.ts";

describe("util.aborted (Node 24 parity)", () => {
  const util = createNodeUtil({ noDeprecation: false, emitWarning: () => {} }, () => {});

  it("resolves immediately for an already-aborted signal and supports function resources", async () => {
    await expect(util.aborted(AbortSignal.abort(), {})).resolves.toBeUndefined();
    await expect(util.aborted(AbortSignal.abort(), () => {})).resolves.toBeUndefined();
  });

  it("resolves when the signal aborts later, including under stopImmediatePropagation", async () => {
    const controller = new AbortController();
    const resource = { id: 1 };
    let settled = false;
    const promise = util.aborted(controller.signal, resource).then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    controller.abort(new Error("stop"));
    await promise;
    expect(settled).toBe(true);
  });

  it("returns a rejected promise with ERR_INVALID_ARG_TYPE for invalid signal or resource", async () => {
    const controller = new AbortController();
    const badSignal = util.aborted(null, {});
    expect(badSignal).toBeInstanceOf(Promise);
    await expect(badSignal).rejects.toMatchObject({ name: "TypeError", code: "ERR_INVALID_ARG_TYPE" });

    const badResource = util.aborted(controller.signal, null);
    expect(badResource).toBeInstanceOf(Promise);
    await expect(badResource).rejects.toMatchObject({ name: "TypeError", code: "ERR_INVALID_ARG_TYPE" });

    const primitiveResource = util.aborted(controller.signal, 42);
    expect(primitiveResource).toBeInstanceOf(Promise);
    await expect(primitiveResource).rejects.toMatchObject({ name: "TypeError", code: "ERR_INVALID_ARG_TYPE" });
  });
});
