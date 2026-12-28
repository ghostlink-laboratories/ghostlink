import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Connection, Keypair, PublicKey, Transaction, type SignatureStatus } from "@solana/web3.js";
import { SYSVAR_CLOCK_ID, TIMELOCK_MIN_SLOTS, TIMELOCK_SECS, conservativePolicy, type Policy } from "@ghostlink/common";
import { POCKET, encodePocketAccount, pocketPda, eventDisc, frameAsProgramLogs } from "@ghostlink/service-kit";
import { vi } from "vitest";
import bs58 from "bs58";
import { CrankJournal } from "../src/journal.js";
import { WatcherState } from "../src/state.js";
import { Watcher } from "../src/index.js";
import { DurableCranker } from "../src/crank.js";
import { confirmed, propose } from "./transaction-fixture.js";

/** The policies below need price feeds to be able to trade. */
const FEEDS = [1, 2].map(b => ({ mint: new Uint8Array(32).fill(b), feedId: new Uint8Array(32).fill(b + 2), decimals: 6 }));

/** The cluster's time at which the fixture's proposal was made, and a slot at which both of its waits are over. */
export const PROPOSED_AT = 1_800_000_000n, DUE = Number(TIMELOCK_MIN_SLOTS) + 101;
const u64 = (n: bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(n); return b; };
/** What the clock account holds. */
export const clockAccount = (slot: number, time: bigint) => ({ owner: new PublicKey("Sysvar1111111111111111111111111111111111111"), executable: false, lamports: 1,
  data: Buffer.concat([u64(BigInt(slot)), Buffer.alloc(24), u64(time)]) });

export function world(totalBudgetLamports = 20_000) {
  const directory = mkdtempSync(join(tmpdir(), "ghostlink-crank-test-")), path = join(directory, "crank.sqlite"), state = join(directory, "state.sqlite");
  const key = randomBytes(32), payer = Keypair.generate(), genesis = Keypair.generate().publicKey.toBase58(), appId = randomBytes(32);
  const pocket = pocketPda(appId), home = Keypair.generate().publicKey, newHome = Keypair.generate().publicKey;
  type Proposal = { id: bigint; change: { home: PublicKey } | { policy: Policy }; executableAt: bigint; proposedSlot: bigint };
  let pending: Proposal | undefined = { id: 1n, change: { home: newHome }, executableAt: PROPOSED_AT + TIMELOCK_SECS, proposedSlot: 1n }, positions = false;
  let slot = DUE, time = PROPOSED_AT + TIMELOCK_SECS, height = 150, valid = true, status: SignatureStatus | null = null;
  const scope = { genesisHash: genesis, pocketProgram: POCKET.toBase58(), payer: payer.publicKey.toBase58() };
  const stores: CrankJournal[] = [];
  const states: WatcherState[] = [];
  const open = () => { const j = new CrankJournal(path, key, scope, { maximumFeeLamports: 10_000, totalBudgetLamports }); stores.push(j); return j; };
  const account = () => {
    const data = encodePocketAccount({ appId, domainHash: randomBytes(32), home, policy: conservativePolicy({ oracleFeeds: FEEDS }),
      pending, speculativePositions: positions ? [{ mint: home, baseMint: home, tokenAccount: home, quantity: 1n, costUsdE6: 1n }] : [],
      bump: PublicKey.findProgramAddressSync([Buffer.from("pocket"), appId], POCKET)[1] });
    return { data, owner: POCKET, executable: false, lamports: 100_000_000 };
  };
  const logs = frameAsProgramLogs(POCKET.toBase58(), ["Program data: " + Buffer.concat([eventDisc("ChangeProposed"), pocket.toBuffer(), u64(pending.id), u64(pending.executableAt)]).toString("base64")]);
  const chain = {
    getGenesisHash: vi.fn(async () => genesis), getSlot: vi.fn(async () => slot),
    getAccountInfoAndContext: vi.fn(async (address: PublicKey, _config?: unknown) => ({ context: { slot }, value: address.toBase58() === SYSVAR_CLOCK_ID ? clockAccount(slot, time) : account() })),
    getLatestBlockhashAndContext: vi.fn(async () => ({ context: { slot }, value: { blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: height + 50 } })),
    getFeeForMessage: vi.fn(async () => ({ context: { slot }, value: 5000 as number | null })),
    getSignatureStatuses: vi.fn(async () => ({ context: { slot }, value: [status] })),
    getBlockHeight: vi.fn(async () => height), isBlockhashValid: vi.fn(async () => ({ context: { slot }, value: valid })),
    sendRawTransaction: vi.fn(async (bytes: Uint8Array) => bs58.encode(Transaction.from(bytes).signature!)),
    confirmTransaction: vi.fn(async () => { status = { slot, confirmations: 1, err: null, confirmationStatus: "confirmed" }; return { value: { err: null }, context: { slot } }; }),
    getSignaturesForAddress: vi.fn(async () => [{ signature: "proposal", slot: 1, err: null, memo: null, blockTime: 0 }]),
    getTransaction: vi.fn(async () => confirmed("proposal", 1, [propose(pocket)], logs)),
  };
  return { directory, path, state, key, payer, genesis, pocket, scope, open, chain,
    cranker: (j = open()) => new DurableCranker(chain as unknown as Connection, payer, j),
    watcher: (j = open()) => {
      const db = new WatcherState(state, key, { genesisHash: genesis, pocketProgram: POCKET.toBase58(), payer: payer.publicKey.toBase58(), receiver: "fixture", threshold: "1" });
      states.push(db); return new Watcher(chain as unknown as Connection, { notify: async () => {} }, 1n, payer, db, j);
    },
    status: (s: SignatureStatus | null) => { status = s; },
    /** Replaces what the pocket holds: a later proposal, by default of the same change, or nothing. */
    propose: (next: Partial<Proposal> | undefined) => { pending = next && { ...pending!, ...next }; }, positions: (open: boolean) => { positions = open; },
    slot: (n: number) => { slot = n; }, time: (t: bigint) => { time = t; }, policy: conservativePolicy({ oracleFeeds: FEEDS }),
    expire: () => { height = 300; slot = DUE + 299; valid = false; status = null; },
    cleanup: () => { for (const db of states) db.close(); for (const store of stores) store.close(); key.fill(0); rmSync(directory, { recursive: true, force: true }); },
  };
}
