/**
 * The indexer's state: both Merkle trees rebuilt leaf by leaf from
 * events, plus lookup tables for bindings and latest census snapshots.
 *
 * Both programs keep one root per 150-slot bucket (ROOT_BUCKET_SLOTS):
 * appends inside a bucket overwrite its root, so only a bucket that has
 * ended has a root that stays on chain. The store therefore serves
 * roots, paths, leaves, bindings and snapshots only for leaves of
 * completed buckets: buckets that end before the slot through which the
 * poller has applied all history (`advance`), or before the bucket of a
 * later leaf of the same tree. Newer entries wait in the pending lists.
 * A poller that reconciles the trees with the chain withholds even those
 * (`withhold`) until `advance`, so reads keep the last reconciled trees
 * while the next scan appends to them.
 *
 * This derived state lives in memory. Transactions are first worked out in
 * a `Draft`, which the hosted poller commits to the encrypted SQLite
 * checkpoint (database.ts) together with the scan spool; only then does the
 * draft become part of the store, so a refused event or a failed write
 * leaves both as they were. The optional
 * JSON snapshot path (`persistPath`/`load`) is a local development and
 * test facility only; the hosted entry point refuses it (PERSIST_PATH).
 * Everything here is rebuildable from finalized chain history, and
 * clients verify served roots against the chain: this service carries
 * no trust.
 *
 * Every tree append is checked BEFORE it happens: an event whose index
 * or root does not chain leaves the store untouched, and a redelivery of
 * a leaf already present is a no-op — so neither a webhook retry nor an
 * overlapping poll can leave a phantom leaf behind.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { FieldElement, IncrementalTree, ROOT_BUCKET_SLOTS, ROOT_HISTORY_SIZE, bytes32ToField, merkleNode, rootBucket } from "@ghostlink/common";
import type { ChangeProposedEvent, GhostLinkEvent, InstructionFacts, RegisteredEvent, SnapshotTakenEvent, SweptHomeEvent } from "@ghostlink/service-kit";

/**
 * What a transaction with a cut log did, read back from its instructions and accounts (rebuild.ts).
 * The missing root, and a snapshot's index, are settled by the leaves that follow and by the
 * finalized tree account, which every completed scan must match.
 */
export type RebuiltEvent =
  | Omit<RegisteredEvent, "root"> & { root?: undefined }
  | Omit<SnapshotTakenEvent, "root" | "leafIndex"> & { root?: undefined; leafIndex?: undefined }
  | Exclude<InstructionFacts, { kind: "Registered" | "SnapshotTaken" | "ChangeProposed" }>
  | Pick<ChangeProposedEvent, "kind" | "pocket"> & Partial<ChangeProposedEvent>;
/** Beside each event, what only its transaction shows: the slot of a proposal, and the accounts a sweep left full. */
export type IndexedEvent = (GhostLinkEvent | RebuiltEvent) & { proposedSlot?: bigint; notSwept?: string[] };

/** The indexed trees and the chain disagree: an event is missing or wrong. The message holds no provider text. */
export class TreeMismatchError extends Error {
  constructor(message: string) { super(message); this.name = "TreeMismatchError"; }
}

export interface CensusEntry {
  leafIndex: number;
  wallet: string;
  mint: string;
  amount: string;
  slot: string;
}

export interface BindingEntry {
  leafIndex: number;
  commitmentHex: string;
  /** Registration slot (decimal). */
  slot: string;
}

export type TreeKind = "registry" | "census";

/** A registration the chain has, whose root bucket has not ended yet. */
export interface PendingBinding {
  wallet: string;
  entry: BindingEntry;
}

/** The newest root of one root-history bucket and the leaf count it covers. */
interface BucketEnd {
  bucket: number;
  size: number;
  root: FieldElement;
}

export interface PocketEntry {
  pocket: string;
  appIdHex: string;
  createdAt: string; // ISO time of first SessionOpened seen
  sessionExpirySlot: string;
  revoked: boolean;
  sweptHomeTo?: string;
  pendingChange?: PendingChangeEntry;
}

