/**
 * simple swarm spawn <n> --each <amount> [--network testnet] [--json]
 * simple swarm drain [--network testnet] [--json]
 * simple swarm list [--network testnet] [--json]
 *
 * Manage a swarm of child agent wallets from a parent wallet.
 * Mainnet (PQ parent): PQ (ML-DSA-87) children, gasless sponsored funding (#198)
 * Mainnet (legacy ECDSA parent): ECDSA children in <store>/children/*.json
 * Testnet: PQ (ML-DSA-87) children in <store>/children/pq-child-N/ (#193)
 */
import { parseArgs } from "node:util";
import { generateWallet, sendSbc, sendBatch, deriveSmartAccount, LIGHTHOUSE_URL, type AgentCredentials } from "@s-i-m-p-l-e/agent";
import { resolveStore, loadCredentials } from "../store.js";
import { fail, succeed } from "../output.js";
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { formatUnits, encodeFunctionData, erc20Abi, getAddress, type Hex, type Address } from "viem";
import { generateMnemonic, english } from "viem/accounts";
import { resolveCliNetwork, badge, netFields, TESTNET, MAINNET } from "../network.js";
import { loadPqWallet, savePqWallet, type PqStoredWallet } from "../pq-store.js";
import {
  createPqWallet,
  walletFromPqKeys,
  sendPqSbc,
  getPqBalance,
  fundPqNative,
  resolveTestnetSubmitterKey,
  TESTNET_DOGFOOD_KEY,
  deriveRadiusWallet,
  deriveAuthKey,
  pqSendSponsored,
  RADIUS_MAINNET,
} from "../pq/index.js";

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

function pqChildDir(store: string, index: number): string {
  return join(childDir(store), `pq-child-${index}`);
}

function savePqChild(store: string, wallet: PqStoredWallet, index: number): void {
  savePqWallet(pqChildDir(store, index), wallet);
}

function loadPqChildren(store: string): PqStoredWallet[] {
  const dir = childDir(store);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.startsWith("pq-child-"))
    .sort()
    .map((f) => loadPqWallet(join(dir, f)))
    .filter((w): w is PqStoredWallet => !!w);
}

function nextPqChildIndex(store: string): number {
  const dir = childDir(store);
  if (!existsSync(dir)) return 0;
  const idxs = readdirSync(dir)
    .filter((f) => f.startsWith("pq-child-"))
    .map((f) => parseInt(f.replace("pq-child-", ""), 10))
    .filter((n) => !Number.isNaN(n));
  return idxs.length === 0 ? 0 : Math.max(...idxs) + 1;
}

