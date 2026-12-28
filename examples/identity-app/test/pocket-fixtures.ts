/** A chain in memory, a prover that proves nothing, and a site that asks for a pocket through the real SDK. */
import { IncrementalTree, LOCALNET_DEPLOYMENT, SPL_TOKEN_PROGRAM_ID, bytesToHex, conservativePolicy, hexToBytes, pk, registryLeaf, toBase58, type Policy } from "@ghostlink/common";
import {
  GhostLink, listenForHandoffRequest, requestPocket, softwareSession,
  type ChainAccount, type DerivedIdentity, type HandoffPocketRequest, type PocketState, type RequestPocketOptions,
} from "@ghostlink/sdk";
import { FakeWindow } from "../../../packages/sdk/test/fake-browser.js";
import { builtInTokens } from "../lib/tokens";
import { derive, wallet } from "./context";

export const SITE = "https://shop.example", ID = "https://id.example.com";
export const NOW = 1_000_000n;
export const [SOL, USDC] = builtInTokens("mainnet-beta") as [ReturnType<typeof builtInTokens>[0], ReturnType<typeof builtInTokens>[0]];
export const feed = (token: { mint: string; feedIdHex: string; decimals: number }) => ({ mint: pk(token.mint), feedId: hexToBytes(token.feedIdHex), decimals: token.decimals });
/** A token this app does not know. */
export const STRANGE = { mint: toBase58(new Uint8Array(32).fill(9)), feedIdHex: "0b".repeat(32), decimals: 4 };
export const proposal = (over: Partial<Policy> = {}): Policy => conservativePolicy({ oracleFeeds: [feed(USDC), feed(SOL)], dailyCapUsdE6: 100_000_000n, ...over });

export const mintAccount = (decimals: number): ChainAccount => {
  const data = new Uint8Array(82);
  data[44] = decimals; data[45] = 1;
  return { owner: pk(SPL_TOKEN_PROGRAM_ID), data, lamports: 1n };
};
export const systemAccount: ChainAccount = { owner: new Uint8Array(32), data: new Uint8Array(0), lamports: 5n };

/** An address with a key, made for this run. */
export const freshAddress = () => toBase58(softwareSession().key32);

const SIGNALS = ["registry_root", "census_root", "domain_hash", "app_id", "mint_hi", "mint_lo", "threshold", "min_slot", "session_commitment", "home_hash",
  "claim_holdings", "authorization_context"];

export interface World {
  client: GhostLink;
  identity: DerivedIdentity;
  /** The user's pocket at the site; tests change it. */
  chain: { state: PocketState | null; accounts: Map<string, ChainAccount>; slot: bigint; down: boolean };
  /** Runs while a proof is being made. */
  whileProving: (() => void)[];
  proofs: number;
}

export async function world(): Promise<World> {
  const identity = await derive();
  const tree = new IncrementalTree();
  tree.append(registryLeaf(wallet.publicKey, identity.commitment));
  const chain: World["chain"] = { state: null, slot: NOW, down: false, accounts: new Map([[USDC.mint, mintAccount(USDC.decimals)], [STRANGE.mint, mintAccount(STRANGE.decimals)]]) };
  const w = { identity, chain, whileProving: [], proofs: 0 } as unknown as World;
  const up = () => { if (chain.down) throw new TypeError("fetch failed: https://rpc.test"); };
  const client = await GhostLink.init({
    cluster: "localnet", deployment: LOCALNET_DEPLOYMENT, indexer: "https://indexer.test", origin: ID,
    chain: {
      getGenesisHash: async () => { up(); return "11111111111111111111111111111111"; },
      getSlot: async () => { up(); return chain.slot; },
      getAccount: async (address) => { up(); return chain.accounts.get(toBase58(address)) ?? null; },
      getRecentPerformanceSamples: async () => { up(); return [{ numSlots: 300, samplePeriodSecs: 60 }]; },
    },
    prover: { prove: async (_circuit, input) => {
      w.proofs++;
      for (const change of w.whileProving) change();
      return { proof: { pi_a: ["1", "2", "1"], pi_b: [["1", "2"], ["3", "4"], ["1", "0"]], pi_c: ["5", "6", "1"], protocol: "groth16", curve: "bn128" },
        publicSignals: SIGNALS.map((name) => String(input[name])) };
    } },
  });
  const witness = { registry: { walletPubkey: wallet.publicKey, index: 0, siblings: tree.path(0).siblings, root: tree.root } };
  // Shared by every client `forOrigin` makes: the reads and the prover come from the same configuration.
  const readState = async () => { up(); return chain.state; };
  const forOrigin = client.forOrigin.bind(client);
  Object.assign(client, { witness: async () => witness, pocketState: readState,
    forOrigin: (origin: string) => Object.assign(forOrigin(origin), { pocketState: readState }) });
  w.client = client;
  return w;
}

/** A pocket on record, with only what owner software reads. */
export const record = (over: Partial<PocketState> = {}): PocketState => ({
  home: pk(freshAddress()), policy: proposal({ dailyCapUsdE6: 30_000_000n, sessionMaxSlots: 5_000n }), authorizationEpoch: 3n, sessionExpirySlot: NOW + 10n, maxSessionExpirySlot: NOW + 10n,
  sessionKind: 0, sessionKey: new Uint8Array(32).fill(1), sessionSweepNonce: 0n, changeCount: 0n, appId: new Uint8Array(32), domainHash: new Uint8Array(32), ...over,
});

/** A site asks for a pocket; resolves with the request as this app received it, and what became of it at the site. */
export async function asked(over: Partial<RequestPocketOptions> = {}) {
  const site = new FakeWindow(SITE);
  let popup!: FakeWindow, request!: HandoffPocketRequest;
  site.onOpen = (window) => { popup = window; };
  const answer = requestPocket({ identityOrigin: ID, window: site, deployment: LOCALNET_DEPLOYMENT, sessionKey: softwareSession().key32, sessionSlots: 9_000n, policy: proposal(),
    currentSlot: async () => NOW, ...over });
  const outcome = answer.then((pocket) => ({ pocket }), (error: { code: string; identityCode?: string }) => ({ code: error.code, identityCode: error.identityCode }));
  listenForHandoffRequest({ window: popup.self, deployment: LOCALNET_DEPLOYMENT, onRequest: () => undefined, onPocketRequest: (r) => { request = r; } });
  await Promise.resolve();
  /** Everything the site received after the request. */
  const answers = () => site.calls.map(({ message }) => message).filter((m) => m.type !== "ready");
  return { request, outcome, answers, site };
}

export const hex = bytesToHex;