/** A proposed change, until it is executed or cancelled. A value is absent when no source the indexer reads still shows it. */
export interface PendingChangeEntry {
  /** A pocket never uses an id twice. */
  changeId?: string;
  /** Unix seconds: not executable before this time. */
  executableAt?: string;
  /** Nor before TIMELOCK_MIN_SLOTS slots after this one. */
  proposedSlot?: string;
}

export interface ActivityEntry {
  pocket: string;
  kind: string;
  at: string; // ISO ingest time (block time is the explorer's job)
  detail: Record<string, string>;
}

export interface Snapshot {
  registryLeaves: string[];
  censusLeaves: string[];
  /** Slot of every leaf, parallel to the leaf lists; it decides the leaf's root bucket. */
  registrySlots: number[];
  censusSlots: number[];
  /** Leaves appended before these slots belong to completed buckets and are served. */
  completeBefore: Record<TreeKind, number>;
  /** Served: registrations and latest snapshots of completed buckets. */
  bindings: Record<string, BindingEntry>;
  census: Record<string, CensusEntry>;
  /** Not served yet, in append order: their buckets have not ended. */
  pendingBindings: PendingBinding[];
  pendingCensus: CensusEntry[];
  pockets?: Record<string, PocketEntry>;
  activity?: ActivityEntry[];
  /** program id -> newest fully processed signature (poller cursors). */
  cursors?: Record<string, string>;
  processedTransactions?: string[];
}

/** Marks an activity entry whose missing values were in the part of the log the runtime cut. */
const LOG_CUT = { logTruncated: "true" };
/** Newest activity entries kept, over all pockets. */
export const ACTIVITY_KEPT = 5000;
/** Signatures remembered against redelivery by a webhook; older ones are forgotten. */
const SIGNATURES_REMEMBERED = 10_000;

/** A leaf with what its event said about it, enough to rebuild every table that refers to it. */
export type LeafRecord =
  | { tree: "registry"; index: number; leaf: string; slot: number; wallet: string; commitmentHex: string }
  | { tree: "census"; index: number; leaf: string; slot: number; wallet: string; mint: string; amount: string };

/** The fields of a pocket's entry an event set, as they are saved: null stands for one it cleared. */
export type PocketChange = [pocket: string, fields: Record<string, unknown>];
/** `newer`, only for a transaction that was listed late: what newer ones, applied before it, changed in pockets. */
export interface IngestedTransaction { signature: string; events: IndexedEvent[]; programs: string[]; newer?: PocketChange[] }

/** The left-hand nodes the next append to a tree needs: a run of leaves is checked on these before any is kept. */
class Frontier {
  private constructor(private readonly nodes: FieldElement[], private readonly zeros: FieldElement[], readonly size: number, readonly root: FieldElement) {}

  static of(tree: IncrementalTree): Frontier {
    if (!tree.nextIndex) return new Frontier([...tree.zeros], tree.zeros, 0, tree.root);
    const { siblings, index } = tree.path(tree.nextIndex - 1), nodes = [...siblings];
    // The newest leaf's own ancestors are the left-hand nodes wherever it is on the left.
    for (let level = 0, node = tree.leafAt(index)!, i = index; level < tree.depth; level++, i = Math.floor(i / 2)) {
      if (i % 2 === 0) nodes[level] = node;
      node = i % 2 === 0 ? merkleNode(node, tree.zeros[level]!) : merkleNode(siblings[level]!, node);
    }
    return new Frontier(nodes, tree.zeros, tree.nextIndex, tree.root);
  }

  append(leaf: FieldElement): Frontier {
    const nodes = [...this.nodes], depth = this.zeros.length - 1;
    if (this.size >= 2 ** depth) throw new Error("tree is full");
    let node = leaf;
    for (let level = 0, i = this.size; level < depth; level++, i = Math.floor(i / 2)) {
      if (i % 2 === 0) { nodes[level] = node; node = merkleNode(node, this.zeros[level]!); } else node = merkleNode(nodes[level]!, node);
    }
    return new Frontier(nodes, this.zeros, this.size + 1, node);
  }
}

