/**
 * Explicit synthetic genesis state for testing the timelock without waiting 24 hours. A change is
 * executable once its time has passed and 216,000 slots have, so the validator starts beyond that
 * slot (scripts/localnet-e2e.sh). `mature` has both waits behind it; the other two each have one
 * still to come.
 */
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Keypair, PublicKey } from "@solana/web3.js";
import { conservativePolicy } from "@ghostlink/common";
import { POCKET, encodePocketAccount } from "@ghostlink/service-kit";

/** The policies below need price feeds to be able to trade. */
const FEEDS = [1, 2].map(b => ({ mint: new Uint8Array(32).fill(b), feedId: new Uint8Array(32).fill(b + 2), decimals: 6 }));

const seed = (value: string) => createHash("sha256").update(`ghostlink watcher fixture:${value}`).digest();
const LATER = { executableAt: 1n << 40n, proposedSlot: 1n << 40n };
const WAITS = { mature: { executableAt: 0n, proposedSlot: 0n }, time: { executableAt: LATER.executableAt, proposedSlot: 0n },
  slots: { executableAt: 0n, proposedSlot: LATER.proposedSlot } };
export function watcherGenesis() {
  return (["mature", "time", "slots"] as const).map(kind => {
    const appId = seed(kind), [pocket, bump] = PublicKey.findProgramAddressSync([Buffer.from("pocket"), appId], POCKET);
    const home = Keypair.fromSeed(seed(`${kind}:home`)).publicKey, newHome = Keypair.fromSeed(seed(`${kind}:new-home`)).publicKey;
    return { kind, appId, pocket, bump, home, newHome, waits: WAITS[kind] };
  });
}

export function writeWatcherGenesis(directory: string) {
  for (const fixture of watcherGenesis()) {
    const data = encodePocketAccount({ appId: fixture.appId, home: fixture.home, policy: conservativePolicy({ oracleFeeds: FEEDS }), bump: fixture.bump,
      changeCount: 1n, pending: { id: 0n, change: { home: fixture.newHome }, ...fixture.waits } });
    writeFileSync(join(directory, `watcher-${fixture.kind}.json`), JSON.stringify({ pubkey: fixture.pocket.toBase58(),
      account: { lamports: 100_000_000, data: [data.toString("base64"), "base64"], owner: POCKET.toBase58(), executable: false, rentEpoch: 0 } }));
  }
}
