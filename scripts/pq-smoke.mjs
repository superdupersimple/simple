#!/usr/bin/env node
/**
 * Live PQ smoke on Radius testnet:
 *   create ML-DSA wallet → fund $0.02 SBC → send $0.005 via handleOps
 *
 * Uses the public Anvil0 key as funder/submitter (Radius-documented testnet dogfood).
 */
import {
  createPqWallet,
  fundPqAccount,
  fundPqNative,
  getPqBalance,
  isPqDeployed,
  sendPqSbc,
  TESTNET_DOGFOOD_KEY,
  TESTNET_DOGFOOD_EOA,
  RADIUS_TESTNET,
  networkBadge,
} from "../packages/core/src/index.ts";

const DRIP = 20_000n; // $0.02
const SEND = 5_000n;  // $0.005
const NATIVE = 10_000_000_000_000_000n; // 0.01 RUSD for EntryPoint prefund (high ML-DSA gas)

async function main() {
  console.log(`\n${networkBadge(RADIUS_TESTNET)} first PQ wallet smoke`);
  console.log(`  factory ${RADIUS_TESTNET.factory}`);
  console.log(`  entryPoint ${RADIUS_TESTNET.entryPoint}\n`);

  const wallet = await createPqWallet();
  console.log(`✓ created PQ SA ${wallet.smartAccount}`);
  console.log(`  pubKeyHash-ready · secret ${wallet.secretKey.length} B (not shown)`);

  const beforeDeploy = await isPqDeployed(wallet.smartAccount);
  console.log(`  deployed? ${beforeDeploy}`);

  const fundTx = await fundPqAccount({
    to: wallet.smartAccount,
    amountRaw: DRIP,
    funderKey: TESTNET_DOGFOOD_KEY,
  });
  console.log(`✓ funded $0.02 SBC → ${fundTx}`);
  const nativeTx = await fundPqNative({
    to: wallet.smartAccount,
    amountWei: NATIVE,
    funderKey: TESTNET_DOGFOOD_KEY,
  });
  console.log(`✓ funded 0.01 RUSD (prefund) → ${nativeTx}`);
  const bal1 = await getPqBalance(wallet.smartAccount);
  console.log(`  balance $${(Number(bal1) / 1e6).toFixed(4)}`);

  // Send a tiny amount back to the dogfood EOA.
  const result = await sendPqSbc({
    wallet,
    to: TESTNET_DOGFOOD_EOA,
    amountRaw: SEND,
    submitterKey: TESTNET_DOGFOOD_KEY,
  });
  console.log(`✓ send $0.005 via handleOps`);
  console.log(`  tx ${result.txHash}`);
  console.log(`  userOpHash ${result.userOpHash}`);
  console.log(`  first-deploy ${result.deployed}`);

  const bal2 = await getPqBalance(wallet.smartAccount);
  const deployed = await isPqDeployed(wallet.smartAccount);
  console.log(`  balance now $${(Number(bal2) / 1e6).toFixed(4)} · deployed=${deployed}`);

  if (bal2 !== bal1 - SEND) throw new Error(`balance mismatch: ${bal1} → ${bal2}`);
  if (!deployed) throw new Error("account not deployed after handleOps");

  console.log(`\n✅ first PQ wallet works on Radius testnet\n`);
  console.log(JSON.stringify({
    ok: true,
    smartAccount: wallet.smartAccount,
    fundTx,
    sendTx: result.txHash,
    userOpHash: result.userOpHash,
    balance: `$${(Number(bal2) / 1e6).toFixed(4)}`,
  }, null, 2));
}

main().catch((e) => {
  console.error("\n❌", e);
  process.exit(1);
});