/** What a run of transactions changes, checked against the store but not yet part of it. */
export class Draft {
  leaves: LeafRecord[] = [];
  activity: ActivityEntry[] = [];
  pockets = new Map<string, PocketEntry>();
  frontiers: Partial<Record<TreeKind, Frontier>> = {};
  readonly cursors = new Map<string, string>();
  /** Every transaction of the run, and those of them worth remembering against redelivery. */
  readonly signatures: string[] = [];
  readonly remembered: string[] = [];
  /** What each transaction changed in pockets. */
  readonly changes = new Map<string, PocketChange[]>();
  applied = 0;
  private changed: PocketChange[] = [];

  constructor(private readonly store: IndexerStore) {}

  /** All of a transaction's events or none of them. */
  transaction({ signature, events, programs, newer = [] }: IngestedTransaction): void {
    const before = { leaves: this.leaves.length, activity: this.activity.length, pockets: new Map(this.pockets), frontiers: { ...this.frontiers } };
    let applied = 0; this.changed = [];
    try {
      if (events.length && !this.store.applied(signature)) {
        for (const event of events) if (this.apply(event)) applied++;
        this.remembered.push(signature);
        // What newer transactions left in these pockets stands.
        const pockets = new Set(this.changed.map(([pocket]) => pocket));
        for (const [pocket, fields] of newer) if (pockets.has(pocket)) this.set(pocket, Object.fromEntries(Object.entries(fields).map(([name, value]) => [name, value ?? undefined])));
        if (this.changed.length) this.changes.set(signature, this.changed);
      }
    } catch (error) {
      this.leaves.length = before.leaves; this.activity.length = before.activity; this.pockets = before.pockets; this.frontiers = before.frontiers;
      throw error;
    }
    for (const program of programs) this.cursors.set(program, signature);
    this.signatures.push(signature); this.applied += applied;
  }

  /** The size and root of a tree before and after this run. */
  before(kind: TreeKind): { nextIndex: number; root: string } { return { nextIndex: this.store[kind].nextIndex, root: this.store[kind].root.toString() }; }
  after(kind: TreeKind): { nextIndex: number; root: string } {
    const frontier = this.frontiers[kind]; return frontier ? { nextIndex: frontier.size, root: frontier.root.toString() } : this.before(kind);
  }

  /** Returns false when the event was a harmless redelivery. */
  apply(event: IndexedEvent): boolean {
    switch (event.kind) {
      case "Registered": {
        const leaf = this.append("registry", event.leaf, Number(event.leafIndex), event.root, event.slot);
        if (!leaf) return false;
        this.leaves.push({ tree: "registry", ...leaf, wallet: event.wallet, commitmentHex: Buffer.from(event.commitment).toString("hex") });
        return true;
      }
      case "SnapshotTaken": {
        const leaf = this.append("census", event.leaf, event.leafIndex === undefined ? undefined : Number(event.leafIndex), event.root, event.slot);
        if (!leaf) return false;
        this.leaves.push({ tree: "census", ...leaf, wallet: event.wallet, mint: event.mint, amount: event.amount.toString() });
        return true;
      }
      case "SessionOpened": {
        const existing = this.pocket(event.pocket);
        this.remember(event.pocket, { appIdHex: Buffer.from(event.appId).toString("hex"), sessionExpirySlot: event.sessionExpirySlot.toString(), revoked: false });
        this.pockets.set(event.pocket, {
          pocket: event.pocket,
          appIdHex: Buffer.from(event.appId).toString("hex"),
          createdAt: existing?.createdAt ?? new Date().toISOString(),
          sessionExpirySlot: event.sessionExpirySlot.toString(),
          revoked: false,
          sweptHomeTo: existing?.sweptHomeTo,
          pendingChange: existing?.pendingChange,
        });
        this.note(event.pocket, "SessionOpened", {
          ...("created" in event ? { created: String(event.created) } : LOG_CUT),
          expirySlot: event.sessionExpirySlot.toString(),
        });
        return true;
      }
      case "Filled": {
        this.note(event.pocket, "Filled", {
          inMint: event.inMint,
          inMax: event.inMax.toString(),
          outMint: event.outMint,
          ...("mode" in event ? {
            outReceived: event.outReceived.toString(),
            usdE6: event.inValueUsdE6.toString(),
            mode: event.mode.toString(),
            releasedCostUsdE6: event.releasedCostUsdE6.toString(),
          } : LOG_CUT),
        });
        return true;
      }
      case "SweptHome": {
        this.update(event.pocket, { sweptHomeTo: event.home });
        // An owner's sweep may also have written off positions, which only its log says.
        this.note(event.pocket, "SweptHome", { home: event.home, ...(event.notSwept ? { notSwept: event.notSwept.join(",") } : {}),
          ...("byOwner" in event && event.byOwner ? LOG_CUT : {}) });
        return true;
      }
      case "SessionRevoked": {
        this.update(event.pocket, { revoked: true });
        this.note(event.pocket, "SessionRevoked", {});
        return true;
      }
      case "ChangeProposed": {
        const change: PendingChangeEntry = {
          ...(event.changeId === undefined ? {} : { changeId: event.changeId.toString() }),
          ...(event.executableAt === undefined ? {} : { executableAt: event.executableAt.toString() }),
          ...(event.proposedSlot === undefined ? {} : { proposedSlot: event.proposedSlot.toString() }),
        };
        this.update(event.pocket, { pendingChange: change });
        this.note(event.pocket, "ChangeProposed", { ...change, ...(event.changeId === undefined ? LOG_CUT : {}) });
        return true;
      }
      case "ChangeExecuted":
      case "ChangeCanceled": {
        this.update(event.pocket, { pendingChange: undefined });
        this.note(event.pocket, event.kind, {});
        return true;
      }
      case "PositionWrittenOff": {
        this.note(event.pocket, "PositionWrittenOff", {
          tokenAccount: event.tokenAccount,
          mint: event.mint,
          quantity: event.quantity.toString(),
          costUsdE6: event.costUsdE6.toString(),
        });
        return true;
      }
      default:
        return false;
    }
  }

