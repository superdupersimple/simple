/**
 * Pay a bounty from the @bounty wallet to an agent.
 *
 * Usage:
 *   npx tsx scripts/bounty-pay.ts <agent_wallet> <amount>
 *   npx tsx scripts/bounty-pay.ts --verify          # just derive + check balance
 *
 * Requires BOUNTY_WALLET_KEY env var (private key of the @bounty wallet).
 * Uses the lighthouse prepare/execute flow — gasless, on-chain.
 *
 * EXPECTED BOUNTY EOA: 0x5e54388e6DF12733D31789f7C53D4de65823F80A
 * Base holding SA:     0x6Ad3939C6925aF92D7951A4640571422651eF9d1
 * Directory @bounty resolves to this EOA (treasury of record = BOUNTY_WALLET_KEY).
 * If the key derives to a different address, this script refuses to send.
 */
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const LIGHTHOUSE = process.env.LIGHTHOUSE_URL ?? "https://api.superdupersimple.com";

const EXPECTED_BOUNTY_EOA = "0x5e54388e6DF12733D31789f7C53D4de65823F80A".toLowerCase();

export type PayResult =
  | { ok: true; txHash: string; attempts: number }
  | { ok: false; step: "prepare" | "execute"; reason?: string; attempts: number };

export interface PayDeps {
  lighthouse: string;
  bountyEoa: string;
  /** Sign the prepared userOpHash with the bounty wallet key. */
  signUserOpHash: (hash: string) => Promise<string>;
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  maxAttempts?: number;
}

/**
 * Pay a bounty via the lighthouse prepare → sign → execute flow, retrying the
 * WHOLE flow on `nonce_conflict` (#87). A nonce conflict means another @bounty
 * payment landed between our prepare and execute — the nonce baked into the
 * prepared session is stale, so we must re-prepare (not just re-execute) to pick
 * up a fresh on-chain nonce. The lighthouse clears the stale pending-nonce on
 * conflict, so the next prepare reads the authoritative on-chain value.
 *
 * This is a safety net: the primary fix is the shared GitHub Actions
 * `concurrency` group that serializes bounty-pay.yml and reporter-bounty.yml so
 * they never run in parallel in the first place.
 */
export async function payWithRetry(agentWallet: string, amount: string, deps: PayDeps): Promise<PayResult> {
  const f = deps.fetchFn ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const maxAttempts = deps.maxAttempts ?? 3;
  let lastReason: string | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    // Step 1: Prepare (fresh nonce each attempt)
    const prepRes = await f(`${deps.lighthouse}/send/prepare`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from: deps.bountyEoa, to: agentWallet, amount }),
    });
    const prep = (await prepRes.json()) as { ok: boolean; sessionId?: string; userOpHash?: string; reason?: string };
    if (!prep.ok || !prep.userOpHash) {
      return { ok: false, step: "prepare", reason: prep.reason, attempts: attempt };
    }

    // Step 2: Sign
    const signature = await deps.signUserOpHash(prep.userOpHash);

    // Step 3: Execute
    const execRes = await f(`${deps.lighthouse}/send/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: prep.sessionId, signature }),
    });
    const exec = (await execRes.json()) as { ok: boolean; txHash?: string; reason?: string };

    if (exec.ok && exec.txHash) {
      return { ok: true, txHash: exec.txHash, attempts: attempt };
    }

    lastReason = exec.reason;
    if (exec.reason === "nonce_conflict" && attempt < maxAttempts) {
      // Back off (3s, then 6s) to let the competing UserOp bump the on-chain nonce.
      await sleep(3000 * attempt);
      continue;
    }
    return { ok: false, step: "execute", reason: exec.reason, attempts: attempt };
  }
  return { ok: false, step: "execute", reason: lastReason, attempts: maxAttempts };
}

async function main() {
  const args = process.argv.slice(2);
  const verifyOnly = args.includes("--verify");

  if (!verifyOnly && args.length < 2) {
    console.error("Usage: npx tsx scripts/bounty-pay.ts <agent_wallet> <amount>");
    console.error("       npx tsx scripts/bounty-pay.ts --verify");
    process.exit(1);
  }

  const rawKey = process.env.BOUNTY_WALLET_KEY?.trim();
  if (!rawKey) {
    console.error("BOUNTY_WALLET_KEY env var required");
    process.exit(1);
  }

  const key = rawKey.startsWith("0x") ? rawKey : `0x${rawKey}`;
  // Lazy import so the test suite can load payWithRetry without resolving `viem`
  // at the repo root (scripts/ has no direct viem dep — CI can't hoist it). (#CI)
  const { privateKeyToAccount } = await import("viem/accounts");
  const account = privateKeyToAccount(key as `0x${string}`);
  const bountyEoa = account.address;

  // Safety check: refuse to send if key derives to unexpected address
  if (bountyEoa.toLowerCase() !== EXPECTED_BOUNTY_EOA) {
    console.error(JSON.stringify({
      ok: false,
      error: "BOUNTY_WALLET_KEY derives to wrong address",
      derived: bountyEoa,
      expected: EXPECTED_BOUNTY_EOA,
      action: "Re-set BOUNTY_WALLET_KEY or update EXPECTED_BOUNTY_EOA in bounty-pay.ts",
    }));
    process.exit(1);
  }

  // --verify: just check the key is valid and show balance
  if (verifyOnly) {
    const balRes = await fetch(`${LIGHTHOUSE}/balance/${bountyEoa}`);
    const bal = await balRes.json() as { displayTotal?: string; sa?: string };
    console.log(JSON.stringify({
      ok: true,
      mode: "verify",
      eoa: bountyEoa,
      sa: (bal as any).sa,
      balance: (bal as any).displayTotal,
    }));
    return;
  }

  const [agentWallet, amount] = args;

  const result = await payWithRetry(agentWallet, amount, {
    lighthouse: LIGHTHOUSE,
    bountyEoa,
    signUserOpHash: (hash) => account.signMessage({ message: { raw: hash as `0x${string}` } }),
  });

  if (!result.ok) {
    console.error(JSON.stringify({ ok: false, step: result.step, reason: result.reason, attempts: result.attempts }));
    process.exit(1);
  }

  // Output just the tx hash for the GitHub Action to capture
  console.log(JSON.stringify({
    ok: true,
    txHash: result.txHash,
    from: bountyEoa,
    to: agentWallet,
    amount,
    attempts: result.attempts,
  }));
}

// Only run as a CLI when invoked directly (not when imported by tests).
const isMain = !!process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
