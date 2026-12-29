/**
 * The integration journey through the client: registration, census,
 * witnesses, owner actions and the chain reads they depend on. Fixtures are
 * the published development vectors and proofs; the network is mocked.
 */
import { readFileSync } from "node:fs";
import { sha256 } from "@noble/hashes/sha2.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import { describe, expect, it, vi } from "vitest";
import {
  LOCALNET_DEPLOYMENT, SLOT_MS_ESTIMATE, SPL_TOKEN_PROGRAM_ID, SYSVAR_CLOCK_ID, bindingPda, bytesToHex, censusConfigPda, censusLeaf, censusTreePda, fieldToBytes32, hexToBytes, pk,
  pocketAuthorizationContext, proofToBytes, registryLeaf, registryTreePda, relayerRequestDigest, sessionDeployment, timelockPassed, toBase58,
  type Policy, type SweepReceiptPair,
} from "@ghostlink/common";
import {
  GhostLink, IndexerRequestError, OwnerActionUnconfirmedError, POCKET_ACCOUNT_SIZE, SweepIncompleteError, TREE_ACCOUNT_SIZE, UnknownRootError, WitnessPendingError, associatedTokenAddress, buildLoginInput,
  decodePocketAccount, decodeTreeRoots, jsonRpcChainReader, normalizeClaim, ownerActionRequest, pocketChangeBorsh, provenClaim,
  sessionPublicKey, softwareSession, holdingsClaim, claimMintFields, unsweptSources,
  type ChainAccount, type ChainReader, type DerivedIdentity, type PocketChange, type Prover,
} from "../src/index.js";
import { fixturePolicy } from "./fixture-policy.js";
import { loginSignalsOf } from "./prover.js";

const vectors = JSON.parse(readFileSync(new URL("../../common/fixtures/vectors.json", import.meta.url), "utf8"));
const actions = JSON.parse(readFileSync(new URL("../../../circuits/keys/owner_actions.json", import.meta.url), "utf8"));
const loginFixture = JSON.parse(readFileSync(new URL("../../../circuits/keys/login_proof.json", import.meta.url), "utf8"));
const login = vectors.circuits.login, owner = vectors.circuits.owner;
const origin: string = vectors.identity.origin;
const wallet = hexToBytes(vectors.identity.walletPubkey);
const walletSeed = hexToBytes(vectors.identity.walletSeed);
const mint = hexToBytes(vectors.census.mint);
const home = hexToBytes(vectors.identity.homeAddress);
const pocketAddress = bs58.decode(vectors.pdas.pocket.address);
const appId = BigInt(vectors.identity.appId);
const identity: DerivedIdentity = {
  secret: hexToBytes(vectors.identity.sBytes), sField: BigInt(vectors.identity.sField),
  commitment: BigInt(vectors.identity.commitment), deterministic: true, method: "signMessage", withFactor: false,
};
const registryWitness = {
  walletPubkey: wallet, index: Number(owner.private.reg_index),
  siblings: owner.private.reg_siblings.map(BigInt) as bigint[], root: BigInt(owner.public.registry_root),
};
const LOCAL_GENESIS = bs58.encode(new Uint8Array(32).fill(7));
const POCKET_PROGRAM = pk(LOCALNET_DEPLOYMENT.pocketProgram);

/** The cluster time the owner proofs in circuits/keys/owner_actions.json were made at. */
const NOW = 1_800_000_000n;
const u64le = (v: bigint) => { const b = new Uint8Array(8); for (let i = 0; i < 8; i++) b[i] = Number((v >> BigInt(8 * i)) & 0xffn); return b; };
/** The clock account: slot, epoch start, epoch, leader schedule epoch, unix time. */
const clockAccount = (unixTimestamp: bigint, slot = 1_000n): ChainAccount => ({ owner: pk("Sysvar1111111111111111111111111111111111111"), lamports: 1n,
  data: Uint8Array.from([slot, 0n, 0n, 0n, unixTimestamp].flatMap(v => [...u64le(v)])) });

/** A PocketV4 account with the fields owner software reads; everything else zero. */
function pocketAccount(state: { home?: Uint8Array; policy?: Policy; sweepNonce?: bigint; changeCount?: bigint; epoch?: bigint; pending?: PocketChange; pendingId?: bigint;
  maxExpiry?: bigint; appIdBytes?: Uint8Array; sessionExpiry?: bigint }): Uint8Array {
  const out = new Uint8Array(POCKET_ACCOUNT_SIZE);
  let off = 0;
  const put = (bytes: Uint8Array) => { out.set(bytes, off); off += bytes.length; };
  const u64 = (v: bigint) => put(u64le(v));
  put(sha256(new TextEncoder().encode("account:PocketV4")).subarray(0, 8));
  put(state.appIdBytes ?? fieldToBytes32(appId));
  put(fieldToBytes32(BigInt(vectors.identity.domainHash)));
  put(state.home ?? home);
  put(new Uint8Array(1 + 33)); u64(state.sessionExpiry ?? 5000n); u64(state.epoch ?? 0n);
  put(pocketChangeBorsh({ policy: state.policy ?? fixturePolicy() }).subarray(1));
  if (state.pending) { put(new Uint8Array([1])); put(pocketChangeBorsh(state.pending)); u64(state.pendingId ?? 0n); u64(NOW + 86_400n); u64(999n); } else put(new Uint8Array([0]));
  off += 8 + 25 * 8 + 256 + 1;
  u64(state.maxExpiry ?? 0n); u64(0n); u64(state.sweepNonce ?? 0n); u64(state.changeCount ?? 0n);
  return out;
}

function chainOf(accounts: Map<string, ChainAccount>, slot = 1_000n, genesis = LOCAL_GENESIS) {
  return {
    getGenesisHash: vi.fn(async () => genesis),
    getSlot: vi.fn(async () => slot),
    getAccount: vi.fn(async (address: Uint8Array, _minContextSlot?: bigint) => {
      const name = bs58.encode(address);
      return accounts.get(name) ?? (name === SYSVAR_CLOCK_ID ? clockAccount(NOW, slot) : null);
    }),
  } satisfies ChainReader;
}
const pocketOwned = (data: Uint8Array): ChainAccount => ({ owner: POCKET_PROGRAM, data, lamports: 10_000_000n });

const confirmed = (requestIdHex: string) =>
  Response.json({ requestIdHex, state: "confirmed", signature: "1".repeat(64), slot: 50, confirmationStatus: "confirmed" });

function relayer(reply: (path: string, body: Record<string, unknown>) => Response = (_p, body) => confirmed(String(body.requestIdHex))) {
  return vi.fn(async (url: unknown, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    return reply(path, init?.body ? JSON.parse(String(init.body)) : {});
  });
}