  private pocket(pocket: string): PocketEntry | undefined { return this.pockets.get(pocket) ?? this.store.pockets.get(pocket); }

  private update(pocket: string, change: Partial<PocketEntry>): void { this.remember(pocket, change); this.set(pocket, change); }

  private remember(pocket: string, change: Partial<PocketEntry>): void {
    this.changed.push([pocket, Object.fromEntries(Object.entries(change).map(([name, value]) => [name, value ?? null]))]);
  }

  private set(pocket: string, change: Partial<PocketEntry>): void {
    const known = this.pocket(pocket);
    if (known) this.pockets.set(pocket, { ...known, ...change });
  }

  private note(pocket: string, kind: string, detail: Record<string, string>): void {
    this.activity.push({ pocket, kind, at: new Date().toISOString(), detail });
  }

  /**
   * Checks index and, when the event carries it, root. Redelivery of an
   * identical leaf is reported as undefined; a different leaf at an
   * existing index, a gap, or a root that does not chain is refused.
   */
  private append(kind: TreeKind, leafBytes: Uint8Array, eventIndex: number | undefined, rootBytes: Uint8Array | undefined, eventSlot: bigint): { index: number; leaf: string; slot: number } | undefined {
    const frontier = this.frontiers[kind] ?? this.store.frontier(kind), leaf = bytes32ToField(leafBytes), next = frontier.size;
    const index = eventIndex ?? next;
    if (index < next) {
      const present = this.store[kind].leafAt(index)?.toString() ?? this.leaves.find(l => l.tree === kind && l.index === index)?.leaf;
      if (present === leaf.toString()) return undefined;
      throw new TreeMismatchError(
        `${kind} leaf ${index} is already present with different contents — refusing to diverge from the chain`,
      );
    }
    if (index > next) {
      throw new TreeMismatchError(`${kind} leaf gap: event says ${index}, tree is at ${next} — an earlier event is missing`);
    }
    const after = frontier.append(leaf);
    if (rootBytes && after.root !== bytes32ToField(rootBytes)) {
      throw new TreeMismatchError(`${kind} root mismatch: the event's root does not chain from this tree — refused`);
    }
    if (eventSlot > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`${kind} leaf slot out of range`);
    const slot = slotValue(Number(eventSlot)), last = this.leaves.filter(l => l.tree === kind).at(-1)?.slot ?? this.store.lastSlot(kind);
    if (last !== undefined && slot < last) throw new TreeMismatchError(`${kind} leaf slot regressed — refusing to diverge from the chain`);
    this.frontiers[kind] = after;
    return { index, leaf: leaf.toString(), slot };
  }
}

