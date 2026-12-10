/**
 * FULL mainnet sweep following the three Radius ML-DSA-87 docs
 * (precompile guide, testing overview, conversion guide).
 *
 * The conversion doc (Dec 9) says mainnet precompile is "Not live (returns
 * empty 0x)". This re-runs every documented pattern on MAINNET to confirm
 * current state and surface anything we missed:
 *
 *   A. Full 6-case precompile battery (valid + 5 bad) — ML-DSA-87
 *   B. ML-DSA-44 / ML-DSA-65 discovery (docs: "live, addresses unknown")
 *   C. EntryPoint v0.7 + v0.8 code
 *   D. eth_supportedEntryPoints
 *   E. rad_getBalanceRaw custom method
 *   F. Radius quirks: eth_blockNumber (ms?), Cloudflare UA/403
 *   G. Testnet test contracts should NOT exist on mainnet
 *
 * Usage: npx tsx scripts/probe-pq-mainnet-full.mjs
 */
// Resolve @noble from packages/core (pnpm hoists it there, not at repo root).
import { ml_dsa44, ml_dsa65, ml_dsa87 } from "../packages/core/node_modules/@noble/post-quantum/ml-dsa.js";

const MAIN = process.env.RADIUS_RPC ?? "https://rpc.radiustech.xyz";
const TEST = process.env.RADIUS_TESTNET_RPC ?? "https://rpc.testnet.radiustech.xyz";

function hex(bytes) {
  let s = "0x";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s;
}
function concat(...arrs) {
  const total = arrs.reduce((n, a) => n + a.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const a of arrs) { out.set(a, o); o += a.length; }
  return out;
}

async function rpc(url, method, params, { ua = "simple-pq-probe/0.9.15" } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (ua) headers["User-Agent"] = ua;
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await res.text();
  let j;
  try { j = JSON.parse(text); } catch { return { httpStatus: res.status, raw: text.slice(0, 160) }; }
  if (j.error) return { error: j.error };
  return { result: j.result };
}

function m(ok, msg) { console.log(`  ${ok ? "✓" : "✗"} ${msg}`); return ok; }

// ── variant specs ──
const VARIANTS = {
  "ML-DSA-44": { lib: ml_dsa44, pk: 1312, sig: 2420 },
  "ML-DSA-65": { lib: ml_dsa65, pk: 1952, sig: 3309 },
  "ML-DSA-87": { lib: ml_dsa87, pk: 2592, sig: 4627 },
};

function makeCases(variant) {
  const { lib, pk: PK, sig: SIG } = VARIANTS[variant];
  const kp = lib.keygen();
  const msg = new TextEncoder().encode("Brale x Radius " + variant + " mainnet check");
  const sig = lib.sign(kp.secretKey, msg);
  if (kp.publicKey.length !== PK || sig.length !== SIG) {
    throw new Error(`${variant} size mismatch pk=${kp.publicKey.length} sig=${sig.length}`);
  }
  const valid = concat(kp.publicKey, sig, msg);
  const badSig = Uint8Array.from(valid); badSig[PK + 10] ^= 1;
  const badMsg = Uint8Array.from(valid); badMsg[badMsg.length - 1] ^= 0x20;
  return {
    publicKey: kp.publicKey,
    sig,
    msg,
    cases: [
      ["valid signature", valid, 1],
      ["sig bit flipped", badSig, 0],
      ["message changed", badMsg, 0],
      ["message missing", concat(kp.publicKey, sig), 0],
      ["21-byte input", new Uint8Array(21).fill(0xab), 0],
      ["empty input", new Uint8Array(0), 0],
    ],
  };
}

async function callPrecompile(url, addr, data) {
  const r = await rpc(url, "eth_call", [{ to: addr, data: hex(data) }, "latest"]);
  if (r.error) return { err: r.error.message };
  const out = r.result;
  if (typeof out !== "string" || out === "0x") return { empty: true, out };
  return { out, val: out.endsWith("01") ? 1 : 0 };
}

async function fullBattery(url, netLabel, addr, variant) {
  console.log(`\n── ${netLabel} · ${variant} @ ${addr} ──`);
  const { cases } = makeCases(variant);
  let allPass = true;
  let anyNonEmpty = false;
  for (const [name, data, want] of cases) {
    const r = await callPrecompile(url, addr, data);
    if (r.err) { m(false, `${name.padEnd(18)} ERROR ${r.err}`); allPass = false; continue; }
    if (r.empty) { m(want === 0 ? false : false, `${name.padEnd(18)} empty 0x (address not a verifier)`); allPass = false; continue; }
    anyNonEmpty = true;
    const ok = r.val === want;
    allPass = allPass && ok;
    m(ok, `${name.padEnd(18)} → ${r.val} (want ${want})`);
  }
  const verdict = anyNonEmpty && allPass;
  m(verdict, verdict ? `${variant} VERIFIER LIVE here` : `${variant} not a live verifier here`);
  return verdict;
}

