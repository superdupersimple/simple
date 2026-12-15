/**
 * simple balance [--json] [--verbose] [--network testnet]
 */
import { parseArgs } from "node:util";
import { LIGHTHOUSE_URL } from "@s-i-m-p-l-e/agent";
import { resolveStore, loadCredentials } from "../store.js";
import { fail, succeed } from "../output.js";
import { resolveCliNetwork, netFields, formatSbcUsd } from "../network.js";

export async function balance(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`
  simple balance [options]

  Check your wallet balance (one number — holding address / SA).

  OPTIONS
    --json          Machine-readable JSON output
    --verbose       Also show SA/EOA plumbing split (for debugging)
    --network <net> mainnet (default) | testnet (Base Sepolia)
    --store <path>  Override wallet store
`);
    return;
  }

  const { values } = parseArgs({
    args,
    options: {
      store: { type: "string" },
      network: { type: "string" },
      json: { type: "boolean" },
      verbose: { type: "boolean", short: "v" },
    },
    allowPositionals: true,
    strict: false,
  });
  const json = !!values.json;
  const verbose = !!values.verbose;
  const store = (values.store as string | undefined) ?? resolveStore(args);
  const net = resolveCliNetwork(args);

  const creds = loadCredentials(store);
  if (!creds) fail(json, "No wallet found. Run 'simple onboard' first.");

  const res = await fetch(`${LIGHTHOUSE_URL}/balance/${creds!.eoa}`);
  const body = (await res.json()) as {
    ok: boolean;
    displayTotal?: string;
    holding_address?: string;
    saAddress?: string;
    balances?: { sa: string; eoa: string; total?: string };
    hint?: string;
  };

  if (!body.ok) fail(json, body.hint ?? "Balance check failed");

  const sa = body.balances?.sa ? Number(body.balances.sa) : 0;
  const eoa = body.balances?.eoa ? Number(body.balances.eoa) : 0;

  succeed(json, {
    ...netFields(net),
    displayTotal: body.displayTotal,
    holding_address: body.holding_address ?? body.saAddress,
    // Plumbing — agents/debugging only; not the product surface
    ...(verbose || json
      ? {
          sa: { raw: sa, display: formatSbcUsd(sa, net) },
          eoa: { raw: eoa, display: formatSbcUsd(eoa, net) },
        }
      : {}),
  });

  // Human output — one balance (account of record)
  console.log(`💰 Balance: ${body.displayTotal}`);
  if (verbose) {
    console.log(`   holding: ${body.holding_address ?? body.saAddress ?? "—"}`);
    console.log(`   (plumbing) SA ${formatSbcUsd(sa, net)} · EOA ${formatSbcUsd(eoa, net)}`);
  }
}
