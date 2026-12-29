/**
 * Anchor event decoding from transaction logs. Events arrive as
 * "Program data: <base64>" lines whose payload is an 8-byte event
 * discriminator (sha256("event:<Name>")[..8]) followed by borsh fields.
 *
 * Discriminators are public, so any program can emit a byte-identical
 * line. `decodeLogs` therefore tracks the invoke/success framing and
 * attributes each line to the program that was executing, accepting an
 * event only when its rightful program emitted it at the top level.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import type { VersionedTransactionResponse } from "@solana/web3.js";
import bs58 from "bs58";
import { DEPLOYMENT } from "./deployment.js";
import { disc } from "./instructions.js";

export function eventDisc(name: string): Uint8Array {
  return sha256(new TextEncoder().encode(`event:${name}`)).subarray(0, 8);
}

class Reader {
  private off = 0;
  constructor(private readonly buf: Uint8Array) {}

  private take(length: number): Uint8Array {
    if (this.off + length > this.buf.length) throw new Error("truncated event");
    const out = this.buf.subarray(this.off, this.off + length);
    this.off += length;
    return out;
  }

  get done(): boolean { return this.off === this.buf.length; }

  u64(): bigint {
    let v = 0n;
    const bytes = this.take(8);
    for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(bytes[i]!);
    return v;
  }

  i64(): bigint {
    return BigInt.asIntN(64, this.u64());
  }

  bytes32(): Uint8Array {
    return this.take(32);
  }

  pubkey(): string {
    return bs58.encode(this.bytes32());
  }

  bool(): boolean {
    const value = this.take(1)[0];
    if (value !== 0 && value !== 1) throw new Error("invalid event boolean");
    return value === 1;
  }

  tradeMode(): 0 | 1 | 2 {
    const value = this.take(1)[0];
    if (value !== 0 && value !== 1 && value !== 2) throw new Error("invalid event trade mode");
    return value;
  }
}

export interface RegisteredEvent {
  kind: "Registered";
  leafIndex: bigint;
  leaf: Uint8Array;
  root: Uint8Array;
  wallet: string;
  commitment: Uint8Array;
  /** Slot of the append; it places the leaf in a root-history bucket. */
  slot: bigint;
}

export interface SnapshotTakenEvent {
  kind: "SnapshotTaken";
  leafIndex: bigint;
  leaf: Uint8Array;
  root: Uint8Array;
  wallet: string;
  mint: string;
  amount: bigint;
  slot: bigint;
}

export interface SessionOpenedEvent {
  kind: "SessionOpened";
  pocket: string;
  appId: Uint8Array;
  created: boolean;
  sessionExpirySlot: bigint;
}

export interface FilledEvent {
  kind: "Filled";
  pocket: string;
  intentHash: Uint8Array;
  inMint: string;
  inMax: bigint;
  outMint: string;
  outReceived: bigint;
  inValueUsdE6: bigint;
  mode: 0 | 1 | 2;
  releasedCostUsdE6: bigint;
}

export interface ChangeProposedEvent {
  kind: "ChangeProposed";
  pocket: string;
  /** The pending change's id; a pocket never uses one twice. */
  changeId: bigint;
  /** Unix seconds. The change also waits TIMELOCK_MIN_SLOTS slots from the slot of this transaction. */
  executableAt: bigint;
}

export interface SweptHomeEvent {
  kind: "SweptHome";
  pocket: string;
  home: string;
}

export interface SessionRevokedEvent {
  kind: "SessionRevoked";
  pocket: string;
}

export interface ChangeExecutedEvent {
  kind: "ChangeExecuted";
  pocket: string;
}

export interface ChangeCanceledEvent {
  kind: "ChangeCanceled";
  pocket: string;
}

/** An owner sweep cleared a speculative position held in a frozen token account. */
export interface PositionWrittenOffEvent {
  kind: "PositionWrittenOff";
  pocket: string;
  tokenAccount: string;
  mint: string;
  quantity: bigint;
  costUsdE6: bigint;
}

export type GhostLinkEvent =
  | RegisteredEvent
  | SnapshotTakenEvent
  | SessionOpenedEvent
  | FilledEvent
  | ChangeProposedEvent
  | SweptHomeEvent
  | SessionRevokedEvent
  | ChangeExecutedEvent
  | ChangeCanceledEvent
  | PositionWrittenOffEvent;

