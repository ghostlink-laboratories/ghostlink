/** The size of a signature page follows what fits into one answer. */
import { describe, expect, it } from "vitest";
import { DEFAULT_PAGE_SIZE, PageSize } from "../src/index.js";

describe("signature page size", () => {
  it("halves down to one entry and says when even that was too much", () => {
    const pages = new PageSize(), seen = [pages.limit]; while (pages.shrink()) seen.push(pages.limit);
    expect(DEFAULT_PAGE_SIZE).toBe(250); expect(seen).toEqual([250, 125, 62, 31, 15, 7, 3, 1]); expect(pages.shrink()).toBe(false); expect(pages.limit).toBe(1);
  });
  it("doubles again after a few answers, up to the usual size and no further", () => {
    const pages = new PageSize(100); pages.shrink(); pages.shrink(); const seen: number[] = [];
    for (let n = 0; n < 14; n++) { pages.answered(); seen.push(pages.limit); }
    expect(seen).toEqual([25, 25, 25, 50, 50, 50, 50, 100, 100, 100, 100, 100, 100, 100]);
  });
  it("starts counting answers anew after each refusal", () => {
    const pages = new PageSize(16); pages.shrink(); for (let n = 0; n < 3; n++) pages.answered(); pages.shrink(); pages.answered(); expect(pages.limit).toBe(4);
  });
});
