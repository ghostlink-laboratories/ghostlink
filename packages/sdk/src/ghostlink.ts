/**
 * The GhostLink facade. Thin wiring over the pure modules: identity,
 * session, login, pocket, owner. Network calls go through injectable
 * clients so apps, tests and self-hosters can swap endpoints, and chain
 * state is read through an injected `ChainReader` (chain.ts), never a
 * bundled RPC client.
 */
import { ed25519 } from "@noble/curves/ed25519";
import { sha256 } from "@noble/hashes/sha256";
import {
  Cluster,
  DeploymentError,
  FIELD_PRIME,
  LOCALNET_DEPLOYMENT,
  MAX_OWNER_PROOF_SECS,
  SLOT_MS_ESTIMATE,
  SYSVAR_CLOCK_ID,
  FieldElement,
  IncrementalTree,
  Policy,
  RequestTimeoutError,
  TREE_DEPTH,
  appId as deriveAppId,
  assertPolicyCanTrade,
  assertSecureUrl,
  assertDeploymentGenesis,
  bindingPda,
  bytes32ToField,
  bytesToHex,
  cancelChangeDigest,
  censusConfigPda,
  censusLeaf,
  censusTreePda,
  decodeClockAccount,
  domainHash as deriveDomainHash,
  fieldToBytes32,
  getJson,
  hashToField,
  hexToBytes,
  homeHash,
  intentHash,
  joinBytes32,
  joinUrl,
  ownerRevokeDigest,
  ownerSweepDigest,
  parseDeployment,
  pocketAuthorizationContext,
  pocketPda,
  policyHash,
  proofToBytes,
  proposeChangeDigest,
  registryLeaf,
  registryTreePda,
  relayerRequestDigest,
  requestJson,
  sessionDeployment,
  splitBytes32,
  toBase58,
  type BindingResponse,
  type CensusLatestResponse,
  type ClusterClock,
  type DeploymentManifest,
  type IntentRequest,
  type IntentSubmission,
  type LeavesResponse,
  type OpenSessionRequest,
  type PathResponse,
  type PolicyDto,
  type RelayerReceipt,
  type RequestOptions,
  type RootsResponse,
  type SnapshotRequest,
  type TxResponse,
} from "@ghostlink/common";
import { buildRegistration, type DerivedIdentity, type SignMessageFn } from "./identity.js";
import {
  buildLoginInput,
  proveLogin,
  provenClaim,
  verifyWitness,
  type Claim,
  type LoginProof,
  type LoginWitnessData,
  type MerkleWitness,
  type ProvenClaim,
  type Prover,
} from "./login.js";
import {
  SESSION_KIND_ED25519, copySessionPublicKey, sessionCommitmentFor, softwareSession, type SessionPublicKey, type SessionSigner,
} from "./session.js";
import {
  derivePocket,
  fundingOptions,
  signIntent,
  type FundingOptions,
  type IntentParams,
  type PocketAddress,
  type PocketHandle,
  type SignedIntent,
} from "./pocket.js";
import {
  RelayerClient,
  RelayerOperationExpiredError,
  prepareRelayerOperation,
  type PreparedRelayerOperation,
  type SettleOptions,
} from "./relayer.js";
import { POCKET_ACCOUNT_SIZE, decodePocketAccount, decodeTreeRoots, type ChainReader, type PocketChange, type PocketState } from "./chain.js";
import {
  associatedTokenAddress,
  cancelChangeInstruction,
  computeBudgetInstruction,
  ed25519VerifyInstruction,
  executeChangeInstruction,
  pocketChangeBorsh,
  proposeChangeInstruction,
  registerInstruction,
  revokeSessionInstruction,
  snapshotInstruction,
  sweepHomeInstruction,
  type GhostLinkInstruction,
} from "./instructions.js";
import { ownerActionRequest, type OwnerActionKind, type OwnerAuthorization, type SweepTokenPair } from "./owner.js";
import { OwnerActionUnconfirmedError, SweepIncompleteError, readSweepSource, unsweptSources, type SweepSource } from "./sweep.js";
import { SUBMIT_TIMEOUT_MS, unboundFetch } from "./transport.js";
import { handoffOrigin } from "./handoff.js";

export interface GhostLinkConfig {
  /** Must equal `deployment.cluster` when a deployment is given. */
  cluster: Cluster;
  /**
   * The deployment manifest (docs/DEPLOYMENTS.md) whose programs this
   * client derives pockets and authorizations for. Optional on localnet,
   * where the built-in `LOCALNET_DEPLOYMENT` is the default. Required on
   * devnet and mainnet-beta: the built-in program IDs are the preserved V1
   * deployment there, so a public manifest must name its own.
   */
  deployment?: DeploymentManifest;
  /** Service addresses: https, or http on this machine only. */
  indexer: string;
  relayer?: string;
  solver?: string;
  actions?: string;
  prover?: Prover;
  /**
   * Reads chain state (slots, pocket accounts, the census fee): any object
   * with `getGenesisHash`, `getSlot` and `getAccount`, for example
   * `jsonRpcChainReader(rpcUrl)`. Required for owner actions and
   * self-submitted snapshots; with it, proofs also read the current slot
   * and the pocket's revocation epoch themselves, tree roots are checked
   * against the programs' own, and a revoke or sweep is confirmed from the
   * chain instead of the relayer's word. Its genesis is checked against the
   * deployment before the first read.
   */
  chain?: ChainReader;
  /**
   * Required outside the browser: the origin identities and proofs are
   * scoped to, exactly as the browser would report it, e.g.
   * "https://app.example.com". In a browser the SDK always uses
   * `window.location.origin` and ignores this.
   */
  origin?: string;
  /** Any fetch, including the browser's unbound `window.fetch`; it is always called without a receiver. */
  fetchFn?: typeof fetch;
  /**
   * Time limits of indexer and solver reads. By default a read gets 10 s
   * per answer and repeats after a 429 or 503 for up to 10 s: an indexer
   * answers 503 while it checks its history, which is routine.
   */
  requests?: RequestOptions;
}

export interface GhostLinkAuthorization {
  appId: FieldElement;
  appIdBase58: string;
  proof: LoginProof;
  /** Public key descriptor, with no signing function or private key. */
  signer: SessionPublicKey;
  expirySlot: bigint;
  /** The pocket revocation epoch the proof binds; any later revoke invalidates it. */
  authorizationEpoch: bigint;
}

export interface GhostLinkSession extends GhostLinkAuthorization {
  signer: SessionSigner;
}

export interface SessionAuthorizationParams {
  identity: DerivedIdentity;
  claim?: Claim;
  /** A public signal: an exact snapshot slot identifies the snapshot. Prefer `currentSlot`. */
  minSlot?: bigint;
  /** The chain's current slot; read from `chain` when omitted and a claim needs it. */
  currentSlot?: bigint;
  witness: LoginWitnessData;
  session: SessionPublicKey;
  /** Must exceed every previous session expiry for this pocket, and be at most currentSlot + policy.sessionMaxSlots. */
  expirySlot: bigint;
  home: Uint8Array;
  /** Exact owner-approved policy. Renewal must use the current confirmed policy. */
  policy: Policy;
  /**
   * The pocket's current confirmed revocation epoch. Omitted, it is read
   * from `chain` (zero while the pocket does not exist), or zero without a
   * chain reader, which only creates a pocket.
   */
  authorizationEpoch?: bigint;
}

/** Relayer submission options shared by every method that goes through the relayer. */
export interface RelayOptions extends SettleOptions {
  /**
   * Called with the prepared operation before anything is sent. Persist it
   * (encrypted) so that after a crash or timeout you can finish it with
   * `new RelayerClient(url).settle(operation)` instead of sending another.
   */
  save?: (operation: PreparedRelayerOperation) => void | Promise<void>;
  /** A 32-byte hex request ID to use instead of the method's default. */
  requestIdHex?: string;
}

export interface OpenSessionOptions extends Omit<RelayOptions, "requestIdHex"> {
  /**
   * The holdings claim you expect the proof to make, or null for none.
   * Omitted, the claim is read from the proof itself.
   */
  claim?: ProvenClaim | null | LegacyClaimFields;
  /** Expected roots; omitted, they are read from the proof. */
  roots?: { registry: FieldElement; census: FieldElement };
  /** Expected domain hash; omitted, it is read from the proof. */
  domainHash?: FieldElement;
}

/** The 0.1 `openSession` claim argument, still accepted. */
export interface LegacyClaimFields { mint: Uint8Array; threshold: bigint; minSlot: bigint; claim: boolean }

/** A wallet's census holding: the token account of `mint`, or an explicit `holding` (the wallet itself for native SOL). */
export type SnapshotParams = { wallet: Uint8Array; mint: Uint8Array; holding?: undefined }
  | { wallet: Uint8Array; holding: Uint8Array; mint?: undefined };

export interface RegistrationParams {
  identity: DerivedIdentity;
  /** The registering wallet's public key; it signs the registration message. */
  wallet: Uint8Array;
  /** Resolves to the wallet's 64-byte Ed25519 signature over exactly the given bytes. */
  signMessage: SignMessageFn;
}

