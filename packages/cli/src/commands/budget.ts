/**
 * simple budget request <amount> --purpose "..." [--sponsor 0x...] [--json]
 * simple budget approve <requestId> [--json]
 * simple budget status <requestId> [--json]
 *
 * Request, approve (headless), or check a spending budget.
 */
import { parseArgs } from "node:util";
import { LIGHTHOUSE_URL } from "@s-i-m-p-l-e/agent";
import { resolveStore, loadCredentials } from "../store.js";
import { fail, succeed } from "../output.js";

export async function budget(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`
  simple budget request <amount> [options]
  simple budget approve <requestId> [options]
  simple budget status <requestId> [options]

  Request, approve (headless, no browser), or check a spending budget.

  OPTIONS
    --purpose "..."    Reason for the budget request
    --sponsor <addr>   Sponsor address
    --hours <n>        Budget duration in hours
    --store <path>     Override wallet store
    --json             Machine-readable JSON output

  EXAMPLES
    simple budget request 5.00 --purpose "API testing" --sponsor 0x1234...
    simple budget approve abc123   # signs locally, no browser needed (#119)
    simple budget status abc123
`);
    return;
  }
  const { values, positionals } = parseArgs({
    args,
    options: {
      store: { type: "string" },
      purpose: { type: "string" },
      sponsor: { type: "string" },
      hours: { type: "string" },
      json: { type: "boolean" },
    },
    allowPositionals: true,
    strict: false,
  });
  const json = !!values.json;
  const store = (values.store as string | undefined) ?? resolveStore(args);
  const subcommand = positionals[0];

  if (subcommand === "status") return budgetStatus(positionals[1], json);
  if (subcommand === "approve") return budgetApprove(positionals[1], store, json);

  if (subcommand !== "request") {
    if (json) fail(json, "Usage: simple budget request <amount> --purpose \"...\"");
    console.log(`
  simple budget request <amount> --purpose "..."  Request a spending budget
  simple budget approve <requestId>               Approve (headless, no browser)
  simple budget status <requestId>                Check request status
`);
    return;
  }

  // budget request <amount>
  const amount = positionals[1];
  if (!amount) fail(json, "Usage: simple budget request <amount> --purpose \"why you need this\"");

  const purpose = values.purpose as string | undefined;
  if (!purpose) fail(json, "Missing --purpose (explain why you need the budget)");

  const creds = loadCredentials(store);
  if (!creds) fail(json, "No wallet found. Run 'simple onboard' first.");

  const sponsor = values.sponsor as string | undefined;
  const durationHours = values.hours ? parseInt(values.hours as string, 10) : 24;

  if (!json) console.log(`📋 Requesting $${amount} budget...\n`);

  const body: Record<string, unknown> = {
    agent: creds!.eoa,
    amount,
    purpose,
    durationHours,
  };
  if (sponsor) body.sponsor = sponsor;

  const res = await fetch(`${LIGHTHOUSE_URL}/budget/request`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  const result = (await res.json()) as {
    ok: boolean;
    requestId?: string;
    approveUrl?: string;
    status?: string;
    reason?: string;
  };

  if (!result.ok) fail(json, result.reason ?? "Budget request failed");

  succeed(json, {
    requestId: result.requestId,
    approveUrl: result.approveUrl,
    status: result.status,
    amount,
    purpose,
  });

  console.log(`✅ Budget request submitted`);
  console.log(`   Request ID: ${result.requestId}`);
  console.log(`   Amount:     $${amount}`);
  console.log(`   Purpose:    ${purpose}`);
  console.log(`   Duration:   ${durationHours}h`);
  console.log(`\n📎 Share this approval link with your sponsor:`);
  console.log(`   ${result.approveUrl}`);
  console.log(`\nCheck status: simple budget status ${result.requestId}`);
}

/**
 * Headless budget approval — signs locally, no browser needed. (#119)
 * The sponsor signs "Simple: Approve budget\nAgent: ...\nAmount: ...\nRequest: ..."
 * and POSTs the signature to /budget/approve/:id/sign.
 */
async function budgetApprove(requestId: string | undefined, store: string, json: boolean): Promise<void> {
  if (!requestId) fail(json, "Usage: simple budget approve <requestId>");

  const creds = loadCredentials(store);
  if (!creds) fail(json, "No wallet found. Run 'simple onboard' first.");

  // 1. Fetch the pending request to get the approval message
  const statusRes = await fetch(`${LIGHTHOUSE_URL}/budget/request/${requestId}/status`);
  const statusBody = (await statusRes.json()) as {
    ok: boolean;
    request?: { agent: string; amount: string; status: string };
    reason?: string;
  };
  if (!statusBody.ok) fail(json, statusBody.reason ?? "Request not found");
  if (statusBody.request!.status !== "pending") fail(json, `Request already ${statusBody.request!.status}`);

  const { agent, amount } = statusBody.request!;
  const message = `Simple: Approve budget\nAgent: ${agent}\nAmount: ${amount}\nRequest: ${requestId}`;

  if (!json) console.log(`📋 Approving budget request ${requestId}...\n   Agent:  ${agent}\n   Amount: $${amount}`);

  // 2. Sign the approval message with the local wallet
  const { privateKeyToAccount } = await import("viem/accounts");
  const account = privateKeyToAccount(creds!.privateKey as `0x${string}`);
  const signature = await account.signMessage({ message });

  // 3. Submit the signed approval
  const res = await fetch(`${LIGHTHOUSE_URL}/budget/approve/${requestId}/sign`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ signer: account.address, signature }),
  });
  const result = (await res.json()) as { ok: boolean; grantId?: string; reason?: string; error?: string };

  if (!result.ok) fail(json, result.error ?? result.reason ?? "Approval failed");

  succeed(json, { requestId, grantId: result.grantId, status: "approved" });
  console.log(`✅ Budget approved!`);
  if (result.grantId) console.log(`   Grant ID: ${result.grantId}`);
}

async function budgetStatus(requestId: string | undefined, json: boolean): Promise<void> {
  if (!requestId) fail(json, "Usage: simple budget status <requestId>");

  const res = await fetch(`${LIGHTHOUSE_URL}/budget/request/${requestId}/status`);
  const body = (await res.json()) as {
    ok: boolean;
    status?: string;
    request?: { agent: string; amount: string; purpose: string; status: string; createdAt: string };
    reason?: string;
  };

  if (!body.ok) fail(json, body.reason ?? "Request not found");

  const req = body.request!;
  succeed(json, { requestId, ...req });

  const icon = req.status === "approved" ? "✅" : req.status === "rejected" ? "❌" : "⏳";
  console.log(`${icon} Budget request: ${req.status}`);
  console.log(`   Amount:  $${req.amount}`);
  console.log(`   Purpose: ${req.purpose}`);
  console.log(`   Created: ${req.createdAt}`);
}
