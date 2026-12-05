/**
 * simple swarm spawn <n> --each <amount> [--json]
 * simple swarm drain [--json]
 * simple swarm list [--json]
 *
 * Manage a swarm of child agent wallets from a parent wallet.
 * Children are stored in <store>/children/ as individual JSON files.
 */
import { parseArgs } from "node:util";
import { generateWallet, sendSbc, sendBatch, deriveSmartAccount, LIGHTHOUSE_URL, type AgentCredentials } from "@s-i-m-p-l-e/agent";
import { resolveStore, loadCredentials, saveCredentials } from "../store.js";
import { fail, succeed } from "../output.js";
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, chmodSync } from "node:fs";
import { join } from "node:path";
import type { Hex } from "viem";

function childDir(store: string): string {
  return join(store, "children");
}

function saveChild(store: string, creds: AgentCredentials, index: number): void {
  const dir = childDir(store);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `child-${index}.json`);
  writeFileSync(path, JSON.stringify(creds, null, 2), { mode: 0o600 });
  chmodSync(path, 0o600);
}

function loadChildren(store: string): AgentCredentials[] {
  const dir = childDir(store);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf-8")) as AgentCredentials);
}

export async function swarm(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`
  simple swarm spawn <n> --each <amount>  Generate + fund n child agents
  simple swarm drain                      Sweep all children → parent
  simple swarm list                       List children and balances

  OPTIONS
    --each <amount>  Dollar amount per child (spawn only)
    --store <path>   Override wallet store
    --json           Machine-readable JSON output
`);
    return;
  }
  const { values, positionals } = parseArgs({
    args,
    options: {
      store: { type: "string" },
      each: { type: "string" },
      json: { type: "boolean" },
    },
    allowPositionals: true,
    strict: false,
  });
  const json = !!values.json;
  const store = (values.store as string | undefined) ?? resolveStore(args);
  const subcommand = positionals[0];

  if (!subcommand || subcommand === "help") {
    if (json) fail(json, "Usage: simple swarm <spawn|drain|list>");
    console.log(`
  simple swarm spawn <n> --each <amount>   Generate n child wallets, batch-fund them
  simple swarm drain                       Sweep all children back to parent
  simple swarm list                        List child wallets and balances
`);
    return;
  }

  if (subcommand === "spawn") return spawnChildren(positionals, values, store, json);
  if (subcommand === "drain") return drainChildren(store, json);
  if (subcommand === "list") return listChildren(store, json);

  fail(json, `Unknown swarm subcommand: ${subcommand}`);
}

