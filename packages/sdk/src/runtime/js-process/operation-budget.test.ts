import { expect, it } from "vitest";
import { threadAllowance } from "./operation-budget.js";

it("allows three operations per thread wait, for at most 31 threads", () => {
  expect([0, 1, 9, 31, 32, 200].map(count => threadAllowance(count))).toEqual([0, 3, 27, 93, 93, 93]);
});