export interface WitnessParams {
  identity: Pick<DerivedIdentity, "commitment">;
  /** The registered wallet. */
  wallet: Uint8Array;
  /** Include the census witness for a holdings claim on this mint. */
  mint?: Uint8Array;
  /** A registry path from `localWitness("registry", registryLeaf(wallet, commitment))`; the indexer is not asked for one. */
  registry?: MerkleWitness;
  /** A census path from `localWitness` with the snapshot's amount and slot. Needs `mint`; the indexer is not asked for one. */
  census?: MerkleWitness & { amount: bigint; slot: bigint };
  /**
   * Wait for a fresh registration or snapshot to become provable instead
   * of throwing `WitnessPendingError` (or a 404 `IndexerRequestError` while
   * the indexer has not ingested it). A leaf becomes provable when its
   * 150-slot root bucket ends (about half a minute) plus the indexer's
   * finality. Polls every `pollMs` (default 2000) until `timeoutMs`, then
   * throws the last error. An indexer that is busy or does not answer is
   * asked again too.
   */
  wait?: { timeoutMs: number; pollMs?: number; signal?: AbortSignal };
}

/** A login-only proof for a session key someone else holds (`GhostLink.authorizeLogin`). */
export interface LoginAuthorizationParams {
  identity: DerivedIdentity;
  witness: LoginWitnessData;
  claim?: Claim;
  /** A public signal: prefer `currentSlot` (read from `chain` when omitted and a claim needs it). */
  minSlot?: bigint;
  currentSlot?: bigint;
  /** The Ed25519 public key whose holder will sign the site's challenge. */
  session: SessionPublicKey;
  expirySlot: bigint;
}

export interface OwnerActionParams {
  identity: DerivedIdentity;
  /** The registry witness (`witness()` without a mint is enough). */
  witness: Pick<LoginWitnessData, "registry">;
  action: OwnerActionKind;
  /** Propose only: the new home or the complete new policy. */
  change?: PocketChange;
  /**
   * How long the proof stays valid, in seconds of the cluster clock: 60 to
   * 3,540, default 1,800. Until then anyone who has the proof can use it.
   */
  validForSecs?: number;
}

/**
 * The indexer holds this registration or snapshot, but its root-history
 * bucket (150 slots, about half a minute) has not ended, so no root covering
 * it is final on chain yet. Retry once the chain is past
 * `completesAfterSlot` (or pass `wait` to `witness`); the indexer also waits
 * for its own finality. `path` can name the user's wallet, so the message
 * leaves it out: keep it on the user's own screen.
 */
export class WitnessPendingError extends Error {
  constructor(readonly path: string, readonly completesAfterSlot: bigint) {
    super(`not yet in a completed root bucket; retry after slot ${completesAfterSlot}`);
    this.name = "WitnessPendingError";
  }
}

/**
 * The indexer answered with an error. 404 on a binding or census lookup:
 * not registered or not snapshotted (yet). 429 and 503 were already
 * repeated. `path` and `serverMessage` can name the user's wallet, so the
 * message leaves them out: never pass them on to a site or a shared log.
 */
export class IndexerRequestError extends Error {
  constructor(readonly path: string, readonly status: number, readonly serverMessage: string) {
    super(`indexer request failed: HTTP ${status}`);
    this.name = "IndexerRequestError";
  }
}

/**
 * The indexer served a root that the program does not hold. An honest
 * indexer never does; an RPC node that lags behind can also cause it. No
 * proof is made with such a root: it could mark the user who receives it.
 */
export class UnknownRootError extends Error {
  constructor(readonly tree: "registry" | "census") {
    super(`the indexer served a ${tree} root that is not on chain`);
    this.name = "UnknownRootError";
  }
}

/**
 * The solver did not accept a signed trade. With a 4xx `status` it refused
 * it. Without a `status` (no answer in time, or a lost connection) or with a
 * 5xx one, it may still have accepted it: ask `intentStatus(intentHashHex)`,
 * or send the same signed intent again with `submitSignedIntent`. Signing a
 * new one could trade twice.
 */
export class IntentSubmissionError extends Error {
  constructor(readonly intentHashHex: string, readonly status?: number, readonly serverMessage = "") {
    super(status === undefined || status >= 500
      ? `the solver's answer is missing${status === undefined ? "" : ` (HTTP ${status})`}: the trade may still go through, so check intentStatus before signing another`
      : `the solver refused the trade: HTTP ${status}${serverMessage ? ` ${serverMessage}` : ""}`);
    this.name = "IntentSubmissionError";
  }
}

/**
 * The deployment a client for `cluster` uses: the built-in one on localnet
 * when none is given, otherwise the validated manifest. Throws
 * `DeploymentError`. A configured `ChainReader` is checked against its
 * genesis before the first read.
 */
export function resolveDeployment(cluster: Cluster, deployment?: unknown): Readonly<DeploymentManifest> {
  if (deployment === undefined) {
    if (cluster === "localnet") return LOCALNET_DEPLOYMENT;
    throw new DeploymentError(`${String(cluster)} requires an explicit deployment manifest: the built-in program IDs ` +
      "are the preserved V1 deployment on public networks (docs/DEPLOYMENTS.md)");
  }
  const parsed = parseDeployment(deployment);
  if (parsed.cluster !== cluster) throw new DeploymentError(`the deployment manifest is for ${parsed.cluster}, not ${String(cluster)}`);
  return parsed;
}

const CENSUS_CONFIG_DISCRIMINATOR = sha256(new TextEncoder().encode("account:Config")).subarray(0, 8);

/** Lamports an account of this size must hold (128 bytes of overhead, 6,960 lamports a byte). */
const rentExempt = (size: number) => BigInt((128 + size) * 6_960);
const POCKET_RENT_LAMPORTS = rentExempt(POCKET_ACCOUNT_SIZE);
const SYSVAR_PROGRAM_ID = "Sysvar1111111111111111111111111111111111111";
/** An owner proof's lifetime: the default, and the most, a minute under the program's limit so that a node slightly behind still takes it. */
const OWNER_PROOF_SECS = 1_800, LONGEST_OWNER_PROOF_SECS = Number(MAX_OWNER_PROOF_SECS) - 60;

/** Proof verification on chain; the compute-budget instruction every owner action and session opening carries. */
const PROOF_COMPUTE_UNITS = 400_000;

export class GhostLink {
  readonly config: GhostLinkConfig;
  /** The validated deployment every address and authorization is derived for. */
  readonly deployment: Readonly<DeploymentManifest>;
  private readonly fetchFn: typeof fetch;
  #genesis?: Promise<ChainReader>;
  #slot = 0n;
  #origin?: string;

  private constructor(config: GhostLinkConfig, deployment: Readonly<DeploymentManifest>) {
    this.config = config;
    this.deployment = deployment;
    this.fetchFn = unboundFetch(config.fetchFn);
  }

  static async init(config: GhostLinkConfig): Promise<GhostLink> {
    for (const service of ["indexer", "relayer", "solver", "actions"] as const) {
      if (config[service] !== undefined) assertSecureUrl(config[service], service);
    }
    return new GhostLink(config, resolveDeployment(config.cluster, config.deployment));
  }

