/**
 * simple network [mainnet|testnet] [--json]
 *
 * Show the active network, or switch the stored preference. Mainnet is the
 * default (real money, ML-DSA-87 post-quantum for new wallets). Testnet is the
 * same ML-DSA-87 model with play money — switching requires an explicit confirm
 * unless `--yes` is passed.
 */
import { parseArgs } from "node:util";
import { resolveStore } from "../store.js";
import { succeed } from "../output.js";
import {
  resolveCliNetwork,
  setNetworkPref,
  normalizeNetworkName,
  NETWORKS,
  badge,
  networkLabel,
  netFields,
} from "../network.js";

export async function network(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`
  simple network [target] [options]

  Show or switch the active Simple network.

    mainnet   Radius 723487 — post-quantum ML-DSA-87 (new wallets), real money (default)
    testnet   Radius 72344  — post-quantum ML-DSA-87, play money (dogfood)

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
    simple network testnet --yes   # switch this store to the PQ testnet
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
      console.log(`   Chain:      Radius (${net.chainId})`);
      console.log(`   Lighthouse: ${net.lighthouse}`);
      if (net.name === "testnet") {
        console.log(`\n   Post-quantum: every testnet transaction is signed with`);
        console.log(`   ML-DSA-87 (FIPS 204) and verified by the Radius precompile.`);
      }
    }
    return;
  }

  const canonical = normalizeNetworkName(target);
  const net = NETWORKS[canonical];

  // Switching to testnet is a deliberate action — require confirmation.
  if (canonical === "testnet" && !values.yes && !json) {
    console.log(`\n⚠️  Switching to the post-quantum TESTNET.`);
    console.log(`   • Chain: Radius testnet (72344) — not real money.`);
    console.log(`   • Accounts: ML-DSA-87 post-quantum smart accounts only.`);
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
      console.log(`\n   You're now on the post-quantum dogfood. Run 'simple onboard'`);
      console.log(`   to create an ML-DSA-87 wallet on Radius testnet.`);
    }
  }
}
