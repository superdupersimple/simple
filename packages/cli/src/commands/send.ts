/**
 * simple send <to> <amount> [--desc "reason"] [--direct] [--json]
 *
 * Default: direct relay path via SDK sendSbc() (2-3s).
 * Falls back to lighthouse propose/execute if:
 *   - Direct send fails (relay error, paymaster issue)
 *   - The account needs approval (no grant / budget exceeded)
 *
 * --direct   Force direct relay path only (skip lighthouse fallback)
 */
import { parseArgs } from "node:util";
import { LIGHTHOUSE_URL, DIRECTORY_URL, type AgentCredentials } from "@s-i-m-p-l-e/agent";
import { privateKeyToAccount } from "viem/accounts";
import {
  walletFromPqKeys,
  sendPqSbc,
  getPqBalance,
  resolveTestnetSubmitterKey,
  pqSendSponsored,
  deriveAuthKey,
  RADIUS_MAINNET,
  RADIUS_TESTNET,
} from "../pq/index.js";
import { getAddress, encodeFunctionData, erc20Abi, type Hex, type Address } from "viem";
import { resolveStore, loadCredentials } from "../store.js";
import { fail, succeed } from "../output.js";
import { resolveCliNetwork, badge, netFields } from "../network.js";
import { loadPqWallet } from "../pq-store.js";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

/**
 * Decide whether a thrown send error means the UserOp was already *submitted*
 * on-chain. If so, the caller MUST NOT fall back to the lighthouse path — a
 * second send can drain the balance (#105). `sendSbc` throws
 * `send_reverted: UserOp 0x…` when a submitted op reverts; that carries the
 * userOpHash, so we can both suppress the unsafe retry and report the real op.
 */
export function classifySendError(message: string): { submitted: boolean; userOpHash?: Hex } {
  const m = /send_reverted:\s*UserOp\s+(0x[0-9a-fA-F]+)/.exec(message ?? "");
  if (m) return { submitted: true, userOpHash: m[1] as Hex };
  return { submitted: false };
}

// Addresses that must NEVER receive funds — sends here are permanently lost (#44)
const DENYLIST: Record<string, string> = {
  [ZERO_ADDRESS.toLowerCase()]: "zero address — funds permanently lost",
  ["0x33ad9e4bd16b69b5bfded37d8b5d9ff9aba014fb"]: "SBC token contract — funds permanently locked",
  ["0xfa15ff1e8e3a66737fb161e4f9fa8935dad7b04f"]: "EntryPoint contract — funds permanently locked",
  ["0x7d8fb3e53d345601a02c3214e314f28668510b03"]: "SA factory contract — funds permanently locked",
};

