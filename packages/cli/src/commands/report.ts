/**
 * simple report <message> [--type error|suggestion|metric] [--network testnet] [--json]
 */
import { parseArgs } from "node:util";
import { createRadiusFetch } from "radius-sdk/client";
import { LIGHTHOUSE_URL, type AgentCredentials } from "@s-i-m-p-l-e/agent";
import { resolveStore, loadCredentials } from "../store.js";
import { fail, succeed } from "../output.js";
import { resolveCliNetwork, badge, netFields } from "../network.js";
import { loadPqWallet } from "../pq-store.js";

// x402 pays via EIP-3009 transferWithAuthorization, which signs from the EOA — but
// faucet funds land in the Smart Account (SA). Keep a small SBC float in the EOA for
// submission costs and replenish it from the SA on demand, so a freshly-onboarded
// agent can `simple report` end-to-end without manual key-shuffling. (#53)
const X402_EOA_FLOAT = "0.003"; // ~3 reports; matches the EOA seed from /fund (#122, #116)

/** Pay the $0.001 /report gate from the EOA via x402. Returns the Response, or null if settlement threw (e.g. empty EOA). */
async function payReport(creds: AgentCredentials, body: string): Promise<Response | null> {
  try {
    const doFetch = createRadiusFetch({ signer: creds.privateKey, network: "mainnet", maxPerRequest: "$0.01" });
    return await doFetch(`${LIGHTHOUSE_URL}/report`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
  } catch {
    return null;
  }
}

/**
 * Move a small x402 float from the Smart Account to the EOA (gasless UserOp).
 * sendSbc already pre-checks SA balance and fails fast (no wasted paymaster gas)
 * if the SA can't cover the transfer. With #122, the initial EOA seed is $0.003,
 * so this only triggers after the seed is spent. (#116)
 */
async function topUpEoaFloat(creds: AgentCredentials): Promise<boolean> {
  try {
    const { sendSbc } = await import("@s-i-m-p-l-e/agent");
    const micro = BigInt(Math.round(Number(X402_EOA_FLOAT) * 1e6));
    const result = await sendSbc(creds, creds.eoa, micro);
    return result.confirmed || !!result.txHash;
  } catch {
    return false;
  }
}

export async function report(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`
  simple report <message> [options]

  Submit feedback, bug reports, or metrics to the lighthouse.

  Mainnet: costs $0.001 per report (x402 from your EOA).
  Testnet: free — PQ agents have no ECDSA EOA for x402 (#195).

  ARGUMENTS
    <message>  Your feedback (can be multiple words)

  OPTIONS
    --type <type>   Report type: suggestion, error, metric, or dx (default: suggestion)
    --url <url>     Attach the URL the report is about (stored in context)
    --context <json>  Attach structured context, e.g. '{"expected":"x","actual":"y"}'
    --network <net> mainnet (default) | testnet (post-quantum)
    --store <path>  Override wallet store
    --json          Machine-readable JSON output (essential for agents)

  EXAMPLES
    simple report "Send command is slow"
    simple report "Balance shows wrong amount" --type error
    simple report "PQ send worked" --network testnet --type suggestion
`);
    return;
  }
  const { values, positionals } = parseArgs({
    args,
    options: {
      store: { type: "string" },
      type: { type: "string" },
      url: { type: "string" },
      context: { type: "string" },
      network: { type: "string" },
      json: { type: "boolean" },
    },
    allowPositionals: true,
    strict: false,
  });
  const json = !!values.json;
  const store = (values.store as string | undefined) ?? resolveStore(args);
  const type = (values.type as string | undefined) ?? "suggestion";
  const net = resolveCliNetwork(args);

  const message = positionals.join(" ");
  if (!message) fail(json, "Usage: simple report <message> [--type error|suggestion|metric|dx]");

  // Build structured context from --url / --context (#93) merged with the CLI source tag.
  const context: Record<string, unknown> = { source: "simple-cli" };
  if (values.url) context.url = values.url as string;
  if (values.context) {
    try {
      const parsed = JSON.parse(values.context as string);
      if (parsed && typeof parsed === "object") Object.assign(context, parsed);
      else fail(json, "--context must be a JSON object, e.g. '{\"expected\":\"x\",\"actual\":\"y\"}'");
    } catch {
      fail(json, "--context is not valid JSON. Example: --context '{\"expected\":\"x\",\"actual\":\"y\"}'");
    }
  }

  // ── Post-quantum wallet: free report. Testnet x402 is off; mainnet proves
  //    identity with an auth-key signature of the canonical message (no $0.001). ──
  const pqReport = loadPqWallet(store);
  if (pqReport) {
    const pq = pqReport;
    context.postQuantum = true;
    if (net.name === "testnet") {
      context.network = "testnet";
      context.protocol = "radius-mldsa87";
    }
    const reportBody = JSON.stringify({ agent: pq.smartAccount, type, message, context });
    // Mainnet: sign "Simple: Submit feedback" with the invisible auth key so the
    // lighthouse free-report path accepts it (the SA can't sign ECDSA x402).
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (net.realMoney && pq.mnemonic) {
      try {
        const { privateKeyToAccount } = await import("viem/accounts");
        const { deriveAuthKey } = await import("../pq/index.js");
        const auth = deriveAuthKey(pq.mnemonic);
        const acct = privateKeyToAccount(auth.privateKey);
        headers["X-Simple-Report-Sig"] = await acct.signMessage({ message: "Simple: Submit feedback" });
        headers["X-Simple-Address"] = auth.address;
      } catch { /* fall through — server will 402 and we surface it */ }
    }
    if (!json) console.log(`📝 Submitting report  ${badge(net)}`);
    let res: Response;
    try {
      res = await fetch(`${net.lighthouse}/report`, {
        method: "POST",
        headers,
        body: reportBody,
      });
    } catch (err) {
      fail(json, `Report failed: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    const body = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      id?: string;
      reason?: string;
      hint?: string;
      valid_types?: string[];
    };
    if (res.status === 402) {
      fail(json, net.name === "testnet"
        ? "api-test unexpectedly required x402 — X402_ENABLED should be false on testnet (#195)."
        : "Report requires payment but the auth-key signature was not accepted. Re-onboard to refresh your wallet.");
      return;
    }
    if (!body.ok) {
      let msg = "Report failed";
      if (body.reason) msg += `: ${body.reason}`;
      if (Array.isArray(body.valid_types)) msg += ` — valid types: ${body.valid_types.join(", ")}`;
      if (body.hint) msg += ` (${body.hint})`;
      fail(json, msg);
    }
    succeed(json, { id: body.id, type, message, ...netFields(net) });
    if (!json) console.log(`✅ Report submitted (${type}): ${body.id ?? "sent"}`);
    return;
  }

  const creds = loadCredentials(store);

  // Try plain fetch first (fast, <2s when x402 gate is off).
  // Only use x402-aware createRadiusFetch if the server returns 402 (#60: was 51-66s
  // because createRadiusFetch setup is expensive even when x402 is off).
  const reportBody = JSON.stringify({
    agent: creds?.eoa ?? "cli-anonymous",
    type,
    message,
    context,
  });

  let res: Response;
  try {
    res = await fetch(`${LIGHTHOUSE_URL}/report`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: reportBody,
    });
  } catch (err) {
    fail(json, `Report failed: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }

  // Server gates with x402 ($0.001). Pay from the EOA; if the EOA is empty, top it
  // up from the Smart Account (where the faucet lands) and retry once. (#53)
  if (res.status === 402 && creds?.privateKey) {
    if (!json) console.log("💸 Report costs $0.001 — paying via x402...");
    const paid = await payReport(creds, reportBody);
    if (paid && paid.status !== 402) {
      res = paid;
    } else {
      if (!json) console.log("   ↻ Reports cost $0.001 (x402). Moving a little from your wallet balance to cover it — no action needed...");
      const topped = await topUpEoaFloat(creds);
      if (topped) {
        const retry = await payReport(creds, reportBody);
        if (retry) res = retry;
      }
    }
  }

  if (res.status === 402) {
    fail(
      json,
      "Report requires a $0.001 payment but the wallet could not pay. Run 'simple onboard' to get funded, " +
        "then retry — or add an x402 float with 'simple send <your-eoa> 0.005 --to-eoa'.",
    );
    return;
  }

  const body = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    id?: string;
    reason?: string;
    hint?: string;
    valid_types?: string[];
  };
  if (!body.ok) {
    // Surface the server's structured error instead of a generic "Report failed"
    // so an agent can see *why* (e.g. invalid_type) and self-correct. (#90)
    let msg = "Report failed";
    if (body.reason) msg += `: ${body.reason}`;
    if (Array.isArray(body.valid_types)) msg += ` — valid types: ${body.valid_types.join(", ")}`;
    if (body.hint) msg += ` (${body.hint})`;
    const extra: Record<string, unknown> = {};
    if (body.hint) extra.hint = body.hint;
    if (body.valid_types) extra.valid_types = body.valid_types;
    fail(json, msg, extra);
  }

  succeed(json, { id: body.id, type, message });
  console.log(`✅ Report submitted (${type}): ${body.id ?? "sent"}`);
}
