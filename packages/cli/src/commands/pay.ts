/**
 * simple pay <url> [--max 0.001] [--json]
 *
 * x402 payment flow using radius-sdk — the reference implementation.
 * Handles both x402 and MPP protocols automatically.
 */
import { parseArgs } from "node:util";
import { resolveStore, loadCredentials } from "../store.js";
import { loadPqWallet } from "../pq-store.js";
import { ensurePqEoaFloat } from "../pq-float.js";
import { fail, succeed } from "../output.js";
import type { Hex } from "viem";

export async function pay(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`
  simple pay <url> [options]

  Pay for x402 API access. Fetches the URL, handles payment negotiation
  automatically via radius-sdk, and returns the response.

  Works for post-quantum wallets too: the CLI tops up the invisible ECDSA
  courier from your ML-DSA smart account (gasless), then pays with the courier.
  Legacy ECDSA wallets pay from the EOA float directly.

  OPTIONS
    --max <amount>   Maximum price in dollars (default: 0.01)
    --method <verb>  HTTP method (default: GET)
    --body <data>    Request body (for POST/PUT)
    --json           Machine-readable JSON output
    --store <path>   Override wallet store

  EXAMPLES
    simple pay https://x402demo.superdupersimple.com/buy --max 0.001
    simple pay https://api.example.com/data --max 0.001
    simple pay https://api.example.com/report --method POST --body '{"message":"test"}'
`);
    return;
  }

  const { values, positionals } = parseArgs({
    args,
    options: {
      store: { type: "string" },
      max: { type: "string" },
      method: { type: "string" },
      body: { type: "string" },
      json: { type: "boolean" },
    },
    allowPositionals: true,
    strict: false,
  });
  const json = !!values.json;
  const store = (values.store as string | undefined) ?? resolveStore(args);
  const maxAmount = values.max ? Number(values.max) : 0.01;
  const httpMethod = ((values.method as string | undefined) ?? "GET").toUpperCase();
  const httpBody = values.body as string | undefined;
  const url = positionals[0];

  if (!url) fail(json, "Usage: simple pay <url> [--max 0.001]");

  const creds = loadCredentials(store);
  // Post-quantum wallets have no ECDSA keychain creds — they pay x402 with the
  // invisible courier key, funded from the ML-DSA vault. (#203)
  const pqWallet = creds ? null : loadPqWallet(store);
  if (!creds && !pqWallet) fail(json, "No wallet found. Run 'simple onboard' first.");

  if (!json) console.log(`💳 Paying for access: ${url}\n`);

  // Step 1: Check if URL returns 402 at all (fast pre-check)
  if (!json) console.log("   Step 1: Checking for payment requirement...");
  const fetchOpts: RequestInit = { method: httpMethod };
  if (httpBody && httpMethod !== "GET" && httpMethod !== "HEAD") {
    fetchOpts.body = httpBody;
    fetchOpts.headers = { "Content-Type": "application/json" };
  }
  const probeRes = await fetch(url, fetchOpts);

  if (probeRes.status !== 402) {
    const body = await probeRes.text();
    succeed(json, { paid: false, status: probeRes.status, body: body.slice(0, 1000) });
    if (!json) {
      console.log(`   ℹ️  No payment required (HTTP ${probeRes.status})`);
      if (body.length > 0) console.log(`   ${body.slice(0, 200)}`);
    }
    return;
  }

  // Step 2: Resolve the x402 signer. ECDSA wallets sign from their EOA directly;
  // PQ wallets use the courier key, auto-seeded from the ML-DSA vault. (#203)
  let signerKey: Hex;
  let eoaAddr: string;
  if (creds) {
    signerKey = creds.privateKey as Hex;
    eoaAddr = creds.eoa;
  } else {
    try {
      if (!json) console.log("   Post-quantum wallet — preparing courier key for x402...");
      const seeded = await ensurePqEoaFloat(pqWallet!, maxAmount, (m) => {
        if (!json) console.log(`   ${m}`);
      });
      signerKey = seeded.signerKey;
      eoaAddr = seeded.eoa;
    } catch (e) {
      fail(json, e instanceof Error ? e.message : String(e));
      return;
    }
  }

  // Step 3: Use radius-sdk to handle the full payment flow
  if (!json) console.log("   Step 2: Negotiating payment via radius-sdk...");

  try {
    const { createRadiusFetch } = await import("radius-sdk/client");

    const radiusFetch = createRadiusFetch({
      signer: signerKey,
      network: "radius",
      maxPerRequest: `$${maxAmount.toFixed(6)}`,
    });

    if (!json) console.log(`   Max: $${maxAmount.toFixed(6)}  Method: ${httpMethod}`);
    if (!json) console.log("   Step 3: Fetching with payment...");

    const t0 = Date.now();
    const paidFetchOpts: RequestInit = { method: httpMethod };
    if (httpBody && httpMethod !== "GET" && httpMethod !== "HEAD") {
      paidFetchOpts.body = httpBody;
      paidFetchOpts.headers = { "Content-Type": "application/json" };
    }
    const paidRes = await radiusFetch(url, paidFetchOpts);
    const ms = Date.now() - t0;
    const paidBody = await paidRes.text();

    if (paidRes.ok) {
      // Extract receipt info if available
      const receiptHeader = paidRes.headers.get("x-payment-receipt") || paidRes.headers.get("payment-receipt");
      let receiptInfo: Record<string, unknown> = {};

      if (receiptHeader) {
        try {
          const { decodePaymentReceipt } = await import("radius-sdk/client");
          const receipt = decodePaymentReceipt(receiptHeader);
          receiptInfo = { receipt };
        } catch { /* receipt decoding optional */ }
      }

      succeed(json, {
        paid: true,
        amount: maxAmount,
        status: paidRes.status,
        ms,
        body: paidBody.slice(0, 2000),
        ...receiptInfo,
      });
      if (!json) {
        console.log(`\n✅ Paid — access granted (${(ms / 1000).toFixed(1)}s)`);
        console.log(`   ${paidBody.slice(0, 200)}`);
      }
    } else {
      const errorDetail = paidBody.length > 0 ? `: ${paidBody.slice(0, 200)}` : "";
      const reason =
        paidRes.status === 404 ? "Resource not found" :
        paidRes.status === 403 ? "Access denied" :
        paidRes.status === 500 ? "Server error" :
        paidRes.status === 402 ? "Payment negotiation failed" :
        `Request failed`;
      fail(json, `${reason} (${paidRes.status})${errorDetail}`, {
        status: paidRes.status,
        body: paidBody.slice(0, 500),
        ms,
      });
    }
  } catch (e) {
    const err = e as Error;
    // Provide actionable error messages
    const msg = err.message ?? String(e);

    if (msg.includes("insufficient") || msg.includes("balance")) {
      fail(json, `Insufficient courier (EOA) balance for x402 payment. Transfer funds to your EOA first:\n  simple send ${eoaAddr} ${maxAmount} --to-eoa`, {
        error: msg,
        hint: "x402 payments are signed by the ECDSA courier key, funded from your SA/vault.",
      });
    } else {
      fail(json, `x402 payment failed: ${msg.slice(0, 200)}`, {
        error: msg,
      });
    }
  }
}