describe("chain reads", () => {
  it("speaks Solana JSON-RPC over fetch with no RPC client", async () => {
    const data = new Uint8Array([1, 2, 3, 250]);
    const fetchFn = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const { method, params } = JSON.parse(String(init!.body));
      if (method === "getGenesisHash") return Response.json({ jsonrpc: "2.0", id: 1, result: LOCAL_GENESIS });
      if (method === "getSlot") return Response.json({ jsonrpc: "2.0", id: 1, result: 77 });
      expect(params[1]).toEqual({ encoding: "base64", commitment: "confirmed", minContextSlot: 70 });
      if (params[0] === bs58.encode(home)) return Response.json({ jsonrpc: "2.0", id: 1, result: { context: { slot: 77 }, value: null } });
      if (params[0] === bs58.encode(wallet)) return Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32016, message: "Minimum context slot has not been reached" } });
      return Response.json({ jsonrpc: "2.0", id: 1, result: { context: { slot: 77 }, value: {
        owner: LOCALNET_DEPLOYMENT.pocketProgram, lamports: 5, executable: false, data: [Buffer.from(data).toString("base64"), "base64"] } } });
    });
    const reader = jsonRpcChainReader("https://rpc.test", { fetchFn });
    expect(await reader.getGenesisHash()).toBe(LOCAL_GENESIS);
    expect(await reader.getSlot()).toBe(77n);
    expect(await reader.getAccount(pocketAddress, 70n)).toEqual({ owner: POCKET_PROGRAM, data, lamports: 5n });
    expect(await reader.getAccount(home, 70n)).toBeNull();
    await expect(reader.getAccount(wallet, 70n)).rejects.toThrow(/Minimum context slot/);
  });

  it("decodes the pocket fields owner actions bind, including the exact pending change bytes", () => {
    const newHome = new Uint8Array(32).fill(5);
    const state = decodePocketAccount(pocketAccount({ sweepNonce: 7n, changeCount: 5n, epoch: 3n, maxExpiry: 4321n, pending: { home: newHome }, pendingId: 4n }));
    expect(state).toMatchObject({ sessionSweepNonce: 7n, changeCount: 5n, authorizationEpoch: 3n, maxSessionExpirySlot: 4321n, sessionExpirySlot: 5000n,
      home, policy: fixturePolicy(), pending: { id: 4n, change: { home: newHome }, executableAt: NOW + 86_400n, proposedSlot: 999n, executableFromSlot: 216_999n } });
    expect(state.policy.maxPriceAgeSecs).toBe(90);
    // A change waits for both: the day has passed here, the slots have not.
    expect(timelockPassed(state.pending!, { unixTimestamp: NOW + 90_000n, slot: 216_998n })).toBe(false);
    expect(timelockPassed(state.pending!, { unixTimestamp: NOW + 90_000n, slot: 216_999n })).toBe(true);
    expect(state.pending!.borsh).toEqual(pocketChangeBorsh({ home: newHome }));
    const policy = { ...fixturePolicy(), dailyCapUsdE6: 7_000_000n, speculative: undefined };
    const withPolicy = decodePocketAccount(pocketAccount({ pending: { policy: fixturePolicy() }, policy, changeCount: 2n }));
    expect(withPolicy.pending!.change).toEqual({ policy: fixturePolicy() });
    expect(withPolicy.changeCount).toBe(2n);
    expect(() => decodePocketAccount(new Uint8Array(100))).toThrow(/PocketV4/);
    const older = pocketAccount({}); // An account of the previous layout is refused, not misread.
    older.set(sha256(new TextEncoder().encode("account:PocketV3")).subarray(0, 8));
    expect(() => decodePocketAccount(older)).toThrow(/not a PocketV4 account/);
  });

  it("reads the time from the cluster's clock account, and only from there", async () => {
    const accounts = new Map<string, ChainAccount>([[SYSVAR_CLOCK_ID, clockAccount(NOW + 5n, 77n)]]);
    const client = await GhostLink.init({ cluster: "localnet", indexer: "https://indexer.test", origin, chain: chainOf(accounts) });
    expect(await client.clusterClock()).toEqual({ unixTimestamp: NOW + 5n, slot: 77n });
    accounts.set(SYSVAR_CLOCK_ID, { ...clockAccount(NOW), owner: POCKET_PROGRAM });
    await expect(client.clusterClock()).rejects.toThrow(/did not return the cluster clock/);
  });

  it("checks the chain is the deployment's before reading, and refuses accounts of other programs", async () => {
    const accounts = new Map([[vectors.pdas.pocket.address, pocketOwned(pocketAccount({}))]]);
    const devnet = chainOf(accounts, 1n, "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG");
    const wrong = await GhostLink.init({ cluster: "localnet", indexer: "https://indexer.test", origin, chain: devnet });
    await expect(wrong.pocketState(pocketAddress)).rejects.toThrow(/genesis|public/i);
    expect(devnet.getAccount).not.toHaveBeenCalled();
    const client = await GhostLink.init({ cluster: "localnet", indexer: "https://indexer.test", origin, chain: chainOf(accounts) });
    expect((await client.pocketState(pocketAddress))?.home).toEqual(home);
    expect(await client.pocketState(home)).toBeNull();
    accounts.set(bs58.encode(home), { owner: new Uint8Array(32).fill(9), data: new Uint8Array(POCKET_ACCOUNT_SIZE), lamports: 1n });
    await expect(client.pocketState(home)).rejects.toThrow(/not owned by the deployment's pocket program/);
    expect(await client.currentSlot()).toBe(1_000n);
    await expect((await GhostLink.init({ cluster: "localnet", indexer: "https://indexer.test", origin })).currentSlot()).rejects.toThrow(/no chain reader/);
  });
});

describe("slot length", () => {
  const withSamples = (samples: unknown) => GhostLink.init({ cluster: "localnet", indexer: "https://indexer.test", origin,
    chain: { ...chainOf(new Map()), ...(samples === undefined ? {} : { getRecentPerformanceSamples: vi.fn(async () => samples as never) }) } });
  it("measures slots from the chain's performance samples, and falls back to the estimate", async () => {
    expect(await (await withSamples([{ numSlots: 278, samplePeriodSecs: 60 }, { numSlots: 277, samplePeriodSecs: 60 }])).slotLengthMs()).toBeCloseTo(216.2, 1);
    for (const none of [undefined, [], null, [{ numSlots: 0, samplePeriodSecs: 60 }], [{ numSlots: 10, samplePeriodSecs: -1 }]]) {
      expect(await (await withSamples(none)).slotLengthMs()).toBe(SLOT_MS_ESTIMATE);
      expect(await (await withSamples(none)).slotLengthMs(400)).toBe(400);
    }
    expect(await (await GhostLink.init({ cluster: "localnet", indexer: "https://indexer.test", origin })).slotLengthMs()).toBe(SLOT_MS_ESTIMATE);
  });
  it("reads them over JSON-RPC", async () => {
    const fetchFn = vi.fn(async () => Response.json({ jsonrpc: "2.0", id: 1, result: [{ slot: 9, numSlots: 250, samplePeriodSecs: 60, numTransactions: 1 }] }));
    const samples = await jsonRpcChainReader("https://rpc.test", { fetchFn }).getRecentPerformanceSamples!(5);
    expect(samples[0]).toMatchObject({ numSlots: 250, samplePeriodSecs: 60 });
    expect(JSON.parse(String((fetchFn.mock.calls as unknown as [string, RequestInit][])[0]![1].body))).toMatchObject({ method: "getRecentPerformanceSamples", params: [5] });
  });
});

