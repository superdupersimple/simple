#!/usr/bin/env node
/**
 * stats.mjs — Simple Wallet metrics dashboard
 *
 * Pulls numbers from: on-chain (RPC), lighthouse API, KV (wrangler),
 * local tx hash files, and git history. Outputs a snapshot that can
 * be diffed against previous runs to track progress.
 *
 * Usage:
 *   node scripts/stats.mjs            # human-readable
 *   node scripts/stats.mjs --json     # machine-readable
 *   node scripts/stats.mjs --save     # save snapshot to docs/stats-history/
 *
 * HOW THE NUMBERS ARE DERIVED (methodology):
 *
 * 1. FUNDED WALLETS (KV)
 *    Source: `wrangler kv key list --prefix "funded:"` on the FUNDED namespace
 *    (ID: b499010673764e4f98401e2f94282eff). Each funded:{eoa} key = one
 *    wallet that called POST /fund. Post-Nov 29 records may be in the
 *    Durable Object only (DOKVProxy) and won't appear in KV list.
 *
 * 2. FUNDED WALLETS (DO supplement)
 *    Source: GET /health → dailyUsage.used gives today's drip count.
 *    We can't enumerate DO-only records, so KV count is a floor.
 *
 * 3. ON-CHAIN SA BALANCES
 *    Source: Batch eth_call to SBC.balanceOf(SA) for every funded EOA.
 *    SA is derived via Factory.getAddress(eoa, 0). We batch 50 at a time
 *    to stay within RPC limits.
 *
 * 4. TRANSACTION VOLUME
 *    Source: local /tmp/swarm-txhashes*.txt files. Each line starting with
 *    0x is a confirmed tx hash. We grep -c "0x" across all files.
 *    The swarm runner also logs cumulative totals in
 *    /tmp/swarm-runner-summary.txt.
 *
 * 5. SWARM AGENTS CREATED
 *    Source: /tmp/swarm-blast-agents-*.json files. Each is a JSON array
 *    of agent objects from a swarm run. The 10K-recycle file is the largest.
 *
 * 6. LIGHTHOUSE HEALTH
 *    Source: GET https://api.superdupersimple.com/health
 *    Returns funder balance, drips remaining, today's usage, paymaster status.
 *
 * 7. PAYMASTER DEPOSIT
 *    Source: EntryPoint.getDepositInfo(paymaster) on-chain call.
 *    Returns current RUSD deposit. Radius charges ~0 real gas, so
 *    deposit stays nearly constant regardless of tx volume.
 *
 * 8. TODAY'S ON-CHAIN ACTIVITY
 *    Source: eth_getLogs on SBC Transfer events in 15-min windows
 *    (Radius RPC limits log range to ~15 min of block time).
 *    We scan backward in 15-min chunks up to 12 hours.
 */

import { execSync } from "child_process";
import { readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync } from "fs";
import { join, basename } from "path";

const JSON_MODE = process.argv.includes("--json");
const SAVE_MODE = process.argv.includes("--save");
const LIGHTHOUSE = "https://api.superdupersimple.com";
const RPC = "https://rpc.radiustech.xyz";
const SBC = "0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb";
const FACTORY = "0x7d8fB3E53d345601a02C3214e314f28668510b03";
const ENTRYPOINT = "0xfA15FF1e8e3a66737fb161e4f9Fa8935daD7B04F";
const PAYMASTER = "0xeAe0528eCfa059D96421268dc8FaeC7DcAf5b9F0";
const FUNDED_KV_NS = "b499010673764e4f98401e2f94282eff";

async function rpcCall(method, params) {
  const res = await fetch(RPC, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return (await res.json()).result;
}

async function rpcBatch(calls) {
  // Radius RPC rejects large batches; chunk to 20
  const CHUNK = 20;
  const all = [];
  for (let i = 0; i < calls.length; i += CHUNK) {
    const slice = calls.slice(i, i + CHUNK);
    const res = await fetch(RPC, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(slice.map((c, j) => ({ jsonrpc: "2.0", id: i + j, method: c.method, params: c.params }))),
    });
    const text = await res.text();
    try {
      const data = JSON.parse(text);
      const arr = Array.isArray(data) ? data : [data];
      all.push(...arr);
    } catch {
      // Fill with empty results on parse failure
      all.push(...slice.map((_, j) => ({ id: i + j, result: "0x" + "0".repeat(64) })));
    }
  }
  return all;
}

