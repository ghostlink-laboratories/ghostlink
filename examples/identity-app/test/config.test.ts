import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LOCALNET_DEPLOYMENT, toBase58 } from "@ghostlink/common";
import { connectOrigins, loadConfig } from "../lib/config";
import { proxy } from "../proxy";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "identity-app-"));
  // No circuits here, whatever this checkout has built.
  vi.stubEnv("GHOSTLINK_CIRCUITS_DIR", dir);
  for (const name of ["GHOSTLINK_DEPLOYMENT", "GHOSTLINK_INDEXER_URL", "GHOSTLINK_RELAYER_URL", "GHOSTLINK_RPC_URL", "IDENTITY_DOMAIN", "IDENTITY_DEV_WALLET",
    "HANDOFF_MAX_SESSION_SLOTS", ...["LOGIN", "OWNER"].flatMap((c) => ["WASM_URL", "ZKEY_URL", "WASM_SHA256", "ZKEY_SHA256"].map((v) => `${c}_${v}`))]) vi.stubEnv(name, "");
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

const pin = "ab".repeat(32);
const artifacts = { LOGIN_WASM_URL: "https://files.example/login.wasm", LOGIN_ZKEY_URL: "https://files.example/login.zkey", LOGIN_WASM_SHA256: pin, LOGIN_ZKEY_SHA256: pin };
const set = (values: Record<string, string>) => { for (const [name, value] of Object.entries(values)) vi.stubEnv(name, value); };
/** A devnet deployment with its own programs. */
function devnet() {
  const program = (n: number) => toBase58(new Uint8Array(32).fill(n));
  const path = join(dir, "devnet.json");
  writeFileSync(path, JSON.stringify({ ...LOCALNET_DEPLOYMENT, cluster: "devnet", genesisHash: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
    registryProgram: program(1), censusProgram: program(2), pocketProgram: program(3) }));
  set({ GHOSTLINK_DEPLOYMENT: path });
}

describe("configuration problems", () => {
  it("has none on a local validator with artifacts, and says how to get those", () => {
    expect(loadConfig().problems).toEqual([expect.stringMatching(/^No login circuit artifacts/)]);
    set(artifacts);
    expect(loadConfig()).toMatchObject({ problems: [], indexer: "http://127.0.0.1:8787", identityDomain: null, maxSessionSlots: "9000", devWallet: false });
  });

  it("names everything a public deployment is missing, the fixed identity host too", () => {
    devnet();
    set({ ...artifacts, LOGIN_ZKEY_SHA256: "", IDENTITY_DEV_WALLET: "1" });
    const { problems, devWallet, deployment } = loadConfig();
    expect(deployment.cluster).toBe("devnet");
    expect(devWallet).toBe(false);
    for (const name of ["LOGIN_ZKEY_SHA256", "IDENTITY_DEV_WALLET", "IDENTITY_DOMAIN is required", "GHOSTLINK_INDEXER_URL is required", "GHOSTLINK_RELAYER_URL is required", "GHOSTLINK_RPC_URL is required"]) {
      expect(problems.filter((p) => p.includes(name)), name).toHaveLength(1);
    }
    set({ ...artifacts, IDENTITY_DEV_WALLET: "", IDENTITY_DOMAIN: "id.example.com", GHOSTLINK_INDEXER_URL: "https://i.example", GHOSTLINK_RELAYER_URL: "https://r.example", GHOSTLINK_RPC_URL: "https://c.example" });
    expect(loadConfig().problems).toEqual([]);
  });

  it("refuses services and files over plain http off this machine, and does not pass such an address on", () => {
    set({ ...artifacts, LOGIN_WASM_URL: "http://files.example/login.wasm", GHOSTLINK_INDEXER_URL: "http://indexer.example?key=abc", GHOSTLINK_RPC_URL: "http://localhost:8899" });
    const { problems, indexer, rpc } = loadConfig();
    expect(problems).toEqual([expect.stringMatching(/^LOGIN_WASM_URL must use https/), expect.stringMatching(/^GHOSTLINK_INDEXER_URL must use https/)]);
    expect(problems.join()).not.toContain("abc");
    expect({ indexer, rpc }).toEqual({ indexer: "", rpc: "http://localhost:8899" });
  });

  it("refuses an identity host that no wallet would show, a bad session length and a broken manifest", () => {
    set(artifacts);
    for (const host of ["https://id.example.com", "id.example.com/", "ID.example.com", "id..example"]) {
      set({ IDENTITY_DOMAIN: host });
      expect(loadConfig().problems, host).toEqual([expect.stringContaining("IDENTITY_DOMAIN must be a host")]);
    }
    for (const host of ["id.example.com", "localhost:3001"]) {
      set({ IDENTITY_DOMAIN: host });
      expect(loadConfig()).toMatchObject({ problems: [], identityDomain: host });
    }
    set({ HANDOFF_MAX_SESSION_SLOTS: "216001", GHOSTLINK_DEPLOYMENT: join(dir, "missing.json") });
    const { problems, maxSessionSlots } = loadConfig();
    expect(problems).toEqual([expect.stringContaining("GHOSTLINK_DEPLOYMENT"), expect.stringContaining("HANDOFF_MAX_SESSION_SLOTS")]);
    expect(maxSessionSlots).toBe("9000");
  });
});