async function resolveRecipient(to: string, json: boolean, toEoa?: boolean): Promise<string> {
  // Reject denylist addresses — funds sent here are unrecoverable (#44)
  const denyReason = DENYLIST[to.toLowerCase()];
  if (denyReason) {
    fail(json, `Cannot send to ${to.slice(0, 12)}... (${denyReason}).`);
  }

  if (to.startsWith("0x") && to.length === 42) {
    // Validate hex characters
    if (!/^0x[0-9a-fA-F]{40}$/.test(to)) {
      fail(json, `"${to}" is not a valid address (expected 0x + 40 hex characters).`);
    }

    // --to-eoa: send directly without SA derivation (#31)
    if (toEoa) {
      if (!json) console.log(`📍 ${to.slice(0, 12)}... (EOA, no SA derivation)`);
      return to;
    }

    // Check if the address is already a deployed contract (SA) — send directly (#76)
    // Without this check, deriveSmartAccount(SA) returns a different "SA of SA" address
    // where no one holds the key, permanently stranding funds.
    try {
      const { RADIUS_RPC } = await import("@s-i-m-p-l-e/agent");
      const codeRes = await fetch(RADIUS_RPC, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getCode", params: [to.toLowerCase(), "latest"] }),
      });
      const { result: code } = (await codeRes.json()) as { result: string };
      if (code && code !== "0x") {
        if (!json) console.log(`📍 ${to.slice(0, 12)}... is a contract, sending directly`);
        return to;
      }
    } catch {
      // RPC unreachable — fall through to SA derivation
      if (!json) console.warn("⚠️ Could not check address type, proceeding with SA derivation");
    }

    // Derive the SA and check if IT has on-chain code — proving the target is
    // a real EOA with an active Smart Account (#144). This catches two cases:
    // 1. Target is an SA address → derived SA-of-SA won't have code → send direct (safe)
    // 2. Target is a fresh EOA (counterfactual SA) → derived SA has no code → send direct (funds land on EOA, can consolidate later)
    // 3. Target is an active EOA → derived SA has code → derive SA (normal flow)
    try {
      const { deriveSmartAccount, RADIUS_RPC } = await import("@s-i-m-p-l-e/agent");
      const sa = await deriveSmartAccount(to as Hex);
      if (sa && sa !== to) {
        // Check if the derived SA is actually deployed (has code)
        const saCodeRes = await fetch(RADIUS_RPC, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getCode", params: [sa.toLowerCase(), "latest"] }),
        });
        const { result: saCode } = (await saCodeRes.json()) as { result: string };
        if (saCode && saCode !== "0x") {
          // Derived SA exists on-chain — target is a real EOA, route to SA
          if (!json) console.log(`📍 ${to.slice(0, 12)}... → SA ${sa.slice(0, 12)}...`);
          return sa;
        }
        // Derived SA has no code — target may be an SA itself, a fresh EOA,
        // or an unknown address. Send directly to avoid SA-of-SA fund loss.
        if (!json) console.log(`📍 ${to.slice(0, 12)}... (sending directly — SA not deployed yet)`);
      }
    } catch {
      // If SA derivation or code check fails, send to the address as-is
    }
    return to;
  }

  // Not a hex address — treat as a username
  const name = to.startsWith("@") ? to.slice(1) : to;

  // Reject inputs that look like bad hex (0x prefix but wrong length)
  if (to.startsWith("0x")) {
    fail(json, `"${to}" is not a valid address (expected 0x + 40 hex characters).`);
  }

  const res = await fetch(`${DIRECTORY_URL}/resolve`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  });

  if (!res.ok) fail(json, `"${to.startsWith("@") ? to : "@" + to}" not found in directory. Use a 0x address or registered @username.`);
  const data = (await res.json()) as { routes: { destination: string }[] };
  if (!data.routes?.length) fail(json, `"${to.startsWith("@") ? to : "@" + to}" has no routes in directory.`);

  const destination = data.routes[0].destination;

  // Directory returns the EOA. Check if it's already a contract before deriving SA (#76)
  try {
    const { RADIUS_RPC, deriveSmartAccount } = await import("@s-i-m-p-l-e/agent");
    const codeRes = await fetch(RADIUS_RPC, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getCode", params: [destination.toLowerCase(), "latest"] }),
    });
    const { result: code } = (await codeRes.json()) as { result: string };
    if (code && code !== "0x") {
      if (!json) console.log(`📍 Resolved ${to} → ${destination.slice(0, 12)}... (contract, sending directly)`);
      return destination;
    }
    const sa = await deriveSmartAccount(destination as Hex);
    if (!json) console.log(`📍 Resolved ${to} → ${sa.slice(0, 12)}... (SA of ${destination.slice(0, 12)}...)`);
    return sa;
  } catch {
    if (!json) console.log(`📍 Resolved ${to} → ${destination}`);
    return destination;
  }
}