const DISCS: [string, (r: Reader) => GhostLinkEvent][] = [
  [
    "Registered",
    (r) => ({
      kind: "Registered",
      leafIndex: r.u64(),
      leaf: r.bytes32(),
      root: r.bytes32(),
      wallet: r.pubkey(),
      commitment: r.bytes32(),
      slot: r.u64(),
    }),
  ],
  [
    "SnapshotTaken",
    (r) => ({
      kind: "SnapshotTaken",
      leafIndex: r.u64(),
      leaf: r.bytes32(),
      root: r.bytes32(),
      wallet: r.pubkey(),
      mint: r.pubkey(),
      amount: r.u64(),
      slot: r.u64(),
    }),
  ],
  [
    "SessionOpened",
    (r) => ({
      kind: "SessionOpened",
      pocket: r.pubkey(),
      appId: r.bytes32(),
      created: r.bool(),
      sessionExpirySlot: r.u64(),
    }),
  ],
  [
    "Filled",
    (r) => ({
      kind: "Filled",
      pocket: r.pubkey(),
      intentHash: r.bytes32(),
      inMint: r.pubkey(),
      inMax: r.u64(),
      outMint: r.pubkey(),
      outReceived: r.u64(),
      inValueUsdE6: r.u64(),
      mode: r.tradeMode(),
      releasedCostUsdE6: r.u64(),
    }),
  ],
  [
    "ChangeProposed",
    (r) => ({
      kind: "ChangeProposed",
      pocket: r.pubkey(),
      changeId: r.u64(),
      executableAt: r.i64(),
    }),
  ],
  [
    "SweptHome",
    (r) => ({ kind: "SweptHome", pocket: r.pubkey(), home: r.pubkey() }),
  ],
  ["SessionRevoked", (r) => ({ kind: "SessionRevoked", pocket: r.pubkey() })],
  ["ChangeExecuted", (r) => ({ kind: "ChangeExecuted", pocket: r.pubkey() })],
  ["ChangeCanceled", (r) => ({ kind: "ChangeCanceled", pocket: r.pubkey() })],
  [
    "PositionWrittenOff",
    (r) => ({
      kind: "PositionWrittenOff",
      pocket: r.pubkey(),
      tokenAccount: r.pubkey(),
      mint: r.pubkey(),
      quantity: r.u64(),
      costUsdE6: r.u64(),
    }),
  ],
];

const discTable = DISCS.map(([name, parse]) => ({ disc: eventDisc(name), parse }));

export function decodeEventData(payload: Uint8Array): GhostLinkEvent | null {
  if (payload.length < 8) return null;
  for (const { disc, parse } of discTable) {
    if (disc.every((b, i) => payload[i] === b)) {
      try {
        const reader = new Reader(payload.subarray(8));
        const event = parse(reader);
        return reader.done ? event : null;
      } catch {
        return null;
      }
    }
  }
  return null;
}

/** The only program allowed to emit each event, and only at depth 1. */
export const EVENT_EMITTER: Record<GhostLinkEvent["kind"], string> = {
  Registered: DEPLOYMENT.registryProgram,
  SnapshotTaken: DEPLOYMENT.censusProgram,
  SessionOpened: DEPLOYMENT.pocketProgram,
  Filled: DEPLOYMENT.pocketProgram,
  ChangeProposed: DEPLOYMENT.pocketProgram,
  SweptHome: DEPLOYMENT.pocketProgram,
  SessionRevoked: DEPLOYMENT.pocketProgram,
  ChangeExecuted: DEPLOYMENT.pocketProgram,
  ChangeCanceled: DEPLOYMENT.pocketProgram,
  PositionWrittenOff: DEPLOYMENT.pocketProgram,
};

// Program ids are base58. The runtime prefixes everything a program writes ("Program log: ...",
// "Program data: ..."), so a program that logs "success" or "invoke [2]" never matches these.
const INVOKE = /^Program ([1-9A-HJ-NP-Za-km-z]+) invoke \[(\d+)\]$/;
const FINISH = /^Program ([1-9A-HJ-NP-Za-km-z]+) (success$|failed:.*$)/;
const DATA = /^Program data: (.+)$/;

/**
 * Scans a transaction's log lines for GhostLink events, keeping track of
 * which program is executing. Lines outside any invoke frame, inside a
 * CPI (depth > 1) or emitted by a foreign program are ignored.
 */