// ── 1. Funded wallets from KV ──
function getFundedFromKV() {
  try {
    const out = execSync(
      `cd workers/lighthouse && npx wrangler kv key list --namespace-id ${FUNDED_KV_NS} --remote --prefix "funded:" 2>/dev/null`,
      { encoding: "utf8", timeout: 30000 }
    );
    const keys = JSON.parse(out);
    return keys.map(k => k.name.replace("funded:", ""));
  } catch {
    return null; // wrangler not available or not authed
  }
}

// ── 2. Lighthouse health ──
async function getHealth() {
  const res = await fetch(`${LIGHTHOUSE}/health`);
  return await res.json();
}

// ── 3. On-chain SA balances (batch) ──
async function getSABalances(eoas) {
  const BATCH = 50;
  const results = { nonZero: 0, zero: 0, totalUsd: 0, top: [] };

  // Derive SAs
  const saMap = {};
  for (let i = 0; i < eoas.length; i += BATCH) {
    const batch = eoas.slice(i, i + BATCH);
    const calls = batch.map(eoa => ({
      method: "eth_call",
      params: [{ to: FACTORY, data: `0x8cb84e18${eoa.slice(2).toLowerCase().padStart(64, "0")}${"0".repeat(64)}` }, "latest"],
    }));
    const responses = await rpcBatch(calls);
    for (let j = 0; j < responses.length; j++) {
      const sa = "0x" + (responses[j].result || "0".repeat(64)).slice(-40);
      saMap[batch[j]] = sa.toLowerCase();
    }
  }

  // Check SA balances
  const saList = Object.entries(saMap);
  for (let i = 0; i < saList.length; i += BATCH) {
    const batch = saList.slice(i, i + BATCH);
    const calls = batch.map(([, sa]) => ({
      method: "eth_call",
      params: [{ to: SBC, data: `0x70a08231${sa.slice(2).padStart(64, "0")}` }, "latest"],
    }));
    const responses = await rpcBatch(calls);
    for (let j = 0; j < responses.length; j++) {
      const bal = parseInt(responses[j].result || "0x0", 16) / 1e6;
      if (bal > 0) {
        results.nonZero++;
        results.totalUsd += bal;
        if (bal >= 0.05) results.top.push({ eoa: batch[j][0], sa: batch[j][1], usd: bal });
      } else {
        results.zero++;
      }
    }
  }

  results.top.sort((a, b) => b.usd - a.usd);
  return results;
}

// ── 4. Transaction volume from local files ──
function getTxVolume() {
  const txDir = "/tmp";
  const files = {};
  let totalLines = 0;

  try {
    const entries = readdirSync(txDir).filter(f => f.startsWith("swarm-txhashes"));
    for (const f of entries) {
      try {
        const content = readFileSync(join(txDir, f), "utf8");
        const lines = content.split("\n").filter(l => l.includes("0x") && !l.startsWith("#")).length;
        if (lines > 0) {
          files[f] = lines;
          totalLines += lines;
        }
      } catch { /* skip unreadable */ }
    }
  } catch { /* /tmp not readable */ }

  // Runner summary
  let runnerTotal = null;
  try {
    const summary = readFileSync("/tmp/swarm-runner-summary.txt", "utf8");
    const match = summary.match(/Total all-time:\s*(\d+)/g);
    if (match) runnerTotal = Math.max(...match.map(m => parseInt(m.match(/\d+/)[0])));
  } catch { /* no summary */ }

  return { files, totalLines, runnerTotal };
}

// ── 5. Swarm agents created ──
function getSwarmAgents() {
  const results = {};
  try {
    const entries = readdirSync("/tmp").filter(f => f.startsWith("swarm-blast-agents-") || f === "swarm-agents.json");
    for (const f of entries) {
      try {
        const agents = JSON.parse(readFileSync(join("/tmp", f), "utf8"));
        results[f] = agents.length;
      } catch { /* skip */ }
    }
  } catch { /* /tmp not readable */ }
  return results;
}

