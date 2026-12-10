/**
 * Probe Radius MAINNET for the ML-DSA-87 precompile — same patterns as
 * testnet F1 (docs/radius-mldsa87-findings.md + LIVE_PRECOMPILE in e2e-testnet.mjs).
 *
 * Checks:
 *   1. chain id is 723487
 *   2. eth_getCode at the known testnet precompile address
 *   3. eth_getCode at EIP-8355-style 0x14
 *   4. eth_call valid @noble ML-DSA-87 sig → expect …01
 *   5. eth_call tampered message → expect …00 (and no revert)
 *   6. eth_estimateGas on the valid call (capture the "21k lie" if present)
 *
 * Usage: node --import tsx scripts/probe-pq-mainnet.mjs
 */
import {
  generateMlDsa87Keypair,
  mlDsa87Sign,
  encodeMlDsaPrecompileInput,
} from "../packages/core/src/mldsa.ts";
import { RADIUS_MAINNET, RADIUS_TESTNET } from "../packages/core/src/networks.ts";

const MAINNET_RPC = process.env.RADIUS_RPC ?? RADIUS_MAINNET.rpc;
const TESTNET_RPC = process.env.RADIUS_TESTNET_RPC ?? RADIUS_TESTNET.rpc;

/** Same address as testnet today; also try EIP-8355 canonical 0x14. */
const CANDIDATES = [
  { label: "testnet-known", address: "0xeC97cF6eE789a751B948eB92758a7cbA929E8F22" },
  { label: "eip-8355-0x14", address: "0x0000000000000000000000000000000000000014" },
];

async function rpc(url, method, params) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      // Some Radius RPCs UA-gate; match a normal client.
      "User-Agent": "simple-pq-probe/0.9.15",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await res.text();
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    throw new Error(`HTTP ${res.status} non-JSON: ${text.slice(0, 200)}`);
  }
  if (j.error) {
    const err = new Error(j.error.message || JSON.stringify(j.error));
    err.code = j.error.code;
    err.data = j.error.data;
    throw err;
  }
  return j.result;
}

function mark(ok, msg) {
  console.log(`  ${ok ? "✓" : "✗"} ${msg}`);
  return ok;
}

async function probeAt(rpcUrl, netLabel, address, label, inputValid, inputBad) {
  console.log(`\n── ${netLabel} · ${label} (${address}) ──`);
  const out = { net: netLabel, label, address };

  // eth_getCode — precompiles often return "0x" (empty) even when live.
  try {
    const t0 = performance.now();
    const code = await rpc(rpcUrl, "eth_getCode", [address, "latest"]);
    const ms = +(performance.now() - t0).toFixed(1);
    out.code = code;
    out.codeMs = ms;
    const empty = !code || code === "0x";
    mark(true, `eth_getCode → ${empty ? "empty (0x) — normal for precompiles" : `${(code.length - 2) / 2} B`} (${ms}ms)`);
  } catch (e) {
    out.codeError = e.message;
    mark(false, `eth_getCode — ${e.message}`);
  }

  // Valid signature
  try {
    const t0 = performance.now();
    const validOut = await rpc(rpcUrl, "eth_call", [{ to: address, data: inputValid }, "latest"]);
    const ms = +(performance.now() - t0).toFixed(1);
    out.validOut = validOut;
    out.validMs = ms;
    const ok = typeof validOut === "string" && validOut.endsWith("01");
    out.validOk = ok;
    mark(ok, `eth_call valid → …${String(validOut).slice(-4)} (${ms}ms)`);
  } catch (e) {
    out.validError = e.message;
    out.validOk = false;
    mark(false, `eth_call valid — ${e.message}`);
  }

  // Tampered message
  try {
    const t0 = performance.now();
    const invalidOut = await rpc(rpcUrl, "eth_call", [{ to: address, data: inputBad }, "latest"]);
    const ms = +(performance.now() - t0).toFixed(1);
    out.invalidOut = invalidOut;
    out.invalidMs = ms;
    const ok = typeof invalidOut === "string" && invalidOut.endsWith("00");
    out.invalidOk = ok;
    mark(ok, `eth_call tampered → …${String(invalidOut).slice(-4)} (${ms}ms)`);
  } catch (e) {
    out.invalidError = e.message;
    out.invalidOk = false;
    mark(false, `eth_call tampered — ${e.message}`);
  }

  // eth_estimateGas (look for the 21k lie)
  try {
    const t0 = performance.now();
    const gas = await rpc(rpcUrl, "eth_estimateGas", [{ to: address, data: inputValid }]);
    const ms = +(performance.now() - t0).toFixed(1);
    const gasDec = BigInt(gas);
    out.estimateGas = gas;
    out.estimateGasDec = Number(gasDec);
    out.estimateMs = ms;
    const lie = gasDec === 21000n;
    mark(!lie, `eth_estimateGas → ${gasDec} (${ms}ms)${lie ? "  ← 21k lie" : ""}`);
  } catch (e) {
    out.estimateError = e.message;
    mark(false, `eth_estimateGas — ${e.message}`);
  }

  out.precompileLive = !!(out.validOk && out.invalidOk);
  mark(out.precompileLive, out.precompileLive
    ? "PRECOMPILE LIVE — accept/reject matches ML-DSA-87"
    : "precompile NOT behaving as ML-DSA-87 verifier here");
  return out;
}