export function decodeLogs(logs: string[]): GhostLinkEvent[] {
  const out: GhostLinkEvent[] = [];
  const stack: string[] = [];
  for (const line of logs) {
    if (typeof line !== "string") return [];
    const invoke = INVOKE.exec(line);
    if (invoke) {
      if (Number(invoke[2]) !== stack.length + 1) return [];
      stack.push(invoke[1]!);
      continue;
    }
    const finish = FINISH.exec(line);
    if (finish) {
      if (stack[stack.length - 1] !== finish[1]) return [];
      // Failure of a top-level instruction rolls back the entire transaction,
      // including events emitted by earlier successful instructions.
      if (stack.length === 1 && finish[2] !== "success") return [];
      stack.pop();
      continue;
    }
    const m = DATA.exec(line);
    if (!m) continue;
    if (stack.length !== 1) continue;
    const emitter = stack[0]!;
    try {
      const ev = decodeEventData(Uint8Array.from(Buffer.from(m[1]!, "base64")));
      if (ev && EVENT_EMITTER[ev.kind] === emitter) out.push(ev);
    } catch {
      // malformed payload: not ours
    }
  }
  return stack.length === 0 ? out : [];
}

/** Wraps event lines in the invoke/success frame a real transaction has (tests, simulations). */
export function frameAsProgramLogs(programId: string, lines: string[]): string[] {
  return [`Program ${programId} invoke [1]`, ...lines, `Program ${programId} success`];
}

/**
 * The line the runtime writes when a transaction's log outgrew its buffer.
 * Text a program logs is always prefixed, so only the runtime can write
 * exactly this. Lines before it are whole; lines after it can have gaps.
 */
export const LOG_TRUNCATED = "Log truncated";
const MAX_LOG_LINES = 2048, MAX_LOG_BYTES = 64 * 1024;
const PROGRAMS: ReadonlySet<string> = new Set([DEPLOYMENT.registryProgram, DEPLOYMENT.censusProgram, DEPLOYMENT.pocketProgram]);

/** A transaction a service must read but cannot. The message holds the signature and a fixed reason, never provider text. */
export class UnreadableTransactionError extends Error {
  constructor(readonly signature: string, readonly reason: string) {
    super(`transaction ${signature} cannot be read: ${reason}`); this.name = "UnreadableTransactionError";
  }
}

/**
 * Checks that a `getTransaction` reply is the successful transaction the
 * history listed, then reads it. Every refusal names the transaction.
 */
export function readListedTransaction(signature: string, slot: number, tx: VersionedTransactionResponse | null): InstructionRecord[] {
  const refuse = (reason: string) => new UnreadableTransactionError(signature, reason);
  if (!tx?.meta) throw refuse("the RPC did not return its metadata");
  if (tx.slot !== slot || tx.transaction?.signatures?.[0] !== signature) throw refuse("the RPC returned another identity or slot");
  if (tx.meta.err !== null) throw refuse("its status contradicts the signature list");
  try { return readTransaction(tx); } catch (error) { throw refuse((error as Error).message); }
}

/** The RPC's own refusal for a transaction version newer than the one requested. */
export function isUnsupportedVersion(error: unknown): boolean { return (error as { code?: unknown } | null)?.code === -32015; }

/** One top-level instruction to a GhostLink program, with its accounts resolved. */
export interface GhostLinkInstruction { program: string; accounts: string[]; data: Uint8Array }
/** `events` is null when the transaction's log ended before this instruction's lines were complete. */
export interface InstructionRecord { instruction: GhostLinkInstruction; events: GhostLinkEvent[] | null }

/**
 * The top-level instructions that call a GhostLink program. Every GhostLink
 * instruction refuses to run through another program, so a transaction with
 * none of these did nothing to GhostLink, whatever its log says.
 */
export function ghostLinkInstructions(tx: Pick<VersionedTransactionResponse, "transaction" | "meta">): GhostLinkInstruction[] {
  const message = tx.transaction?.message;
  if (!message || !Array.isArray(message.staticAccountKeys) || !Array.isArray(message.compiledInstructions)) throw new Error("transaction message unavailable");
  const keys = message.staticAccountKeys, loaded = tx.meta?.loadedAddresses, out: GhostLinkInstruction[] = [];
  for (const instruction of message.compiledInstructions) {
    // The runtime only accepts program ids among the static keys, never from a lookup table.
    const program = keys[instruction.programIdIndex]?.toBase58();
    if (!program) throw new Error("transaction instruction names an unknown program");
    if (!PROGRAMS.has(program)) continue;
    const all = [...keys, ...(loaded?.writable ?? []), ...(loaded?.readonly ?? [])];
    out.push({ program, data: instruction.data, accounts: instruction.accountKeyIndexes.map(index => {
      const key = all[index]; if (!key) throw new Error("transaction instruction names an unknown account");
      return key.toBase58();
    }) });
  }
  return out;
}

