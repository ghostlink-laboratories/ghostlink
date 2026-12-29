import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SLOT_MS_ESTIMATE, SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, pk } from "@ghostlink/common";
import type { ChainAccount, ChainReader } from "@ghostlink/sdk";
import { SiteReceives } from "../components/consent";
import { NATIVE_MINT } from "../lib/approve";
import { readDecimals, requestFacts, slotsToText } from "../lib/consent";

const mint = new Uint8Array(32).fill(9);
const mintData = (decimals: number) => { const data = new Uint8Array(82); data[44] = decimals; data[45] = 1; return data; };
const chain = (account: Partial<ChainAccount> | null) => ({ getAccount: async () => account && { lamports: 1n, ...account } }) as unknown as ChainReader;
const text = (props: Parameters<typeof SiteReceives>[0]) => renderToStaticMarkup(<SiteReceives {...props} />)
  .replace(/<[^>]+>/g, "").replace(/&#x27;/g, "'").replace(/\s+/g, " ");

describe("what the user is told before approving", () => {
  it("shows whole tokens when the decimals are known, and names base units when not", () => {
    const claim = { mint, threshold: 1_500_000n, maxAgeSlots: 9_000n };
    const known = text({ claim, sessionSlots: 9_000n, facts: { decimals: 6, slotMs: 200 } });
    expect(known).toContain("at least 1.5 of token");
    expect(known).not.toContain("base units");
    expect(text({ claim, sessionSlots: 9_000n, facts: { decimals: null, slotMs: 200 } })).toContain("at least 1500000 base units (the token's smallest unit; its decimals could not be read) of token");
    expect(text({ claim: { ...claim, mint: pk(NATIVE_MINT), threshold: 1_000_000_000n }, sessionSlots: 9_000n, facts: { decimals: null, slotMs: 200 } })).toContain("at least 1 SOL in a snapshot");
  });

  it("warns that a small group is recognisable, for requests about a balance only", () => {
    const claim = { mint, threshold: 1n, maxAgeSlots: 9_000n }, facts = { decimals: 6, slotMs: 200 };
    expect(text({ claim, sessionSlots: 9_000n, facts })).toMatch(/Snapshots are public.*If only a few wallets.*may be able to tell which one is yours/);
    expect(text({ claim, sessionSlots: 9_000n, facts })).toMatch(/easier if you take a snapshot just before you sign in, or a new one for every visit\. Take snapshots ahead of time/);
    expect(text({ claim: undefined, sessionSlots: 9_000n, facts })).not.toContain("Snapshots");
    for (const c of [claim, undefined]) {
      expect(text({ claim: c, sessionSlots: 9_000n, facts })).toMatch(/spending pocket at this site, its public record will show this ID next to the pocket's home address/);
    }
  });

  it("turns slots into minutes with the measured slot length", () => {
    expect(slotsToText(9_000n)).toBe("about 30 minutes");
    expect(slotsToText(9_000n, 400)).toBe("about 60 minutes");
    expect(slotsToText(216_000n)).toBe("about 12 hours");
    // Never shorter than it is: 2 h 29 min, 14.4 h, and a little over an hour and a half.
    expect(slotsToText(44_700n)).toBe("about 2 hours 30 minutes");
    expect(slotsToText(216_000n, 240)).toBe("about 15 hours");
    expect(slotsToText(27_010n)).toBe("about 1 hour 40 minutes");
    expect(slotsToText(36_000n)).toBe("about 2 hours");
    expect(slotsToText(179_990n)).toBe("about 10 hours");
    expect(slotsToText(100n)).toBe("about a minute");
    expect(text({ claim: undefined, sessionSlots: 9_000n, facts: { decimals: null, slotMs: 216 } })).toContain("A sign-in that lasts about 33 minutes.");
  });

  it("takes decimals only from an account a token program owns", async () => {
    await expect(readDecimals(chain({ owner: pk(SPL_TOKEN_PROGRAM_ID), data: mintData(6) }), mint)).resolves.toBe(6);
    await expect(readDecimals(chain({ owner: pk(TOKEN_2022_PROGRAM_ID), data: mintData(2) }), mint)).resolves.toBe(2);
    await expect(readDecimals(chain({ owner: mint, data: mintData(6) }), mint)).resolves.toBeNull();
    await expect(readDecimals(chain(null), mint)).resolves.toBeNull();
    await expect(readDecimals(chain(null), pk(NATIVE_MINT))).resolves.toBe(9);
  });

  it("falls back to plain figures when a service does not answer", async () => {
    const down = { getAccount: async () => { throw new Error("down"); } } as unknown as ChainReader;
    const client = { config: { chain: down }, slotLengthMs: async () => { throw new Error("down"); } } as unknown as Parameters<typeof requestFacts>[0];
    await expect(requestFacts(client, { mint })).resolves.toEqual({ decimals: null, slotMs: SLOT_MS_ESTIMATE });
  });
});
