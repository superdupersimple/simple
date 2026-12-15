/**
 * simple network [target] — show or switch Base mainnet / Base Sepolia.
 */
import { parseArgs } from "node:util";
import { resolveStore } from "../store.js";
import { fail, succeed } from "../output.js";
import {
  NETWORKS,
  normalizeNetworkName,
  resolveCliNetwork,
  setNetworkPref,
  badge,
  networkLabel,
  netFields,
} from "../network.js";

export async function network(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`
  simple network [target] [options]

  Show or switch the active Simple network.

    mainnet   Base 8453 — ECDSA SimpleAccount, real money (default)
    testnet   Base Sepolia 84532 — ECDSA SimpleAccount, play money

  With no target, prints the active network. With a target, stores the
  preference for this wallet store.

  OPTIONS
    --store <path>  Override wallet store
    --yes           Skip the testnet confirmation prompt
    --json          Machine-readable JSON output

  ENVIRONMENT
    SIMPLE_NETWORK  Override the network for a single command (testnet|mainnet)

  EXAMPLES
    simple network                 # show active network
    simple network testnet --yes   # switch this store to Base Sepolia
    simple --network testnet info  # one-off override without switching
`);
    return;
  }

  const { positionals, values } = parseArgs({
    args,
    options: {
      store: { type: "string" },
      network: { type: "string" },
      json: { type: "boolean" },
      yes: { type: "boolean" },
    },
    allowPositionals: true,
    strict: false,
  });

  const json = !!values.json;
  const store = (values.store as string | undefined) ?? resolveStore(args);
  const target = positionals[0];

  // No target → show the active network.
  if (!target) {
    const net = resolveCliNetwork(args);
    const data = {
      ...netFields(net),
      chainId: net.chainId,
      lighthouse: net.lighthouse,
      directory: net.directory,
      store,
    };
    succeed(json, data);
    if (!json) {
      console.log(`\n${badge(net)} ${networkLabel(net)}`);
      console.log(`   Chain:      Base (${net.chainId})`);
      console.log(`   Lighthouse: ${net.lighthouse}`);
      if (net.name === "testnet") {
        console.log(`\n   Testnet uses play SBC on Base Sepolia (6 decimals).`);
      }
    }
    return;
  }

  const canonical = normalizeNetworkName(target);
  const net = NETWORKS[canonical];
  if (!net) {
    fail(json, `Unknown network "${target}". Use mainnet or testnet.`);
  }

  // Switching to testnet is a deliberate action — require confirmation.
  if (canonical === "testnet" && !values.yes && !json) {
    console.log(`\n⚠️  Switching to Base Sepolia TESTNET.`);
    console.log(`   • Chain: Base Sepolia (84532) — not real money.`);
    console.log(`   • Accounts: ECDSA SimpleAccounts.`);
    console.log(`   • Services: *-test.superdupersimple.com.`);
    console.log(`\n   Re-run with --yes to confirm:`);
    console.log(`     simple network testnet --yes\n`);
    return;
  }

  const saved = setNetworkPref(store, canonical);
  const data = { ...netFields(saved), chainId: saved.chainId, store, switched: true };
  succeed(json, data);
  if (!json) {
    console.log(`\n✅ Network set to ${badge(saved)} ${networkLabel(saved)}`);
    console.log(`   Store: ${store}`);
    if (saved.name === "testnet") {
      console.log(`\n   You're on Base Sepolia. Run 'simple onboard' to create a wallet.`);
    }
  }
}
