/**
 * simple pay <url> [--max 0.001] [--json]
 *
 * Fetches a URL and, if it's free, returns the response. Paying x402-gated
 * resources is being migrated to Base: the legacy Radius x402 client has been
 * removed and a Base x402 facilitator is not yet wired here, so a 402 is
 * surfaced honestly rather than silently failing.
 */
import { parseArgs } from "node:util";
import { resolveStore, loadCredentials } from "../store.js";
import { fail, succeed } from "../output.js";

export async function pay(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`
  simple pay <url> [options]

  Fetch a URL. If the resource is free, returns the response. Paying x402-gated
  resources is temporarily unavailable while x402 is migrated to Base.

  OPTIONS
    --max <amount>   Maximum price in dollars (default: 0.01)
    --method <verb>  HTTP method (default: GET)
    --body <data>    Request body (for POST/PUT)
    --json           Machine-readable JSON output
    --store <path>   Override wallet store

  EXAMPLES
    simple pay https://api.example.com/data
    simple pay https://api.example.com/data --method POST --body '{"q":"x"}'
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
  if (!creds) fail(json, "No wallet found. Run 'simple onboard' first.");

  if (!json) console.log(`💳 Fetching: ${url}\n`);

  // Probe the URL. If it's free, return the response.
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

  // Payment required. x402 is being migrated to Base — the Radius x402 client is
  // gone and a Base facilitator is not yet wired here. Degrade honestly.
  fail(
    json,
    "This resource requires an x402 payment, but paying x402 on Base is temporarily " +
      "unavailable (the client is being migrated off Radius). Try again once Base x402 ships.",
    { reason: "x402_unavailable", status: 402, maxAmount },
  );
}
