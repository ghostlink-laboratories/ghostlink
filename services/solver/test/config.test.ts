import { expect, it } from "vitest";
import { readSolverConfig } from "../src/config.js";

it("gives none of the inventory away unless the operator sets a spread", () => {
  expect(readSolverConfig({}, false).maxQuoteSpreadBps).toBe(0);
  expect(readSolverConfig({ SOLVER_MAX_SPREAD_BPS: "" }, false).maxQuoteSpreadBps).toBe(0);
  expect(readSolverConfig({ SOLVER_MAX_SPREAD_BPS: "25" }, false).maxQuoteSpreadBps).toBe(25);
});
it("takes a margin only when asked, and never together with a spread", () => {
  expect(readSolverConfig({}, false).minMarginBps).toBe(0);
  expect(readSolverConfig({ SOLVER_MIN_MARGIN_BPS: "" }, false).minMarginBps).toBe(0);
  expect(readSolverConfig({ SOLVER_MIN_MARGIN_BPS: "30", SOLVER_MAX_SPREAD_BPS: "0" }, false)).toMatchObject({ minMarginBps: 30, maxQuoteSpreadBps: 0 });
  expect(() => readSolverConfig({ SOLVER_MIN_MARGIN_BPS: "30", SOLVER_MAX_SPREAD_BPS: "1" }, false)).toThrow(/cannot both be above 0/);
});
