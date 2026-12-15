/**
 * simple swarm spawn <n> --each <amount> [--network testnet] [--json]
 * simple swarm drain [--network testnet] [--json]
 * simple swarm list [--network testnet] [--json]
 *
 * Manage a swarm of child agent wallets from a parent wallet.
 * ECDSA SimpleAccount children in <store>/children/*.json, funded/drained
 * via the relay (sendBatch/sendSbc) with a lighthouse fallback. Works the same
 * on Base mainnet and Base Sepolia testnet.
 */
import { parseArgs } from "node:util";
import {
  generateWallet,
  sendSbc,
  sendBatch,
  deriveSmartAccount,
  LIGHTHOUSE_URL,
  rawToMicro,
  formatRawUsd,
  type AgentCredentials,
} from "@s-i-m-p-l-e/agent";
import { resolveStore, loadCredentials } from "../store.js";
import { fail, succeed } from "../output.js";
import { resolveCliNetwork, formatSbcUsd } from "../network.js";
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { type Hex } from "viem";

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
    .filter((f) => f.endsWith(".json") && f.startsWith("child-"))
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
    --each <amount>     Dollar amount per child (spawn only)
    --network <net>     mainnet (default) | testnet (Base Sepolia)
    --store <path>      Override wallet store
    --json              Machine-readable JSON output
`);
    return;
  }
  const { values, positionals } = parseArgs({
    args,
    options: {
      store: { type: "string" },
      each: { type: "string" },
      network: { type: "string" },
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

// ── ECDSA swarm (Base) ────────────────────────────────────────────────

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

  if (!json) console.log(`\n   Funding from parent SA...`);
  const eachMicro = BigInt(Math.round(parseFloat(each!) * 1e6));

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
      const balRes = await fetch(`${LIGHTHOUSE_URL}/balance/${child.eoa}`);
      const bal = (await balRes.json()) as { ok: boolean; balances?: { sa: string; eoa: string } };
      const saBalance = Number(bal.balances?.sa ?? "0");
      const eoaBalance = Number(bal.balances?.eoa ?? "0");

      if (saBalance === 0 && eoaBalance === 0) {
        results.push({ eoa: child.eoa, ok: true, amount: "0" });
        if (!json) console.log(`   ${child.eoa.slice(0, 12)}... $0.00 (empty)`);
        continue;
      }

      if (saBalance > 0) {
        const chainId = child.chain?.id ?? 8453;
        const amountMicro = rawToMicro(BigInt(Math.trunc(saBalance)), chainId);
        const amt = `$${formatRawUsd(BigInt(Math.trunc(saBalance)), chainId, 4)}`;
        const dollars = formatRawUsd(BigInt(Math.trunc(saBalance)), chainId, 6);
        try {
          const result = await sendSbc(child, parent!.smartAccount as Hex, amountMicro);
          results.push({ eoa: child.eoa, ok: result.confirmed, amount: saBalance.toString() });
          if (!json) console.log(`   ${child.eoa.slice(0, 12)}... ${amt} ${result.confirmed ? "✅" : "⏳ pending"}`);
        } catch (e) {
          if (!json) console.log(`   ${child.eoa.slice(0, 12)}... direct failed, trying lighthouse...`);
          try {
            const prepRes = await fetch(`${LIGHTHOUSE_URL}/send/prepare`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                from: child.eoa,
                to: parent!.eoa,
                amount: dollars,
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
              results.push({ eoa: child.eoa, ok: exec.ok, amount: saBalance.toString() });
              if (!json) console.log(`   ${child.eoa.slice(0, 12)}... ${amt} ${exec.ok ? "✅ (lighthouse)" : "❌"}`);
            } else {
              results.push({ eoa: child.eoa, ok: false, error: prep.reason ?? "prepare failed" });
              if (!json) console.log(`   ${child.eoa.slice(0, 12)}... ❌ ${prep.reason ?? "prepare failed"}`);
            }
          } catch {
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

  const drained = results.filter((r) => r.ok && Number(r.amount ?? 0) > 0).length;
  const skipped = results.filter((r) => r.ok && Number(r.amount ?? 0) === 0).length;
  const failed = results.filter((r) => !r.ok).length;
  const totalAmount = results.reduce((s, r) => s + (r.ok ? Number(r.amount ?? 0) : 0), 0);

  succeed(json, { drained, skipped, failed, total: children.length, totalAmount, results });

  if (!json) {
    const net = resolveCliNetwork([]);
    console.log(`\n🐝 Drained ${drained}/${children.length} children`);
    if (skipped > 0) console.log(`   ${skipped} already empty`);
    if (failed > 0) console.log(`   ${failed} failed`);
    if (totalAmount > 0) console.log(`   Total: ${formatSbcUsd(totalAmount, net)}`);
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