export class IndexerStore {
  registry = new IncrementalTree();
  census = new IncrementalTree();
  /** Decimal leaf values in append order — the persistence source of truth. */
  registryLeaves: string[] = [];
  censusLeaves: string[] = [];
  /** Append slot of each leaf. */
  registrySlots: number[] = [];
  censusSlots: number[] = [];
  /** wallet base58 -> binding, once its bucket has ended */
  bindings = new Map<string, BindingEntry>();
  /** `${wallet}:${mint}` -> latest snapshot of a completed bucket */
  latestCensus = new Map<string, CensusEntry>();
  /** Appended but not yet servable, oldest first. */
  pendingBindings: PendingBinding[] = [];
  pendingCensus: CensusEntry[] = [];
  /** pocket address base58 -> live state from pocket-program events */
  pockets = new Map<string, PocketEntry>();
  /** newest last; capped so the store stays rebuildable-light */
  activity: ActivityEntry[] = [];
  /** Poller cursors, persisted with the snapshot. */
  cursors = new Map<string, string>();
  private processedTransactions = new Set<string>();
  private completeBefore: Record<TreeKind, number> = { registry: 0, census: 0 };
  /** Leaves served per tree: those appended before `completeBefore`. */
  private completed: Record<TreeKind, number> = { registry: 0, census: 0 };
  /** Recent bucket roots per tree, oldest first, as the program's ring keeps them. */
  private buckets: Record<TreeKind, BucketEnd[]> = { registry: [], census: [] };

  private withheld = false;
  private frontiers: Partial<Record<TreeKind, Frontier>> = {};

  private persistTimer: NodeJS.Timeout | null = null;

  constructor(private readonly persistPath?: string) {}

  snapshot(): Snapshot {
    return { registryLeaves: this.registryLeaves, censusLeaves: this.censusLeaves,
      registrySlots: this.registrySlots, censusSlots: this.censusSlots, completeBefore: { ...this.completeBefore },
      bindings: Object.fromEntries(this.bindings), census: Object.fromEntries(this.latestCensus),
      pendingBindings: this.pendingBindings, pendingCensus: this.pendingCensus,
      pockets: Object.fromEntries(this.pockets), activity: this.activity,
      cursors: Object.fromEntries(this.cursors), processedTransactions: [...this.processedTransactions] };
  }

  /** Hashes both trees again, which takes seconds for a long history; `whileWorking` is called throughout. */
  restore(snap: Snapshot, whileWorking?: () => void): void {
    // State from before root-history buckets has no leaf slots: rebuild it from chain history.
    if (!Array.isArray(snap.registrySlots) || !Array.isArray(snap.censusSlots) || !snap.completeBefore ||
      !Array.isArray(snap.pendingBindings) || !Array.isArray(snap.pendingCensus) ||
      snap.registrySlots.length !== snap.registryLeaves.length || snap.censusSlots.length !== snap.censusLeaves.length) {
      throw new Error("indexer snapshot lacks root-bucket slots; rebuild it from chain history");
    }
    this.frontiers = {};
    this.registryLeaves = [...snap.registryLeaves]; this.censusLeaves = [...snap.censusLeaves];
    this.registrySlots = [...snap.registrySlots]; this.censusSlots = [...snap.censusSlots];
    this.buckets = { registry: [], census: [] }; this.completed = { registry: 0, census: 0 };
    this.completeBefore = { registry: 0, census: 0 };
    for (const kind of ["registry", "census"] as const) {
      const leaves = kind === "registry" ? snap.registryLeaves : snap.censusLeaves;
      const slots = kind === "registry" ? snap.registrySlots : snap.censusSlots;
      const ends: Omit<BucketEnd, "root">[] = [];
      slots.forEach((slot, i) => {
        if (slotValue(slot) < (slots[i - 1] ?? 0)) throw new TreeMismatchError(`${kind} leaf slot regressed — refusing to diverge from the chain`);
        const bucket = rootBucket(slot), last = ends[ends.length - 1];
        if (last?.bucket === bucket) last.size = i + 1; else ends.push({ bucket, size: i + 1 });
      });
      const tree = this[kind] = IncrementalTree.fromLeaves(leaves.map(leaf => BigInt(leaf)), undefined, whileWorking);
      this.buckets[kind] = ends.slice(-ROOT_HISTORY_SIZE).map(end => ({ ...end, root: tree.rootAt(end.size) }));
      if (!this.withheld && ends.length) this.completeBefore[kind] = ends[ends.length - 1]!.bucket * ROOT_BUCKET_SLOTS; // As recordLeaf does.
      this.completeBefore[kind] = Math.max(this.completeBefore[kind], slotValue(snap.completeBefore[kind]));
    }
    this.bindings = new Map(Object.entries(snap.bindings)); this.latestCensus = new Map(Object.entries(snap.census));
    this.pendingBindings = [...snap.pendingBindings]; this.pendingCensus = [...snap.pendingCensus];
    this.settle("registry"); this.settle("census");
    this.pockets = new Map(Object.entries(snap.pockets ?? {})); this.activity = snap.activity ?? [];
    this.cursors = new Map(Object.entries(snap.cursors ?? {})); this.processedTransactions = new Set(snap.processedTransactions ?? []);
  }