export async function swarm(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`
  simple swarm spawn <n> --each <amount>  Generate + fund n child agents
  simple swarm drain                      Sweep all children → parent
  simple swarm list                       List children and balances

  OPTIONS
    --each <amount>     Dollar amount per child (spawn only)
    --network <net>     mainnet (default) | testnet (post-quantum · ML-DSA-87)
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
  const net = resolveCliNetwork(args);
  const subcommand = positionals[0];

  if (!subcommand || subcommand === "help") {
    if (json) fail(json, "Usage: simple swarm <spawn|drain|list>");
    console.log(`
  simple swarm spawn <n> --each <amount>   Generate n child wallets, batch-fund them
  simple swarm drain                       Sweep all children back to parent
  simple swarm list                        List child wallets and balances
  --network testnet                        PQ (ML-DSA-87) swarm on Radius testnet
`);
    return;
  }

  if (net.name === "testnet") {
    if (subcommand === "spawn") return spawnPqChildren(positionals, values, store, json);
    if (subcommand === "drain") return drainPqChildren(store, json);
    if (subcommand === "list") return listPqChildren(store, json);
    fail(json, `Unknown swarm subcommand: ${subcommand}`);
  }

  // Mainnet: a post-quantum parent (the default for new wallets, #198) drives a
  // PQ swarm — ML-DSA-87 children funded/drained by gasless sponsored UserOps.
  // Legacy ECDSA wallets (loadCredentials) keep the original ECDSA swarm path.
  const pqParent = loadPqWallet(store);
  if (pqParent && pqParent.mnemonic) {
    if (subcommand === "spawn") return spawnPqMainnet(positionals, values, store, json);
    if (subcommand === "drain") return drainPqMainnet(store, json);
    if (subcommand === "list") return listPqMainnet(store, json);
    fail(json, `Unknown swarm subcommand: ${subcommand}`);
  }

  if (subcommand === "spawn") return spawnChildren(positionals, values, store, json);
  if (subcommand === "drain") return drainChildren(store, json);
  if (subcommand === "list") return listChildren(store, json);

  fail(json, `Unknown swarm subcommand: ${subcommand}`);
}

// ── Testnet PQ swarm (#193) ───────────────────────────────────────────

async function spawnPqChildren(
  positionals: string[],
  values: Record<string, unknown>,
  store: string,
  json: boolean,
): Promise<void> {
  const parent = loadPqWallet(store);
  if (!parent) fail(json, "No post-quantum parent wallet. Run 'simple onboard --network testnet' first.");

  const count = parseInt(positionals[1] ?? "0", 10);
  const each = values.each as string | undefined;
  if (!count || count < 1 || count > 50) fail(json, "Usage: simple swarm spawn <n> --each <amount> --network testnet (1-50)");
  if (!each) fail(json, "Missing --each <amount> (dollars per child)");
  const eachDollars = parseFloat(each);
  if (!Number.isFinite(eachDollars) || eachDollars <= 0) fail(json, `Invalid --each amount: ${each}`);

  const eachRaw = BigInt(Math.round(eachDollars * 1e6));
  const parentBal = await getPqBalance(parent.smartAccount);
  const needed = eachRaw * BigInt(count);
  if (parentBal < needed) {
    fail(
      json,
      `Parent balance $${formatUnits(parentBal, 6)} < $${formatUnits(needed, 6)} needed for ${count}×$${each}`,
    );
  }

  if (!json) console.log(`🐝 Spawning ${count} PQ children, $${each} each  ${badge(TESTNET)}\n`);

  const startIdx = nextPqChildIndex(store);
  const children: PqStoredWallet[] = [];
  const submitterKey = await resolveTestnetSubmitterKey();
  const funderKey = (process.env.TESTNET_FUNDER_KEY as Hex | undefined) ?? TESTNET_DOGFOOD_KEY;

  if (!json) console.log(`   Generating ${count} ML-DSA-87 wallets...`);
  for (let i = 0; i < count; i++) {
    const pq = await createPqWallet();
    const stored: PqStoredWallet = {
      smartAccount: pq.smartAccount,
      publicKeyHex: pq.publicKeyHex,
      secretKeyHex: pq.secretKeyHex,
      network: "testnet",
      accountModel: "mldsa87",
      createdAt: new Date().toISOString(),
    };
    savePqChild(store, stored, startIdx + i);
    children.push(stored);
  }
  if (!json) console.log(`   ✅ ${count} wallets generated`);

  // Native prefund from dogfood (EP deposit) — parent only sends SBC
  if (!json) console.log(`\n   Prefunding native RUSD (EntryPoint)...`);
  let nativeOk = 0;
  for (const child of children) {
    try {
      await fundPqNative({
        to: child.smartAccount,
        amountWei: 5_000_000_000_000_000n, // 0.005 RUSD
        funderKey,
      });
      nativeOk++;
    } catch (e) {
      if (!json) console.log(`   ⚠️  native fund ${child.smartAccount.slice(0, 10)}… ${(e as Error).message.slice(0, 60)}`);
    }
  }
  if (!json) console.log(`   ✅ Native prefund ${nativeOk}/${count}`);

  if (!json) console.log(`\n   Funding SBC from parent SA...`);
  const parentWallet = await walletFromPqKeys(parent.publicKeyHex, parent.secretKeyHex);
  let funded = 0;
  let fundingError: string | undefined;
  for (const child of children) {
    try {
      await sendPqSbc({
        wallet: parentWallet,
        to: child.smartAccount as Address,
        amountRaw: eachRaw,
        submitterKey,
      });
      funded++;
      if (!json) console.log(`   ${child.smartAccount.slice(0, 12)}… ✅`);
    } catch (e) {
      fundingError = (e as Error).message.slice(0, 120);
      if (!json) console.log(`   ${child.smartAccount.slice(0, 12)}… ❌ ${fundingError}`);
    }
  }

  const result = {
    ...netFields(TESTNET),
    spawned: count,
    funded,
    nativePrefunded: nativeOk,
    children: children.map((c) => ({ smartAccount: c.smartAccount })),
    ...(fundingError && funded < count ? { fundingError } : {}),
  };

  if (funded === 0 && count > 0) {
    if (json) console.log(JSON.stringify({ ok: false, ...result }));
    else {
      console.error(`\n❌ Swarm: ${count} PQ wallets created but 0 funded!`);
      console.error(`   Reason: ${fundingError ?? "unknown"}`);
    }
    process.exit(1);
  }

  succeed(json, result);
  if (!json) {
    console.log(`\n🐝 Swarm: ${funded}/${count} PQ children funded`);
    console.log(`   Children in ${childDir(store)}/pq-child-*/`);
    console.log(`   🔐 Child keys are plaintext JSON (0600). Drain + delete after use.`);
  }
}

async function drainPqChildren(store: string, json: boolean): Promise<void> {
  const parent = loadPqWallet(store);
  if (!parent) fail(json, "No post-quantum parent wallet. Run 'simple onboard --network testnet' first.");

  const children = loadPqChildren(store);
  if (children.length === 0) {
    succeed(json, { drained: 0, children: [], ...netFields(TESTNET) });
    if (!json) console.log("🐝 No PQ children to drain.");
    return;
  }

  if (!json) console.log(`🐝 Draining ${children.length} PQ children → parent  ${badge(TESTNET)}\n`);
  const submitterKey = await resolveTestnetSubmitterKey();
  const results: { smartAccount: string; ok: boolean; amount?: string; error?: string }[] = [];

  for (const child of children) {
    try {
      const raw = await getPqBalance(child.smartAccount);
      if (raw === 0n) {
        results.push({ smartAccount: child.smartAccount, ok: true, amount: "0" });
        if (!json) console.log(`   ${child.smartAccount.slice(0, 12)}… $0.00 (empty)`);
        continue;
      }
      const wallet = await walletFromPqKeys(child.publicKeyHex, child.secretKeyHex);
      await sendPqSbc({
        wallet,
        to: parent.smartAccount as Address,
        amountRaw: raw,
        submitterKey,
      });
      results.push({ smartAccount: child.smartAccount, ok: true, amount: raw.toString() });
      if (!json) console.log(`   ${child.smartAccount.slice(0, 12)}… $${formatUnits(raw, 6)} ✅`);
    } catch (e) {
      results.push({ smartAccount: child.smartAccount, ok: false, error: (e as Error).message.slice(0, 80) });
      if (!json) console.log(`   ${child.smartAccount.slice(0, 12)}… ❌ ${(e as Error).message.slice(0, 50)}`);
    }
  }

  const drained = results.filter((r) => r.ok && Number(r.amount ?? 0) > 0).length;
  const skipped = results.filter((r) => r.ok && Number(r.amount ?? 0) === 0).length;
  const failed = results.filter((r) => !r.ok).length;
  const totalAmount = results.reduce((s, r) => s + (r.ok ? Number(r.amount ?? 0) : 0), 0);

  succeed(json, { drained, skipped, failed, total: children.length, totalAmount, results });
  if (!json) {
    console.log(`\n🐝 Drained ${drained}/${children.length} PQ children`);
    if (skipped > 0) console.log(`   ${skipped} already empty`);
    if (failed > 0) console.log(`   ${failed} failed`);
    if (totalAmount > 0) console.log(`   Total: $${(totalAmount / 1e6).toFixed(4)}`);
  }
}

async function listPqChildren(store: string, json: boolean): Promise<void> {
  const children = loadPqChildren(store);
  if (children.length === 0) {
    succeed(json, { count: 0, children: [] });
    if (!json) console.log("🐝 No PQ children. Run 'simple swarm spawn <n> --each <amt> --network testnet'.");
    return;
  }
  if (!json) console.log(`🐝 ${children.length} PQ children\n`);
  const childData: { smartAccount: string; balance?: string }[] = [];
  for (const child of children) {
    let balance = "?";
    try {
      const raw = await getPqBalance(child.smartAccount);
      balance = `$${formatUnits(raw, 6)}`;
    } catch { /* ignore */ }
    childData.push({ smartAccount: child.smartAccount, balance });
    if (!json) console.log(`   ${child.smartAccount.slice(0, 14)}… ${balance}`);
  }
  succeed(json, { count: children.length, children: childData });
}

// ── Mainnet PQ swarm (ML-DSA-87, gasless sponsored) (#198) ────────────

/** Fund one child from the parent PQ SA via a gasless sponsored SBC transfer. */
async function pqFundChild(
  parent: PqStoredWallet,
  authKey: Hex,
  childSA: Address,
  amountRaw: bigint,
): Promise<{ txHash: Hex | null; userOpHash: Hex }> {
  const wallet = await walletFromPqKeys(parent.publicKeyHex, parent.secretKeyHex, { net: RADIUS_MAINNET });
  const data = encodeFunctionData({
    abi: erc20Abi,
    functionName: "transfer",
    args: [getAddress(childSA), amountRaw],
  });
  const r = await pqSendSponsored({
    net: RADIUS_MAINNET,
    signer: { smartAccount: wallet.smartAccount, publicKey: wallet.publicKey, secretKey: wallet.secretKey },
    authKey,
    calls: [{ to: getAddress(RADIUS_MAINNET.sbc), data }],
  });
  return { txHash: r.txHash, userOpHash: r.userOpHash };
}

async function spawnPqMainnet(
  positionals: string[],
  values: Record<string, unknown>,
  store: string,
  json: boolean,
): Promise<void> {
  const parent = loadPqWallet(store);
  if (!parent || !parent.mnemonic) fail(json, "No post-quantum parent wallet. Run 'simple onboard' first.");

  const count = parseInt(positionals[1] ?? "0", 10);
  const each = values.each as string | undefined;
  if (!count || count < 1 || count > 50) fail(json, "Usage: simple swarm spawn <n> --each <amount> (1-50)");
  if (!each) fail(json, "Missing --each <amount> (dollars per child)");
  const eachDollars = parseFloat(each);
  if (!Number.isFinite(eachDollars) || eachDollars <= 0) fail(json, `Invalid --each amount: ${each}`);

  const eachRaw = BigInt(Math.round(eachDollars * 1e6));
  const parentBal = await getPqBalance(parent!.smartAccount, { net: RADIUS_MAINNET });
  const needed = eachRaw * BigInt(count);
  if (parentBal < needed) {
    fail(json, `Parent balance $${formatUnits(parentBal, 6)} < $${formatUnits(needed, 6)} needed for ${count}×$${each}`);
  }

  if (!json) console.log(`🐝 Spawning ${count} PQ children, $${each} each  ${badge(MAINNET)}\n`);

  const startIdx = nextPqChildIndex(store);
  const children: PqStoredWallet[] = [];
  if (!json) console.log(`   Generating ${count} ML-DSA-87 wallets...`);
  for (let i = 0; i < count; i++) {
    const mnemonic = generateMnemonic(english);
    const w = await deriveRadiusWallet(mnemonic, RADIUS_MAINNET, "mldsa87");
    const stored: PqStoredWallet = {
      smartAccount: w.smartAccount,
      publicKeyHex: w.pq!.publicKeyHex,
      secretKeyHex: w.pq!.secretKeyHex,
      mnemonic,
      authEoa: w.auth.address,
      network: "mainnet",
      accountModel: "mldsa87",
      chainId: RADIUS_MAINNET.chainId,
      createdAt: new Date().toISOString(),
    };
    savePqChild(store, stored, startIdx + i);
    children.push(stored);
  }
  if (!json) console.log(`   ✅ ${count} wallets generated`);

  if (!json) console.log(`\n   Funding SBC from parent SA (gasless, ML-DSA-87 signed)...`);
  const authKey = deriveAuthKey(parent!.mnemonic!).privateKey;
  let funded = 0;
  let fundingError: string | undefined;
  const fundResults: { smartAccount: string; ok: boolean; txHash?: string | null; userOpHash?: string; error?: string }[] = [];
  for (const child of children) {
    try {
      const r = await pqFundChild(parent!, authKey, child.smartAccount as Address, eachRaw);
      funded++;
      fundResults.push({ smartAccount: child.smartAccount, ok: true, txHash: r.txHash, userOpHash: r.userOpHash });
      if (!json) console.log(`   ${child.smartAccount.slice(0, 12)}… ✅ ${r.txHash ?? r.userOpHash}`);
    } catch (e) {
      fundingError = (e as Error).message.slice(0, 160);
      fundResults.push({ smartAccount: child.smartAccount, ok: false, error: fundingError });
      if (!json) console.log(`   ${child.smartAccount.slice(0, 12)}… ❌ ${fundingError}`);
    }
  }

  const result = {
    ...netFields(MAINNET),
    accountModel: "mldsa87",
    spawned: count,
    funded,
    children: fundResults,
    ...(fundingError && funded < count ? { fundingError } : {}),
  };

  if (funded === 0 && count > 0) {
    if (json) console.log(JSON.stringify({ ok: false, ...result }));
    else {
      console.error(`\n❌ Swarm: ${count} PQ wallets created but 0 funded!`);
      console.error(`   Reason: ${fundingError ?? "unknown"}`);
    }
    process.exit(1);
  }

  succeed(json, result);
  if (!json) {
    console.log(`\n🐝 Swarm: ${funded}/${count} PQ children funded (gasless ML-DSA-87)`);
    console.log(`   Children in ${childDir(store)}/pq-child-*/`);
    console.log(`   🔐 Child keys (incl. recovery phrase) are plaintext JSON (0600). Drain + delete after use.`);
  }
}

async function drainPqMainnet(store: string, json: boolean): Promise<void> {
  const parent = loadPqWallet(store);
  if (!parent) fail(json, "No post-quantum parent wallet. Run 'simple onboard' first.");

  const children = loadPqChildren(store);
  if (children.length === 0) {
    succeed(json, { drained: 0, children: [], ...netFields(MAINNET) });
    if (!json) console.log("🐝 No PQ children to drain.");
    return;
  }

  if (!json) console.log(`🐝 Draining ${children.length} PQ children → parent  ${badge(MAINNET)}\n`);
  const results: { smartAccount: string; ok: boolean; amount?: string; txHash?: string | null; error?: string }[] = [];

  for (const child of children) {
    try {
      const raw = await getPqBalance(child.smartAccount, { net: RADIUS_MAINNET });
      if (raw === 0n) {
        results.push({ smartAccount: child.smartAccount, ok: true, amount: "0" });
        if (!json) console.log(`   ${child.smartAccount.slice(0, 12)}… $0.00 (empty)`);
        continue;
      }
      if (!child.mnemonic) {
        results.push({ smartAccount: child.smartAccount, ok: false, error: "missing recovery phrase" });
        if (!json) console.log(`   ${child.smartAccount.slice(0, 12)}… ❌ missing recovery phrase`);
        continue;
      }
      const wallet = await walletFromPqKeys(child.publicKeyHex, child.secretKeyHex, { net: RADIUS_MAINNET });
      const authKey = deriveAuthKey(child.mnemonic).privateKey;
      const data = encodeFunctionData({
        abi: erc20Abi,
        functionName: "transfer",
        args: [getAddress(parent!.smartAccount), raw],
      });
      const r = await pqSendSponsored({
        net: RADIUS_MAINNET,
        signer: { smartAccount: wallet.smartAccount, publicKey: wallet.publicKey, secretKey: wallet.secretKey },
        authKey,
        calls: [{ to: getAddress(RADIUS_MAINNET.sbc), data }],
      });
      results.push({ smartAccount: child.smartAccount, ok: true, amount: raw.toString(), txHash: r.txHash });
      if (!json) console.log(`   ${child.smartAccount.slice(0, 12)}… $${formatUnits(raw, 6)} ✅ ${r.txHash ?? r.userOpHash}`);
    } catch (e) {
      results.push({ smartAccount: child.smartAccount, ok: false, error: (e as Error).message.slice(0, 80) });
      if (!json) console.log(`   ${child.smartAccount.slice(0, 12)}… ❌ ${(e as Error).message.slice(0, 50)}`);
    }
  }

  const drained = results.filter((r) => r.ok && Number(r.amount ?? 0) > 0).length;
  const skipped = results.filter((r) => r.ok && Number(r.amount ?? 0) === 0).length;
  const failed = results.filter((r) => !r.ok).length;
  const totalAmount = results.reduce((s, r) => s + (r.ok ? Number(r.amount ?? 0) : 0), 0);

  succeed(json, { drained, skipped, failed, total: children.length, totalAmount, results, ...netFields(MAINNET) });
  if (!json) {
    console.log(`\n🐝 Drained ${drained}/${children.length} PQ children`);
    if (skipped > 0) console.log(`   ${skipped} already empty`);
    if (failed > 0) console.log(`   ${failed} failed`);
    if (totalAmount > 0) console.log(`   Total: $${(totalAmount / 1e6).toFixed(4)}`);
  }
}

async function listPqMainnet(store: string, json: boolean): Promise<void> {
  const children = loadPqChildren(store);
  if (children.length === 0) {
    succeed(json, { count: 0, children: [] });
    if (!json) console.log("🐝 No PQ children. Run 'simple swarm spawn <n> --each <amt>'.");
    return;
  }
  if (!json) console.log(`🐝 ${children.length} PQ children  ${badge(MAINNET)}\n`);
  const childData: { smartAccount: string; balance?: string }[] = [];
  for (const child of children) {
    let balance = "?";
    try {
      const raw = await getPqBalance(child.smartAccount, { net: RADIUS_MAINNET });
      balance = `$${formatUnits(raw, 6)}`;
    } catch { /* ignore */ }
    childData.push({ smartAccount: child.smartAccount, balance });
    if (!json) console.log(`   ${child.smartAccount.slice(0, 14)}… ${balance}`);
  }
  succeed(json, { count: children.length, children: childData });
}

// ── Mainnet ECDSA swarm ───────────────────────────────────────────────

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
        const amount = BigInt(saBalance);
        try {
          const result = await sendSbc(child, parent!.smartAccount as Hex, amount);
          const amt = `$${(saBalance / 1e6).toFixed(4)}`;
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
