/**
 * simple discover [--json]
 */
import { parseArgs } from "node:util";
import { LIGHTHOUSE_URL, DIRECTORY_URL } from "@s-i-m-p-l-e/agent";
import { succeed } from "../output.js";
import { resolveCliNetwork, formatSbcUsd } from "../network.js";

export async function discover(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`
  simple discover [options]

  Explore the network: faucet pool, bounties, peers, and services.

  OPTIONS
    --json  Machine-readable JSON output

  EXAMPLES
    simple discover
    simple discover --json
`);
    return;
  }
  const { values } = parseArgs({
    args,
    options: { json: { type: "boolean" } },
    allowPositionals: true,
    strict: false,
  });
  const json = !!values.json;

  const result: Record<string, unknown> = {};

  // Health
  let anyDown = false;
  try {
    const res = await fetch(`${LIGHTHOUSE_URL}/health`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const h = (await res.json()) as { ok: boolean; balance: string; balanceUsd?: string; dripAmount: string; dripsRemaining?: number; pool?: string };
    const net = resolveCliNetwork(args);
    result.lighthouse = { pool: h.balance, drip: h.dripAmount, dripsRemaining: h.dripsRemaining };
    if (!json) {
      console.log(`🏦 Lighthouse`);
      console.log(`   Pool:   ${h.balanceUsd ?? formatSbcUsd(h.balance, net, 2)}`);
      console.log(`   Drip:   ${formatSbcUsd(h.dripAmount, net)}`);
      console.log(`   Remaining: ${h.dripsRemaining ?? "?"} drips`);
    }
  } catch (e) {
    result.lighthouse = { error: (e as Error).message };
    anyDown = true;
    if (!json) console.log("   ⚠️  Lighthouse unreachable");
  }

  // Bounties
  try {
    const res = await fetch(`${LIGHTHOUSE_URL}/bounties`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const b = (await res.json()) as { bounties: { id: string; description: string; reward: string }[] };
    result.bounties = b.bounties ?? [];
    if (!json) {
      console.log(`\n🎯 Bounties (${b.bounties?.length ?? 0})`);
      for (const bounty of b.bounties ?? []) {
        console.log(`   ${bounty.id}: ${bounty.description} → $${(Number(bounty.reward) / 1e6).toFixed(4)}`);
      }
    }
  } catch (e) {
    result.bounties = { error: (e as Error).message };
    anyDown = true;
    if (!json) console.log("\n   ⚠️  Bounties unavailable");
  }

  // Peers
  try {
    const res = await fetch(`${DIRECTORY_URL}/peers`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const p = (await res.json()) as { count: number; peers?: unknown[] };
    result.peers = { count: p.count, peers: p.peers };
    if (!json) console.log(`\n👥 Peers: ${p.count}`);
  } catch (e) {
    result.peers = { error: (e as Error).message };
    anyDown = true;
    if (!json) console.log("\n   ⚠️  Peers unavailable");
  }

  // Services
  try {
    const res = await fetch(`${DIRECTORY_URL}/services`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const s = (await res.json()) as { count: number; services?: { name: string; category: string }[] };
    result.services = { count: s.count, services: s.services };
    if (!json) {
      console.log(`\n🛠  Services: ${s.count}`);
      for (const svc of (s.services ?? []).slice(0, 5)) {
        console.log(`   ${svc.name} [${svc.category}]`);
      }
      if ((s.services?.length ?? 0) > 5) console.log(`   ... and ${s.count - 5} more`);
    }
  } catch (e) {
    result.services = { error: (e as Error).message };
    anyDown = true;
    if (!json) console.log("\n   ⚠️  Services unavailable");
  }

  if (json) {
    succeed(json, { ...result, ok: !anyDown });
  } else {
    succeed(json, result);
    console.log("");
  }
  if (anyDown) process.exit(1);
}