/**
 * Pairs each GhostLink instruction with the events it logged. A log the
 * runtime cut short, or one too large to read, yields null for the
 * instructions it no longer covers; any other gap or contradiction throws.
 */
export function readTransaction(tx: Pick<VersionedTransactionResponse, "transaction" | "meta">): InstructionRecord[] {
  const instructions = ghostLinkInstructions(tx);
  if (!instructions.length) return [];
  const { frames, complete } = readFrames(tx.meta?.logMessages);
  if (frames.length > instructions.length || (complete && frames.length !== instructions.length) ||
    frames.some((frame, i) => frame.program !== instructions[i]!.program)) throw new Error("transaction logs do not match its instructions");
  return instructions.map((instruction, i) => ({ instruction, events: frames[i]?.events ?? null }));
}

/** The complete top-level GhostLink frames of a log, in order. */
export function readFrames(logs: unknown): { frames: { program: string; events: GhostLinkEvent[] }[]; complete: boolean } {
  if (!Array.isArray(logs) || logs.some(line => typeof line !== "string")) throw new Error("transaction logs unavailable");
  const frames: { program: string; events: GhostLinkEvent[] }[] = [], stack: string[] = [];
  let events: GhostLinkEvent[] = [], bytes = 0;
  for (const [index, line] of (logs as string[]).entries()) {
    if (line === LOG_TRUNCATED || index >= MAX_LOG_LINES || (bytes += Buffer.byteLength(line)) > MAX_LOG_BYTES) return { frames, complete: false };
    const invoke = INVOKE.exec(line);
    if (invoke) {
      if (Number(invoke[2]) !== stack.length + 1) throw new Error("transaction logs have inconsistent invocation depth");
      if (!stack.length) events = [];
      stack.push(invoke[1]!); continue;
    }
    const finish = FINISH.exec(line);
    if (finish) {
      if (stack.pop() !== finish[1] || (!stack.length && finish[2] !== "success")) throw new Error("transaction logs have inconsistent invocation boundaries");
      if (!stack.length && PROGRAMS.has(finish[1]!)) frames.push({ program: finish[1]!, events });
      continue;
    }
    if (stack.length !== 1 || !PROGRAMS.has(stack[0]!) || !line.startsWith("Program data: ")) continue;
    const encoded = line.slice("Program data: ".length), payload = Buffer.from(encoded, "base64");
    const event = payload.toString("base64") === encoded ? decodeEventData(payload) : null;
    if (!event || EVENT_EMITTER[event.kind] !== stack[0]) throw new Error("transaction logs contain an unknown or malformed protocol event");
    events.push(event);
  }
  if (stack.length) throw new Error("transaction logs end before invocation completion");
  return { frames, complete: true };
}

/**
 * What a successful GhostLink instruction did, read from the instruction
 * alone. It stands in for an event whose log line is missing; values only
 * the program knew (amounts, prices, slots) are absent.
 */
export type InstructionFacts =
  | { kind: "Registered"; wallet: string; commitment: Uint8Array; binding: string }
  | { kind: "SnapshotTaken"; payer: string; wallet: string; holding: string; feeVault: string }
  | { kind: "SessionOpened"; pocket: string; appId: Uint8Array; sessionExpirySlot: bigint }
  | { kind: "Filled"; pocket: string; inMint: string; inMax: bigint; outMint: string }
  /** `args`: the instruction's arguments, the change first (`proposedChange` looks up its id and time). */
  | { kind: "ChangeProposed"; pocket: string; args: Uint8Array }
  | { kind: "SessionRevoked" | "ChangeExecuted" | "ChangeCanceled"; pocket: string }
  /** `sources`: every token account the sweep named. The program skips some without an error. */
  | { kind: "SweptHome"; pocket: string; home: string; sources: string[]; byOwner: boolean };

type FactReader = (accounts: string[], body: Buffer) => InstructionFacts | null;
const pocketFact = (kind: "SessionRevoked" | "ChangeExecuted" | "ChangeCanceled", accounts: number, bytes: number): [number, number, FactReader] =>
  [accounts, bytes, a => ({ kind, pocket: a[1]! })];
