import { describe, expect, it } from "vitest";
import { SOL_DECIMALS, formatTokenAmount, mintDecimals } from "../src/index.js";

describe("token amounts for people", () => {
  it("writes base units as whole tokens, exactly", () => {
    expect(formatTokenAmount(1_500_000_000n, SOL_DECIMALS)).toBe("1.5");
    expect(formatTokenAmount(1_000_000_000n, SOL_DECIMALS)).toBe("1");
    expect(formatTokenAmount(1n, SOL_DECIMALS)).toBe("0.000000001");
    expect(formatTokenAmount(0n, 6)).toBe("0");
    expect(formatTokenAmount(1_000n, 0)).toBe("1000");
    expect(formatTokenAmount((1n << 64n) - 1n, 6)).toBe("18446744073709.551615");
    expect(() => formatTokenAmount(-1n, 6)).toThrow(/non-negative/);
    expect(() => formatTokenAmount(1n, 1.5)).toThrow(/decimals/);
  });

  it("reads decimals only from an initialized mint", () => {
    const mint = new Uint8Array(82);
    mint[44] = 6;
    expect(mintDecimals(mint)).toBeNull();
    mint[45] = 1;
    expect(mintDecimals(mint)).toBe(6);
    const extended = new Uint8Array(200);
    extended.set(mint);
    expect(mintDecimals(extended)).toBeNull();
    extended[165] = 1;
    expect(mintDecimals(extended)).toBe(6);
    // A token account is not a mint, whatever its bytes say.
    expect(mintDecimals(new Uint8Array(165).fill(1))).toBeNull();
  });
});