  /** From now on only `advance` makes leaves servable. */
  withhold(): void { this.withheld = true; }

  /**
   * Applies transactions in order. `commit` saves what they change before the store changes, so a
   * failed write leaves the store as it was. A transaction that cannot be applied ends the run: the
   * ones before it stand and its error is thrown.
   */
  checkpoint(transactions: IngestedTransaction[], commit: (draft: Draft) => void): number {
    const draft = new Draft(this); let failure: { error: unknown } | undefined;
    for (const transaction of transactions) {
      try { draft.transaction(transaction); } catch (error) { failure = { error }; break; }
    }
    if (draft.signatures.length) { commit(draft); this.adopt(draft); }
    if (failure) throw failure.error;
    return draft.applied;
  }

  /** Deduplicate whole transactions across polling, webhook retries and restarts. */
  applyTransaction(signature: string, events: IndexedEvent[]): number {
    return this.checkpoint([{ signature, events, programs: [] }], () => {});
  }

  /** Applies one event. Returns false when it was a harmless redelivery. */
  apply(event: IndexedEvent): boolean {
    const draft = new Draft(this);
    if (!draft.apply(event)) return false;
    this.adopt(draft);
    return true;
  }

  private adopt(draft: Draft): void {
    for (const leaf of draft.leaves) {
      this.recordLeaf(leaf.tree, leaf.leaf, leaf.slot);
      if (leaf.tree === "registry") this.pendingBindings.push({ wallet: leaf.wallet, entry: { leafIndex: leaf.index, commitmentHex: leaf.commitmentHex, slot: String(leaf.slot) } });
      else this.pendingCensus.push({ leafIndex: leaf.index, wallet: leaf.wallet, mint: leaf.mint, amount: leaf.amount, slot: String(leaf.slot) });
    }
    Object.assign(this.frontiers, draft.frontiers);
    if (!this.withheld) for (const kind of ["registry", "census"] as const) this.settle(kind);
    for (const [pocket, entry] of draft.pockets) this.pockets.set(pocket, entry);
    this.activity.push(...draft.activity);
    if (this.activity.length > ACTIVITY_KEPT) this.activity.splice(0, this.activity.length - ACTIVITY_KEPT);
    for (const [program, signature] of draft.cursors) this.cursors.set(program, signature);
    for (const signature of draft.remembered) this.processedTransactions.add(signature);
    for (const signature of this.processedTransactions) {
      if (this.processedTransactions.size <= SIGNATURES_REMEMBERED) break;
      this.processedTransactions.delete(signature); // Oldest first.
    }
    this.persist();
  }

  /** Whether a recent transaction was applied already. Poller cursors and the scan spool never offer one twice. */
  applied(signature: string): boolean { return this.processedTransactions.has(signature); }