describe("pockets", () => {
  it("limits an approval to half a day unless the operator says otherwise, and to a week in any case", () => {
    set({ ...artifacts, HANDOFF_MAX_POCKET_SESSION_SLOTS: "" });
    expect(loadConfig().maxPocketSessionSlots).toBe("216000");
    set({ HANDOFF_MAX_POCKET_SESSION_SLOTS: "3024000" });
    expect(loadConfig()).toMatchObject({ problems: [], maxPocketSessionSlots: "3024000" });
    for (const value of ["3024001", "0", "-1", "all"]) {
      set({ HANDOFF_MAX_POCKET_SESSION_SLOTS: value });
      expect(loadConfig(), value).toMatchObject({ problems: [expect.stringContaining("HANDOFF_MAX_POCKET_SESSION_SLOTS")], maxPocketSessionSlots: "216000" });
    }
  });

  it("reads the operator's tokens from a file, and says what is wrong with a bad one", () => {
    const path = join(dir, "tokens.json"), token = { symbol: "BONK", mint: toBase58(new Uint8Array(32).fill(4)), feedIdHex: "ab".repeat(32), decimals: 5 };
    set({ ...artifacts, HANDOFF_MAX_POCKET_SESSION_SLOTS: "", IDENTITY_TOKENS: path });
    writeFileSync(path, JSON.stringify([token]));
    expect(loadConfig()).toMatchObject({ problems: [], tokens: [{ symbol: "SOL" }, token] });
    writeFileSync(path, JSON.stringify([{ ...token, decimals: "5" }]));
    expect(loadConfig()).toMatchObject({ problems: [expect.stringMatching(/IDENTITY_TOKENS .* entry 1 needs decimals/)], tokens: [{ symbol: "SOL" }] });
  });
});

describe("content security policy", () => {
  const policy = (path = "/") => proxy(new NextRequest(`https://id.example.com${path}`)).headers.get("content-security-policy")!;
  const directive = (text: string, name: string) => text.split("; ").find((d) => d.startsWith(`${name} `))?.split(" ").slice(1);

  it("lets only this app's scripts run, and lets them reach only the configured services", () => {
    set({ ...artifacts, GHOSTLINK_INDEXER_URL: "https://indexer.example/v1", GHOSTLINK_RPC_URL: "https://rpc.example/key-123" });
    const p = policy();
    expect(directive(p, "default-src")).toEqual(["'none'"]);
    expect(directive(p, "connect-src")).toEqual(["'self'", "https://indexer.example", "http://127.0.0.1:8788", "https://rpc.example", "https://files.example"]);
    expect(p).not.toContain("key-123");
    expect(directive(p, "script-src")).toEqual(["'self'", "'wasm-unsafe-eval'", expect.stringMatching(/^'nonce-[A-Za-z0-9+/]{22}=='$/), "'strict-dynamic'"]);
    expect(directive(p, "style-src")).toEqual(["'self'"]);
    for (const name of ["base-uri", "form-action", "frame-ancestors"]) expect(directive(p, name)).toEqual(["'none'"]);
  });

  it("uses a new nonce each time, tells Next.js about it, and gives files a policy without one", () => {
    const nonce = (p: string) => directive(p, "script-src")!.find((s) => s.startsWith("'nonce-"));
    expect(nonce(policy())).not.toBe(nonce(policy()));
    const response = proxy(new NextRequest("https://id.example.com/handoff"));
    expect(response.headers.get("x-middleware-request-content-security-policy")).toBe(response.headers.get("content-security-policy"));
    // The prover's worker follows the policy of its file.
    expect(directive(policy("/_next/static/chunks/worker.js"), "script-src")).toEqual(["'self'", "'wasm-unsafe-eval'"]);
  });

  it("connects to nothing it was not told about on a public network", () => {
    devnet();
    expect(connectOrigins()).toEqual([]);
    set({ GHOSTLINK_INDEXER_URL: "http://indexer.example", GHOSTLINK_RPC_URL: "https://rpc.example", LOGIN_WASM_URL: "/files/login.wasm" });
    expect(connectOrigins()).toEqual(["https://rpc.example"]);
  });
});
