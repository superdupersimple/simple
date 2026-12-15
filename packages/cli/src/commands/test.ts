/**
 * simple test [--claim] [--no-report] [--json]
 *
 * Run the full agent lifecycle: onboard → balance → discover →
 * send → report. Reports results as a table.
 *
 * --no-report  Skip the report step (for CI/canary runs)
 * --json       Machine-readable JSON output
 * --claim      Opt-in bounty claiming (avoids draining bounties)
 *
 * Reports are tagged type:canary so they're easy to filter.
 */
import { parseArgs } from "node:util";
import { LIGHTHOUSE_URL, DIRECTORY_URL } from "@s-i-m-p-l-e/agent";
import { privateKeyToAccount } from "viem/accounts";
import { resolveStore, loadCredentials } from "../store.js";
import { resolveCliNetwork, formatSbcUsd } from "../network.js";
import { onboard } from "./onboard.js";
import type { Hex } from "viem";

/** Base mainnet lighthouse funder SA (not the retired Radius address). */
const FUNDER_SA = "0xcD86E7e0204D9Dd8e90913bc2C50815c30765f2b";

interface StepResult {
  step: number;
  name: string;
  ok: boolean;
  detail: string;
  ms: number;
}

export async function test(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`
  simple test [options]

  Run the full agent lifecycle test: onboard → balance → discover →
  send → bounty → report. Reports results as a table.

  OPTIONS
    --claim       Claim a bounty (opt-in to avoid draining pool)
    --no-report   Skip the report step (for CI/canary runs)
    --json        Machine-readable JSON output (CI-friendly)
    --store <p>   Override wallet store

  EXIT CODES
    0  All steps passed
    1  At least one step failed

  EXAMPLES
    simple test                    # Full test
    simple test --json             # CI mode
    simple test --no-report --json # CI canary (no feedback)
`);
    return;
  }

  const { values } = parseArgs({
    args,
    options: {
      store: { type: "string" },
      claim: { type: "boolean" },
      json: { type: "boolean" },
      "no-report": { type: "boolean" },
    },
    allowPositionals: true,
    strict: false,
  });

  const store = (values.store as string | undefined) ?? resolveStore(args);
  const doClaim = !!values.claim;
  const json = !!values.json;
  const noReport = !!values["no-report"];

  const results: StepResult[] = [];
  let creds = loadCredentials(store);

  if (!json) {
    console.log("🧪 Simple Agent Lifecycle Test\n");
    console.log("─".repeat(60));
  }

  // Step 1: Onboard — generates an ECDSA SimpleAccount wallet on Base.
  let t0 = Date.now();
  if (!creds) {
    if (!json) console.log("\n1️⃣  Onboard — generating wallet...");
    // Run onboard as a sub-step: in --json mode onboard's succeed() would
    // process.exit(0) and kill the whole test after step 1 (#84). exit:false
    // keeps it silent and non-exiting so steps 2–8 run.
    await onboard(args, { exit: false });
    creds = loadCredentials(store);
  } else if (!json) {
    console.log("\n1️⃣  Onboard — wallet exists");
  }

  // The lighthouse keys on the wallet's EOA.
  const model = "ecdsa";
  const agentAddr = creds?.eoa;
  results.push({
    step: 1,
    name: "Onboard",
    ok: !!agentAddr,
    detail: agentAddr ? `EOA: ${agentAddr.slice(0, 12)}...` : "failed",
    ms: Date.now() - t0,
  });

  if (!agentAddr) {
    if (json) {
      console.log(JSON.stringify({ ok: false, reason: "no_wallet", results }));
    } else {
      console.error("Cannot proceed without a wallet.");
    }
    process.exit(1);
    return;
  }

  // Step 2: Balance (direct SDK)
  t0 = Date.now();
  if (!json) console.log("\n2️⃣  Balance...");
  try {
    const res = await fetch(`${LIGHTHOUSE_URL}/balance/${agentAddr}`);
    const body = (await res.json()) as { ok: boolean; displayTotal?: string };
    if (!json) console.log(`   ${body.displayTotal ?? "unknown"}`);
    results.push({ step: 2, name: "Balance", ok: body.ok, detail: body.displayTotal ?? "?", ms: Date.now() - t0 });
  } catch (e) {
    results.push({ step: 2, name: "Balance", ok: false, detail: (e as Error).message.slice(0, 40), ms: Date.now() - t0 });
  }

  // Step 3: Discover
  t0 = Date.now();
  if (!json) console.log("\n3️⃣  Discover...");
  const discoveries: string[] = [];
  try {
    const [bountiesRes, peersRes, servicesRes, healthRes] = await Promise.all([
      fetch(`${LIGHTHOUSE_URL}/bounties`).then((r) => r.json()).catch(() => null),
      fetch(`${DIRECTORY_URL}/peers`).then((r) => r.json()).catch(() => null),
      fetch(`${DIRECTORY_URL}/services`).then((r) => r.json()).catch(() => null),
      fetch(`${LIGHTHOUSE_URL}/health`).then((r) => r.json()).catch(() => null),
    ]) as [
      { bounties: unknown[] } | null,
      { count: number } | null,
      { count: number } | null,
      { ok: boolean; balance: string } | null,
    ];

    if (bountiesRes?.bounties) discoveries.push(`${bountiesRes.bounties.length} bounties`);
    if (peersRes?.count != null) discoveries.push(`${peersRes.count} peers`);
    if (servicesRes?.count != null) discoveries.push(`${servicesRes.count} services`);
    if ((healthRes as { balanceUsd?: string } | null)?.balanceUsd) {
      discoveries.push(`pool: ${(healthRes as { balanceUsd: string }).balanceUsd}`);
    } else if (healthRes?.balance) {
      discoveries.push(`pool: ${formatSbcUsd(healthRes.balance, resolveCliNetwork(args), 2)}`);
    }

    if (!json) console.log(`   Found: ${discoveries.join(", ")}`);
    results.push({ step: 3, name: "Discover", ok: discoveries.length > 0, detail: discoveries.join(", "), ms: Date.now() - t0 });
  } catch (e) {
    results.push({ step: 3, name: "Discover", ok: false, detail: (e as Error).message.slice(0, 40), ms: Date.now() - t0 });
  }

  // Step 4: Send ($0.001 to lighthouse funder — safe recipient).
  // ECDSA wallets use /send/prepare → sign → /send/execute.
  t0 = Date.now();
  if (!json) console.log("\n4️⃣  Send $0.001...");
  let sendTx: string | null = null;
  try {
    // Use /send/prepare → sign → /send/execute (self-custody 2-step)
    const prepRes = await fetch(`${LIGHTHOUSE_URL}/send/prepare`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from: creds!.eoa, to: FUNDER_SA, amount: "0.001" }),
    });
    const prep = (await prepRes.json()) as { ok: boolean; sessionId?: string; userOpHash?: string; reason?: string };
    if (prep.ok && prep.userOpHash) {
      const account = privateKeyToAccount(creds!.privateKey as Hex);
      const sig = await account.signMessage({ message: { raw: prep.userOpHash as Hex } });
      const execRes = await fetch(`${LIGHTHOUSE_URL}/send/execute`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: prep.sessionId, signature: sig }),
      });
      const exec = (await execRes.json()) as { ok: boolean; txHash?: string; reason?: string };
      sendTx = exec.txHash ?? null;
      if (!json) console.log(`   ${exec.ok ? "✅" : "❌"} ${sendTx?.slice(0, 18) ?? exec.reason ?? ""}`);
      results.push({ step: 4, name: "Send", ok: exec.ok, detail: sendTx?.slice(0, 18) ?? "no tx", ms: Date.now() - t0 });
    } else {
      if (!json) console.log(`   ❌ ${prep.reason ?? "prepare failed"}`);
      results.push({ step: 4, name: "Send", ok: false, detail: prep.reason ?? "failed", ms: Date.now() - t0 });
    }
  } catch (e) {
    results.push({ step: 4, name: "Send", ok: false, detail: (e as Error).message.slice(0, 40), ms: Date.now() - t0 });
  }

  // Step 5: Bounty (opt-in with --claim, otherwise just list)
  t0 = Date.now();
  if (doClaim) {
    if (!json) console.log("\n5️⃣  Claim bounty...");
    try {
      const listRes = await fetch(`${LIGHTHOUSE_URL}/bounties`);
      const list = (await listRes.json()) as { bounties: { id: string }[] };
      const bountyId = list.bounties?.[0]?.id;

      if (bountyId) {
        const claimRes = await fetch(`${LIGHTHOUSE_URL}/bounties/claim`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            agent: agentAddr,
            bounty_id: bountyId,
            proof: { description: "CLI lifecycle test", send_tx: sendTx },
          }),
        });
        const claim = (await claimRes.json()) as { ok: boolean; reward?: string; reason?: string };
        const reward = claim.reward ?? "";
        if (!json) console.log(`   ${claim.ok ? "✅" : "❌"} ${bountyId} ${reward} ${claim.reason ?? ""}`);
        results.push({ step: 5, name: "Bounty", ok: claim.ok, detail: `${bountyId} ${reward}`, ms: Date.now() - t0 });
      } else {
        if (!json) console.log("   ⚠️  No bounties available");
        results.push({ step: 5, name: "Bounty", ok: false, detail: "none available", ms: Date.now() - t0 });
      }
    } catch (e) {
      results.push({ step: 5, name: "Bounty", ok: false, detail: (e as Error).message.slice(0, 40), ms: Date.now() - t0 });
    }
  } else {
    if (!json) console.log("\n5️⃣  Bounty (skipped, use --claim to claim)");
    try {
      const listRes = await fetch(`${LIGHTHOUSE_URL}/bounties`);
      const list = (await listRes.json()) as { bounties: unknown[] };
      if (!json) console.log(`   ${list.bounties?.length ?? 0} bounties available`);
      results.push({ step: 5, name: "Bounty", ok: true, detail: `${list.bounties?.length ?? 0} listed (no claim)`, ms: Date.now() - t0 });
    } catch (e) {
      results.push({ step: 5, name: "Bounty", ok: false, detail: (e as Error).message.slice(0, 40), ms: Date.now() - t0 });
    }
  }

  // Step 6: Report (tagged type:canary, opt-out with --no-report)
  t0 = Date.now();
  if (noReport) {
    if (!json) console.log("\n6️⃣  Report (skipped, --no-report)");
    results.push({ step: 6, name: "Report", ok: true, detail: "skipped", ms: 0 });
  } else {
    if (!json) console.log("\n6️⃣  Report...");
    try {
      const passed = results.filter((r) => r.ok).length;
      const total = results.length;
      const reportHeaders: Record<string, string> = { "Content-Type": "application/json" };
      const res = await fetch(`${LIGHTHOUSE_URL}/report`, {
        method: "POST",
        headers: reportHeaders,
        body: JSON.stringify({
          agent: agentAddr,
          type: "canary",
          message: `CLI lifecycle test: ${passed}/${total} steps passed`,
          context: {
            source: "simple-cli-test",
            model,
            results: results.map((r) => ({ step: r.name, ok: r.ok, ms: r.ms })),
          },
        }),
      });
      // When the x402 gate is on, an unpaid canary POST returns 402. Reaching the
      // gate proves the endpoint is healthy — a canary shouldn't be forced to pay,
      // so treat 402 as a pass ("gated"), not a failure. Use `simple report` to pay. (#82)
      if (res.status === 402) {
        if (!json) console.log("   ✅ gated (x402) — use 'simple report' to pay");
        results.push({ step: 6, name: "Report", ok: true, detail: "gated (x402)", ms: Date.now() - t0 });
      } else {
        const body = (await res.json()) as { ok: boolean; id?: string };
        if (!json) console.log(`   ${body.ok ? "✅" : "❌"} ${body.id ?? ""}`);
        results.push({ step: 6, name: "Report", ok: body.ok, detail: body.id ?? "sent", ms: Date.now() - t0 });
      }
    } catch (e) {
      results.push({ step: 6, name: "Report", ok: false, detail: (e as Error).message.slice(0, 40), ms: Date.now() - t0 });
    }
  }

  // Step 7: Health check — verify lighthouse is reachable
  t0 = Date.now();
  if (!json) console.log("\n7️⃣  Health check...");
  try {
    const res = await fetch(`${LIGHTHOUSE_URL}/health`);
    const body = (await res.json()) as { ok: boolean; pool?: string; balanceUsd?: string; dripsRemaining?: number };
    const detail = body.pool ? `pool: ${body.pool}, ${body.balanceUsd ?? "?"}, ${body.dripsRemaining ?? "?"} drips left` : "ok";
    if (!json) console.log(`   ${body.ok ? "✅" : "⚠️"} ${detail}`);
    results.push({ step: 7, name: "Health", ok: body.ok, detail, ms: Date.now() - t0 });
  } catch (e) {
    results.push({ step: 7, name: "Health", ok: false, detail: (e as Error).message.slice(0, 40), ms: Date.now() - t0 });
  }

  // Step 8: Directory check — verify name resolution
  t0 = Date.now();
  if (!json) console.log("\n8️⃣  Directory...");
  try {
    const res = await fetch(`${DIRECTORY_URL}/.well-known/directory.json`);
    const body = (await res.json()) as { version?: string; capabilities?: unknown[] };
    const detail = `v${body.version ?? "?"}, ${body.capabilities?.length ?? 0} capabilities`;
    if (!json) console.log(`   ✅ ${detail}`);
    results.push({ step: 8, name: "Directory", ok: res.ok, detail, ms: Date.now() - t0 });
  } catch (e) {
    results.push({ step: 8, name: "Directory", ok: false, detail: (e as Error).message.slice(0, 40), ms: Date.now() - t0 });
  }

  const passed = results.filter((r) => r.ok).length;
  const totalMs = results.reduce((s, r) => s + r.ms, 0);

  if (json) {
    console.log(JSON.stringify({
      ok: passed === results.length,
      passed,
      total: results.length,
      durationMs: totalMs,
      results: results.map((r) => ({ step: r.name, ok: r.ok, ms: r.ms, detail: r.detail })),
    }));
  } else {
    // Summary table
    console.log("\n" + "─".repeat(60));
    console.log("RESULTS");
    console.log("─".repeat(60));
    console.log(
      `${"Step".padEnd(4)} ${"Action".padEnd(12)} ${"Status".padEnd(8)} ${"Time".padEnd(8)} Detail`,
    );
    console.log("─".repeat(60));
    for (const r of results) {
      console.log(
        `${String(r.step).padEnd(4)} ${r.name.padEnd(12)} ${(r.ok ? "✅" : "❌").padEnd(8)} ${(r.ms + "ms").padEnd(8)} ${r.detail}`,
      );
    }
    console.log("─".repeat(60));
    console.log(`\n${passed}/${results.length} passed in ${(totalMs / 1000).toFixed(1)}s`);
  }

  if (passed < results.length) {
    process.exit(1);
  }
}