/** Direct relay path: SDK sendSbc() — 2-3 seconds, no lighthouse involved */
async function sendDirect(
  creds: AgentCredentials,
  to: Hex,
  amountDollars: string,
  json: boolean,
  idempotencyKey: string,
): Promise<{ ok: boolean; submitted: boolean; txHash?: string; userOpHash?: string; pending?: boolean; error?: string }> {
  try {
    const { sendSbc } = await import("@s-i-m-p-l-e/agent");
    const amountMicro = BigInt(Math.round(Number(amountDollars) * 1e6));
    if (!json) console.log("   ⚡ Direct relay path...");
    // Pass the idempotency key so a lighthouse fallback can't double-spend (#105).
    const result = await sendSbc(creds, to, amountMicro, true, { idempotencyKey });
    return {
      ok: result.confirmed,
      submitted: true,
      txHash: result.txHash,
      userOpHash: result.userOpHash,
      pending: result.pending,
    };
  } catch (e) {
    const message = (e as Error).message ?? "send failed";
    // If the op was already submitted (e.g. it reverted on-chain), do NOT let
    // the caller retry via lighthouse — that can double-send and drain the SA. (#105)
    const { submitted, userOpHash } = classifySendError(message);
    return { ok: false, submitted, userOpHash, error: message };
  }
}

/** Lighthouse path: propose → sign → execute — handles approval flows */
async function sendViaLighthouse(
  creds: AgentCredentials,
  to: string,
  amountStr: string,
  description: string,
  json: boolean,
  idempotencyKey: string,
): Promise<{ ok: boolean; txHash?: string; mode?: string; approveUrl?: string; sessionId?: string; reason?: string }> {
  if (!json) console.log("   🏠 Lighthouse path...");

  // Reuse the direct path's idempotency key: the lighthouse derives the SAME
  // EntryPoint nonce, so if the direct op already landed this one is rejected
  // at validation instead of double-spending. (#105)
  const proposeRes = await fetch(`${LIGHTHOUSE_URL}/send/propose`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ from: creds.eoa, to, amount: amountStr, description, idempotencyKey }),
  });

  const proposal = (await proposeRes.json()) as {
    ok: boolean; mode?: string; sessionId?: string; userOpHash?: string;
    approveUrl?: string; reason?: string; hint?: string;
  };

  if (!proposal.ok) return { ok: false, reason: proposal.reason ?? proposal.hint };

  if (proposal.mode === "approval") {
    return { ok: true, mode: "approval", approveUrl: proposal.approveUrl, sessionId: proposal.sessionId };
  }

  // Sign and execute
  const account = privateKeyToAccount(creds.privateKey as Hex);
  const signature = await account.signMessage({ message: { raw: proposal.userOpHash as Hex } });

  const execRes = await fetch(`${LIGHTHOUSE_URL}/send/execute`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId: proposal.sessionId, signature }),
  });

  const result = (await execRes.json()) as { ok: boolean; txHash?: string; reason?: string };
  return { ok: result.ok, txHash: result.txHash, reason: result.reason };
}

