/**
 * sweep.ts — Recover funds from stranded agent wallets
 * Usage: npx tsx tests/swarm/sweep.ts [agents-file] [target-eoa]
 * 
 * Reads agent wallets from JSON file and sweeps all balances to target.
 * Default: /tmp/swarm-blast-agents.json → lighthouse EOA
 *
 * Env vars:
 *   TX_WAVE=50          Parallel sweep concurrency (default 50)
 *   DUST_THRESHOLD=500  Skip wallets ≤ this raw amount (default 500 = $0.0005)
 *
 * Design: client-side only. Each child signs its own tx locally.
 * A server-side batch endpoint that ingests private keys is explicitly
 * rejected — keys never leave the device (principle 2).
 */
import { privateKeyToAccount } from "viem/accounts";
import { readFileSync, appendFileSync } from "fs";

const LIGHTHOUSE = "https://api.superdupersimple.com";
const LIGHTHOUSE_EOA = "0x8D9ec16ECB2D47d3f4De222E85fB07f768518Bfb";
const TX_WAVE = parseInt(process.env.TX_WAVE ?? "50", 10);
const DUST_THRESHOLD = BigInt(process.env.DUST_THRESHOLD ?? "500"); // skip wallets ≤ $0.0005 (500 raw, 6 decimals)

const agentsFile = process.argv[2] ?? "/tmp/swarm-blast-agents.json";
const targetEoa = process.argv[3] ?? LIGHTHOUSE_EOA;

function log(msg: string) {
  const line = `[${new Date().toISOString().slice(11, 19)}] ${msg}`;
  console.log(line);
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function safeFetch(url: string, opts?: RequestInit, retries = 3): Promise<any> {
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetch(url, opts);
      const text = await res.text();
      try { return JSON.parse(text); } catch {
        if (i < retries - 1) { await sleep(2000 * (i + 1)); continue; }
        return { ok: false, reason: "html_error", raw: text.slice(0, 200) };
      }
    } catch (e: any) {
      if (i < retries - 1) { await sleep(2000 * (i + 1)); continue; }
      return { ok: false, reason: "fetch_error", message: e.message };
    }
  }
}

async function main() {
  const agents = JSON.parse(readFileSync(agentsFile, "utf8"));
  log(`Loaded ${agents.length} agents from ${agentsFile}`);
  log(`Sweeping to: ${targetEoa}`);

  // Check which agents have balance
  log("Checking balances...");
  const withBalance: Array<{ eoa: string; privateKey: string; balance: bigint; display: string }> = [];

  for (let i = 0; i < agents.length; i += 50) {
    const batch = agents.slice(i, i + 50);
    await Promise.all(batch.map(async (a: any) => {
      try {
        const bal = await safeFetch(`${LIGHTHOUSE}/balance/${a.eoa}`);
        const saBalance = BigInt(bal?.balances?.sa ?? "0");
        if (saBalance > DUST_THRESHOLD) {
          withBalance.push({
            eoa: a.eoa,
            privateKey: a.privateKey,
            balance: saBalance,
            display: (Number(saBalance) / 1e6).toFixed(4)
          });
        }
      } catch {}
    }));
    if ((i + 50) % 500 === 0) log(`  Checked ${Math.min(i + 50, agents.length)}/${agents.length}`);
  }

  const totalBalance = withBalance.reduce((s, a) => s + a.balance, 0n);
  const dustSkipped = agents.length - withBalance.length;
  log(`Found ${withBalance.length} agents with balance > $${(Number(DUST_THRESHOLD) / 1e6).toFixed(4)} (total: $${(Number(totalBalance) / 1e6).toFixed(4)})`);
  if (dustSkipped > 0) log(`  Skipped ${dustSkipped} wallets below dust threshold ($${(Number(DUST_THRESHOLD) / 1e6).toFixed(4)})`);
  log(`  TX_WAVE=${TX_WAVE} (parallel concurrency)`);

  if (withBalance.length === 0) {
    log("Nothing to sweep.");
    return;
  }

  // Sweep in waves
  let swept = 0;
  let failed = 0;
  let recovered = 0n;

  for (let w = 0; w < withBalance.length; w += TX_WAVE) {
    const wave = withBalance.slice(w, w + TX_WAVE);
    await Promise.all(wave.map(async (agent) => {
      try {
        const account = privateKeyToAccount(agent.privateKey as `0x${string}`);
        const amt = (Number(agent.balance) / 1e6).toFixed(6);
        
        const prep = await safeFetch(`${LIGHTHOUSE}/send/prepare`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ from: agent.eoa, to: targetEoa, amount: amt }),
        });
        if (!prep?.ok) { failed++; return; }

        const sig = await account.signMessage({ message: { raw: prep.userOpHash as `0x${string}` } });
        const exec = await safeFetch(`${LIGHTHOUSE}/send/execute`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId: prep.sessionId, signature: sig }),
        });
        
        if (exec?.ok) {
          swept++;
          recovered += agent.balance;
          appendFileSync("/tmp/sweep-txhashes.txt", `SWEEP ${agent.eoa.slice(0,10)}→${targetEoa.slice(0,10)}: ${exec.txHash}\n`);
        } else {
          failed++;
          if (exec?.error?.includes?.("AA31")) {
            log(`  ⚠ Paymaster still depleted — stopping sweep`);
            process.exit(1);
          }
        }
      } catch { failed++; }
    }));

    if ((w + TX_WAVE) % 100 === 0 || w + TX_WAVE >= withBalance.length) {
      log(`  Swept ${swept}/${withBalance.length} ($${(Number(recovered) / 1e6).toFixed(4)} recovered, ${failed} failed)`);
    }
  }

  log(`\nSWEEP COMPLETE`);
  log(`  Recovered: $${(Number(recovered) / 1e6).toFixed(4)} from ${swept} agents`);
  log(`  Failed: ${failed}`);
  log(`  Remaining: ${withBalance.length - swept - failed} unchecked`);
}

main().catch(e => { log(`FATAL: ${e.message}`); process.exit(1); });