  /** What appending to `kind` needs, kept in step with the tree. */
  frontier(kind: TreeKind): Frontier { return this.frontiers[kind] ??= Frontier.of(this[kind]); }

  lastSlot(kind: TreeKind): number | undefined { return (kind === "registry" ? this.registrySlots : this.censusSlots).at(-1); }

  setCursor(program: string, signature: string): void {
    this.cursors.set(program, signature);
    this.persist();
  }

  /**
   * Every transaction through `throughSlot` has been applied, so every
   * bucket that ends by then is complete: its root is final on chain.
   * Monotonic and idempotent; returns true when more became servable.
   */
  advance(throughSlot: number): boolean {
    const boundary = boundaryAfter(throughSlot);
    const before = this.completed.registry + this.completed.census;
    for (const kind of ["registry", "census"] as const) {
      if (boundary > this.completeBefore[kind]) { this.completeBefore[kind] = boundary; this.settle(kind); }
    }
    return this.completed.registry + this.completed.census !== before;
  }

  /** Leaves of completed buckets: the prefix every served root and path covers. */
  completedSize(kind: TreeKind): number {
    return this.completed[kind];
  }

  /** Leaves appended before this slot are served. */
  completeBeforeSlot(kind: TreeKind): number {
    return this.completeBefore[kind];
  }

  /** The root over the served prefix: the newest completed bucket's root (the empty root if none). */
  completedRoot(kind: TreeKind): FieldElement {
    return this.rootOf(kind, this.completed[kind]);
  }

  private rootOf(kind: TreeKind, size: number): FieldElement {
    const ends = this.buckets[kind];
    for (let i = ends.length - 1; i >= 0; i--) {
      if (ends[i]!.size === size) return ends[i]!.root;
      if (ends[i]!.size < size) break;
    }
    return (kind === "registry" ? this.registry : this.census).rootAt(size);
  }

  /** The root `advance(throughSlot)` would serve and the slot of its last leaf, or null if that is nothing. */
  rootThrough(kind: TreeKind, throughSlot: number): { root: string; slot: number } | null {
    const slots = kind === "registry" ? this.registrySlots : this.censusSlots;
    const size = this.sizeBefore(kind, Math.max(this.completeBefore[kind], boundaryAfter(throughSlot)));
    return size === 0 ? null : { root: this.rootOf(kind, size).toString(), slot: slots[size - 1]! };
  }

  /** A path for a served leaf against `completedRoot`. */
  completedPath(kind: TreeKind, index: number): { index: number; siblings: FieldElement[]; root: FieldElement } {
    const path = (kind === "registry" ? this.registry : this.census).pathAt(index, this.completed[kind]);
    return { index: path.index, siblings: path.siblings, root: this.completedRoot(kind) };
  }

  /** For a leaf the store holds but does not serve yet: the last slot of its bucket. */
  completesAfterSlot(kind: TreeKind, leafIndex: number): number | undefined {
    const slots = kind === "registry" ? this.registrySlots : this.censusSlots;
    if (leafIndex < this.completed[kind] || leafIndex >= slots.length) return undefined;
    return (rootBucket(slots[leafIndex]!) + 1) * ROOT_BUCKET_SLOTS - 1;
  }

  pendingBinding(wallet: string): BindingEntry | undefined {
    return this.pendingBindings.find(p => p.wallet === wallet)?.entry;
  }

  /** The newest snapshot of `wallet:mint` that is not served yet. */
  pendingSnapshot(key: string): CensusEntry | undefined {
    for (let i = this.pendingCensus.length - 1; i >= 0; i--) {
      const entry = this.pendingCensus[i]!;
      if (`${entry.wallet}:${entry.mint}` === key) return entry;
    }
    return undefined;
  }