export async function send(args: string[]): Promise<void> {
  // Per-command help (#27)
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`
  simple send <to> <amount|--all> [options]

  Send SBC to another wallet. Tries direct relay first, falls back to lighthouse.

  ARGUMENTS
    <to>         Recipient: 0x address, @username, or SA address
    <amount>     Dollar amount: 0.50, .5, $0.50, 5

  OPTIONS
    --desc "..."    Attach a description/reason
    --all           Send entire SA balance (no amount needed)
    --to-eoa        Send directly to raw address (skip SA derivation)
    --direct        Force direct relay only (no lighthouse fallback)
    --json          Machine-readable JSON output
    --store <path>  Override wallet store

  EXAMPLES
    simple send @alice 0.50 --desc "data fee"
    simple send 0x1234...abcd 1.00
    simple send 0x1234...abcd 0.05 --to-eoa   # Fund an EOA for x402
    simple send @lighthouse --all              # Return all funds
`);
    return;
  }

  // Catch negative numbers before parseArgs eats them as flags (#21)
  const json = args.includes("--json");
  const negArg = args.find(a => /^-\d/.test(a));
  if (negArg) fail(json, `Invalid amount: "${negArg}". Amounts must be positive (e.g. 0.50 or 5).`);

  const { values, positionals } = parseArgs({
    args,
    options: {
      store: { type: "string" },
      network: { type: "string" },
      desc: { type: "string" },
      json: { type: "boolean" },
      direct: { type: "boolean" },
      "to-eoa": { type: "boolean" },
      all: { type: "boolean" },
    },
    allowPositionals: true,
    strict: false,
  });
  const directOnly = !!values.direct;
  const toEoa = !!values["to-eoa"];
  const sendAll = !!values.all;
  const store = (values.store as string | undefined) ?? resolveStore(args);
  const net = resolveCliNetwork(args);

  // ── Post-quantum send (ML-DSA-87) ──
  // Mainnet → gasless sponsored UserOp via the relay/paymaster (pqSendSponsored).
  // Testnet → self-submitted handleOps (dogfood).
  const pqStore = loadPqWallet(store);
  if (pqStore) {
    const pq = pqStore;
    const radiusNet = net.name === "testnet" ? RADIUS_TESTNET : RADIUS_MAINNET;
    if (!sendAll && positionals.length < 2) fail(json, "Usage: simple send <to> <amount>");
    let rawTo = positionals[0];
    let amountStr = positionals[1] ?? "";
    if (sendAll) {
      if (!rawTo) fail(json, "Usage: simple send <to> --all");
      const raw = await getPqBalance(pq.smartAccount, { net: radiusNet });
      amountStr = (Number(raw) / 1e6).toFixed(6);
      if (Number(amountStr) <= 0) fail(json, "Balance is zero — nothing to send.");
    }
    if (amountStr.startsWith("$")) amountStr = amountStr.slice(1);
    if (!/^\d*\.?\d+$/.test(amountStr)) fail(json, `Invalid amount: "${amountStr}"`);
    const dollars = parseFloat(amountStr);
    if (isNaN(dollars) || dollars <= 0) fail(json, `Invalid amount: "${amountStr}"`);

    // Resolve the recipient to an address. @name → directory holding_address
    // (the PQ SA, used as-is — never ECDSA-derive from it). 0x → as-is.
    let to: Address;
    if (/^0x[0-9a-fA-F]{40}$/.test(rawTo)) {
      to = getAddress(rawTo) as Address;
    } else {
      const name = rawTo.startsWith("@") ? rawTo.slice(1) : rawTo;
      const res = await fetch(`${net.directory}/resolve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      if (!res.ok) fail(json, `"@${name}" not found in directory. Use a 0x address or registered @username.`);
      const data = (await res.json()) as { holding_address?: string; routes?: { destination: string; holding_address?: string }[] };
      const dest = data.holding_address ?? data.routes?.[0]?.holding_address ?? data.routes?.[0]?.destination;
      if (!dest) fail(json, `"@${name}" has no routes in directory.`);
      to = getAddress(dest!) as Address;
    }
    const deny = new Set([
      "0x0000000000000000000000000000000000000000",
      net.sbc.toLowerCase(),
      net.entryPoint.toLowerCase(),
      ...(net.factory ? [net.factory.toLowerCase()] : []),
      ...(net.mldsaFactory ? [net.mldsaFactory.toLowerCase()] : []),
    ]);
    if (deny.has(to.toLowerCase())) fail(json, `Cannot send to ${to} (denylisted).`);

    if (!json) console.log(`📤 Sending $${amountStr} to ${to.slice(0, 10)}...  ${badge(net)}`);
    const wallet = await walletFromPqKeys(pq.publicKeyHex, pq.secretKeyHex, { net: radiusNet });
    const amountRaw = BigInt(Math.round(dollars * 1e6));
    const t0 = Date.now();

    if (net.realMoney) {
      // Gasless sponsored path — invisible auth key signs the relay request.
      if (!pq.mnemonic) fail(json, "This PQ wallet is missing its recovery phrase; re-onboard to enable mainnet sends.");
      const authKey = deriveAuthKey(pq.mnemonic!).privateKey;
      const calls = [{
        to: getAddress(net.sbc) as Address,
        data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, amountRaw] }),
      }];
      try {
        const result = await pqSendSponsored({
          net: radiusNet,
          signer: { smartAccount: wallet.smartAccount, publicKey: wallet.publicKey, secretKey: wallet.secretKey },
          authKey,
          calls,
        });
        const ms = Date.now() - t0;
        succeed(json, {
          ...netFields(net), to, amount: amountStr,
          txHash: result.txHash, userOpHash: result.userOpHash, smartAccount: result.sender,
          method: "pq-sponsored", firstDeploy: result.deployed || undefined, ms,
        });
        if (!json) {
          console.log(`✅ Sent $${amountStr} via ML-DSA-87 (gasless, ${(ms / 1000).toFixed(1)}s)`);
          if (result.txHash) console.log(`   tx ${result.txHash}`);
          if (result.deployed) console.log(`   (first use — account deployed via initCode)`);
        }
      } catch (e) {
        fail(json, (e as Error).message);
      }
      return;
    }

    // Testnet: self-submitted handleOps (auto-pick an Anvil submitter) (#194)
    const submitterKey = await resolveTestnetSubmitterKey();
    try {
      const result = await sendPqSbc({ wallet, to, amountRaw, submitterKey, net: radiusNet });
      const ms = Date.now() - t0;
      succeed(json, {
        ...netFields(net), to, amount: amountStr,
        txHash: result.txHash, userOpHash: result.userOpHash, smartAccount: result.smartAccount,
        method: "pq-handleOps", firstDeploy: result.deployed || undefined, ms,
      });
      if (!json) {
        console.log(`✅ Sent $${amountStr} via ML-DSA-87 handleOps (${(ms / 1000).toFixed(1)}s)`);
        console.log(`   tx ${result.txHash}`);
        if (result.deployed) console.log(`   (first use — account deployed via initCode)`);
      }
    } catch (e) {
      fail(json, (e as Error).message);
    }
    return;
  }

  const creds = loadCredentials(store);
  if (!creds) fail(json, "No wallet found. Run 'simple onboard' first.");

  if (!sendAll && positionals.length < 2) fail(json, "Usage: simple send <to> <amount> [--desc \"reason\"] [--to-eoa] [--direct] [--all]");

  let rawTo = positionals[0];
  let amountStr = positionals[1] ?? "";

  // --all: fetch SA balance and use it as the amount (#164)
  if (sendAll) {
    if (!rawTo) fail(json, "Usage: simple send <to> --all");
    const balRes = await fetch(`${LIGHTHOUSE_URL}/balance/${creds!.eoa}`);
    const balBody = (await balRes.json()) as { ok: boolean; balances?: { sa: string } };
    if (!balBody.ok || !balBody.balances?.sa) fail(json, "Could not fetch balance for --all send.");
    const saBalance = parseFloat(balBody.balances.sa);
    if (saBalance <= 0.000001) fail(json, `SA balance is $${balBody.balances.sa} — nothing to send.`);
    amountStr = balBody.balances.sa;
    if (!json) console.log(`   --all: sending full SA balance ($${amountStr})`);
  }

  // Strip leading $ if present (accept "$0.50" as "0.50") (#29)
  if (amountStr.startsWith("$")) amountStr = amountStr.slice(1);

  // Validate amount locally before any network calls (#22, #29, #30)
  // Accept: "5", "0.50", ".5", "0.001"  Reject: "1abc", "", "1.2.3", "5e2"
  if (!/^\d*\.?\d+$/.test(amountStr)) fail(json, `Invalid amount: "${amountStr}". Must be a number (e.g. 0.50, .5, or 5).`);
  const dollars = parseFloat(amountStr);
  if (isNaN(dollars) || dollars <= 0) fail(json, `Invalid amount: "${amountStr}". Must be a positive number.`);
  if (dollars > 100) fail(json, `Amount $${amountStr} exceeds $100 single-send limit.`);
  // Minimum amount check — 1 raw unit = $0.000001 (#30)
  if (dollars < 0.000001) fail(json, `Amount $${amountStr} is below the minimum ($0.000001 = 1 raw unit).`);

  const description = (values.desc as string | undefined) ?? "";

  // Auto-detect self-transfer: sending to own EOA should go to EOA, not SA (#77)
  // This enables x402 funding without requiring --to-eoa
  const isSelfTransfer = rawTo.toLowerCase() === creds!.eoa.toLowerCase();
  const to = await resolveRecipient(rawTo, json, toEoa || isSelfTransfer);
  if (!json) console.log(`📤 Sending $${amountStr} to ${to.slice(0, 10)}...`);

  // One idempotency key for this logical send, shared by the direct path and the
  // lighthouse fallback so the chain enforces at-most-once (no double-spend). (#105)
  const idempotencyKey = crypto.randomUUID();

  // Try direct relay path first (fast, 2-3s)
  const t0 = Date.now();
  const directResult = await sendDirect(creds!, to as Hex, amountStr, json, idempotencyKey);
  const directMs = Date.now() - t0;

  if (directResult.ok) {
    // Detect self-transfer (#58): explain what happened
    const isSelfSend = rawTo.toLowerCase() === creds!.eoa.toLowerCase() ||
      rawTo.toLowerCase() === `@${rawTo}`.toLowerCase();
    succeed(json, { to, amount: amountStr, txHash: directResult.txHash, method: "direct", ms: directMs, selfTransfer: isSelfSend || undefined });
    if (!json) {
      if (isSelfSend || to.toLowerCase() === creds!.eoa.toLowerCase()) {
        console.log(`✅ Moved $${amountStr} from Smart Account → EOA (${(directMs / 1000).toFixed(1)}s)`);
        console.log(`   Your EOA now holds funds for x402 API payments.`);
        console.log(`   'simple balance' shows your SA + EOA balances.`);
      } else {
        console.log(`✅ Sent $${amountStr} (direct, ${(directMs / 1000).toFixed(1)}s)`);
      }
      if (directResult.txHash) console.log(`   Tx: ${directResult.txHash}`);
    }
    return;
  }

  // If the UserOp was submitted (on-chain), NEVER retry — that would double-send.
  // This covers receipt timeouts: the tx is pending, not failed.
  if (directResult.submitted) {
    if (directResult.pending) {
      succeed(json, { to, amount: amountStr, userOpHash: directResult.userOpHash, method: "direct", status: "pending", ms: directMs });
      if (!json) {
        console.log(`⏳ Sent $${amountStr} — submitted but receipt is still pending.`);
        console.log(`   UserOp: ${directResult.userOpHash}`);
        console.log(`   The transaction will confirm shortly. Do NOT retry.`);
      }
    } else {
      fail(json, `Send reverted on-chain: ${directResult.error}`, { userOpHash: directResult.userOpHash, method: "direct" });
    }
    return;
  }

  // Direct genuinely failed (never submitted) — fall back to lighthouse (unless --direct)
  if (directOnly) {
    fail(json, `Direct send failed: ${directResult.error}`, { method: "direct" });
  }

  if (!json) console.log(`   ⚠️  Direct failed: ${directResult.error?.slice(0, 60)}`);

  const t1 = Date.now();
  const lhResult = await sendViaLighthouse(creds!, to, amountStr, description, json, idempotencyKey);
  const lhMs = Date.now() - t1;

  if (lhResult.mode === "approval") {
    succeed(json, { mode: "approval", sessionId: lhResult.sessionId, approveUrl: lhResult.approveUrl });
    if (!json) {
      console.log(`\n⏳ Requires human approval.`);
      console.log(`   Share this URL with your sponsor:`);
      console.log(`   ${lhResult.approveUrl}`);
    }
    return;
  }

  if (!lhResult.ok) fail(json, lhResult.reason ?? "Send failed via both paths");

  succeed(json, { to, amount: amountStr, txHash: lhResult.txHash, method: "lighthouse", ms: lhMs });
  if (!json) {
    console.log(`✅ Sent $${amountStr} (via lighthouse, ${(lhMs / 1000).toFixed(1)}s)`);
    if (lhResult.txHash) console.log(`   Tx: ${lhResult.txHash}`);
  }
}
