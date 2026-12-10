/**
 * Post-quantum (ML-DSA-87) high-volume blaster on Radius MAINNET.
 * Every tx is a real gasless sponsored UserOp signed by an ML-DSA-87 key;
 * the invisible ECDSA auth key only signs the relay request. Capital is
 * recycled: parent funds agents → agents blast tiny peer-to-peer sends →
 * agents sweep back to parent. Gas is paymaster-sponsored (not from budget).
 *
 * Usage: npx tsx tests/swarm/pq-blast.ts <agents> <rounds> <parentStore> [fundRaw]
 *   agents       number of PQ child agents (each a distinct ML-DSA SA + auth key)
 *   rounds       peer-to-peer blast rounds
 *   parentStore  dir holding the parent's pq-wallet.json (default /tmp/pq-live)
 *   fundRaw      SBC (6-dp raw) to seed each agent (default 500 = $0.0005)
 */
import { readFileSync, writeFileSync, appendFileSync, mkdirSync } from "fs";
import { join } from "path";
import { homedir } from "os";
import { encodeFunctionData, erc20Abi, getAddress, type Address, type Hex } from "viem";
import { generateMnemonic, english } from "viem/accounts";
import {
  RADIUS_MAINNET,
  deriveRadiusWallet,
  pqSendSponsored,
  getPqBalance,
} from "../../packages/core/src/index.js";

const SBC = getAddress(RADIUS_MAINNET.sbc);
const FUND_CHUNK = 5;   // erc20 transfers per parent executeBatch (120k/call × 5 = 600k call gas, #200)
const TX_WAVE = parseInt(process.env.TX_WAVE ?? "20", 10); // concurrent sends per wave

interface Agent {
  index: number;
  mnemonic: string;
  sa: Address;
  authKey: Hex;
  publicKey: Uint8Array;
  secretKey: Uint8Array;
  balance: bigint;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function log(msg: string) { console.log(`[${new Date().toISOString().slice(11, 19)}] ${msg}`); }
function xfer(to: Address, raw: bigint): Hex {
  return encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [getAddress(to), raw] });
}

async function loadAgentFromMnemonic(mnemonic: string, index: number): Promise<Agent> {
  const w = await deriveRadiusWallet(mnemonic, RADIUS_MAINNET, "mldsa87");
  return {
    index, mnemonic, sa: w.smartAccount, authKey: w.auth.privateKey,
    publicKey: w.pq!.publicKey, secretKey: w.pq!.secretKey, balance: 0n,
  };
}

async function pqSend(agent: Agent, to: Address, calls: { to: Address; data: Hex }[]) {
  return pqSendSponsored({
    net: RADIUS_MAINNET,
    signer: { smartAccount: agent.sa, publicKey: agent.publicKey, secretKey: agent.secretKey },
    authKey: agent.authKey,
    calls,
  });
}

/** Sweep every agent's full balance back to the parent; one retry on failure. */
async function sweepAll(live: Agent[], parent: Agent, txLog: string): Promise<number> {
  let swept = 0;
  for (let w = 0; w < live.length; w += TX_WAVE) {
    const wave = live.slice(w, w + TX_WAVE);
    await Promise.all(wave.map(async (agent) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const bal = await getPqBalance(agent.sa, { net: RADIUS_MAINNET });
          if (bal < 100n) return; // sub-dust ($0.0001) is unsweepable by relay policy
          const r = await pqSend(agent, parent.sa, [{ to: SBC, data: xfer(parent.sa, bal) }]);
          if (r.success === true) { swept++; appendFileSync(txLog, `SWEEP ${agent.sa.slice(0, 10)}→parent: ${r.txHash ?? r.userOpHash}\n`); return; }
        } catch { /* retry once after a short settle */ }
        await sleep(4000);
      }
    }));
  }
  return swept;
}

/** Recover mode: load agents from a saved seed file and sweep them to parent. */
async function recover(seedPath: string, parentStore: string) {
  const pj = JSON.parse(readFileSync(join(parentStore, "pq-wallet.json"), "utf8"));
  const parent = await loadAgentFromMnemonic(pj.mnemonic, -1);
  const seed = JSON.parse(readFileSync(seedPath, "utf8")) as { agents: { index: number; mnemonic: string }[] };
  const agents = await Promise.all(seed.agents.map((a) => loadAgentFromMnemonic(a.mnemonic, a.index)));
  log(`♻️  Recover: sweeping ${agents.length} agents from ${seedPath} → ${parent.sa}`);
  const swept = await sweepAll(agents, parent, `/tmp/pq-blast-recover.txt`);
  const bal = await getPqBalance(parent.sa, { net: RADIUS_MAINNET });
  log(`Swept ${swept}/${agents.length}; parent now $${(Number(bal) / 1e6).toFixed(4)}`);
}