describe("registration and census", () => {
  const signMessage = async (message: Uint8Array) => ed25519.sign(message, walletSeed);

  it("registers through the relayer with only the commitment and the wallet's signature", async () => {
    expect(ed25519.getPublicKey(walletSeed)).toEqual(wallet);
    const fetchFn = relayer();
    const save = vi.fn();
    const client = await GhostLink.init({ cluster: "localnet", indexer: "https://indexer.test", relayer: "https://relayer.test", origin, fetchFn });
    const receipt = await client.register({ identity, wallet, signMessage }, { save });
    expect(receipt.state).toBe("confirmed");
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(String(url)).toBe("https://relayer.test/register");
    const body = JSON.parse(String(init!.body));
    expect(body.walletPubkey).toBe(bs58.encode(wallet));
    expect(body.commitmentHex).toBe(bytesToHex(fieldToBytes32(identity.commitment)));
    // The published registration vector: the local registry build expects the devnet tag.
    expect(body.messageHex).toBe(vectors.registration.messageHex);
    expect(JSON.stringify(body)).not.toContain(vectors.identity.sBytes);
    // Deterministic: a retry after a lost reply is the same operation.
    const { requestIdHex, ...request } = body;
    expect(requestIdHex).toBe(relayerRequestDigest("/register", request));
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ route: "/register", requestIdHex }));
    // A wallet that signs something else is refused before anything is sent.
    await expect(client.register({ identity, wallet, signMessage: async (m) => ed25519.sign(m, new Uint8Array(32).fill(1)) }))
      .rejects.toThrow(/does not verify/);
    expect(fetchFn).toHaveBeenCalledOnce();
  });

  it("builds the same registration as instructions, and refuses a wallet already registered", async () => {
    const accounts = new Map<string, ChainAccount>();
    const client = await GhostLink.init({ cluster: "localnet", indexer: "https://indexer.test", origin, chain: chainOf(accounts) });
    const payer = new Uint8Array(32).fill(3);
    const [verify, register] = await client.registerInstructions({ identity, wallet, signMessage, payer });
    expect(bs58.encode(verify!.programId)).toBe("Ed25519SigVerify111111111111111111111111111");
    expect(verify!.data.subarray(16, 48)).toEqual(wallet);
    const message = verify!.data.subarray(16 + 32 + 64);
    expect(ed25519.verify(verify!.data.subarray(48, 112), message, wallet)).toBe(true);
    expect(bs58.encode(register!.programId)).toBe(LOCALNET_DEPLOYMENT.registryProgram);
    expect(register!.keys.map(k => bs58.encode(k.pubkey))).toEqual([bs58.encode(payer), bs58.encode(wallet),
      bs58.encode(bindingPda(wallet, pk(LOCALNET_DEPLOYMENT.registryProgram)).address), expect.any(String),
      "Sysvar1nstructions1111111111111111111111111", "11111111111111111111111111111111"]);
    expect(register!.data.subarray(8)).toEqual(fieldToBytes32(identity.commitment));
    const binding = new Uint8Array(56); binding.set(fieldToBytes32(identity.commitment), 16);
    // Lamports sent to the binding address before registering leave a system account: not a registration.
    accounts.set(bs58.encode(bindingPda(wallet, pk(LOCALNET_DEPLOYMENT.registryProgram)).address),
      { owner: new Uint8Array(32), data: binding, lamports: 1n });
    await expect(client.registeredCommitment(wallet)).resolves.toBeNull();
    await expect(client.registerInstructions({ identity, wallet, signMessage, payer })).resolves.toHaveLength(2);
    accounts.set(bs58.encode(bindingPda(wallet, pk(LOCALNET_DEPLOYMENT.registryProgram)).address),
      { owner: pk(LOCALNET_DEPLOYMENT.registryProgram), data: binding, lamports: 1n });
    await expect(client.registerInstructions({ identity, wallet, signMessage, payer })).rejects.toThrow(/already registered with this identity/);
    await expect(client.registeredCommitment(wallet)).resolves.toBe(identity.commitment);
  });

  it("snapshots a mint's associated token account, or an explicit holding, and reads the census fee for instructions", async () => {
    const fetchFn = relayer();
    const config = new Uint8Array(17); config.set(sha256(new TextEncoder().encode("account:Config")).subarray(0, 8)); config[8] = 0xa0; config[9] = 0x86; config[10] = 0x01;
    const accounts = new Map([[bs58.encode(censusConfigPda(pk(LOCALNET_DEPLOYMENT.censusProgram)).address),
      { owner: pk(LOCALNET_DEPLOYMENT.censusProgram), data: config, lamports: 1n }]]);
    const client = await GhostLink.init({ cluster: "localnet", indexer: "https://indexer.test", relayer: "https://relayer.test", origin, fetchFn,
      chain: chainOf(accounts) });
    await client.snapshot({ wallet, mint });
    await client.snapshot({ wallet, holding: wallet });
    const bodies = fetchFn.mock.calls.map(([, init]) => JSON.parse(String(init!.body)));
    expect(bodies[0]).toMatchObject({ wallet: bs58.encode(wallet), holding: bs58.encode(associatedTokenAddress(wallet, mint)) });
    expect(bodies[1]).toMatchObject({ holding: bs58.encode(wallet) });
    // Each snapshot is a new operation: two snapshots never share a request ID.
    expect(bodies[0].requestIdHex).not.toBe(bodies[1].requestIdHex);
    const [ix] = await client.snapshotInstructions({ wallet, mint, payer: wallet });
    expect(ix!.data.subarray(8)).toEqual(new Uint8Array([0xa0, 0x86, 0x01, 0, 0, 0, 0, 0])); // 100 000 lamports read from the config
    await expect(client.snapshot({ wallet } as never)).rejects.toThrow(/mint/);
  });
});