async function spawnChildren(
  positionals: string[],
  values: Record<string, unknown>,
  store: string,
  json: boolean,
): Promise<void> {
  const parent = loadCredentials(store);
  if (!parent) fail(json, "No parent wallet. Run 'simple onboard' first.");

  const count = parseInt(positionals[1] ?? "0", 10);
  const each = values.each as string | undefined;

  if (!count || count < 1 || count > 50) fail(json, "Usage: simple swarm spawn <n> --each <amount> (1-50)");
  if (!each) fail(json, "Missing --each <amount> (dollars per child)");

  if (!json) console.log(`🐝 Spawning ${count} children, $${each} each\n`);

  // Generate children
  const children: AgentCredentials[] = [];
  const existingChildren = loadChildren(store);
  const startIdx = existingChildren.length;

  if (!json) console.log(`   Generating ${count} wallets...`);
  for (let i = 0; i < count; i++) {
    const child = await generateWallet();
    children.push(child);
    saveChild(store, child, startIdx + i);
  }

  if (!json) console.log(`   ✅ ${count} wallets generated`);

  // Register all children
  if (!json) console.log(`\n   Registering...`);
  let registered = 0;
  for (const child of children) {
    try {
      const res = await fetch(`${LIGHTHOUSE_URL}/agent/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ address: child.eoa }),
      });
      const body = (await res.json()) as { ok: boolean };
      if (body.ok) registered++;
    } catch { /* continue */ }
  }
  if (!json) console.log(`   ✅ ${registered}/${count} registered`);

  // Fund children from parent's SA using SDK sendBatch (#75)
  // Parent signs directly — no grants or lighthouse propose needed.
  if (!json) console.log(`\n   Funding from parent SA...`);
  const eachMicro = BigInt(Math.round(parseFloat(each!) * 1e6));

  // Derive each child's SA for the transfer destination
  const batchRecipients: { to: Hex; amount: bigint }[] = [];
  for (const child of children) {
    const childSA = await deriveSmartAccount(child.eoa as Hex);
    batchRecipients.push({ to: childSA as Hex, amount: eachMicro });
  }

  let funded = 0;
  let fundingError: string | undefined;
  try {
    const batchResult = await sendBatch(parent!, batchRecipients);
    funded = batchResult.succeeded;
    if (batchResult.succeeded === 0) {
      fundingError = batchResult.results[0]?.error ?? "batch send failed — check parent balance";
    }
  } catch (e) {
    fundingError = (e as Error).message.slice(0, 100);
    // Fallback: try funding one-by-one via sendSbc
    if (!json) console.log(`   ⚠️  Batch failed, trying one-by-one...`);
    for (let i = 0; i < batchRecipients.length; i++) {
      try {
        await sendSbc(parent!, batchRecipients[i].to, batchRecipients[i].amount);
        funded++;
        if (!json) console.log(`   ${children[i].eoa.slice(0, 12)}... ✅`);
      } catch (e2) {
        if (!json) console.log(`   ${children[i].eoa.slice(0, 12)}... ❌ ${(e2 as Error).message.slice(0, 40)}`);
      }
    }
    if (funded > 0) fundingError = undefined;
  }

  if (!json) {
    if (funded === count) {
      console.log(`   ✅ Funded ${funded}/${count}`);
    } else {
      console.log(`   ⚠️  Funded ${funded}/${count}${fundingError ? `: ${fundingError}` : ""}`);
    }
  }

  const result = {
    spawned: count,
    registered,
    funded,
    children: children.map((c) => ({ eoa: c.eoa, smartAccount: c.smartAccount })),
    ...(fundingError ? { fundingError } : {}),
  };

  if (funded === 0 && count > 0) {
    if (json) {
      console.log(JSON.stringify({ ok: false, ...result }));
    } else {
      console.error(`\n❌ Swarm: ${count} wallets created but 0 funded!`);
      console.error(`   Reason: ${fundingError ?? "unknown — check parent balance"}`);
      console.error(`   Children stored in ${childDir(store)}/ (unfunded)`);
    }
    process.exit(1);
  }

  succeed(json, result);

  if (!json) {
    if (funded === count) {
      console.log(`\n🐝 Swarm: ${count} spawned, ${registered} registered, ${funded} funded`);
    } else {
      console.log(`\n⚠️  Swarm: ${count} spawned, ${registered} registered, ${funded}/${count} funded`);
    }
    console.log(`   Children stored in ${childDir(store)}/`);
    // Alpha security note (#79): unlike the parent wallet (OS keychain when available),
    // child keys are plaintext JSON on disk (0600). Secure or delete them after use.
    console.log(`   🔐 Child keys are stored as plaintext JSON (0600). Secure or 'simple swarm drain' + delete after use.`);
  }
}

async function drainChildren(store: string, json: boolean): Promise<void> {
  const parent = loadCredentials(store);
  if (!parent) fail(json, "No parent wallet. Run 'simple onboard' first.");

  const children = loadChildren(store);
  if (children.length === 0) {
    succeed(json, { drained: 0, children: [] });
    if (!json) console.log("🐝 No children to drain.");
    return;
  }

  if (!json) console.log(`🐝 Draining ${children.length} children → parent SA\n`);

  const results: { eoa: string; ok: boolean; amount?: string; error?: string }[] = [];

  for (const child of children) {
    try {
      // Check balance first
      const balRes = await fetch(`${LIGHTHOUSE_URL}/balance/${child.eoa}`);
      const bal = (await balRes.json()) as { ok: boolean; balances?: { sa: string; eoa: string } };
      const saBalance = Number(bal.balances?.sa ?? "0");
      const eoaBalance = Number(bal.balances?.eoa ?? "0");

      if (saBalance === 0 && eoaBalance === 0) {
        results.push({ eoa: child.eoa, ok: true, amount: "0" });
        if (!json) console.log(`   ${child.eoa.slice(0, 12)}... $0.00 (empty)`);
        continue;
      }

      // Send SA balance back to parent using SDK sendSbc (#80)
      // Child holds the key, so it signs directly — no grants/sponsor needed.
      if (saBalance > 0) {
        const amount = BigInt(saBalance);
        try {
          const result = await sendSbc(child, parent!.smartAccount as Hex, amount);
          const amt = `$${(saBalance / 1e6).toFixed(4)}`;
          results.push({ eoa: child.eoa, ok: result.confirmed, amount: saBalance.toString() });
          if (!json) console.log(`   ${child.eoa.slice(0, 12)}... ${amt} ${result.confirmed ? "✅" : "⏳ pending"}`);
        } catch (e) {
          // Fallback: try lighthouse prepare/sign/execute
          if (!json) console.log(`   ${child.eoa.slice(0, 12)}... direct failed, trying lighthouse...`);
          try {
            const prepRes = await fetch(`${LIGHTHOUSE_URL}/send/prepare`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                from: child.eoa,
                to: parent!.eoa,
                amount: (saBalance / 1e6).toFixed(6),
              }),
            });
            const prep = (await prepRes.json()) as { ok: boolean; sessionId?: string; userOpHash?: string; reason?: string };

            if (prep.ok && prep.userOpHash) {
              const { privateKeyToAccount } = await import("viem/accounts");
              const account = privateKeyToAccount(child.privateKey as Hex);
              const sig = await account.signMessage({ message: { raw: prep.userOpHash as Hex } });

              const execRes = await fetch(`${LIGHTHOUSE_URL}/send/execute`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ sessionId: prep.sessionId, signature: sig }),
              });
              const exec = (await execRes.json()) as { ok: boolean; txHash?: string };
              const amt = `$${(saBalance / 1e6).toFixed(4)}`;
              results.push({ eoa: child.eoa, ok: exec.ok, amount: saBalance.toString() });
              if (!json) console.log(`   ${child.eoa.slice(0, 12)}... ${amt} ${exec.ok ? "✅ (lighthouse)" : "❌"}`);
            } else {
              results.push({ eoa: child.eoa, ok: false, error: prep.reason ?? "prepare failed" });
              if (!json) console.log(`   ${child.eoa.slice(0, 12)}... ❌ ${prep.reason ?? "prepare failed"}`);
            }
          } catch (e2) {
            results.push({ eoa: child.eoa, ok: false, error: (e as Error).message.slice(0, 50) });
            if (!json) console.log(`   ${child.eoa.slice(0, 12)}... ❌ ${(e as Error).message.slice(0, 40)}`);
          }
        }
      }
    } catch (e) {
      results.push({ eoa: child.eoa, ok: false, error: (e as Error).message.slice(0, 50) });
      if (!json) console.log(`   ${child.eoa.slice(0, 12)}... ❌ ${(e as Error).message.slice(0, 40)}`);
    }
  }

  // Count only children that actually moved funds — empty wallets don't count (#80)
  const drained = results.filter((r) => r.ok && Number(r.amount ?? 0) > 0).length;
  const skipped = results.filter((r) => r.ok && Number(r.amount ?? 0) === 0).length;
  const failed = results.filter((r) => !r.ok).length;
  const totalAmount = results.reduce((s, r) => s + (r.ok ? Number(r.amount ?? 0) : 0), 0);

  succeed(json, { drained, skipped, failed, total: children.length, totalAmount, results });

  if (!json) {
    console.log(`\n🐝 Drained ${drained}/${children.length} children`);
    if (skipped > 0) console.log(`   ${skipped} already empty`);
    if (failed > 0) console.log(`   ${failed} failed`);
    if (totalAmount > 0) console.log(`   Total: $${(totalAmount / 1e6).toFixed(4)}`);
  }
}

async function listChildren(store: string, json: boolean): Promise<void> {
  const children = loadChildren(store);

  if (children.length === 0) {
    succeed(json, { count: 0, children: [] });
    if (!json) console.log("🐝 No children. Run 'simple swarm spawn <n> --each <amt>'.");
    return;
  }

  if (!json) console.log(`🐝 ${children.length} children\n`);

  const childData: { eoa: string; smartAccount: string; balance?: string }[] = [];

  for (const child of children) {
    let balance = "?";
    try {
      const res = await fetch(`${LIGHTHOUSE_URL}/balance/${child.eoa}`);
      const b = (await res.json()) as { ok: boolean; displayTotal?: string };
      balance = b.displayTotal ?? "?";
    } catch { /* ignore */ }

    childData.push({ eoa: child.eoa, smartAccount: child.smartAccount, balance });
    if (!json) console.log(`   ${child.eoa.slice(0, 14)}... SA: ${child.smartAccount.slice(0, 14)}... ${balance}`);
  }

  succeed(json, { count: children.length, children: childData });
}