// ── 6. Paymaster deposit ──
async function getPaymasterDeposit() {
  const padded = PAYMASTER.slice(2).toLowerCase().padStart(64, "0");
  const result = await rpcCall("eth_call", [{ to: ENTRYPOINT, data: `0x5287ce12${padded}` }, "latest"]);
  if (result && result.length > 2) {
    return parseInt(result.slice(2, 66), 16) / 1e18;
  }
  return null;
}

// ── 7. Today's on-chain transfers (15-min scan) ──
async function getTodayTransfers() {
  const nowMs = Date.now();
  const transferTopic = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
  const transfers = [];

  for (let i = 0; i < 48; i++) { // 48 × 15min = 12 hours
    const fromMs = nowMs - (i + 1) * 15 * 60 * 1000;
    const toMs = nowMs - i * 15 * 60 * 1000;
    try {
      const res = await fetch(RPC, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0", id: 1, method: "eth_getLogs",
          params: [{ address: SBC, topics: [transferTopic], fromBlock: "0x" + fromMs.toString(16), toBlock: "0x" + toMs.toString(16) }],
        }),
      });
      const data = await res.json();
      if (data.error) continue;
      for (const log of data.result || []) {
        const from = "0x" + log.topics[1].slice(-40);
        const to = "0x" + log.topics[2].slice(-40);
        const amt = parseInt(log.data, 16) / 1e6;
        const block = parseInt(log.blockNumber, 16);
        transfers.push({ time: new Date(block).toISOString(), from, to, amount: amt });
      }
    } catch { /* RPC error, skip window */ }
  }

  return transfers;
}