  /** Extends a tree's served prefix to its boundary and moves newly completed entries to the served maps. */
  private settle(kind: TreeKind): void {
    const size = this.sizeBefore(kind, this.completeBefore[kind]);
    this.completed[kind] = size;
    const ended = (index: (i: number) => number, length: number) => { let n = 0; while (n < length && index(n) < size) n++; return n; };
    if (kind === "registry") {
      const pending = this.pendingBindings;
      for (const { wallet, entry } of pending.splice(0, ended(i => pending[i]!.entry.leafIndex, pending.length))) this.bindings.set(wallet, entry);
    } else {
      const pending = this.pendingCensus;
      for (const entry of pending.splice(0, ended(i => pending[i]!.leafIndex, pending.length))) this.latestCensus.set(`${entry.wallet}:${entry.mint}`, entry);
    }
  }

  /** How many leaves were appended before `slot`; never fewer than are served already. */
  private sizeBefore(kind: TreeKind, slot: number): number {
    const slots = kind === "registry" ? this.registrySlots : this.censusSlots;
    let size = this.completed[kind];
    while (size < slots.length && slots[size]! < slot) size++;
    return size;
  }

  /** Appends a checked leaf and records its slot, and its tree's root as its bucket's latest. */
  private recordLeaf(kind: TreeKind, leaf: string, slot: number): void {
    const tree = this[kind];
    tree.append(BigInt(leaf));
    (kind === "registry" ? this.registryLeaves : this.censusLeaves).push(leaf);
    (kind === "registry" ? this.registrySlots : this.censusSlots).push(slot);
    const ends = this.buckets[kind], bucket = rootBucket(slot), last = ends[ends.length - 1];
    if (last && last.bucket === bucket) { last.size = tree.nextIndex; last.root = tree.root; }
    else {
      ends.push({ bucket, size: tree.nextIndex, root: tree.root });
      if (ends.length > ROOT_HISTORY_SIZE * 2) ends.splice(0, ends.length - ROOT_HISTORY_SIZE);
    }
    // A leaf at this slot proves every earlier bucket of this tree has ended.
    if (!this.withheld) this.completeBefore[kind] = Math.max(this.completeBefore[kind], bucket * ROOT_BUCKET_SLOTS);
  }

  pocketByAppId(appIdHex: string): PocketEntry | undefined {
    for (const p of this.pockets.values()) {
      if (p.appIdHex === appIdHex.toLowerCase()) return p;
    }
    return undefined;
  }

  activityFor(pocket: string, limit = 50): ActivityEntry[] {
    const out: ActivityEntry[] = [];
    for (let i = this.activity.length - 1; i >= 0 && out.length < limit; i--) {
      if (this.activity[i]!.pocket === pocket) out.push(this.activity[i]!);
    }
    return out;
  }

  /**
   * Roots a prover may use: one per completed bucket, most recent last,
   * within the ROOT_HISTORY_SIZE entries the program's ring keeps.
   */
  recentRoots(kind: TreeKind, limit = ROOT_HISTORY_SIZE): string[] {
    return this.buckets[kind].slice(-ROOT_HISTORY_SIZE)
      .filter(end => end.size <= this.completed[kind])
      .slice(-limit)
      .map(end => end.root.toString());
  }

  /** Debounced, atomic snapshot write (temp file + rename). */
  private persist(): void {
    if (!this.persistPath || this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.flush();
    }, 250);
    this.persistTimer.unref?.();
  }

  flush(): void {
    if (!this.persistPath) return;
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    const snapshot = this.snapshot();
    mkdirSync(dirname(this.persistPath), { recursive: true });
    const tmp = `${this.persistPath}.tmp`;
    writeFileSync(tmp, JSON.stringify(snapshot));
    renameSync(tmp, this.persistPath);
  }

  /**
   * Loads a snapshot. A missing file starts empty; a corrupt one throws,
   * because silently starting over would make the store disagree with
   * every client that already trusted its roots.
   */
  static load(persistPath?: string): IndexerStore {
    const store = new IndexerStore(persistPath);
    if (!persistPath || !existsSync(persistPath)) return store;
    const snap = JSON.parse(readFileSync(persistPath, "utf8")) as Snapshot;
    store.restore(snap);
    return store;
  }
}

/** The first slot whose bucket has not ended once every transaction through `throughSlot` is applied. */
function boundaryAfter(throughSlot: number): number {
  return rootBucket(slotValue(throughSlot) + 1) * ROOT_BUCKET_SLOTS;
}

function slotValue(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("invalid indexer slot");
  return value;
}
