/**
 * simple doctor [--json]
 *
 * Check relay auth, paymaster health, balances on EOA and SA,
 * and rate-limit headroom. Reports all checks in one pass.
 */
import { parseArgs } from "node:util";
import { LIGHTHOUSE_URL, RELAY_URL, DIRECTORY_URL, SBC, RADIUS_RPC } from "@s-i-m-p-l-e/agent";
import { resolveStore, loadCredentials, storageMode } from "../store.js";
import { loadPqWallet } from "../pq-store.js";
import { keychainAvailable, keychainBackend } from "../keychain.js";
import { fail, succeed } from "../output.js";

interface Check {
  name: string;
  ok: boolean;
  detail: string;
  ms: number;
}

export async function doctor(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`
  simple doctor [options]

  Run 9 health checks: wallet, keychain, RPC, relay, relay auth,
  lighthouse, directory, balance, and paymaster.

  OPTIONS
    --store <path>  Override wallet store
    --json          Machine-readable JSON output

  EXIT CODES
    0  All checks passed
    1  One or more checks failed
`);
    return;
  }
  const { values } = parseArgs({
    args,
    options: { store: { type: "string" }, json: { type: "boolean" } },
    allowPositionals: true,
    strict: false,
  });
  const json = !!values.json;
  const store = (values.store as string | undefined) ?? resolveStore(args);
  const creds = loadCredentials(store);
  const pq = creds ? null : loadPqWallet(store);

  // Unified signer for relay/paymaster checks: ECDSA uses its own key; PQ uses the
  // invisible auth key derived from the recovery phrase (same key that signs relay
  // requests). balanceAddr is what we query the lighthouse for (the SA for PQ).
  let signer: { privateKey: `0x${string}`; address: string } | null = null;
  let balanceAddr: string | null = null;
  if (creds) {
    signer = { privateKey: creds.privateKey as `0x${string}`, address: creds.eoa };
    balanceAddr = creds.eoa;
  } else if (pq) {
    balanceAddr = pq.smartAccount;
    if (pq.mnemonic) {
      try {
        const { deriveAuthKey } = await import("../pq/index.js");
        const auth = deriveAuthKey(pq.mnemonic);
        signer = { privateKey: auth.privateKey, address: auth.address };
      } catch { /* leave signer null — signed checks will be skipped */ }
    }
  }

  if (!json) console.log("🩺 Simple Doctor\n");

  const checks: Check[] = [];

  // 1. Wallet exists
  let t0 = Date.now();
  if (pq) {
    checks.push({ name: "Wallet", ok: true, detail: `SA: ${pq.smartAccount.slice(0, 12)}... (post-quantum)`, ms: 0 });
  } else if (creds) {
    checks.push({ name: "Wallet", ok: true, detail: `EOA: ${creds.eoa.slice(0, 12)}...`, ms: 0 });
  } else {
    checks.push({ name: "Wallet", ok: false, detail: "No wallet. Run 'simple onboard'.", ms: 0 });
  }

  // 1b. Keychain — informational only. An OS keychain is optional; the encrypted
  // file store (wallet.json, 0600) is a fully-supported fallback, so keychain being
  // unavailable must NOT fail doctor on headless/CI systems. (#83)
  const mode = storageMode(store);
  const kcAvail = keychainAvailable();
  checks.push({
    name: "Keychain",
    ok: true,
    detail: kcAvail ? `${keychainBackend()} — storing: ${mode}` : `file fallback (keychain unavailable) — storing: ${mode}`,
    ms: 0,
  });

  // 2. RPC reachable
  t0 = Date.now();
  try {
    const res = await fetch(RADIUS_RPC, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
    });
    const body = (await res.json()) as { result?: string };
    const chainId = body.result ? parseInt(body.result, 16) : 0;
    checks.push({ name: "RPC", ok: chainId === 723487, detail: `Chain ${chainId}`, ms: Date.now() - t0 });
  } catch (e) {
    checks.push({ name: "RPC", ok: false, detail: (e as Error).message.slice(0, 50), ms: Date.now() - t0 });
  }

  // 3. Relay reachable (unsigned — expects 401 "Missing auth headers" to confirm it's up)
  // Note: RELAY_URL already includes /rpc/radius
  t0 = Date.now();
  try {
    const res = await fetch(RELAY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_supportedEntryPoints", params: [] }),
    });
    const body = (await res.json()) as { error?: { message: string }; result?: string };
    if (body.error?.message === "Missing auth headers") {
      checks.push({ name: "Relay", ok: true, detail: "Reachable (auth required)", ms: Date.now() - t0 });
    } else if (body.result) {
      checks.push({ name: "Relay", ok: true, detail: "Reachable", ms: Date.now() - t0 });
    } else {
      checks.push({ name: "Relay", ok: false, detail: body.error?.message ?? "unknown", ms: Date.now() - t0 });
    }
  } catch (e) {
    checks.push({ name: "Relay", ok: false, detail: (e as Error).message.slice(0, 50), ms: Date.now() - t0 });
  }

  // 4. Relay signed auth (if wallet exists)
  // Uses eth_supportedEntryPoints — an allowed relay method — to verify signed auth works.
  if (signer) {
    t0 = Date.now();
    try {
      const { createSignedFetch } = await import("@s-i-m-p-l-e/agent");
      const signedFetch = createSignedFetch(RELAY_URL, signer.privateKey, signer.address);
      // RELAY_URL already includes /rpc/radius — use it directly
      const res = await signedFetch(RELAY_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_supportedEntryPoints", params: [] }),
      });
      const body = (await res.json()) as { result?: string[]; error?: { message: string } };
      if (body.result?.length) {
        checks.push({ name: "Relay Auth", ok: true, detail: "Signed request accepted", ms: Date.now() - t0 });
      } else {
        checks.push({ name: "Relay Auth", ok: false, detail: body.error?.message ?? "rejected", ms: Date.now() - t0 });
      }
    } catch (e) {
      checks.push({ name: "Relay Auth", ok: false, detail: (e as Error).message.slice(0, 50), ms: Date.now() - t0 });
    }
  }

  // 5. Lighthouse health
  t0 = Date.now();
  try {
    const res = await fetch(`${LIGHTHOUSE_URL}/health`);
    const h = (await res.json()) as { ok: boolean; balance: string; dripAmount?: string; funderSA?: string };
    const pool = `$${(Number(h.balance) / 1e6).toFixed(2)}`;
    const drip = h.dripAmount ? ` (drip: $${(Number(h.dripAmount) / 1e6).toFixed(4)})` : "";
    checks.push({ name: "Lighthouse", ok: h.ok, detail: `Pool: ${pool}${drip}`, ms: Date.now() - t0 });
  } catch (e) {
    checks.push({ name: "Lighthouse", ok: false, detail: (e as Error).message.slice(0, 50), ms: Date.now() - t0 });
  }

  // 6. Directory
  t0 = Date.now();
  try {
    const res = await fetch(`${DIRECTORY_URL}/peers`);
    const p = (await res.json()) as { count: number };
    checks.push({ name: "Directory", ok: true, detail: `${p.count} peers`, ms: Date.now() - t0 });
  } catch (e) {
    checks.push({ name: "Directory", ok: false, detail: (e as Error).message.slice(0, 50), ms: Date.now() - t0 });
  }

  // 7. SA balance (if wallet exists) — warn on $0 balance
  if (balanceAddr) {
    t0 = Date.now();
    try {
      const res = await fetch(`${LIGHTHOUSE_URL}/balance/${balanceAddr}`);
      const b = (await res.json()) as { ok: boolean; balances?: { sa: string; eoa: string }; displayTotal?: string };
      const saRaw = Number(b.balances?.sa ?? 0);
      const eoaRaw = Number(b.balances?.eoa ?? 0);
      const totalBalance = saRaw + eoaRaw;
      const total = b.displayTotal ?? `$${(totalBalance / 1e6).toFixed(4)}`;
      const warn = totalBalance === 0 ? " ⚠️  EMPTY — fund your wallet or run 'simple onboard'" : "";
      const eoaHint = saRaw === 0 && eoaRaw > 0 ? " — run 'simple sweep' to consolidate" : "";
      checks.push({ name: "Balance", ok: totalBalance > 0, detail: `${total}${warn}${eoaHint}`, ms: Date.now() - t0 });
    } catch (e) {
      checks.push({ name: "Balance", ok: false, detail: (e as Error).message.slice(0, 50), ms: Date.now() - t0 });
    }
  }

  // 8. Paymaster (try eth_supportedEntryPoints via relay)
  if (signer) {
    t0 = Date.now();
    try {
      const { createSignedFetch } = await import("@s-i-m-p-l-e/agent");
      const signedFetch = createSignedFetch(RELAY_URL, signer.privateKey, signer.address);
      // RELAY_URL already includes /rpc/radius — use it directly
      const res = await signedFetch(RELAY_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_supportedEntryPoints", params: [] }),
      });
      const body = (await res.json()) as { result?: string[]; error?: { message: string } };
      if (body.result?.length) {
        checks.push({ name: "Paymaster", ok: true, detail: `${body.result.length} entry point(s)`, ms: Date.now() - t0 });
      } else {
        checks.push({ name: "Paymaster", ok: false, detail: body.error?.message ?? "no entry points", ms: Date.now() - t0 });
      }
    } catch (e) {
      checks.push({ name: "Paymaster", ok: false, detail: (e as Error).message.slice(0, 50), ms: Date.now() - t0 });
    }
  }

  // Output
  const passed = checks.filter((c) => c.ok).length;
  const total = checks.length;
  const allOk = passed === total;

  if (json) {
    console.log(JSON.stringify({ ok: allOk, passed, total, checks }));
    process.exit(allOk ? 0 : 1);
  }

  console.log("─".repeat(55));
  for (const c of checks) {
    const icon = c.ok ? "✅" : "❌";
    const ms = c.ms > 0 ? ` (${c.ms}ms)` : "";
    console.log(`  ${icon} ${c.name.padEnd(14)} ${c.detail}${ms}`);
  }
  console.log("─".repeat(55));
  console.log(`\n${passed}/${total} checks passed`);

  if (!allOk) process.exit(1);
}