/** Proof 256, registry root 32, valid until 8. */
const OWNER_PROOF = 296;
/** `SessionOrOwner`: 0 and an optional passkey assertion, or 1 and an owner proof. */
const SESSION_AUTH = 2;
const silent: [number, number, FactReader] = [0, 0, () => null];
/** Instruction name -> fewest accounts, fewest argument bytes, reader. Orders and offsets as in instructions.ts. */
const FACTS: Record<string, Record<string, [number, number, FactReader]>> = {
  [DEPLOYMENT.registryProgram]: {
    initialize: silent,
    register: [3, 32, (a, body) => ({ kind: "Registered", wallet: a[1]!, commitment: Uint8Array.from(body.subarray(0, 32)), binding: a[2]! })],
  },
  [DEPLOYMENT.censusProgram]: {
    initialize: silent, set_fee: silent, withdraw_fees: silent,
    snapshot: [6, 8, a => ({ kind: "SnapshotTaken", payer: a[0]!, wallet: a[1]!, holding: a[2]!, feeVault: a[5]! })],
  },
  [DEPLOYMENT.pocketProgram]: {
    fill_begin: silent,
    // Proof 256, registry and census roots 64, domain hash 32, app id 32, mint 32, threshold and min slot 16, claim, kind, key 33, expiry.
    open_session_v2: [2, 475, (a, body) => ({ kind: "SessionOpened", pocket: a[1]!, appId: Uint8Array.from(body.subarray(352, 384)), sessionExpirySlot: body.readBigUInt64LE(467) })],
    fill_end: [2, 88, (a, body) => ({ kind: "Filled", pocket: a[1]!, inMint: bs58.encode(body.subarray(8, 40)), inMax: body.readBigUInt64LE(40), outMint: bs58.encode(body.subarray(48, 80)) })],
    // Payer, pocket, home, registry tree, token program, instructions; then pairs of source and destination.
    sweep_home: [6, SESSION_AUTH, (a, body) => ({ kind: "SweptHome", pocket: a[1]!, home: a[2]!, sources: a.slice(6).filter((_, i) => i % 2 === 0), byOwner: body[0] === 1 })],
    // The shortest change is a new home: 1 and 32.
    propose_change: [3, 33 + OWNER_PROOF, (a, body) => ({ kind: "ChangeProposed", pocket: a[1]!, args: Uint8Array.from(body) })],
    execute_change: pocketFact("ChangeExecuted", 2, 0), cancel_change: pocketFact("ChangeCanceled", 3, OWNER_PROOF),
    revoke_session: pocketFact("SessionRevoked", 4, SESSION_AUTH),
  },
};
/**
 * Anchor adds this instruction to every program that is not built with `no-idl`, to publish its interface
 * description on chain. The program looks for it after its own instructions, and it logs no event.
 */
const ANCHOR_IDL = Buffer.from("40f4bc78a7e9690a", "hex");
const facts = Object.entries(FACTS).flatMap(([program, table]) => Object.entries(table).map(([name, entry]) => ({ program, disc: Buffer.from(disc(name)), entry })));

/** Null for an instruction that logs no event. Throws for one this version does not know. */
export function instructionFacts(instruction: GhostLinkInstruction): InstructionFacts | null {
  const data = Buffer.from(instruction.data), known = facts.find(f => f.program === instruction.program && f.disc.equals(data.subarray(0, 8)));
  if (!known && ANCHOR_IDL.equals(data.subarray(0, 8))) return null;
  if (!known) throw new Error("transaction calls an unknown GhostLink instruction");
  const [accounts, bytes, read] = known.entry;
  if (instruction.accounts.length < accounts || data.length - 8 < bytes) throw new Error("GhostLink instruction is shorter than its layout");
  return read(instruction.accounts, data.subarray(8));
}

/**
 * Operator-supplied logs for transactions a provider cannot return whole:
 * a JSON object of signature -> every log line. An empty list means the
 * operator checked the transaction and it holds nothing to record.
 */
export function parseLogOverrides(text: string): Map<string, GhostLinkEvent[]> {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error("log overrides must be a JSON object"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("log overrides must be a JSON object");
  return new Map(Object.entries(value).map(([signature, logs]) => {
    let bytes = 0; try { bytes = bs58.decode(signature).length; } catch { /* Refused below. */ }
    if (bytes !== 64) throw new Error("log overrides must be keyed by transaction signature");
    const { frames, complete } = readFrames(logs);
    if (!complete || (Array.isArray(logs) && logs.length && !frames.length)) throw new Error("log overrides must hold a transaction's complete log");
    return [signature, frames.flatMap(frame => frame.events)];
  }));
}
