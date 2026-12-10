/**
 * simple register [--address 0x...] [--json]
 */
import { parseArgs } from "node:util";
import { LIGHTHOUSE_URL } from "@s-i-m-p-l-e/agent";
import { resolveStore, loadCredentials } from "../store.js";
import { loadPqWallet } from "../pq-store.js";
import { resolveCliNetwork } from "../network.js";
import { fail, succeed } from "../output.js";

export async function register(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`
  simple register [options]

  Register a parent-funded wallet with the lighthouse.

  OPTIONS
    --address <addr>  Address to register (default: your wallet EOA)
    --store <path>    Override wallet store
    --json            Machine-readable JSON output
`);
    return;
  }
  const { values } = parseArgs({
    args,
    options: {
      store: { type: "string" },
      address: { type: "string" },
      json: { type: "boolean" },
    },
    allowPositionals: true,
    strict: false,
  });
  const json = !!values.json;
  const store = (values.store as string | undefined) ?? resolveStore(args);
  const net = resolveCliNetwork(args);
  let address = values.address as string | undefined;

  // Post-quantum store: register the invisible auth EOA + the ML-DSA SA.
  const pq = loadPqWallet(store);
  let regBody: Record<string, unknown>;
  if (pq && !address) {
    address = pq.authEoa ?? pq.smartAccount;
    regBody = { address, model: "mldsa87", smartAccount: pq.smartAccount };
  } else {
    if (!address) {
      const creds = loadCredentials(store);
      if (!creds) fail(json, "No wallet found. Use --address or run 'simple onboard' first.");
      address = creds!.eoa;
    }
    regBody = { address };
  }

  if (!json) console.log(`📡 Registering ${address!.slice(0, 10)}...`);

  const res = await fetch(`${net.lighthouse}/agent/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(regBody),
  });

  const body = (await res.json()) as {
    ok: boolean;
    wallet?: { eoa: string; smartAccount: string };
    funded?: string;
    reason?: string;
  };

  if (!body.ok) fail(json, body.reason ?? "registration failed");

  succeed(json, { wallet: body.wallet, funded: body.funded });

  console.log(`✅ Registered`);
  if (body.wallet) {
    console.log(`   EOA: ${body.wallet.eoa}`);
    console.log(`   SA:  ${body.wallet.smartAccount}`);
  }
  if (body.funded) console.log(`   Balance: ${body.funded}`);
}
