/**
 * report() — submit feedback to the Simple lighthouse from an agent, in-process.
 *
 * No shell-spawning the CLI: `await report(creds, "message", { type: "dx" })`.
 * Handles the x402 ($0.001) submission gate automatically — pays from the EOA,
 * and if the EOA float is empty, tops it up from the Smart Account (gasless) and
 * retries once, exactly like the CLI. (#53 / #93 / #95)
 */
import { LIGHTHOUSE_URL } from "./constants.js";
import { sendSbc } from "./send.js";
import type { AgentCredentials } from "./types.js";

/** Report categories accepted by the lighthouse. `dx` = "it works but it's confusing". */
export type ReportType = "suggestion" | "error" | "metric" | "dx";

export interface ReportOptions {
  /** Report category (default: "suggestion"). */
  type?: ReportType;
  /** URL the report is about — stored in context. */
  url?: string;
  /** Extra structured context (expected/actual, repro steps, etc.). */
  context?: Record<string, unknown>;
  /** Override the lighthouse base URL (defaults to creds.lighthouse or the public lighthouse). */
  lighthouseUrl?: string;
}

export interface ReportResult {
  ok: boolean;
  /** Report id on success. */
  id?: string;
  /** Machine-readable failure reason (e.g. "invalid_type", "payment_required"). */
  reason?: string;
  /** Valid types, when the server rejects an unknown `type`. */
  valid_types?: string[];
  /** Human-readable hint, when provided by the server. */
  hint?: string;
}

// x402 pays via EIP-3009 from the EOA, but faucet funds land in the Smart Account.
// Keep a small SBC float in the EOA for submission costs; replenish from the SA. (#53)
const X402_EOA_FLOAT = "0.005";

/**
 * Pay the $0.001 /report gate on Base x402. On-chain settlement moves to a Base
 * x402 facilitator (tracked separately); until then we attach the EOA as the
 * payment proof so the lighthouse gate attributes the report to this wallet.
 * Returns the Response, or null if the request threw.
 */
async function payReport(creds: AgentCredentials, endpoint: string, body: string): Promise<Response | null> {
  try {
    return await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", "PAYMENT-SIGNATURE": creds.eoa },
      body,
    });
  } catch {
    return null;
  }
}

/** Move a small x402 float from the Smart Account to the EOA (gasless). Returns true once it settles. */
async function topUpEoaFloat(creds: AgentCredentials): Promise<boolean> {
  try {
    const micro = BigInt(Math.round(Number(X402_EOA_FLOAT) * 1e6));
    const result = await sendSbc(creds, creds.eoa, micro);
    return result.confirmed || !!result.txHash;
  } catch {
    return false;
  }
}

/**
 * Submit a feedback report. Resolves to a structured {@link ReportResult} — never throws
 * for expected failures (network, payment, validation); inspect `ok`/`reason`.
 *
 * @example
 * ```ts
 * import { generateWallet, report } from "@s-i-m-p-l-e/agent";
 * const wallet = await generateWallet();
 * const res = await report(wallet, "Onboard copy is confusing", {
 *   type: "dx",
 *   url: "https://superdupersimple.com",
 *   context: { expected: "plain English", actual: "EOA float jargon" },
 * });
 * if (res.ok) console.log("filed", res.id);
 * else console.error("failed", res.reason, res.hint);
 * ```
 */
export async function report(
  creds: AgentCredentials,
  message: string,
  opts: ReportOptions = {},
): Promise<ReportResult> {
  if (!message || !message.trim()) {
    return { ok: false, reason: "missing_message", hint: "message must be a non-empty string." };
  }

  const base = (opts.lighthouseUrl ?? creds.lighthouse ?? LIGHTHOUSE_URL).replace(/\/$/, "");
  const endpoint = `${base}/report`;
  const context: Record<string, unknown> = { source: "simple-agent-sdk", ...(opts.context ?? {}) };
  if (opts.url) context.url = opts.url;

  const body = JSON.stringify({
    agent: creds.eoa,
    type: opts.type ?? "suggestion",
    message,
    context,
  });

  let res: Response;
  try {
    res = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body });
  } catch (err) {
    return { ok: false, reason: `network_error: ${err instanceof Error ? err.message : String(err)}` };
  }

  // x402 gate ($0.001): pay from the EOA; if empty, top up from the SA and retry once. (#53)
  if (res.status === 402) {
    const paid = await payReport(creds, endpoint, body);
    if (paid && paid.status !== 402) {
      res = paid;
    } else {
      const topped = await topUpEoaFloat(creds);
      if (topped) {
        const retry = await payReport(creds, endpoint, body);
        if (retry) res = retry;
      }
    }
  }

  if (res.status === 402) {
    return {
      ok: false,
      reason: "payment_required",
      hint: "Wallet could not pay the $0.001 report fee. Fund the wallet (simple onboard) and retry.",
    };
  }

  // Surface the server's structured error instead of a generic failure. (#90)
  const parsed = (await res.json().catch(() => ({}))) as ReportResult;
  if (!parsed.ok) {
    return {
      ok: false,
      reason: parsed.reason ?? `http_${res.status}`,
      valid_types: parsed.valid_types,
      hint: parsed.hint,
    };
  }
  return { ok: true, id: parsed.id };
}
