import { expect, it } from "vitest";
import { readSolverConfig } from "../src/config.js";

it("gives none of the inventory away unless the operator sets a spread", () => {
  expect(readSolverConfig({}, false).maxQuoteSpreadBps).toBe(0);
  expect(readSolverConfig({ SOLVER_MAX_SPREAD_BPS: "" }, false).maxQuoteSpreadBps).toBe(0);
  expect(readSolverConfig({ SOLVER_MAX_SPREAD_BPS: "25" }, false).maxQuoteSpreadBps).toBe(25);
});