// ── Main ──
async function main() {
  const snapshot = { timestamp: new Date().toISOString(), metrics: {} };

  // Health
  if (!JSON_MODE) process.stdout.write("Fetching lighthouse health... ");
  const health = await getHealth();
  snapshot.metrics.lighthouse = {
    funderBalance: health.balanceUsd,
    dripsRemaining: health.dripsRemaining,
    todayDrips: health.dailyUsage?.used ?? 0,
    pool: health.pool,
  };
  if (!JSON_MODE) console.log("✅");

  // Paymaster
  if (!JSON_MODE) process.stdout.write("Checking paymaster deposit... ");
  const pmDeposit = await getPaymasterDeposit();
  snapshot.metrics.paymaster = { depositRusd: pmDeposit ? +pmDeposit.toFixed(6) : null };
  if (!JSON_MODE) console.log("✅");

  // Funded wallets
  if (!JSON_MODE) process.stdout.write("Listing funded wallets (KV)... ");
  const fundedEoas = getFundedFromKV();
  snapshot.metrics.funded = {
    kvCount: fundedEoas ? fundedEoas.length : null,
    note: "KV count is a floor — post-Nov-29 records may be in DO only",
  };
  if (!JSON_MODE) console.log(fundedEoas ? `✅ ${fundedEoas.length}` : "⏭️  skipped (wrangler not available)");

  // SA balances
  if (fundedEoas) {
    if (!JSON_MODE) process.stdout.write(`Checking ${fundedEoas.length} SA balances... `);
    const balances = await getSABalances(fundedEoas);
    snapshot.metrics.balances = {
      nonZero: balances.nonZero,
      zero: balances.zero,
      totalUsd: +balances.totalUsd.toFixed(4),
      topWallets: balances.top.slice(0, 10).map(w => ({
        eoa: w.eoa.slice(0, 12) + "...",
        usd: +w.usd.toFixed(4),
      })),
    };
    if (!JSON_MODE) console.log(`✅ ${balances.nonZero} non-zero, $${balances.totalUsd.toFixed(2)} total`);
  }

  // Tx volume
  if (!JSON_MODE) process.stdout.write("Counting tx hashes on disk... ");
  const txVol = getTxVolume();
  snapshot.metrics.transactions = {
    txHashFiles: Object.keys(txVol.files).length,
    totalTxHashes: txVol.totalLines,
    runnerReportedTotal: txVol.runnerTotal,
    largestFile: Object.entries(txVol.files).sort((a, b) => b[1] - a[1])[0] || null,
  };
  if (!JSON_MODE) console.log(`✅ ${txVol.totalLines.toLocaleString()} tx hashes`);

  // Swarm agents
  if (!JSON_MODE) process.stdout.write("Counting swarm agents... ");
  const swarmAgents = getSwarmAgents();
  const totalAgents = Object.values(swarmAgents).reduce((a, b) => a + b, 0);
  snapshot.metrics.swarmAgents = { files: swarmAgents, totalAcrossFiles: totalAgents };
  if (!JSON_MODE) console.log(`✅ ${totalAgents.toLocaleString()} across ${Object.keys(swarmAgents).length} files`);

  // Today's on-chain
  if (!JSON_MODE) process.stdout.write("Scanning on-chain transfers (last 12h)... ");
  const transfers = await getTodayTransfers();
  const lighthouseSA = "0x63f7a6d3ae4f9fe7769e8b306ee7b795a815d3c1";
  const drips = transfers.filter(t => t.from === lighthouseSA);
  const returns = transfers.filter(t => t.to === lighthouseSA);
  snapshot.metrics.today = {
    transfersLast12h: transfers.length,
    faucetDrips: drips.length,
    returnsToLighthouse: returns.length,
    totalVolumeUsd: +transfers.reduce((s, t) => s + t.amount, 0).toFixed(4),
  };
  if (!JSON_MODE) console.log(`✅ ${transfers.length} transfers`);

  // Output
  if (JSON_MODE) {
    console.log(JSON.stringify(snapshot, null, 2));
  } else {
    console.log("\n" + "=".repeat(60));
    console.log("SIMPLE WALLET METRICS SNAPSHOT");
    console.log(`${snapshot.timestamp}`);
    console.log("=".repeat(60));

    const m = snapshot.metrics;
    console.log(`\n📊 Funded Wallets`);
    console.log(`   KV records (floor):         ${m.funded.kvCount ?? "N/A"}`);
    console.log(`   Today's drips:              ${m.lighthouse.todayDrips}`);

    console.log(`\n💰 Balances`);
    if (m.balances) {
      console.log(`   SAs with balance > $0:      ${m.balances.nonZero} (${((m.balances.nonZero / (m.balances.nonZero + m.balances.zero)) * 100).toFixed(0)}%)`);
      console.log(`   SAs drained to $0:          ${m.balances.zero}`);
      console.log(`   Total SBC in funded SAs:    $${m.balances.totalUsd.toFixed(2)}`);
    }

    console.log(`\n🔁 Transaction Volume`);
    console.log(`   Tx hashes on disk:          ${m.transactions.totalTxHashes.toLocaleString()}`);
    console.log(`   Runner reported total:      ${m.transactions.runnerReportedTotal?.toLocaleString() ?? "N/A"}`);

    console.log(`\n🤖 Swarm Agents Created`);
    console.log(`   Total across files:         ${m.swarmAgents.totalAcrossFiles.toLocaleString()}`);

    console.log(`\n⛽ Infrastructure`);
    console.log(`   Funder pool:                ${m.lighthouse.funderBalance} (${m.lighthouse.dripsRemaining} drips left)`);
    console.log(`   Paymaster deposit:          ${m.paymaster.depositRusd?.toFixed(2) ?? "N/A"} RUSD`);
    console.log(`   Pool status:                ${m.lighthouse.pool}`);

    console.log(`\n📡 Last 12h On-Chain`);
    console.log(`   SBC transfers:              ${m.today.transfersLast12h}`);
    console.log(`   Faucet drips:               ${m.today.faucetDrips}`);
    console.log(`   Returns to lighthouse:      ${m.today.returnsToLighthouse}`);
    console.log(`   Volume:                     $${m.today.totalVolumeUsd.toFixed(4)}`);
  }

  // Save snapshot
  if (SAVE_MODE) {
    const dir = join(process.cwd(), "docs", "stats-history");
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const filename = `snapshot-${snapshot.timestamp.slice(0, 10)}.json`;
    writeFileSync(join(dir, filename), JSON.stringify(snapshot, null, 2) + "\n");
    console.log(`\n💾 Saved to docs/stats-history/${filename}`);
  }
}

main().catch(e => { console.error(e); process.exit(1); });