async function main() {
  const recoverIdx = process.argv.indexOf("--recover");
  if (recoverIdx !== -1) {
    await recover(process.argv[recoverIdx + 1], process.argv[recoverIdx + 2] ?? "/tmp/pq-live");
    return;
  }
  const count = parseInt(process.argv[2] ?? "10", 10);
  const rounds = parseInt(process.argv[3] ?? "3", 10);
  const parentStore = process.argv[4] ?? "/tmp/pq-live";
  const fundRaw = BigInt(process.argv[5] ?? "500");
  const sendRaw = 100n;

  const pj = JSON.parse(readFileSync(join(parentStore, "pq-wallet.json"), "utf8"));
  const parent = await loadAgentFromMnemonic(pj.mnemonic, -1);
  const txLog = `/tmp/pq-blast-txhashes-${count}.txt`;
  writeFileSync(txLog, `# PQ (ML-DSA-87) blast — ${new Date().toISOString()} — ${count} agents × ${rounds} rounds\n`);

  log(`🔐 PQ BLAST (ML-DSA-87, mainnet): ${count} agents × ${rounds} rounds`);
  const parentBal = await getPqBalance(parent.sa, { net: RADIUS_MAINNET });
  log(`   Parent ${parent.sa} = $${(Number(parentBal) / 1e6).toFixed(4)}`);
  const need = fundRaw * BigInt(count);
  if (parentBal < need) { log(`❌ Need $${(Number(need) / 1e6).toFixed(4)}, have $${(Number(parentBal) / 1e6).toFixed(4)}. Fund the parent SA.`); process.exit(1); }

  // ── Phase 1: generate N PQ agents ──
  log(`Generating ${count} ML-DSA-87 wallets...`);
  const agents: Agent[] = [];
  for (let i = 0; i < count; i++) agents.push(await loadAgentFromMnemonic(generateMnemonic(english), i));
  const seedDir = join(homedir(), ".simple", "pq-swarm-seeds");
  mkdirSync(seedDir, { recursive: true });
  const seedPath = join(seedDir, `pq-swarm-${count}-${Date.now()}.json`);
  writeFileSync(seedPath, JSON.stringify({ agents: agents.map((a) => ({ index: a.index, mnemonic: a.mnemonic, sa: a.sa })) }, null, 2), { mode: 0o600 });
  log(`🔑 Seed saved: ${seedPath} (recover all ${count} agents from this)`);

  // ── Phase 2: fund from parent (batched executeBatch, gasless) ──
  // executeBatch works once callGasLimit scales with the number of calls (#200);
  // the parent funds FUND_CHUNK agents per UserOp, so 100 agents = ~10 ops
  // instead of 100. Count a fund only when the UserOp's on-chain `success` is
  // true (not merely bundled).
  log(`Funding ${count} agents @ ${fundRaw} raw ($${(Number(need) / 1e6).toFixed(4)} total, recycled, batches of ${FUND_CHUNK})...`);
  let funded = 0, fundOps = 0;
  const fundT0 = Date.now();
  for (let i = 0; i < count; i += FUND_CHUNK) {
    const chunk = agents.slice(i, i + FUND_CHUNK);
    try {
      const r = await pqSend(parent, parent.sa, chunk.map((a) => ({ to: SBC, data: xfer(a.sa, fundRaw) })));
      fundOps++;
      if (r.success === true) { chunk.forEach((a) => { a.balance = fundRaw; funded++; }); appendFileSync(txLog, `FUND batch@${i}: ${r.txHash ?? r.userOpHash}\n`); }
      else log(`  ⚠ fund batch@${i} bundled but reverted (success=${r.success})`);
    } catch (e) { log(`  ⚠ fund batch@${i} failed: ${(e as Error).message.slice(0, 80)}`); }
    if (((i / FUND_CHUNK) + 1) % 5 === 0) log(`  funded ${funded}/${Math.min(i + FUND_CHUNK, count)} (${((Date.now() - fundT0) / 1000).toFixed(0)}s)`);
  }
  log(`Funded ${funded}/${count} in ${fundOps} batched ops (${((Date.now() - fundT0) / 1000).toFixed(0)}s)`);

  // ── Phase 3: BLAST peer-to-peer (concurrent waves) ──
  const live = agents.filter((a) => a.balance > 0n);
  log(`BLAST: ${live.length} agents × ${rounds} rounds`);
  let txOk = 0, txFail = 0;
  const blastT0 = Date.now();
  const txHashes = new Set<string>();
  for (let round = 1; round <= rounds; round++) {
    const rT0 = Date.now();
    let rOk = 0, rFail = 0;
    for (let w = 0; w < live.length; w += TX_WAVE) {
      const wave = live.slice(w, w + TX_WAVE);
      await Promise.all(wave.map(async (agent) => {
        if (agent.balance < sendRaw) { rFail++; return; }
        // Ring topology: each agent sends to the next, so every agent sends
        // once and receives once per round — balance stays constant at the
        // fund amount, so nothing ever drops below the relay's $0.0001 dust
        // threshold (sub-dust residue is unsweepable).
        const pos = live.indexOf(agent);
        const peer = live[(pos + 1) % live.length];
        if (peer.sa === agent.sa) { rFail++; return; }
        // Bounded retry: under high concurrency the relay can transiently reject
        // (AA25 stale nonce) or a receipt poll can time out (success=null). Each
        // pqSend re-reads the on-chain nonce, so one retry after a short settle
        // clears nearly all of these without double-spending (a confirmed send
        // advances the nonce, so a true duplicate is rejected, not re-executed).
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const r = await pqSend(agent, peer.sa, [{ to: SBC, data: xfer(peer.sa, sendRaw) }]);
            if (r.success === true) { rOk++; agent.balance -= sendRaw; peer.balance += sendRaw; if (r.txHash) txHashes.add(r.txHash); appendFileSync(txLog, `TX r${round} ${agent.sa.slice(0, 10)}→${peer.sa.slice(0, 10)}: ${r.txHash ?? r.userOpHash}\n`); return; }
            // success===false means it reverted on-chain (won't change on retry) → stop
            if (r.success === false) break;
          } catch { /* transient reject → retry after settle */ }
          if (attempt === 0) await sleep(5000);
        }
        rFail++;
      }));
    }
    txOk += rOk; txFail += rFail;
    const rMs = Date.now() - rT0;
    log(`  Round ${round}/${rounds}: ${rOk} ✅ ${rFail} ❌ (${(rMs / 1000).toFixed(0)}s, ${(rOk / (rMs / 1000)).toFixed(1)} userOps/s)`);
  }
  const blastSec = (Date.now() - blastT0) / 1000;
  log(`BLAST done: ${txOk} userOps in ${blastSec.toFixed(0)}s (${(txOk / blastSec).toFixed(1)} userOps/s), ${txHashes.size} distinct on-chain txs (bundler batched)`);

  // ── Phase 4: sweep back to parent ──
  // Let the last blast round's UserOps settle on-chain before reading nonces,
  // otherwise the sweep races a pending nonce (AA25). Retry once on failure.
  log(`Settling 15s before sweep...`);
  await sleep(15000);
  const swept = await sweepAll(live, parent, txLog);
  log(`Swept ${swept}/${live.length} back`);

  const totalOps = fundOps + txOk + swept;
  const successRate = txOk + txFail > 0 ? (100 * txOk / (txOk + txFail)) : 0;
  log(`\n${"=".repeat(56)}`);
  log(`PQ SCALE SUMMARY (ML-DSA-87, mainnet)`);
  log(`  agents:        ${funded}`);
  log(`  blast userOps: ${txOk} ✅ / ${txFail} ❌  (${successRate.toFixed(2)}% success)`);
  log(`  fund+sweep:    ${fundOps} + ${swept}`);
  log(`  TOTAL userOps: ${totalOps}`);
  log(`  throughput:    ${(txOk / blastSec).toFixed(1)} userOps/s (blast), ${txHashes.size} on-chain txs`);
  log(`  tx hashes:     ${txLog}`);
  log(`${"=".repeat(56)}`);
}
main().catch((e) => { log(`FATAL: ${e.message}`); process.exit(1); });
