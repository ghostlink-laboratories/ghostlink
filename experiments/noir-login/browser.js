// Times one GhostLink login proof in this browser, twice over: the hash-based WHIR proof we are testing (ProveKit),
// then today's Groth16 proof (snarkjs). Inputs are made up, and nothing measured here leaves the browser.
import initAcvm, { executeProgram } from "@noir-lang/acvm_js";
import initAbi, { abiEncode } from "@noir-lang/noirc_abi";

const BASE = "/speed";
const MEMORY_PAGES = 8192; // 512 MB. Phones may refuse ProveKit's default of 4 GB; a run needs about 80 MB.
const get = async (path) => {
  const r = await fetch(BASE + path);
  if (!r.ok) throw new Error(`Could not download ${path} (${r.status})`);
  return r;
};
const bytes = async (path) => new Uint8Array(await (await get(path)).arrayBuffer());
const median = (a) => [...a].sort((x, y) => x - y)[Math.floor((a.length - 1) / 2)];
const breathe = () => new Promise((r) => setTimeout(r, 30)); // lets the page redraw between runs
const noForeignCalls = async () => { throw new Error("This circuit makes no foreign calls"); };
const refuses = async (f) => { try { await f(); return false; } catch { return true; } };

/** The new proof. Checks that it verifies, and that a changed proof and a false statement are refused. */
export async function runWhir({ threads, runs = 5, step }) {
  step("Downloading the new proof");
  const pk = await import(/* @vite-ignore */ `${BASE}/pkg/provekit_wasm.js`);
  const memory = new WebAssembly.Memory({ initial: 22, maximum: MEMORY_PAGES, shared: true });
  await pk.default({ module_or_path: `${BASE}/pkg/provekit_wasm_bg.wasm`, memory });
  await pk.initThreadPool(threads);
  await Promise.all([initAcvm(`${BASE}/files/acvm_js_bg.wasm`), initAbi(`${BASE}/files/noirc_abi_wasm_bg.wasm`)]);
  const [key, vk, input] = await Promise.all([bytes("/files/sha256-zstd.pkp"), bytes("/files/sha256.pkv"), get("/files/input.json").then((r) => r.json())]);
  const times = { load: [], solve: [], prove: [], total: [], verify: [] };
  let proof, circuit;
  // Same witness as noir_js's execute(), without compressing it and unpacking it again. Throws if the statement is false.
  const solve = async (values) => (await executeProgram(circuit.code, abiEncode(circuit.abi, values), noForeignCalls))[0].witness;
  for (let i = 0; i < runs; i++) {
    step(`New proof, run ${i + 1} of ${runs}`);
    await breathe();
    const a = performance.now();
    const prover = new pk.Prover(key);
    if (!circuit) { // the same for every login, so only the first run pays for reading it out of the key
      const { abi, bytecode } = JSON.parse(new TextDecoder().decode(prover.getCircuit()));
      circuit = { abi, code: Uint8Array.from(atob(bytecode), (c) => c.charCodeAt(0)) };
    }
    const b = performance.now();
    const map = await solve(input);
    const c = performance.now();
    proof = prover.proveBytes(map);
    const d = performance.now();
    new pk.Verifier(vk).verifyBytes(proof); // throws if the proof is not valid
    const e = performance.now();
    times.load.push(b - a); times.solve.push(c - b); times.prove.push(d - c); times.total.push(d - a); times.verify.push(e - d);
  }
  step("Checking that bad proofs are refused");
  await breathe();
  const changed = proof.slice(), at = changed.length >> 1;
  changed[at] = changed[at] === 49 ? 50 : 49;
  const changedRefused = await refuses(() => new pk.Verifier(vk).verifyBytes(changed));
  const falseRefused = await refuses(() => solve({ ...input, app_id: "1" }));
  const out = Object.fromEntries(Object.entries(times).map(([k, v]) => [k, median(v)]));
  return { ...out, first: times.total[0], changedRefused, falseRefused };
}

/** Today's proof, the way the SDK makes it. */
export async function runGroth16({ runs = 5, step }) {
  step("Downloading today's proof");
  if (!globalThis.snarkjs) await new Promise((ok, no) => {
    const s = Object.assign(document.createElement("script"), { src: `${BASE}/snarkjs.min.js`, onload: ok, onerror: () => no(new Error("Could not download snarkjs")) });
    document.head.append(s);
  });
  const [wasm, zkey, input] = await Promise.all([bytes("/files/login.wasm"), bytes("/files/login.zkey"), get("/files/groth.json").then((r) => r.json())]);
  const total = [];
  for (let i = 0; i < runs; i++) {
    step(`Today's proof, run ${i + 1} of ${runs}`);
    await breathe();
    const a = performance.now();
    await globalThis.snarkjs.groth16.fullProve(input, wasm, zkey);
    total.push(performance.now() - a);
  }
  return { total: median(total), first: total[0] };
}