async function main() {
  console.log(`\n🔎 Radius ML-DSA-87 precompile probe`);
  console.log(`   mainnet RPC: ${MAINNET_RPC}`);
  console.log(`   testnet RPC: ${TESTNET_RPC} (control)\n`);

  // Confirm chain ids
  const mainChain = await rpc(MAINNET_RPC, "eth_chainId", []);
  const testChain = await rpc(TESTNET_RPC, "eth_chainId", []);
  mark(parseInt(mainChain, 16) === 723487, `mainnet eth_chainId → ${mainChain} (${parseInt(mainChain, 16)})`);
  mark(parseInt(testChain, 16) === 72344, `testnet eth_chainId → ${testChain} (${parseInt(testChain, 16)})`);

  // Keygen + sign once; reuse across probes
  const kp = generateMlDsa87Keypair();
  const userOpHash = crypto.getRandomValues(new Uint8Array(32));
  const sig = mlDsa87Sign(kp.secretKey, userOpHash);
  const inputValid = encodeMlDsaPrecompileInput(kp.publicKey, sig, userOpHash);
  const badMsg = new Uint8Array(userOpHash);
  badMsg[0] ^= 1;
  const inputBad = encodeMlDsaPrecompileInput(kp.publicKey, sig, badMsg);
  console.log(`\n  keygen ok · pk ${kp.publicKey.length}B · sig ${sig.length}B · input ${(inputValid.length - 2) / 2}B`);

  const results = [];

  // Control: testnet known-good (proves our encoding + RPC path still work)
  for (const c of CANDIDATES.filter((x) => x.label === "testnet-known")) {
    results.push(await probeAt(TESTNET_RPC, "testnet", c.address, c.label, inputValid, inputBad));
  }

  // Mainnet candidates
  for (const c of CANDIDATES) {
    results.push(await probeAt(MAINNET_RPC, "mainnet", c.address, c.label, inputValid, inputBad));
  }

  // Summary
  console.log(`\n════ SUMMARY ════`);
  for (const r of results) {
    const status = r.precompileLive ? "LIVE ✅" : "absent/different ❌";
    console.log(`  ${r.net.padEnd(8)} ${r.label.padEnd(16)} ${status}`);
  }

  const mainnetLive = results.filter((r) => r.net === "mainnet" && r.precompileLive);
  if (mainnetLive.length) {
    console.log(`\n→ PQ precompile IS on mainnet at: ${mainnetLive.map((r) => r.address).join(", ")}`);
  } else {
    console.log(`\n→ No ML-DSA-87 precompile behavior detected on mainnet at probed addresses.`);
    console.log(`  (Testnet control should still be LIVE — if it isn't, encoding/RPC is broken.)`);
  }

  // Machine-readable dump for the findings doc
  const dumpPath = new URL("../docs/radius-mldsa87-mainnet-probe.json", import.meta.url);
  const { writeFileSync } = await import("node:fs");
  writeFileSync(dumpPath, JSON.stringify({ at: new Date().toISOString(), mainnetRpc: MAINNET_RPC, results }, null, 2));
  console.log(`\n  wrote ${dumpPath.pathname}\n`);
}

main().catch((e) => {
  console.error("\nFATAL:", e.message || e);
  process.exit(1);
});