  /** Origin used by this facade; callers holding the secret still control it. */
  origin(): string {
    if (this.#origin !== undefined) return this.#origin;
    if (typeof window !== "undefined" && window.location?.origin) {
      return window.location.origin;
    }
    if (!this.config.origin) {
      throw new Error("no origin outside the browser: pass GhostLink.init({ origin: \"https://your.app\", ... })");
    }
    return this.config.origin;
  }

  /**
   * A client whose proofs, pockets and owner actions are for `origin`
   * instead of this page's, with the same configuration. For an identity
   * app that answers sites through the handoff (docs/IDENTITY-HANDOFF.md):
   * it proves for the origin the browser reported, which is not its own.
   * This grants nothing new: whoever holds the identity secret can derive
   * every origin's ID with the pure helpers. It only lets the identity app,
   * the one place that may hold the secret, act for a site. `origin` must
   * be an exact https origin (http only on a loopback host), as a browser
   * reports it in `MessageEvent.origin`.
   */
  forOrigin(origin: string): GhostLink {
    const exact = handoffOrigin(origin);
    if (!exact) throw new Error("forOrigin needs an exact origin such as https://app.example.com (http only on localhost)");
    const client = new GhostLink(this.config, this.deployment);
    client.#origin = exact;
    return client;
  }

  // ---- chain --------------------------------------------------------------

  async #chain(): Promise<ChainReader> {
    const chain = this.config.chain;
    if (!chain) throw new Error("no chain reader configured: pass GhostLink.init({ chain: jsonRpcChainReader(rpcUrl), ... })");
    this.#genesis ??= chain.getGenesisHash().then((hash) => { assertDeploymentGenesis(this.deployment, hash); return chain; });
    try { return await this.#genesis; }
    catch (error) { this.#genesis = undefined; throw error; }
  }

  /** The chain's current confirmed slot. Never goes backwards across calls on one client. */
  async currentSlot(): Promise<bigint> {
    const slot = BigInt(await (await this.#chain()).getSlot());
    if (slot < 0n || slot >= 1n << 64n) throw new Error("chain reader returned an invalid slot");
    if (slot > this.#slot) this.#slot = slot;
    return this.#slot;
  }

  /**
   * The cluster's own slot and time, from its clock account. The programs
   * measure daily caps, the timelock and the expiry of owner proofs with it;
   * this device's clock plays no part.
   */
  async clusterClock(): Promise<ClusterClock> {
    const account = await (await this.#chain()).getAccount(base58(SYSVAR_CLOCK_ID), this.#slot > 0n ? this.#slot : undefined);
    if (!account || toBase58(account.owner) !== SYSVAR_PROGRAM_ID) throw new Error("the chain reader did not return the cluster clock");
    return decodeClockAccount(account.data);
  }

  /**
   * How long a slot takes now, in milliseconds, measured over the last few
   * minutes. For showing times, and for turning a duration into slots
   * (`durationToSlots(ms, await client.slotLengthMs())`). Without a chain
   * reader that can measure it, or on a validator too young to have samples,
   * this is `SLOT_MS_ESTIMATE`.
   */
  async slotLengthMs(): Promise<number> {
    if (!this.config.chain?.getRecentPerformanceSamples) return SLOT_MS_ESTIMATE;
    const samples = await (await this.#chain()).getRecentPerformanceSamples!(5);
    let slots = 0, seconds = 0;
    for (const s of Array.isArray(samples) ? samples : []) {
      if (!(Number.isFinite(s?.numSlots) && s.numSlots > 0 && Number.isFinite(s.samplePeriodSecs) && s.samplePeriodSecs > 0)) continue;
      slots += s.numSlots;
      seconds += s.samplePeriodSecs;
    }
    return slots > 0 ? seconds * 1_000 / slots : SLOT_MS_ESTIMATE;
  }

  /** With a chain reader: refuses a root the program does not hold. */
  async #checkRoot(tree: "registry" | "census", root: FieldElement): Promise<void> {
    if (!this.config.chain) return;
    const program = tree === "registry" ? this.deployment.registryProgram : this.deployment.censusProgram;
    const address = (tree === "registry" ? registryTreePda : censusTreePda)(base58(program)).address;
    const account = await (await this.#chain()).getAccount(address, this.#slot > 0n ? this.#slot : undefined);
    if (!account || toBase58(account.owner) !== program) throw new Error(`the deployment's ${tree} tree account is unavailable`);
    const expected = bytesToHex(fieldToBytes32(root));
    if (!decodeTreeRoots(account.data).some((r) => bytesToHex(r) === expected)) throw new UnknownRootError(tree);
  }

  /**
   * The confirmed pocket account, or null before it is opened. Refuses an
   * account owned by any program but this deployment's pocket program.
   */
  async pocketState(pocket: Uint8Array | Pick<PocketHandle, "address">): Promise<PocketState | null> {
    const address = pocket instanceof Uint8Array ? pocket : pocket.address;
    const chain = await this.#chain();
    const account = await chain.getAccount(address, this.#slot > 0n ? this.#slot : undefined);
    if (!account) return null;
    const owner = toBase58(account.owner);
    // Lamports sent to the address before the pocket is opened leave a system-owned account.
    if (owner === "11111111111111111111111111111111" && account.data.length === 0) return null;
    if (owner !== this.deployment.pocketProgram) throw new Error(`account ${toBase58(address)} is not owned by the deployment's pocket program`);
    return decodePocketAccount(account.data);
  }

  // ---- registration and census --------------------------------------------

  /**
   * Registers the identity's commitment for the wallet through the
   * relayer, which pays. The wallet signs the registration message once;
   * the secret never leaves the device. One registration per wallet, ever.
   * Returns the confirmed receipt (see `RelayOptions` for timeouts and
   * persistence; by default the request ID is the request digest, so
   * calling again after a lost reply reconciles the same operation).
   *
   * If the relayer proves that the transaction never landed, this sends the
   * registration once more under a new request ID, within the same
   * `timeoutMs`, and calls `save` for it too. When that one expires as well
   * it throws `RelayerOperationExpiredError`: nothing was registered, and
   * you may call again. Call again after any other error too: it continues
   * whichever registration can still land and never starts a second one
   * beside it.
   */
  async register(params: RegistrationParams, options: RelayOptions = {}): Promise<RelayerReceipt> {
    const request = await this.#registration(params);
    const deadline = Date.now() + (options.timeoutMs ?? 60_000);
    let attempt: RelayOptions = { ...options, requestIdHex: options.requestIdHex ?? relayerRequestDigest("/register", request) };
    for (let expired = 1, retried = false; ; expired++) {
      try { return await this.#relay("/register", request, attempt); }
      catch (error) {
        if (!(error instanceof RelayerOperationExpiredError) || retried || expired >= MAX_EXPIRED_REGISTRATIONS) throw error;
        // One that had expired before this call was not sent by it, so it does not use up the retry.
        retried = !error.alreadyExpired;
        await this.#assertUnregistered(params.identity, params.wallet);
        attempt = { ...attempt, requestIdHex: nextRequestId(error.operation.requestIdHex), timeoutMs: Math.max(0, deadline - Date.now()) };
      }
    }
  }

  /**
   * The same registration as instructions for an app that pays and sends
   * its own transaction: the Ed25519 signature check, then `register`.
   * Keep them together, in this order; `payer` signs and pays the rent.
   */
  async registerInstructions(params: RegistrationParams & { payer: Uint8Array }): Promise<GhostLinkInstruction[]> {
    const request = await this.#registration(params);
    return [
      ed25519VerifyInstruction(params.wallet, hexToBytes(request.signatureHex), hexToBytes(request.messageHex)),
      registerInstruction(this.deployment, params.payer, params.wallet, hexToBytes(request.commitmentHex)),
    ];
  }

  /** With a chain reader: refuses a wallet the registry already holds. */
  async #assertUnregistered(identity: DerivedIdentity, wallet: Uint8Array): Promise<void> {
    const registered = this.config.chain ? await this.registeredCommitment(wallet) : null;
    if (registered !== null) {
      throw new Error(registered === identity.commitment ? "this wallet is already registered with this identity" :
        "this wallet is already registered with a different identity; a registration can never be replaced");
    }
  }

  async #registration(params: RegistrationParams) {
    const { identity, wallet, signMessage } = params;
    if (!(wallet instanceof Uint8Array) || wallet.length !== 32) throw new Error("wallet must be a 32-byte public key");
    await this.#assertUnregistered(identity, wallet);
    const { message, signature } = await buildRegistration(identity, wallet, base58(this.deployment.registryProgram),
      this.deployment.cluster, signMessage);
    if (!(signature instanceof Uint8Array) || signature.length !== 64 ||
      !ed25519.verify(signature, message, wallet, { zip215: false })) {
      throw new Error("the wallet's signature does not verify over the registration message");
    }
    return { walletPubkey: toBase58(wallet), messageHex: bytesToHex(message), signatureHex: bytesToHex(signature),
      commitmentHex: bytesToHex(fieldToBytes32(identity.commitment)) };
  }

  /**
   * The identity commitment this wallet registered, or null when it has
   * none. Read from the chain with a chain reader, otherwise from the
   * indexer. An identity app asks this before it derives anything: only a
   * wallet with no registration can still choose a second factor, and a
   * different commitment means the factor or the identity domain is not the
   * one the wallet registered with.
   */
  async registeredCommitment(wallet: Uint8Array): Promise<FieldElement | null> {
    if (!(wallet instanceof Uint8Array) || wallet.length !== 32) throw new Error("wallet must be a 32-byte public key");
    if (this.config.chain) {
      const binding = await (await this.#chain()).getAccount(bindingPda(wallet, base58(this.deployment.registryProgram)).address,
        this.#slot > 0n ? this.#slot : undefined);
      // Lamports sent to the binding address beforehand leave a system-owned account, not a registration.
      if (!binding || toBase58(binding.owner) !== this.deployment.registryProgram || binding.data.length < 48) return null;
      return bytes32ToField(Uint8Array.from(binding.data.subarray(16, 48)));
    }
    let binding: BindingResponse;
    try {
      binding = await this.#indexer<BindingResponse>(`/registry/binding/${toBase58(wallet)}`);
    } catch (error) {
      if (error instanceof IndexerRequestError && error.status === 404) return null;
      throw error;
    }
    if (typeof binding?.commitment !== "string" || !/^[0-9a-fA-F]{64}$/.test(binding.commitment)) {
      throw new Error("the indexer served an invalid registration");
    }
    return bytes32ToField(hexToBytes(binding.commitment));
  }

  /**
   * Snapshots a holding into the census through the relayer, which pays
   * the network fee and the census fee. Proofs can claim it once its root
   * bucket ends (see `witness`). One snapshot per holding per minute. A
   * fresh random request ID is used unless you pass one.
   */
  async snapshot(params: SnapshotParams, options: RelayOptions = {}): Promise<RelayerReceipt> {
    const request: SnapshotRequest = { wallet: toBase58(params.wallet), holding: toBase58(holdingOf(params)) };
    return this.#relay("/snapshot", request, options);
  }

  /**
   * The snapshot as an instruction for an app that sends its own
   * transaction. `payer` pays the census fee, at most `maxFeeLamports`
   * (read from the census config through `chain` when omitted). The
   * transaction may contain only compute-budget and snapshot instructions.
   */
  async snapshotInstructions(params: SnapshotParams & { payer: Uint8Array; maxFeeLamports?: bigint }): Promise<GhostLinkInstruction[]> {
    const holding = holdingOf(params);
    let fee = params.maxFeeLamports;
    if (fee === undefined) {
      const config = await (await this.#chain()).getAccount(censusConfigPda(base58(this.deployment.censusProgram)).address,
        this.#slot > 0n ? this.#slot : undefined);
      if (!config || toBase58(config.owner) !== this.deployment.censusProgram || config.data.length !== 17 ||
        !CENSUS_CONFIG_DISCRIMINATOR.every((byte, i) => config.data[i] === byte)) {
        throw new Error("census fee configuration unavailable");
      }
      fee = 0n;
      for (let i = 15; i >= 8; i--) fee = (fee << 8n) | BigInt(config.data[i]!);
    }
    return [snapshotInstruction(this.deployment, params.payer, params.wallet, holding, fee)];
  }

  // ---- indexer ----------------------------------------------------------

  async #indexer<T>(path: string): Promise<T> {
    const answer = await getJson(this.fetchFn, joinUrl(this.config.indexer, path), this.config.requests);
    if (answer.ok && answer.body !== undefined) return answer.body as T;
    const body = answer.body as { completesAfterSlot?: unknown; error?: unknown } | null | undefined;
    if (answer.status === 404) {
      const slot = body?.completesAfterSlot;
      if (typeof slot === "string" && /^(0|[1-9][0-9]{0,19})$/.test(slot)) throw new WitnessPendingError(path, BigInt(slot));
    }
    throw new IndexerRequestError(path, answer.status, answer.ok ? "the answer was not JSON"
      : typeof body?.error === "string" ? body.error.slice(0, 200) : "");
  }

  async roots(tree: "registry" | "census"): Promise<RootsResponse> {
    return this.#indexer(`/roots/${tree}`);
  }

  /**
   * Fetches a Merkle path and checks that it is well-formed, hashes to the
   * served root and, with a chain reader, that the program holds that root.
   * A lying indexer can never forge a proof: the programs accept only the
   * roots they keep. But without a chain reader it can serve a root made
   * for one user, which a site working with it would recognise in the
   * proof. The indexer serves paths against the newest completed root
   * bucket only; a leaf whose bucket has not ended throws
   * `WitnessPendingError`.
   */
  async verifiedPath(tree: "registry" | "census", leafIndex: number, leaf: FieldElement): Promise<MerkleWitness> {
    if (!Number.isSafeInteger(leafIndex) || leafIndex < 0 || leafIndex >= 2 ** TREE_DEPTH) {
      throw new Error("leaf index out of range");
    }
    const p = await this.#indexer<PathResponse>(`/path/${tree}/${leafIndex}`);
    if (p.index !== leafIndex) throw new Error(`indexer answered for leaf ${p.index}, asked ${leafIndex}`);
    if (!Array.isArray(p.siblings) || p.siblings.length !== TREE_DEPTH) {
      throw new Error(`indexer served a ${tree} path of the wrong depth`);
    }
    const witness = {
      index: p.index,
      siblings: p.siblings.map(fieldFromDecimal),
      root: fieldFromDecimal(p.root),
    };
    if (!verifyWitness(leaf, witness)) {
      throw new Error(`indexer served a bad ${tree} path`);
    }
    await this.#checkRoot(tree, witness.root);
    return witness;
  }

  /**
   * Builds a witness WITHOUT telling the indexer which leaf you want:
   * downloads the whole tree (pages of leaves), rebuilds it locally and
   * reads the path off it. The request reveals nothing about the wallet
   * — the privacy-preserving choice while the tree is small enough
   * (default cap 50,000 leaves; a 26-hash append per leaf in JS). The
   * indexer lists only leaves of completed root buckets, so the rebuilt
   * root is one the programs keep (checked with a chain reader); a leaf
   * from the last minute may not be listed yet. Pass the result to
   * `witness` as `registry` or `census`.
   */
  async localWitness(tree: "registry" | "census", leaf: FieldElement, maxLeaves = 50_000): Promise<MerkleWitness> {
    if (!Number.isSafeInteger(maxLeaves) || maxLeaves < 0 || maxLeaves > 2 ** TREE_DEPTH) {
      throw new Error("local-witness cap is out of range");
    }
    const local = new IncrementalTree();
    let index = -1;
    let from = 0;
    let snapshotSize: number | undefined;
    for (;;) {
      const page = await this.#indexer<LeavesResponse>(`/leaves/${tree}?from=${from}&limit=5000`);
      if (!page || !Number.isSafeInteger(page.nextIndex) || page.nextIndex < from ||
        !Array.isArray(page.leaves) || page.from !== from || page.leaves.length > 5000 ||
        page.leaves.length > page.nextIndex - from) {
        throw new Error("indexer served a bad leaves page");
      }
      if (page.nextIndex > maxLeaves) {
        throw new Error(`${tree} tree has ${page.nextIndex} leaves, above the local-witness cap of ${maxLeaves}`);
      }
      snapshotSize ??= page.nextIndex;
      if (page.nextIndex < snapshotSize || (page.leaves.length === 0 && from < snapshotSize)) {
        throw new Error("indexer served an incomplete leaves snapshot");
      }
      // Finish the prefix announced on page one, even if new leaves are
      // appended while downloading. Never chase a growing tree forever.
      const values = page.leaves.slice(0, snapshotSize - from);
      for (const raw of values) {
        const value = fieldFromDecimal(raw);
        const i = local.append(value);
        if (value === leaf && index < 0) index = i;
      }
      from += values.length;
      if (from === snapshotSize) break;
    }
    if (index < 0) throw new Error(`leaf is not in the ${tree} tree`);
    const path = local.path(index);
    await this.#checkRoot(tree, local.root);
    return { index, siblings: path.siblings, root: local.root };
  }

  async latestCensus(wallet: Uint8Array, mint: Uint8Array): Promise<CensusLatestResponse> {
    return this.#indexer(`/census/latest?wallet=${toBase58(wallet)}&mint=${toBase58(mint)}`);
  }

  /**
   * Gathers and checks the witness a proof needs: the wallet's registry
   * path (the registered commitment must be this identity's) and, with a
   * `mint`, the path of its latest census snapshot of that mint. Every
   * path is verified against its leaf and root here; the chain checks the
   * roots, and so does this method with a chain reader. The lookups tell
   * the indexer the wallet and mint. To avoid that, pass paths you got from
   * `localWitness`: with `registry` (and, for a claim, `census`) nothing is
   * asked about the wallet.
   */
  async witness(params: WitnessParams): Promise<LoginWitnessData> {
    const wait = params.wait;
    if (wait !== undefined && (!Number.isFinite(wait.timeoutMs) || wait.timeoutMs < 0 ||
      (wait.pollMs !== undefined && (!Number.isFinite(wait.pollMs) || wait.pollMs < 0)))) {
      throw new Error("witness wait needs a non-negative timeoutMs");
    }
    const deadline = Date.now() + (wait?.timeoutMs ?? 0);
    for (;;) {
      try {
        return await this.#witnessOnce(params);
      } catch (error) {
        // Not there yet, busy, or unreachable: all three pass. Anything else is an answer.
        const retryable = error instanceof WitnessPendingError || error instanceof RequestTimeoutError || error instanceof TypeError ||
          // An RPC node a little behind the indexer.
          error instanceof UnknownRootError || (error instanceof IndexerRequestError && (error.status === 404 || error.status === 429 || error.status >= 500));
        const remaining = deadline - Date.now();
        if (!wait || !retryable || remaining <= 0 || wait.signal?.aborted) throw error;
        await sleep(Math.min(wait.pollMs ?? 2_000, remaining), wait.signal);
      }
    }
  }

  async #witnessOnce(params: WitnessParams): Promise<LoginWitnessData> {
    const { identity, wallet, mint } = params;
    if (!(wallet instanceof Uint8Array) || wallet.length !== 32) throw new Error("wallet must be a 32-byte public key");
    const leaf = registryLeaf(wallet, identity.commitment);
    let registry = params.registry;
    if (registry) {
      await this.#checkGiven("registry", leaf, registry);
    } else {
      const binding = await this.#indexer<BindingResponse>(`/registry/binding/${toBase58(wallet)}`);
      if (typeof binding?.commitment !== "string" || binding.commitment.toLowerCase() !== bytesToHex(fieldToBytes32(identity.commitment))) {
        throw new Error("this wallet is registered with a different identity (another domain, cluster or second factor derived it)");
      }
      registry = await this.verifiedPath("registry", binding.leafIndex, leaf);
    }
    const witness: LoginWitnessData = { registry: { walletPubkey: wallet.slice(), ...registry } };
    if (params.census) {
      if (mint === undefined) throw new Error("a census path needs its mint");
      await this.#checkGiven("census", censusLeaf(wallet, mint, params.census.amount, params.census.slot), params.census);
      witness.census = { ...params.census };
    } else if (mint !== undefined) {
      const census = await this.latestCensus(wallet, mint);
      if (census?.wallet !== toBase58(wallet) || census.mint !== toBase58(mint)) throw new Error("indexer answered for another wallet or mint");
      const amount = u64FromDecimal(census.amount), slot = u64FromDecimal(census.slot);
      const path = await this.verifiedPath("census", census.leafIndex, censusLeaf(wallet, mint, amount, slot));
      witness.census = { ...path, amount, slot };
    }
    return witness;
  }

  /** A path the caller brought: the same checks as one the indexer served. */
  async #checkGiven(tree: "registry" | "census", leaf: FieldElement, path: MerkleWitness): Promise<void> {
    if (!verifyWitness(leaf, path)) throw new Error(`the given ${tree} path is not for this wallet`);
    await this.#checkRoot(tree, path.root);
  }

  // ---- login -------------------------------------------------------------

  /**
   * Produces a login proof for this origin from a witness (`witness`).
   *
   * Every public signal is visible to whoever receives the proof. `home`
   * is published as an unsalted hash and registered wallets are public,
   * so a login-only proof (no `policy`) must not bind the wallet: omit
   * `home` and 32 zero bytes are bound. `minSlot` is published as is: an
   * exact snapshot slot identifies the snapshot, so prefer `currentSlot`
   * (read from `chain` when omitted) and let the claim's `maxAgeSlots`
   * derive it.
   */
  async prove(params: {
    identity: DerivedIdentity;
    claim?: Claim;
    /** Explicit min_slot, or give `currentSlot` and the claim's maxAgeSlots applies (preferred). */
    minSlot?: bigint;
    currentSlot?: bigint;
    witness: LoginWitnessData;
    session?: SessionSigner;
    /**
     * Must be later than every session this pocket had before (the pocket
     * enforces it as a replay guard): use currentSlot + policy.sessionMaxSlots.
     */
    expirySlot: bigint;
    /** Pocket recovery address, required with `policy`. Omit for login-only; never the wallet. */
    home?: Uint8Array;
    /** Omit for off-chain login; supply explicitly to authorize a pocket. */
    policy?: Policy;
    /** The pocket's confirmed revocation epoch; read from `chain` when omitted, else zero (only creates a pocket). */
    authorizationEpoch?: bigint;
  }): Promise<GhostLinkSession> {
    if (!this.config.prover) throw new Error("no prover configured");
    if (params.policy !== undefined && params.home === undefined) {
      throw new Error("A pocket authorization requires an explicit home");
    }
    // Anyone holding the proof can hash each registered wallet and compare it
    // with the home signal, so a login-only proof binds zeros, never the wallet.
    const home = params.home ?? new Uint8Array(32);
    const wallet = params.witness?.registry?.walletPubkey;
    if (params.policy === undefined && wallet instanceof Uint8Array && wallet.length === home.length &&
      wallet.every((byte, i) => byte === home[i])) {
      throw new Error("A login-only proof must not bind the wallet as home; omit home");
    }
    const signer = params.session ?? softwareSession();
    const authorization = await this.prepareAuthorization({ ...params, home, session: signer });
    return { ...authorization, signer };
  }

  /**
   * Run on the user's trusted device to authorize a bot's PUBLIC session key.
   * The bot keeps its session secret; the user's identity and proof inputs
   * never go to the bot. This prepares a proof, not an on-chain activation:
   * openSession must confirm before the bot trades. Show the user the bot,
   * home, policy and expiry, and authenticate the key handoff first.
   */
  async authorizeSession(params: SessionAuthorizationParams): Promise<GhostLinkAuthorization> {
    // A remote P-256 key does not establish that a hardware authenticator
    // created it. Never classify a bot-supplied key as passkey-held authority.
    if (params.session?.kind !== 0) throw new Error("Delegated bots require an Ed25519 session public key");
    if (!params.policy) throw new Error("Bot authorization requires an explicit approved policy");
    if (!(params.home instanceof Uint8Array)) throw new Error("Bot authorization requires an explicit home");
    return this.prepareAuthorization(params);
  }

  /**
   * A login-only proof for this client's origin bound to a session PUBLIC
   * key that someone else holds: the site in an identity handoff, which
   * generated the key pair and signs its backend's nonce itself. Binds the
   * zero home and no pocket policy, so it cannot open or renew a pocket.
   * Ed25519 keys only (what `verifyLoginChallenge` checks). Use with
   * `forOrigin` in an identity app; a site proving for itself uses `prove`.
   */
  async authorizeLogin(params: LoginAuthorizationParams): Promise<GhostLinkAuthorization> {
    if (params?.session?.kind !== SESSION_KIND_ED25519) throw new Error("authorizeLogin binds an Ed25519 session public key");
    return this.prepareAuthorization({
      identity: params.identity, witness: params.witness, claim: params.claim, minSlot: params.minSlot,
      currentSlot: params.currentSlot, session: params.session, expirySlot: params.expirySlot, home: new Uint8Array(32),
    });
  }

  private async prepareAuthorization(params: Omit<SessionAuthorizationParams, "policy"> & { policy?: Policy }): Promise<GhostLinkAuthorization> {
    if (!this.config.prover) throw new Error("no prover configured");
    if (params.policy !== undefined) assertPolicyCanTrade(params.policy);
    const signer = copySessionPublicKey(params.session);
    const origin = this.origin();
    let { currentSlot, authorizationEpoch } = params;
    if (params.claim !== undefined && params.minSlot === undefined && currentSlot === undefined && this.config.chain) {
      currentSlot = await this.currentSlot();
    }
    if (params.policy !== undefined && authorizationEpoch === undefined && this.config.chain) {
      // Renewal binds the stored home, policy and epoch: refuse here what the program would refuse after paying.
      const id = deriveAppId(params.identity.sField, deriveDomainHash(origin));
      const state = await this.pocketState(pocketPda(id, base58(this.deployment.pocketProgram)).address);
      authorizationEpoch = state?.authorizationEpoch ?? 0n;
      if (state) {
        if (bytesToHex(state.home) !== bytesToHex(params.home)) throw new Error("the pocket's recovery home differs; renewal must bind the stored home");
        if (bytesToHex(policyHash(state.policy)) !== bytesToHex(policyHash(params.policy))) {
          throw new Error("the pocket's confirmed policy differs; renewal must use the stored policy");
        }
        if (params.expirySlot <= state.maxSessionExpirySlot) throw new Error("expirySlot must be later than every earlier session of this pocket");
      }
    }
    const { input, appId } = buildLoginInput({
      identity: params.identity,
      origin,
      claim: params.claim,
      minSlot: params.minSlot,
      currentSlot,
      session: signer,
      expirySlot: params.expirySlot,
      home: params.home,
      witness: params.witness,
      policy: params.policy,
      authorizationEpoch,
      deployment: sessionDeployment(this.deployment),
    });
    const proof = await proveLogin(this.config.prover, input, appId);
    return {
      appId,
      appIdBase58: toBase58(fieldBytes(appId)),
      proof,
      signer,
      expirySlot: params.expirySlot,
      authorizationEpoch: authorizationEpoch ?? 0n,
    };
  }

  // ---- pocket -------------------------------------------------------------

  /** The pocket this authorization opens or renews. `home` and `policy` must be the ones it was approved for. */
  pocketFor(session: GhostLinkAuthorization, home: Uint8Array, policy: Policy): PocketHandle {
    if (!policy) throw new Error("pocketFor needs the policy the owner approved");
    const pocket = derivePocket(session.appId, home, policy, this.deployment);
    this.checkPocketAuthorization(session, pocket);
    return pocket;
  }

  private checkPocketAuthorization(session: GhostLinkAuthorization, pocket: PocketHandle): void {
    const signals = session.proof.publicSignals;
    const context = pocketAuthorizationContext(pocket.policy, session.signer.kind, sessionDeployment(this.deployment),
      session.authorizationEpoch ?? 0n);
    if (signals.length !== 12 || fieldFromDecimal(signals[11]) !== context
      || fieldFromDecimal(signals[9]) !== homeHash(pocket.home)
      || fieldFromDecimal(signals[3]) !== session.appId || pocket.appId !== session.appId) {
      throw new Error("Pocket policy, home, deployment or revocation epoch does not match the approved V2 authorization");
    }
  }

  funding(pocket: PocketAddress): FundingOptions {
    if (!this.config.actions) throw new Error("no actions endpoint configured");
    return fundingOptions(pocket, this.config.actions, this.deployment);
  }

  /**
   * Fetches the Blink's metadata and refuses it unless the endpoint names
   * the very pocket address derived here. This detects metadata mismatches
   * only: the Actions server still supplies the eventual transaction, whose
   * destination and instructions must be checked before a wallet signs it.
   * Use prepareFundingTransaction with independently approved values to check
   * the eventual deposit; this method does not validate transaction bytes.
   */
  async verifyFunding(options: FundingOptions): Promise<FundingOptions> {
    const answer = await getJson(this.fetchFn, options.blinkUrl, this.config.requests);
    if (!answer.ok) throw new Error(`funding endpoint: HTTP ${answer.status}`);
    const meta = (answer.body ?? {}) as { pocket?: string };
    if (meta.pocket !== options.address) {
      throw new Error(`funding endpoint names pocket ${meta.pocket ?? "(none)"}, expected ${options.address}`);
    }
    return options;
  }

  /**
   * Opens (or rotates) the pocket session through the relayer and waits
   * for confirmation (`timeoutMs`, default 60 s). The program rebuilds the
   * proof's public inputs from this request, so every value sent is read
   * from the proof; `options.claim`, `roots` and `domainHash`, when given,
   * must equal the proved values or the call is refused before sending.
   *
   * The request ID is derived from the authorization, so calling again
   * after a lost reply reconciles the same operation. Throws
   * `RelayerOperationPendingError` when the deadline passes first (keep
   * `error.operation` and reconcile it), `RelayerOperationFailedError` when
   * the relayer reports a final on-chain failure (resubmitting the same
   * authorization returns it again), and `RelayerRequestError` for a refusal.
   */
  async openSession(session: GhostLinkAuthorization, pocket: PocketHandle, options?: OpenSessionOptions): Promise<TxResponse>;
  /** @deprecated The 0.1 positional form: pass `{ claim, roots, domainHash }` instead. */
  async openSession(session: GhostLinkAuthorization, pocket: PocketHandle, claimFields: LegacyClaimFields,
    roots?: { registry: FieldElement; census: FieldElement }, domainHash?: FieldElement): Promise<TxResponse>;
  async openSession(session: GhostLinkAuthorization, pocket: PocketHandle, third: OpenSessionOptions | LegacyClaimFields = {},
    legacyRoots?: { registry: FieldElement; census: FieldElement }, legacyDomainHash?: FieldElement): Promise<TxResponse> {
    const options: OpenSessionOptions = "mint" in third && third.mint instanceof Uint8Array
      ? { claim: third as LegacyClaimFields, roots: legacyRoots, domainHash: legacyDomainHash } : third as OpenSessionOptions;
    if (!this.config.relayer) throw new Error("no relayer configured");
    this.checkPocketAuthorization(session, pocket);
    const signals = session.proof.publicSignals.map((s) => fieldFromDecimal(s));
    const bound = { registry: signals[0]!, census: signals[1]!, domainHash: signals[2]! };
    const proved = provenClaim(session.proof.publicSignals);
    const signer = copySessionPublicKey(session.signer);
    if (options.claim !== undefined) {
      const expected = expectedClaim(options.claim);
      // A mismatch would only make the program reject the proof after the relayer paid for it.
      if ((expected === null) !== (proved === null) || (expected && proved && (bytesToHex(expected.mint) !== bytesToHex(proved.mint) ||
        expected.threshold !== proved.threshold || expected.minSlot !== proved.minSlot))) {
        throw new Error("Claim fields, session, roots or domain hash do not match the proof's public signals");
      }
    }
    if (sessionCommitmentFor(signer, session.expirySlot) !== signals[8] ||
      (options.roots !== undefined && (options.roots.registry !== bound.registry || options.roots.census !== bound.census)) ||
      (options.domainHash !== undefined && options.domainHash !== bound.domainHash)) {
      throw new Error("Claim fields, session, roots or domain hash do not match the proof's public signals");
    }
    const mint = joinBytes32(signals[4]!, signals[5]!);
    const req: OpenSessionRequest = {
      proofAHex: bytesToHex(session.proof.proof.a),
      proofBHex: bytesToHex(session.proof.proof.b),
      proofCHex: bytesToHex(session.proof.proof.c),
      registryRootHex: bytesToHex(fieldBytes(bound.registry)),
      censusRootHex: bytesToHex(fieldBytes(bound.census)),
      domainHashHex: bytesToHex(fieldBytes(bound.domainHash)),
      appIdHex: bytesToHex(fieldBytes(session.appId)),
      mint: toBase58(mint),
      threshold: signals[6]!.toString(),
      minSlot: signals[7]!.toString(),
      claimHoldings: proved !== null,
      sessionKind: signer.kind,
      sessionKeyHex: bytesToHex(signer.key33),
      sessionExpirySlot: session.expirySlot.toString(),
      home: toBase58(pocket.home),
      policy: policyToDto(pocket.policy),
    };
    // Same authorization/body keeps one identity even when this method is called again after a lost reply.
    const receipt = await this.#relay("/open-session", req, options, relayerRequestDigest("/open-session", req));
    return { signature: receipt.signature! };
  }

  async #relay<R extends "/register" | "/snapshot" | "/open-session" | "/owner-action">(route: R,
    request: Parameters<typeof prepareRelayerOperation<R>>[1], options: RelayOptions, defaultId?: string): Promise<RelayerReceipt> {
    if (!this.config.relayer) throw new Error("no relayer configured");
    const operation = prepareRelayerOperation(route, request, options.requestIdHex ?? defaultId);
    await options.save?.(structuredClone(operation));
    return new RelayerClient(this.config.relayer, this.fetchFn).settle(operation, options);
  }

  // ---- owner actions --------------------------------------------------------

  /**
   * Proves one owner action on this identity's pocket for this origin:
   * `sweep` (every balance home), `revoke` (end the session and invalidate
   * every earlier session authorization), `propose` (stage a home or policy
   * change behind the timelock: 24 hours and 216,000 slots, both) or `cancel`
   * (drop the staged change). Reads the pocket and the cluster clock from
   * `chain`, proves on this device, and checks that what the proof binds did
   * not change meanwhile. The proof is valid for `validForSecs`; submit it
   * with `submitOwnerAction` or `ownerActionInstructions` before then.
   */
  async proveOwnerAction(params: OwnerActionParams): Promise<OwnerAuthorization> {
    const prover = this.config.prover;
    if (!prover) throw new Error("no prover configured");
    const { identity, action, validForSecs = OWNER_PROOF_SECS } = params;
    if (!Number.isInteger(validForSecs) || validForSecs < 60 || validForSecs > LONGEST_OWNER_PROOF_SECS) {
      throw new Error(`validForSecs must be 60 to ${LONGEST_OWNER_PROOF_SECS} seconds`);
    }
    const registry = params.witness?.registry;
    if (!registry || !(registry.walletPubkey instanceof Uint8Array) || !verifyWitness(registryLeaf(registry.walletPubkey, identity.commitment), registry)) {
      throw new Error("invalid registry witness for this identity");
    }
    const dHash = deriveDomainHash(this.origin()), appId = deriveAppId(identity.sField, dHash);
    const pocket = pocketPda(appId, base58(this.deployment.pocketProgram)).address;
    await this.currentSlot();
    const state = await this.pocketState(pocket);
    if (!state) throw new Error(`no pocket for this identity at ${this.origin()} yet`);
    if (bytesToHex(state.appId) !== bytesToHex(fieldBytes(appId)) || bytesToHex(state.domainHash) !== bytesToHex(fieldBytes(dHash))) {
      throw new Error("the pocket account does not belong to this identity and origin");
    }
    const validUntil = (await this.clusterClock()).unixTimestamp + BigInt(validForSecs);
    let digest: Uint8Array, change: PocketChange | undefined, changeBorsh: Uint8Array | undefined, changeId: bigint | undefined;
    /** Whether the pocket still is as the proof says it is. */
    let holds: (now: PocketState) => boolean;
    switch (action) {
      case "sweep":
        digest = ownerSweepDigest(pocket, state.home, validUntil);
        holds = (now) => bytesToHex(now.home) === bytesToHex(state.home);
        break;
      case "revoke":
        digest = ownerRevokeDigest(pocket, state.authorizationEpoch, validUntil);
        holds = (now) => now.authorizationEpoch === state.authorizationEpoch;
        break;
      case "propose":
        if (!params.change) throw new Error("propose needs a change: { home } or { policy }");
        if (state.pending) throw new Error("a change is already pending; cancel it first");
        change = params.change;
        if ("policy" in change) assertPolicyCanTrade(change.policy);
        changeBorsh = pocketChangeBorsh(change);
        changeId = state.changeCount;
        digest = proposeChangeDigest(pocket, changeBorsh, changeId, validUntil);
        holds = (now) => !now.pending && now.changeCount === state.changeCount;
        break;
      case "cancel":
        if (!state.pending) throw new Error("no change is pending");
        change = state.pending.change;
        changeBorsh = state.pending.borsh;
        changeId = state.pending.id;
        digest = cancelChangeDigest(pocket, changeBorsh, changeId, validUntil);
        holds = (now) => now.pending?.id === changeId;
        break;
      default: throw new Error("unknown owner action");
    }
    if (action !== "propose" && params.change !== undefined) throw new Error("only propose takes a change");
    const pkHalves = splitBytes32(registry.walletPubkey);
    const expected = [registry.root, dHash, appId, hashToField(digest)].map(String);
    const input = {
      registry_root: expected[0]!, domain_hash: expected[1]!, app_id: expected[2]!, action_hash: expected[3]!,
      s: identity.sField.toString(), pk_hi: pkHalves.hi.toString(), pk_lo: pkHalves.lo.toString(),
      reg_index: String(registry.index), reg_siblings: registry.siblings.map(String),
    };
    const result = await prover.prove("owner", input);
    if (!Array.isArray(result.publicSignals) || result.publicSignals.length !== 4 || result.publicSignals.some((v, i) => v !== expected[i])) {
      throw new Error("prover returned a different owner action");
    }
    const after = await this.pocketState(pocket);
    if (!after || !holds(after)) throw new Error("the pocket changed while proving; prove again from fresh state");
    if ((await this.clusterClock()).unixTimestamp > validUntil) throw new Error("the proof expired while it was being made; prove again");
    return {
      action, pocket, appId, validUntil, registryRoot: registry.root, proof: proofToBytes(result.proof as never),
      ...(action === "sweep" ? { home: state.home } : {}),
      ...(action === "revoke" ? { authorizationEpoch: state.authorizationEpoch } : {}),
      ...(change ? { change, changeBorsh, changeId } : {}),
    };
  }

  /**
   * Submits a proved owner action through the relayer and waits for
   * confirmation. For a sweep pass the pocket's token accounts as
   * `tokenPairs` (destinations optional: the relayer picks clean home-owned
   * accounts). The reference relayer submits home changes only: send a
   * policy change with `ownerActionInstructions`. The default request ID is
   * the request digest, so a retry after a lost reply reconciles the same
   * operation instead of spending another proof.
   *
   * With a chain reader, a revoke or sweep returns only once the chain shows
   * its effect: the session is closed and the revocation epoch raised, or
   * every named token account is empty and the surplus SOL has left. If that
   * does not happen within `timeoutMs` of the receipt it throws
   * `OwnerActionUnconfirmedError`. A sweep that was carried out but had to
   * skip an account throws `SweepIncompleteError`, which names each one with
   * the reason (`notSwept`); everything else it named is at home. So a sweep
   * that returns emptied every account it named.
   *
   * Without a chain reader the receipt is the relayer's word, and a sweep
   * that names token accounts is refused before anything is sent.
   */
  async submitOwnerAction(authorization: OwnerAuthorization, options: RelayOptions & { tokenPairs?: readonly SweepTokenPair[] } = {}): Promise<RelayerReceipt> {
    if (authorization.action === "propose" && authorization.change && !("home" in authorization.change)) {
      throw new Error("the reference relayer submits only home changes; send a policy change with ownerActionInstructions");
    }
    const request = ownerActionRequest(authorization, { tokenPairs: options.tokenPairs });
    const id = relayerRequestDigest("/owner-action", request);
    const send = () => this.#relay("/owner-action", request, options, id);
    const pairs = options.tokenPairs ?? [];
    if (!this.config.chain) {
      if (pairs.length) throw new Error("a sweep of token accounts needs a chain reader: without one nobody could tell you which accounts it skipped");
      return send();
    }
    // The action was sent, so an RPC that fails after it must not hide that: ask again until the deadline.
    const confirm = async (receipt: RelayerReceipt, landed: () => Promise<boolean>, notSwept: () => SweepSource[] = () => []) => {
      const deadline = Date.now() + (options.timeoutMs ?? 60_000);
      while (!await landed().catch(() => false)) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new OwnerActionUnconfirmedError(authorization.action, receipt, notSwept());
        await sleep(Math.min(options.pollMs ?? 500, remaining));
      }
      return receipt;
    };
    if (authorization.action === "revoke") return confirm(await send(), () => this.#revoked(authorization));
    if (authorization.action !== "sweep") return send();
    const { pocket } = authorization, before = await this.sweepSources(pocket, pairs), lamportsBefore = await this.#lamports(pocket);
    const receipt = await send(), slot = BigInt(receipt.slot ?? 0);
    const after: SweepSource[] = [];
    let lamportsKept: bigint | undefined;
    const left = () => unsweptSources(before, after, receipt);
    await confirm(receipt, async () => {
      for (let i = 0; i < pairs.length; i++) {
        // An account that no longer holds tokens is settled; only the others are read again.
        if (!after[i] || after[i]!.state === "holds_tokens") after[i] = (await this.sweepSources(pocket, [pairs[i]!], slot))[0]!;
      }
      lamportsKept ??= await this.#lamportsKept(authorization, lamportsBefore, slot);
      return lamportsKept !== undefined && after.every((s) => s.state !== "holds_tokens");
    }, left);
    if (left().length || lamportsKept) throw new SweepIncompleteError(receipt, left(), lamportsKept);
    return receipt;
  }

  /**
   * What the chain shows for each token account of a sweep, in the order
   * given. Read it before a sweep to see what will be skipped, and again
   * after one you sent yourself (`ownerActionInstructions`), at or after the
   * slot it landed in: the transaction succeeds even when it skipped some.
   * `unsweptSources(before, after)` picks out what was not swept.
   * `submitOwnerAction` does all of this by itself.
   */
  async sweepSources(pocket: Uint8Array | Pick<PocketHandle, "address">, tokenPairs: readonly Pick<SweepTokenPair, "source" | "mint">[],
    minContextSlot = 0n): Promise<SweepSource[]> {
    const address = pocket instanceof Uint8Array ? pocket : pocket.address, chain = await this.#chain();
    const floor = minContextSlot > this.#slot ? minContextSlot : this.#slot;
    return Promise.all(tokenPairs.map(async (pair) =>
      readSweepSource(await chain.getAccount(pair.source, floor > 0n ? floor : undefined), address, pair)));
  }

  async #lamports(address: Uint8Array, minContextSlot?: bigint): Promise<bigint> {
    return (await (await this.#chain()).getAccount(address, minContextSlot))?.lamports ?? 0n;
  }

  /** Whether the chain shows what a revoke does. Judged by effect, never by the relayer's receipt. */
  async #revoked(a: OwnerAuthorization): Promise<boolean> {
    const state = await this.pocketState(a.pocket);
    return state !== null && state.sessionExpirySlot === 0n && (a.authorizationEpoch === undefined || state.authorizationEpoch > a.authorizationEpoch);
  }

  /**
   * SOL the sweep had to leave in the pocket, or undefined while the surplus
   * has not left although it could. Only SOL above the account's own rent
   * leaves, and only if home then holds enough to exist.
   */
  async #lamportsKept(a: OwnerAuthorization, before: bigint, slot: bigint): Promise<bigint | undefined> {
    if (before <= POCKET_RENT_LAMPORTS) return 0n;
    const now = await this.#lamports(a.pocket, slot);
    if (now < before) return 0n;
    const home = await (await this.#chain()).getAccount(a.home!, slot), surplus = now - POCKET_RENT_LAMPORTS;
    return (home?.lamports ?? 0n) + surplus < rentExempt(home?.data.length ?? 0) ? surplus : undefined;
  }

  /**
   * A proved owner action as instructions for an app that sends its own
   * transaction: a compute-budget instruction (proof verification needs
   * it), then the action. A sweep needs explicit destinations: initialized
   * home-owned token accounts of the same mint with no delegate or foreign
   * close authority (for example the home's associated token accounts). It
   * succeeds even when it skips a source: check with `sweepSources`.
   */
  ownerActionInstructions(authorization: OwnerAuthorization, params: {
    payer: Uint8Array;
    tokenPairs?: readonly { source: Uint8Array; destination: Uint8Array }[];
  }): GhostLinkInstruction[] {
    const a = authorization, d = this.deployment;
    const proof = { proof: a.proof, registryRoot: fieldBytes(a.registryRoot), validUntil: a.validUntil };
    let ix: GhostLinkInstruction;
    switch (a.action) {
      case "sweep":
        if (!a.home) throw new Error("a sweep authorization carries the pocket's home");
        ix = sweepHomeInstruction(d, params.payer, a.pocket, a.home, proof, params.tokenPairs ?? []);
        break;
      case "revoke": ix = revokeSessionInstruction(d, params.payer, a.pocket, proof); break;
      case "propose":
        if (!a.changeBorsh) throw new Error("a propose authorization carries its change");
        ix = proposeChangeInstruction(d, params.payer, a.pocket, a.changeBorsh, proof);
        break;
      case "cancel": ix = cancelChangeInstruction(d, params.payer, a.pocket, proof); break;
      default: throw new Error("unknown owner action");
    }
    if (a.action !== "sweep" && params.tokenPairs?.length) throw new Error("token pairs belong to a sweep");
    return [computeBudgetInstruction(PROOF_COMPUTE_UNITS), ix];
  }

  /**
   * Applies a staged change once both of its waits are over: the 24 hours
   * (`pending.executableAt`) and the 216,000 slots (`pending.executableFromSlot`).
   * `timelockPassed(state.pending, await client.clusterClock())` checks both.
   * Anyone may send it and no proof is needed: the owner authorized the
   * change when proposing it. The watcher service sends it automatically
   * when it runs.
   */
  executeChangeInstructions(pocket: Uint8Array, payer: Uint8Array): GhostLinkInstruction[] {
    return [executeChangeInstruction(this.deployment, payer, pocket)];
  }

  // ---- intents --------------------------------------------------------------

  async submitIntent(
    pocket: PocketHandle,
    session: SessionSigner,
    params: IntentParams,
  ): Promise<{ signed: SignedIntent; tx: IntentSubmission }> {
    if (!this.config.solver) throw new Error("no solver configured");
    const publicKey = copySessionPublicKey(session);
    const signed = await signIntent(pocket, session, params);
    return { signed, tx: await this.submitSignedIntent(signed, publicKey) };
  }

  /** Retry an already-signed intent without changing its nonce or prompting the signer again. */
  async submitSignedIntent(signed: SignedIntent, session: SessionPublicKey): Promise<IntentSubmission> {
    if (!this.config.solver) throw new Error("no solver configured");
    const key = copySessionPublicKey(session);
    const expectedHash = bytesToHex(intentHash(signed.intent));
    if (expectedHash !== bytesToHex(signed.hash)) throw new Error("signed intent was mutated");
    const req: IntentRequest = {
      pocket: toBase58(signed.intent.pocket),
      nonce: signed.intent.nonce.toString(),
      inMint: toBase58(signed.intent.inMint),
      inMax: signed.intent.inMax.toString(),
      outMint: toBase58(signed.intent.outMint),
      outMin: signed.intent.outMin.toString(),
      deadlineSlot: signed.intent.deadlineSlot.toString(),
      policyHashHex: bytesToHex(signed.intent.policyHash),
      sessionKind: key.kind,
      signatureHex: bytesToHex(signed.signature.signature),
      sessionKeyHex: bytesToHex(key.kind === 0 ? key.key32 : key.key33),
      webauthn: signed.signature.webauthn
        ? {
            authenticatorDataHex: bytesToHex(signed.signature.webauthn.authenticatorData),
            clientDataJsonUtf8: new TextDecoder().decode(signed.signature.webauthn.clientDataJson),
          }
        : undefined,
    };
    const answer = await requestJson(this.fetchFn, joinUrl(this.config.solver, "/intent"), {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(req),
    }, SUBMIT_TIMEOUT_MS).catch(() => { throw new IntentSubmissionError(expectedHash); });
    if (!answer.ok) {
      const error = (answer.body as { error?: unknown } | null | undefined)?.error;
      throw new IntentSubmissionError(expectedHash, answer.status, typeof error === "string" ? error.slice(0, 200) : "");
    }
    return this.checkedIntentStatus(answer.body, expectedHash);
  }

  /** Poll the exact intent; a submission receipt is not confirmation. */
  async intentStatus(intentHashHex: string): Promise<IntentSubmission> {
    if (!this.config.solver) throw new Error("no solver configured");
    if (!/^[0-9a-f]{64}$/.test(intentHashHex)) throw new Error("invalid intent hash");
    const answer = await getJson(this.fetchFn, joinUrl(this.config.solver, `/intents/${intentHashHex}`), this.config.requests);
    if (!answer.ok) throw new Error(`solver status: HTTP ${answer.status}`);
    return this.checkedIntentStatus(answer.body, intentHashHex);
  }

  private checkedIntentStatus(value: unknown, expectedHash: string): IntentSubmission {
    const v = value as IntentSubmission;
    if (!v || v.intentHashHex !== expectedHash || !["preparing", "pending", "confirmed", "finalized", "failed", "expired", "unknown"].includes(v.state)) {
      throw new Error("invalid solver submission receipt");
    }
    if (!["preparing", "unknown"].includes(v.state) && (typeof v.signature !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(v.signature))) throw new Error("missing transaction identity");
    if (["confirmed", "finalized", "failed"].includes(v.state) && (!Number.isSafeInteger(v.slot) || v.slot! < 0 ||
      !["confirmed", "finalized"].includes(v.confirmationStatus ?? ""))) throw new Error("missing confirmation evidence");
    if ((v.state === "confirmed" || v.state === "finalized") && v.confirmationStatus !== v.state) throw new Error("inconsistent confirmation evidence");
    return v;
  }
}

export function policyToDto(p: Policy): PolicyDto {
  return {
    dailyCapUsdE6: p.dailyCapUsdE6.toString(),
    maxSlippageBps: p.maxSlippageBps,
    bigActionThresholdUsdE6: p.bigActionThresholdUsdE6.toString(),
    noOracleCapUsdE6: p.noOracleCapUsdE6.toString(),
    sessionMaxSlots: p.sessionMaxSlots.toString(),
    maxPriceAgeSecs: p.maxPriceAgeSecs,
    allowedOutMints: p.allowedOutMints.map(toBase58),
    speculative: p.speculative && { dailyBuyCapUsdE6: p.speculative.dailyBuyCapUsdE6.toString(),
      maxCostExposureUsdE6: p.speculative.maxCostExposureUsdE6.toString(),
      maxPositions: p.speculative.maxPositions, baseMints: p.speculative.baseMints.map(toBase58) },
    oracleFeeds: p.oracleFeeds.map((f) => ({
      mint: toBase58(f.mint),
      feedIdHex: bytesToHex(f.feedId),
      decimals: f.decimals,
    })),
  };
}

export function policyFromDto(d: PolicyDto): Policy {
  const bs58decode = (s: string) => hexToBytes(bytesToHex(base58(s)));
  return {
    dailyCapUsdE6: BigInt(d.dailyCapUsdE6),
    maxSlippageBps: d.maxSlippageBps,
    bigActionThresholdUsdE6: BigInt(d.bigActionThresholdUsdE6),
    noOracleCapUsdE6: BigInt(d.noOracleCapUsdE6),
    sessionMaxSlots: BigInt(d.sessionMaxSlots),
    maxPriceAgeSecs: d.maxPriceAgeSecs,
    allowedOutMints: d.allowedOutMints.map(bs58decode),
    speculative: d.speculative && { dailyBuyCapUsdE6: BigInt(d.speculative.dailyBuyCapUsdE6),
      maxCostExposureUsdE6: BigInt(d.speculative.maxCostExposureUsdE6),
      maxPositions: d.speculative.maxPositions, baseMints: d.speculative.baseMints.map(bs58decode) },
    oracleFeeds: d.oracleFeeds.map((f) => ({
      mint: bs58decode(f.mint),
      feedId: hexToBytes(f.feedIdHex),
      decimals: f.decimals,
    })),
  };
}

const fieldBytes = fieldToBytes32;

function expectedClaim(claim: ProvenClaim | null | LegacyClaimFields): ProvenClaim | null {
  if (claim === null) return null;
  if ("claim" in claim) return claim.claim ? { mint: claim.mint, threshold: claim.threshold, minSlot: claim.minSlot } : null;
  return claim;
}

/**
 * How many expired registrations one `register` call steps over, so a relayer that calls everything expired cannot keep
 * it busy. The reference relayer forgets each after a day; a caller's own `requestIdHex` starts a new row of them.
 */
const MAX_EXPIRED_REGISTRATIONS = 20;

/**
 * The request ID that follows one that expired. Every expired ID has exactly
 * one successor, so a later call, a reloaded page or another tab finds the
 * registration that is still under way instead of sending another beside it.
 */
function nextRequestId(expiredIdHex: string): string {
  return bytesToHex(sha256(new TextEncoder().encode(`ghostlink:relayer:next:v1\n${expiredIdHex}`)));
}

function holdingOf(params: SnapshotParams): Uint8Array {
  if (!(params.wallet instanceof Uint8Array) || params.wallet.length !== 32) throw new Error("wallet must be a 32-byte public key");
  if (params.holding !== undefined) {
    if (params.mint !== undefined) throw new Error("pass mint or holding, not both");
    if (!(params.holding instanceof Uint8Array) || params.holding.length !== 32) throw new Error("holding must be a 32-byte address");
    return params.holding;
  }
  if (!(params.mint instanceof Uint8Array)) throw new Error("a snapshot needs a mint (its associated token account) or an explicit holding");
  return associatedTokenAddress(params.wallet, params.mint);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); }
    signal?.addEventListener("abort", done, { once: true });
  });
}

const DECIMAL = /^(0|[1-9][0-9]*)$/;

/** A served field element: canonical decimal and reduced, or an error. */
function fieldFromDecimal(s: unknown): FieldElement {
  if (typeof s !== "string" || s.length > 77 || !DECIMAL.test(s)) throw new Error("indexer served a non-decimal field element");
  const v = BigInt(s);
  if (v >= FIELD_PRIME) throw new Error("indexer served an unreduced field element");
  return v;
}

function u64FromDecimal(s: unknown): bigint {
  if (typeof s !== "string" || s.length > 20 || !DECIMAL.test(s) || BigInt(s) >= 1n << 64n) throw new Error("indexer served an invalid u64");
  return BigInt(s);
}

import { pk as base58 } from "@ghostlink/common";
export { IncrementalTree };