async function main() {
  console.log("🔬 Radius mainnet PQ full sweep (per the 3 docs)\n");
  const mc = await rpc(MAIN, "eth_chainId", []);
  const tc = await rpc(TEST, "eth_chainId", []);
  m(parseInt(mc.result, 16) === 723487, `mainnet chainId ${mc.result}`);
  m(parseInt(tc.result, 16) === 72344, `testnet chainId ${tc.result}`);

  // ── A. ML-DSA-87 full 6-case battery on mainnet (control: testnet) ──
  console.log("\n═══ A. ML-DSA-87 precompile battery ═══");
  const addr87 = "0xeC97cF6eE789a751B948eB92758a7cbA929E8F22";
  await fullBattery(TEST, "testnet", addr87, "ML-DSA-87");
  const live87Main = await fullBattery(MAIN, "mainnet", addr87, "ML-DSA-87");

  // ── B. ML-DSA-44 / 65 discovery ──
  console.log("\n═══ B. ML-DSA-44 / ML-DSA-65 discovery ═══");
  // Candidates: EIP-8355 canonical 0x11..0x14, plus addresses adjacent to the
  // 87 custom address (±1, ±2), plus the 87 address itself (shared dispatcher?).
  const base = BigInt(addr87);
  const adj = (d) => "0x" + (base + BigInt(d)).toString(16).padStart(40, "0");
  const candidates = [
    "0x0000000000000000000000000000000000000011",
    "0x0000000000000000000000000000000000000012",
    "0x0000000000000000000000000000000000000013",
    "0x0000000000000000000000000000000000000014",
    adj(-2), adj(-1), addr87, adj(1), adj(2),
  ];
  for (const variant of ["ML-DSA-44", "ML-DSA-65"]) {
    let found = [];
    for (const addr of candidates) {
      const { cases } = makeCases(variant);
      const [, , ] = cases[0];
      const rValid = await callPrecompile(MAIN, addr, cases[0][1]);
      const rBad = await callPrecompile(MAIN, addr, cases[1][1]);
      if (!rValid.empty && !rValid.err && rValid.val === 1 && rBad.val === 0) {
        found.push(addr);
        m(true, `${variant} LIVE at ${addr} (valid→1 bad→0)`);
      }
    }
    if (!found.length) m(false, `${variant} not found at ${candidates.length} candidate addresses on mainnet`);
  }

  // ── C. EntryPoint v0.7 + v0.8 code ──
  console.log("\n═══ C. EntryPoint code (mainnet) ═══");
  const eps = {
    "v0.7": "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
    "v0.8": "0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108",
  };
  for (const [v, addr] of Object.entries(eps)) {
    const r = await rpc(MAIN, "eth_getCode", [addr, "latest"]);
    const n = r.result && r.result !== "0x" ? (r.result.length - 2) / 2 : 0;
    m(n > 0, `EntryPoint ${v} ${addr} → ${n > 0 ? `${n} B code` : "NO CODE"}`);
  }

  // ── D. eth_supportedEntryPoints ──
  console.log("\n═══ D. eth_supportedEntryPoints (mainnet) ═══");
  const sep = await rpc(MAIN, "eth_supportedEntryPoints", []);
  if (sep.error) m(false, `errors: ${sep.error.message}`);
  else m(Array.isArray(sep.result) && sep.result.length > 0, `→ ${JSON.stringify(sep.result)}`);

  // ── E. rad_getBalanceRaw ──
  console.log("\n═══ E. rad_getBalanceRaw (mainnet) ═══");
  const funder = "0x63f7A6D3Ae4f9Fe7769e8b306EE7b795A815D3C1";
  const rr = await rpc(MAIN, "rad_getBalanceRaw", [funder, "latest"]);
  if (rr.error) m(false, `errors: ${rr.error.message}`);
  else m(true, `rad_getBalanceRaw → ${rr.result}`);
  const nb = await rpc(MAIN, "eth_getBalance", [funder, "latest"]);
  console.log(`    eth_getBalance (folds SBC+native) → ${nb.result}`);

  // ── F. Radius quirks ──
  console.log("\n═══ F. RPC quirks (mainnet) ═══");
  const bn = await rpc(MAIN, "eth_blockNumber", []);
  const bnNum = bn.result ? Number(BigInt(bn.result)) : 0;
  const looksMs = bnNum > 1e12; // ms timestamp ~1.7e12
  m(true, `eth_blockNumber → ${bn.result} (${bnNum})${looksMs ? " — looks like ms timestamp" : ""}`);
  // Cloudflare UA gating: default python-urllib UA
  const uaBlocked = await rpc(MAIN, "eth_chainId", [], { ua: "Python-urllib/3.9" });
  if (uaBlocked.httpStatus === 403 || uaBlocked.raw) m(false, `default python UA → HTTP ${uaBlocked.httpStatus} (Cloudflare 403 gate present)`);
  else m(true, `default python UA → chainId ${uaBlocked.result ?? JSON.stringify(uaBlocked)} (no UA gate)`);

  // ── G. testnet test contracts should NOT be on mainnet ──
  console.log("\n═══ G. testnet test contracts on mainnet? ═══");
  const testContracts = {
    "vault": "0x9a60b2F1ad1D8e27067E16F97d0a6d7dEEEEc9ee",
    "4337 account": "0xf6d7b7CbaE4E49A28F4ad07BdC477B0a162Bb09A",
    "Path B account": "0x06bb75dCB906eE96DE594d9DA284A45565a76eF4",
    "testnet MLDSA factory": "0xd2f3f79699d0bbb5c3ce24328cfacb87b08e6dc5",
  };
  for (const [label, addr] of Object.entries(testContracts)) {
    const r = await rpc(MAIN, "eth_getCode", [addr, "latest"]);
    const n = r.result && r.result !== "0x" ? (r.result.length - 2) / 2 : 0;
    m(n === 0, `${label.padEnd(22)} ${n === 0 ? "absent (expected)" : `HAS ${n} B code (!)`}`);
  }

  // ── Headline ──
  console.log("\n════ HEADLINE ════");
  console.log(`  ML-DSA-87 precompile on MAINNET: ${live87Main ? "LIVE ✅ (docs said Not live as of Dec 9)" : "NOT live"}`);
}

main().catch((e) => { console.error("FATAL", e); process.exit(1); });
