import type { CircuitInput } from "../src/index.js";

const SIGNALS = ["registry_root", "census_root", "domain_hash", "app_id", "mint_hi", "mint_lo", "threshold", "min_slot",
  "session_commitment", "home_hash", "claim_holdings", "authorization_context"];

/** The public half of a login input: what an honest prover returns `publicSignals` for. */
export const loginInputOf = (publicSignals: readonly string[]): CircuitInput =>
  Object.fromEntries(SIGNALS.map((name, i) => [name, publicSignals[i]!]));

/** The public signals an honest prover returns for `input`. */
export const loginSignalsOf = (input: CircuitInput): string[] => SIGNALS.map((name) => String(input[name]));