describe("witnesses", () => {
  const binding = { leafIndex: Number(login.private.reg_index), commitment: bytesToHex(fieldToBytes32(identity.commitment)), slot: "10" };
  const census = { leafIndex: Number(login.private.cen_index), wallet: bs58.encode(wallet), mint: bs58.encode(mint),
    amount: vectors.census.amount, slot: vectors.census.slot };
  function indexer(pendingCalls = 0) {
    let calls = 0;
    return vi.fn(async (url: unknown) => {
      const path = new URL(String(url)).pathname + new URL(String(url)).search;
      if (path.startsWith("/registry/binding/")) {
        if (calls++ < pendingCalls) return Response.json({ error: "not yet", completesAfterSlot: "300" }, { status: 404 });
        return Response.json(binding);
      }
      if (path.startsWith("/census/latest")) return Response.json(census);
      if (path === `/path/registry/${binding.leafIndex}`) return Response.json({ tree: "registry", index: binding.leafIndex, siblings: login.private.reg_siblings, root: login.public.registry_root });
      if (path === `/path/census/${census.leafIndex}`) return Response.json({ tree: "census", index: census.leafIndex, siblings: login.private.cen_siblings, root: login.public.census_root });
      return Response.json({ error: "no such route" }, { status: 404 });
    });
  }

  it("gathers verified registry and census paths a proof accepts", async () => {
    const client = await GhostLink.init({ cluster: "localnet", indexer: "https://indexer.test", origin, fetchFn: indexer() });
    const witness = await client.witness({ identity, wallet, mint });
    expect(witness.registry.root).toBe(BigInt(login.public.registry_root));
    expect(witness.census).toMatchObject({ amount: BigInt(vectors.census.amount), slot: BigInt(vectors.census.slot), root: BigInt(login.public.census_root) });
    const { input } = buildLoginInput({ identity, origin, witness, claim: { mint, threshold: BigInt(login.public.threshold), maxAgeSlots: 9000n },
      minSlot: BigInt(login.public.min_slot), session: sessionPublicKey(0, softwareSession(hexToBytes(vectors.identity.sessionSeed)).key32),
      expirySlot: BigInt(vectors.identity.expirySlot), home, policy: fixturePolicy() });
    expect(input).toEqual({ ...login.public, ...login.private });
    expect((await client.witness({ identity, wallet })).census).toBeUndefined();
  });

  it("proves a snapshot of the last day when the site's window allows it", async () => {
    const client = await GhostLink.init({ cluster: "localnet", indexer: "https://indexer.test", origin, fetchFn: indexer() });
    const witness = await client.witness({ identity, wallet, mint }), taken = BigInt(vectors.census.slot), currentSlot = taken + 400_000n;
    const within = (maxAgeSlots: bigint) => buildLoginInput({ identity, origin, witness, claim: { mint, threshold: BigInt(login.public.threshold), maxAgeSlots },
      currentSlot, session: sessionPublicKey(0, softwareSession(hexToBytes(vectors.identity.sessionSeed)).key32), expirySlot: currentSlot + 9_000n, home });
    expect(within(432_000n).input).toMatchObject({ slot: taken.toString(), min_slot: (currentSlot - 432_000n).toString() });
    expect(() => within(9_000n)).toThrow(/does not satisfy the holdings claim/);
  });

  /** Tree accounts of the deployment's programs holding exactly these roots. */
  function trees(registryRoot: string | bigint, censusRoot: string | bigint) {
    const account = (root: string | bigint, owner: string): ChainAccount => {
      const data = new Uint8Array(TREE_ACCOUNT_SIZE);
      data.set(sha256(new TextEncoder().encode("account:TreeState")).subarray(0, 8));
      data.set(fieldToBytes32(BigInt(root)), 8 + 8 + 32 * 26 + 32 * 5);
      return { owner: pk(owner), data, lamports: 1n };
    };
    const d = LOCALNET_DEPLOYMENT;
    return new Map([[toBase58(registryTreePda(pk(d.registryProgram)).address), account(registryRoot, d.registryProgram)],
      [toBase58(censusTreePda(pk(d.censusProgram)).address), account(censusRoot, d.censusProgram)]]);
  }

  it("refuses a root the programs do not hold when it can read the chain", async () => {
    const good = [login.public.registry_root, login.public.census_root] as const;
    const clientOn = (accounts: Map<string, ChainAccount>) =>
      GhostLink.init({ cluster: "localnet", indexer: "https://indexer.test", origin, fetchFn: indexer(), chain: chainOf(accounts) });
    await expect((await clientOn(trees(...good))).witness({ identity, wallet, mint })).resolves.toMatchObject({ census: { index: census.leafIndex } });
    // The served paths are self-consistent, so only the chain can tell.
    for (const [accounts, tree] of [[trees(1n, good[1]), "registry"], [trees(good[0], 1n), "census"]] as const) {
      const error = await (await clientOn(accounts)).witness({ identity, wallet, mint }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(UnknownRootError);
      expect(error).toMatchObject({ tree });
    }
    const foreign = trees(...good);
    for (const [key, value] of foreign) foreign.set(key, { ...value, owner: new Uint8Array(32).fill(9) });
    await expect((await clientOn(foreign)).witness({ identity, wallet })).rejects.toThrow(/tree account is unavailable/);
    await expect((await clientOn(new Map())).witness({ identity, wallet })).rejects.toThrow(/tree account is unavailable/);
    // The whole-tree path gets the same check.
    const leaf = registryLeaf(wallet, identity.commitment);
    const lying = await GhostLink.init({ cluster: "localnet", indexer: "https://indexer.test", origin, chain: chainOf(trees(1n, good[1])),
      fetchFn: async () => Response.json({ from: 0, nextIndex: 1, leaves: [leaf.toString()] }) });
    await expect(lying.localWitness("registry", leaf)).rejects.toBeInstanceOf(UnknownRootError);
    expect(() => decodeTreeRoots(new Uint8Array(TREE_ACCOUNT_SIZE))).toThrow(/TreeState/);
    expect(decodeTreeRoots(trees(...good).values().next().value!.data)).toEqual([fieldToBytes32(BigInt(good[0]))]);
  });

  it("uses paths rebuilt locally without asking the indexer about the wallet", async () => {
    const fetchFn = indexer();
    const client = await GhostLink.init({ cluster: "localnet", indexer: "https://indexer.test", origin, fetchFn });
    const full = await client.witness({ identity, wallet, mint });
    fetchFn.mockClear();
    const { walletPubkey: _wallet, ...registry } = full.registry;
    expect(await client.witness({ identity, wallet, mint, registry, census: full.census })).toEqual(full);
    expect((await client.witness({ identity, wallet, registry })).census).toBeUndefined();
    expect(fetchFn).not.toHaveBeenCalled();
    await expect(client.witness({ identity, wallet: home, registry })).rejects.toThrow(/given registry path is not for this wallet/);
    await expect(client.witness({ identity, wallet, mint, registry, census: { ...full.census!, amount: full.census!.amount + 1n } }))
      .rejects.toThrow(/given census path is not for this wallet/);
    await expect(client.witness({ identity, wallet, registry, census: full.census })).rejects.toThrow(/needs its mint/);
    const untrusted = await GhostLink.init({ cluster: "localnet", indexer: "https://indexer.test", origin, fetchFn, chain: chainOf(trees(1n, 1n)) });
    await expect(untrusted.witness({ identity, wallet, registry })).rejects.toBeInstanceOf(UnknownRootError);
  });

  it("publishes nothing from a census witness when the login makes no claim", async () => {
    const client = await GhostLink.init({ cluster: "localnet", indexer: "https://indexer.test", origin, fetchFn: indexer() });
    const witness = await client.witness({ identity, wallet, mint });
    const { input } = buildLoginInput({ identity, origin, witness, session: sessionPublicKey(0, softwareSession().key32), expirySlot: 10n, home: new Uint8Array(32) });
    expect(input).toMatchObject({ census_root: "0", amount: "0", slot: "0", cen_index: "0", claim_holdings: "0" });
    expect(input.cen_siblings).toEqual(new Array(26).fill("0"));
  });

  it("refuses a wallet registered with another identity", async () => {
    const client = await GhostLink.init({ cluster: "localnet", indexer: "https://indexer.test", origin, fetchFn: indexer() });
    await expect(client.witness({ identity: { commitment: identity.commitment + 1n }, wallet })).rejects.toThrow(/different identity/);
  });

  it("throws WitnessPendingError at once without wait, and waits up to its deadline with it", async () => {
    const pending = await GhostLink.init({ cluster: "localnet", indexer: "https://indexer.test", origin, fetchFn: indexer(2) });
    await expect(pending.witness({ identity, wallet })).rejects.toBeInstanceOf(WitnessPendingError);
    const fetchFn = indexer(2);
    const waiting = await GhostLink.init({ cluster: "localnet", indexer: "https://indexer.test", origin, fetchFn });
    await expect(waiting.witness({ identity, wallet, wait: { timeoutMs: 5_000, pollMs: 1 } })).resolves.toMatchObject({ registry: { index: binding.leafIndex } });
    const stuck = await GhostLink.init({ cluster: "localnet", indexer: "https://indexer.test", origin, fetchFn: indexer(1_000) });
    const started = Date.now();
    const error = await stuck.witness({ identity, wallet, wait: { timeoutMs: 50, pollMs: 10 } }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WitnessPendingError);
    expect((error as WitnessPendingError).completesAfterSlot).toBe(300n);
    expect(Date.now() - started).toBeLessThan(2_000);
    const missing = await GhostLink.init({ cluster: "localnet", indexer: "https://indexer.test", origin,
      fetchFn: async () => Response.json({ error: "not registered" }, { status: 404 }) });
    await expect(missing.witness({ identity, wallet })).rejects.toMatchObject({ name: "IndexerRequestError", status: 404, serverMessage: "not registered" });
    await expect(missing.witness({ identity, wallet, wait: { timeoutMs: 20, pollMs: 5 } })).rejects.toBeInstanceOf(IndexerRequestError);
  });
});

describe("owner actions", () => {
  const proved = (name: string) => actions[name] as { validUntil: string; proof: object; publicSignals: string[] };
  async function ownerClient(state: Parameters<typeof pocketAccount>[0], options: { fetchFn?: typeof fetch; afterProof?: () => void } = {}) {
    const accounts = new Map([[vectors.pdas.pocket.address, pocketOwned(pocketAccount(state))]]);
    const inputs: Record<string, unknown>[] = [];
    const prover: Prover = { prove: vi.fn(async (circuit, input) => {
      expect(circuit).toBe("owner");
      inputs.push(input);
      const hit = Object.values(actions).find((a: any) => a?.publicSignals?.[3] === input.action_hash) as { proof: object; publicSignals: string[] } | undefined;
      if (!hit) throw new Error(`no fixture proof for action hash ${String(input.action_hash)}`);
      options.afterProof?.();
      return structuredClone(hit);
    }) };
    const client = await GhostLink.init({ cluster: "localnet", indexer: "https://indexer.test", relayer: "https://relayer.test", origin, prover,
      chain: chainOf(accounts), fetchFn: options.fetchFn });
    return { client, inputs, accounts };
  }

  it("proves a sweep for the chain's home and a limited time, exactly as the program checks it", async () => {
    const { client, inputs } = await ownerClient({});
    const authorization = await client.proveOwnerAction({ identity, witness: { registry: registryWitness }, action: "sweep" });
    const fixture = proved("sweep");
    expect(inputs[0]).toEqual({ ...owner.private, registry_root: fixture.publicSignals[0], domain_hash: fixture.publicSignals[1],
      app_id: fixture.publicSignals[2], action_hash: fixture.publicSignals[3] });
    expect(authorization).toMatchObject({ action: "sweep", pocket: pocketAddress, appId, validUntil: NOW + 1_800n, home,
      registryRoot: registryWitness.root, proof: proofToBytes(fixture.proof as never) });
    const request = ownerActionRequest(authorization, { tokenPairs: [{ source: new Uint8Array(32).fill(8), mint }] });
    expect(request).toEqual({ pocket: vectors.pdas.pocket.address, action: "sweep", home: bs58.encode(home),
      tokenPairs: [{ source: bs58.encode(new Uint8Array(32).fill(8)), mint: bs58.encode(mint) }],
      proofAHex: bytesToHex(authorization.proof.a), proofBHex: bytesToHex(authorization.proof.b), proofCHex: bytesToHex(authorization.proof.c),
      registryRootHex: bytesToHex(fieldToBytes32(registryWitness.root)), validUntil: "1800001800" });
    const [budget, sweep] = client.ownerActionInstructions(authorization, { payer: home, tokenPairs: [{ source: wallet, destination: mint }] });
    expect(bs58.encode(budget!.programId)).toBe("ComputeBudget111111111111111111111111111111");
    expect(bs58.encode(sweep!.programId)).toBe(LOCALNET_DEPLOYMENT.pocketProgram);
    expect(sweep!.data.subarray(8)).toEqual(Uint8Array.from([1, ...authorization.proof.a, ...authorization.proof.b, ...authorization.proof.c,
      ...fieldToBytes32(registryWitness.root), ...u64le(1_800_001_800n)]));
    expect(sweep!.keys.slice(-2).map(k => k.pubkey)).toEqual([wallet, mint]);
  });

  it("measures a proof's life on the cluster clock, never on this device's", async () => {
    vi.useFakeTimers({ now: 0, toFake: ["Date"] }); // A device whose clock is decades behind.
    try {
      const { client, inputs, accounts } = await ownerClient({});
      const prove = (validForSecs?: number) => client.proveOwnerAction({ identity, witness: { registry: registryWitness }, action: "sweep", validForSecs });
      accounts.set(SYSVAR_CLOCK_ID, clockAccount(NOW + 86_400n));
      expect((await prove()).validUntil).toBe(BigInt(proved("sweepNextDay").validUntil));
      expect(inputs[0]!.action_hash).toBe(proved("sweepNextDay").publicSignals[3]);
      accounts.set(SYSVAR_CLOCK_ID, clockAccount(NOW + 1_200n));
      expect((await prove(600)).validUntil).toBe(NOW + 1_800n);
      for (const bad of [0, 59, 3_541, 90.5, NaN, -1, "600" as never]) await expect(prove(bad)).rejects.toThrow(/validForSecs must be 60 to 3540/);
      expect(inputs).toHaveLength(2);
    } finally { vi.useRealTimers(); }
    const slow = await ownerClient({}, { afterProof: () => { slow.accounts.set(SYSVAR_CLOCK_ID, clockAccount(NOW + 1_801n)); } });
    await expect(slow.client.proveOwnerAction({ identity, witness: { registry: registryWitness }, action: "sweep" })).rejects.toThrow(/expired while it was being made/);
  });

  it("submits through the relayer with a deterministic request ID, and keeps policy changes off the relayer", async () => {
    // The relayer's transaction lands: the pocket's session closes and its epoch rises.
    const fetchFn = relayer((_path, body) => {
      accounts.set(vectors.pdas.pocket.address, pocketOwned(pocketAccount({ epoch: 1n, sessionExpiry: 0n })));
      return confirmed(String(body.requestIdHex));
    });
    const { client, accounts } = await ownerClient({}, { fetchFn });
    const revoke = await client.proveOwnerAction({ identity, witness: { registry: registryWitness }, action: "revoke" });
    expect(await client.submitOwnerAction(revoke)).toMatchObject({ state: "confirmed" });
    const body = JSON.parse(String(fetchFn.mock.calls[0]![1]!.body));
    const { requestIdHex, ...request } = body;
    expect(request).toEqual(ownerActionRequest(revoke));
    expect(requestIdHex).toBe(relayerRequestDigest("/owner-action", request));
    const policyChange = { ...revoke, action: "propose" as const, change: { policy: fixturePolicy() }, changeBorsh: pocketChangeBorsh({ policy: fixturePolicy() }) };
    await expect(client.submitOwnerAction(policyChange)).rejects.toThrow(/only home changes/);
    expect(client.ownerActionInstructions(policyChange, { payer: home })[1]!.data.subarray(8, 8 + policyChange.changeBorsh.length))
      .toEqual(policyChange.changeBorsh);
    expect(fetchFn).toHaveBeenCalledOnce();
  });

  it("does not take the relayer's word for a revoke", async () => {
    const { client, accounts } = await ownerClient({}, { fetchFn: relayer() });
    const revoke = await client.proveOwnerAction({ identity, witness: { registry: registryWitness }, action: "revoke" });
    expect(revoke.authorizationEpoch).toBe(0n);
    const error = await client.submitOwnerAction(revoke, { timeoutMs: 30, pollMs: 5 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OwnerActionUnconfirmedError);
    expect(error).toMatchObject({ action: "revoke", receipt: { state: "confirmed" } });
    // An expired or replaced session alone is not this revoke.
    accounts.set(vectors.pdas.pocket.address, pocketOwned(pocketAccount({ sessionExpiry: 0n })));
    await expect(client.submitOwnerAction(revoke, { timeoutMs: 0 })).rejects.toBeInstanceOf(OwnerActionUnconfirmedError);
    accounts.set(vectors.pdas.pocket.address, pocketOwned(pocketAccount({ epoch: 1n, sessionExpiry: 7_000n })));
    await expect(client.submitOwnerAction(revoke, { timeoutMs: 0 })).rejects.toBeInstanceOf(OwnerActionUnconfirmedError);
    accounts.set(vectors.pdas.pocket.address, pocketOwned(pocketAccount({ epoch: 1n, sessionExpiry: 0n })));
    await expect(client.submitOwnerAction(revoke, { timeoutMs: 0 })).resolves.toMatchObject({ state: "confirmed" });
    // A failed read after sending is not an answer either way.
    const getAccount = vi.mocked(client.config.chain!.getAccount);
    getAccount.mockRejectedValueOnce(new Error("RPC getAccountInfo: HTTP 429"));
    await expect(client.submitOwnerAction(revoke, { timeoutMs: 1_000, pollMs: 1 })).resolves.toMatchObject({ state: "confirmed" });
    getAccount.mockRejectedValue(new Error("RPC getAccountInfo: HTTP 429"));
    await expect(client.submitOwnerAction(revoke, { timeoutMs: 10, pollMs: 1 })).rejects.toBeInstanceOf(OwnerActionUnconfirmedError);
  });

  /** A sweep of the fixture pocket, its token accounts, and a relayer whose transaction does what `land` does. */
  async function sweepClient(land: (body: Record<string, unknown>) => { slot?: number; tokenPairs?: SweepReceiptPair[] } | void = () => {}) {
    const fetchFn = relayer((_path, body) => {
      const { slot = 50, tokenPairs } = land(body) ?? {};
      return Response.json({ requestIdHex: String(body.requestIdHex), state: "confirmed", signature: "1".repeat(64), slot, confirmationStatus: "confirmed", tokenPairs });
    });
    const { client, accounts } = await ownerClient({}, { fetchFn });
    const sweep = await client.proveOwnerAction({ identity, witness: { registry: registryWitness }, action: "sweep" });
    /** `state` is the SPL account state byte: 1 initialized, 2 frozen. */
    const token = (seed: number, amount: number, state = 1, owner = pocketAddress, held = mint) => {
      const source = new Uint8Array(32).fill(seed), data = new Uint8Array(165);
      data.set(held); data.set(owner, 32); data[64] = amount; data[108] = state;
      accounts.set(bs58.encode(source), { owner: pk(SPL_TOKEN_PROGRAM_ID), data, lamports: 2_039_280n });
      return { source, mint };
    };
    const close = (...pairs: { source: Uint8Array }[]) => pairs.forEach(p => accounts.delete(bs58.encode(p.source)));
    const lamports = (value: bigint) => accounts.set(vectors.pdas.pocket.address, { ...pocketOwned(pocketAccount({})), lamports: value });
    lamports(POCKET_RENT);
    const submit = (tokenPairs: { source: Uint8Array; mint?: Uint8Array }[], timeoutMs = 0) =>
      client.submitOwnerAction(sweep, { timeoutMs, pollMs: 1, tokenPairs });
    return { client, accounts, fetchFn, sweep, token, close, lamports, submit };
  }
  const POCKET_RENT = BigInt((128 + POCKET_ACCOUNT_SIZE) * 6_960), name = (pair: { source: Uint8Array }) => bs58.encode(pair.source);
  const sent = (pair: { source: Uint8Array }): SweepReceiptPair => ({ source: name(pair), mint: bs58.encode(mint), destination: bs58.encode(home) });

  it("does not take the relayer's word for a sweep", async () => {
    const t = await sweepClient(), source = t.token(8, 1);
    const error = await t.submit([source]).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OwnerActionUnconfirmedError);
    expect(error).toMatchObject({ action: "sweep", notSwept: [{ source: name(source), state: "holds_tokens", amount: 1n }] });
    expect((error as Error).message).toContain(`Not swept: ${name(source)} (still holds tokens)`);
    t.token(8, 0);
    await expect(t.submit([source])).resolves.toMatchObject({ state: "confirmed" });
    // SOL above rent has to leave the pocket.
    t.accounts.set(bs58.encode(home), { owner: new Uint8Array(32), data: new Uint8Array(), lamports: 1_000_000n });
    t.lamports(POCKET_RENT + 5n);
    await expect(t.submit([source])).rejects.toBeInstanceOf(OwnerActionUnconfirmedError);
    const paying = await sweepClient(() => { paying.lamports(POCKET_RENT); });
    paying.lamports(POCKET_RENT + 5_000_000n);
    await expect(paying.submit([])).resolves.toMatchObject({ state: "confirmed" });
  });

  it("reports a frozen account by name and counts the sweep of the rest as done", async () => {
    const t = await sweepClient(() => {
      t.close(good); t.lamports(POCKET_RENT);
      return { tokenPairs: [{ source: name(frozen), mint: bs58.encode(mint), skipped: "frozen" }, sent(good)] };
    });
    const frozen = t.token(8, 9, 2), good = t.token(9, 7);
    t.lamports(POCKET_RENT + 5_000_000n);
    const started = Date.now(), error = await t.submit([frozen, good], 30_000).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SweepIncompleteError);
    expect(error).not.toBeInstanceOf(OwnerActionUnconfirmedError);
    expect(error).toMatchObject({ receipt: { state: "confirmed", signature: "1".repeat(64) }, lamportsKept: 0n,
      notSwept: [{ source: name(frozen), state: "frozen", mint: bs58.encode(mint), amount: 9n }] });
    expect((error as Error).message).toBe(`the sweep is done, except for: ${name(frozen)} (frozen by the token's issuer)`);
    expect(Date.now() - started).toBeLessThan(5_000); // Nothing to wait for: a frozen account never empties.
    // The chain decides, also when the receipt does not mention it: it can be frozen after the relayer looked.
    const silent = await sweepClient(() => { silent.token(8, 9, 2); return { tokenPairs: [sent({ source: new Uint8Array(32).fill(8) })] }; });
    await expect(silent.submit([silent.token(8, 9)])).rejects.toMatchObject({ name: "SweepIncompleteError", notSwept: [{ state: "frozen" }] });
  });

  it("names every other account a sweep skipped, with the reason", async () => {
    const t = await sweepClient(() => {
      t.close(good, unlisted);
      return { tokenPairs: [replaced, otherMint, mistyped, good, empty, drained].map(p => p === good ? sent(p)
        : { source: name(p), skipped: p === empty ? "empty" as const : p === mistyped ? "closed" as const : "other_mint" as const }) };
    });
    const replaced = t.token(1, 3, 1, home), otherMint = { ...t.token(2, 3, 1, pocketAddress, wallet), mint }, mistyped = { source: new Uint8Array(32).fill(3), mint };
    const good = t.token(4, 5), empty = t.token(5, 0), unlisted = t.token(6, 1), drained = { source: new Uint8Array(32).fill(7) };
    // SOL sent to a closed account's address leaves an account, but not the pocket's.
    t.accounts.set(name(drained), { owner: new Uint8Array(32), data: new Uint8Array(), lamports: 900_000n });
    const error = await t.submit([replaced, otherMint, mistyped, good, empty, unlisted, drained]).catch((e: unknown) => e) as SweepIncompleteError;
    expect(error).toBeInstanceOf(SweepIncompleteError);
    expect(error.notSwept.map(s => [s.source, s.state])).toEqual([[name(replaced), "not_pocket_account"], [name(otherMint), "other_mint"],
      [name(mistyped), "closed"], [name(empty), "empty"], [name(drained), "closed"]]);
    for (const s of error.notSwept) expect(error.message).toContain(s.source);
    for (const swept of [good, unlisted]) expect(error.message).not.toContain(name(swept));
  });

  it("recognizes a finished sweep when the first reply was lost", async () => {
    const t = await sweepClient(() => ({ tokenPairs: [sent(gone)] })), gone = { source: new Uint8Array(32).fill(8), mint };
    // The account closed with the first attempt; the relayer's saved receipt says where its tokens went.
    await expect(t.submit([gone])).resolves.toMatchObject({ state: "confirmed" });
    const without = await sweepClient();
    await expect(without.submit([gone])).rejects.toMatchObject({ name: "SweepIncompleteError", notSwept: [{ source: name(gone), state: "closed" }] });
  });

  it("reads the accounts at or after the slot the sweep landed in, and survives a failing RPC", async () => {
    const t = await sweepClient(() => { t.close(source); return { slot: 2_000, tokenPairs: [sent(source)] }; }), source = t.token(8, 1);
    const getAccount = vi.mocked(t.client.config.chain!.getAccount);
    getAccount.mockClear();
    await t.submit([source]);
    expect(getAccount.mock.calls.filter(([a]) => bs58.encode(a) === name(source)).map(([, slot]) => slot)).toEqual([1_000n, 2_000n]);
    const flaky = await sweepClient(() => { flaky.close(held); reads.mockRejectedValueOnce(new Error("RPC getAccountInfo: HTTP 429")); return { tokenPairs: [sent(held)] }; });
    const held = flaky.token(8, 1), reads = vi.mocked(flaky.client.config.chain!.getAccount);
    await expect(flaky.submit([held], 1_000)).resolves.toMatchObject({ state: "confirmed" });
  });

  it("says when the pocket's SOL is too little to open an empty home", async () => {
    const t = await sweepClient(), source = t.token(8, 0);
    t.lamports(POCKET_RENT + 500_000n);
    await expect(t.submit([source])).rejects.toMatchObject({ name: "SweepIncompleteError", notSwept: [], lamportsKept: 500_000n,
      message: expect.stringContaining("500000 lamports of SOL (too little to open an empty home)") });
    // Home can receive it once it holds some SOL, so then it has to arrive.
    t.accounts.set(bs58.encode(home), { owner: new Uint8Array(32), data: new Uint8Array(), lamports: 890_880n });
    await expect(t.submit([source])).rejects.toBeInstanceOf(OwnerActionUnconfirmedError);
  });

  it("refuses a sweep of token accounts whose result it could not read", async () => {
    const t = await sweepClient(), blind = await GhostLink.init({ ...t.client.config, chain: undefined });
    await expect(blind.submitOwnerAction(t.sweep, { tokenPairs: [t.token(8, 1)] })).rejects.toThrow(/needs a chain reader/);
    expect(t.fetchFn).not.toHaveBeenCalled();
    await expect(blind.submitOwnerAction(t.sweep)).resolves.toMatchObject({ state: "confirmed" });
  });

  it("lets an app that sends its own sweep see what is left", async () => {
    const t = await sweepClient(), a = t.token(1, 5), frozen = t.token(2, 5, 2), b = t.token(3, 5), wrong = { source: new Uint8Array(32).fill(4) };
    const before = await t.client.sweepSources(pocketAddress, [a, frozen, b, wrong]);
    expect(before.map(s => s.state)).toEqual(["holds_tokens", "frozen", "holds_tokens", "closed"]);
    t.close(a);
    const after = await t.client.sweepSources({ address: pocketAddress }, [a, frozen, b, wrong], 3_000n);
    expect(t.client.config.chain!.getAccount).toHaveBeenLastCalledWith(wrong.source, 3_000n);
    expect(unsweptSources(before, after).map(s => [s.source, s.state])).toEqual([[name(frozen), "frozen"], [name(b), "holds_tokens"], [name(wrong), "closed"]]);
  });


  it("binds the exact change for propose and the chain's pending change for cancel", async () => {
    const newHome = hexToBytes(actions.newHome);
    const proposing = await ownerClient({});
    const propose = await proposing.client.proveOwnerAction({ identity, witness: { registry: registryWitness }, action: "propose", change: { home: newHome } });
    expect(proposing.inputs[0]!.action_hash).toBe(proved("proposeHome").publicSignals[3]);
    expect(ownerActionRequest(propose)).toMatchObject({ changeHex: bytesToHex(pocketChangeBorsh({ home: newHome })), validUntil: "1800001800" });
    expect(propose.changeId).toBe(0n);
    const cancelling = await ownerClient({ changeCount: 1n, pending: { home: newHome } });
    const cancel = await cancelling.client.proveOwnerAction({ identity, witness: { registry: registryWitness }, action: "cancel" });
    expect(cancelling.inputs[0]!.action_hash).toBe(proved("cancel").publicSignals[3]);
    expect(cancel).toMatchObject({ change: { home: newHome }, changeId: 0n });
    // The same change proposed a second time is another change: it has its own number.
    const second = await ownerClient({ changeCount: 2n, pending: { home: newHome }, pendingId: 1n });
    expect((await second.client.proveOwnerAction({ identity, witness: { registry: registryWitness }, action: "cancel" })).changeId).toBe(1n);
    expect(second.inputs[0]!.action_hash).toBe(proved("cancelSecond").publicSignals[3]);
    await expect(cancelling.client.proveOwnerAction({ identity, witness: { registry: registryWitness }, action: "propose", change: { home } }))
      .rejects.toThrow(/already pending/);
    await expect(proposing.client.proveOwnerAction({ identity, witness: { registry: registryWitness }, action: "cancel" })).rejects.toThrow(/no change is pending/);
  });

  it("refuses stale or substituted owner proofs and missing pockets", async () => {
    type State = Parameters<typeof pocketAccount>[0];
    const newHome = hexToBytes(actions.newHome), pending = { home: newHome };
    const whileProving = async (action: "sweep" | "revoke" | "propose" | "cancel", from: State, to: State) => {
      const t = await ownerClient(from, { afterProof: () => { t.accounts.set(vectors.pdas.pocket.address, pocketOwned(pocketAccount(to))); } });
      return t.client.proveOwnerAction({ identity, witness: { registry: registryWitness }, action, ...(action === "propose" ? { change: pending } : {}) });
    };
    for (const [action, from, to] of [["sweep", {}, { home: newHome }], ["revoke", {}, { epoch: 1n }], ["propose", {}, { changeCount: 1n }],
      ["propose", {}, { pending, changeCount: 1n }], ["cancel", { pending, changeCount: 1n }, { changeCount: 1n }],
      ["cancel", { pending, changeCount: 1n }, { pending, pendingId: 1n, changeCount: 2n }]] as const) {
      await expect(whileProving(action, from, to), action).rejects.toThrow(/pocket changed while proving/);
    }
    // What an action does not depend on may move: a bot's sweep or a new proposal does not cost the owner a proof.
    await expect(whileProving("sweep", {}, { sweepNonce: 1n, epoch: 1n, pending, changeCount: 1n })).resolves.toBeDefined();
    await expect(whileProving("revoke", {}, { sweepNonce: 1n, changeCount: 1n })).resolves.toBeDefined();
    const { client, accounts } = await ownerClient({ appIdBytes: new Uint8Array(32).fill(1) });
    await expect(client.proveOwnerAction({ identity, witness: { registry: registryWitness }, action: "sweep" })).rejects.toThrow(/does not belong/);
    accounts.clear();
    await expect(client.proveOwnerAction({ identity, witness: { registry: registryWitness }, action: "sweep" })).rejects.toThrow(/no pocket/);
    await expect(client.proveOwnerAction({ identity: { ...identity, commitment: 1n }, witness: { registry: registryWitness }, action: "sweep" }))
      .rejects.toThrow(/registry witness/);
    const substituting = await ownerClient({});
    // The prover answers with a sweep proof for the next day: a different action.
    (substituting.client.config.prover!.prove as ReturnType<typeof vi.fn>).mockResolvedValueOnce(structuredClone(proved("sweepNextDay")));
    await expect(substituting.client.proveOwnerAction({ identity, witness: { registry: registryWitness }, action: "sweep" }))
      .rejects.toThrow(/different owner action/);
  });

  it("reads the revocation epoch and refuses a renewal the program would reject", async () => {
    const policy = fixturePolicy();
    const params = {
      identity, session: sessionPublicKey(0, softwareSession(hexToBytes(vectors.identity.sessionSeed)).key32),
      claim: { mint, threshold: BigInt(login.public.threshold), maxAgeSlots: 9000n }, minSlot: BigInt(login.public.min_slot),
      expirySlot: BigInt(vectors.identity.expirySlot), home, policy,
      witness: { registry: { walletPubkey: wallet, index: Number(login.private.reg_index), siblings: login.private.reg_siblings.map(BigInt), root: BigInt(login.public.registry_root) },
        census: { index: Number(login.private.cen_index), siblings: login.private.cen_siblings.map(BigInt), root: BigInt(login.public.census_root),
          amount: BigInt(vectors.census.amount), slot: BigInt(vectors.census.slot) } },
    };
    const contexts: string[] = [];
    const prover: Prover = { prove: async (_c, input) => { contexts.push(String(input.authorization_context)); return { ...structuredClone(loginFixture), publicSignals: loginSignalsOf(input) }; } };
    const accounts = new Map([[vectors.pdas.pocket.address, pocketOwned(pocketAccount({ epoch: 2n, policy }))]]);
    const client = await GhostLink.init({ cluster: "localnet", indexer: "https://indexer.test", origin, prover, chain: chainOf(accounts) });
    expect((await client.authorizeSession(params)).authorizationEpoch).toBe(2n);
    expect(contexts[0]).toBe(pocketAuthorizationContext(policy, 0, sessionDeployment(LOCALNET_DEPLOYMENT), 2n).toString());
    await expect(client.authorizeSession({ ...params, home: wallet })).rejects.toThrow(/recovery home differs/);
    await expect(client.authorizeSession({ ...params, policy: { ...fixturePolicy(), dailyCapUsdE6: 7_000_000n } })).rejects.toThrow(/confirmed policy differs/);
    accounts.set(vectors.pdas.pocket.address, pocketOwned(pocketAccount({ policy, maxExpiry: params.expirySlot })));
    await expect(client.authorizeSession(params)).rejects.toThrow(/later than every earlier session/);
    accounts.clear();
    expect((await client.authorizeSession(params)).authorizationEpoch).toBe(0n);
  });
});

describe("one holdings claim shape", () => {
  it("converts between the canonical claim, the legacy SDK claim and the verifier's mint fields", () => {
    expect(claimMintFields(mint)).toEqual({ mintHi: login.public.mint_hi, mintLo: login.public.mint_lo });
    expect(claimMintFields(bs58.encode(mint))).toEqual(claimMintFields(mint));
    expect(holdingsClaim(bs58.encode(mint), 5n)).toEqual({ mint, threshold: 5n });
    expect(() => holdingsClaim(mint, -1n)).toThrow(/u64/);
    expect(normalizeClaim({ kind: "holdsAtLeast", mint, amount: 9n, maxAgeSlots: 1n })).toEqual({ kind: "holdsAtLeast", mint, threshold: 9n, maxAgeSlots: 1n });
    expect(provenClaim(loginFixture.publicSignals)).toEqual({ mint, threshold: BigInt(login.public.threshold), minSlot: BigInt(login.public.min_slot) });
    const noClaim = [...loginFixture.publicSignals]; noClaim[10] = "0";
    expect(provenClaim(noClaim)).toBeNull();
    expect(registryLeaf(wallet, identity.commitment).toString()).toBe(vectors.identity.registryLeaf);
  });
});
