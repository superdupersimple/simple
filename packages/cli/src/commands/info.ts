/**
 * simple info [--json]
 */
import { parseArgs } from "node:util";
import { resolveStore, walletExists, storageMode } from "../store.js";
import { succeed } from "../output.js";
import { resolveCliNetwork, badge, networkLabel, netFields } from "../network.js";

export async function info(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`
  simple info [options]

  Show wallet addresses, store path, chain, and all service URLs.

  OPTIONS
    --store <path>  Override wallet store
    --json          Machine-readable JSON output
`);
    return;
  }
  const { values } = parseArgs({
    args,
    options: { store: { type: "string" }, json: { type: "boolean" } },
    allowPositionals: true,
    strict: false,
  });
  const json = !!values.json;
  const store = (values.store as string | undefined) ?? resolveStore(args);
  const existing = walletExists(store);

  const net = resolveCliNetwork(args);
  const mode = storageMode(store);
  const wallet = existing
    ? { eoa: existing.eoa, smartAccount: existing.smartAccount }
    : null;
  const data = {
    wallet,
    store,
    storage: mode,
    ...netFields(net),
    chain: { id: net.chainId, name: "Base" },
    lighthouse: net.lighthouse,
    relay: net.relay,
    directory: net.directory,
    sbc: net.sbc,
    entryPoint: net.entryPoint,
    factory: net.factory ?? null,
  };

  succeed(json, data);

  console.log(`ℹ️  Simple Wallet Info   ${badge(net)}\n`);
  if (existing) {
    console.log(`   EOA:           ${existing.eoa}`);
    console.log(`   Smart Account: ${existing.smartAccount}`);
  } else {
    console.log("   No wallet found. Run 'simple onboard' first.");
  }
  console.log(`\n   Network:      ${networkLabel(net)}`);
  console.log(`   Store:        ${store}`);
  console.log(`   Storage:      ${mode}`);
  console.log(`   Chain:        Base (${net.chainId})`);
  console.log(`   Lighthouse:   ${net.lighthouse}`);
  console.log(`   Relay:        ${net.relay}`);
  console.log(`   Directory:    ${net.directory}`);
  console.log(`   SBC:          ${net.sbc}`);
  console.log(`   EntryPoint:   ${net.entryPoint}`);
  if (net.factory) console.log(`   Factory:      ${net.factory}`);
}
