#!/usr/bin/env node
/**
 * Deploy the production MLDSAAccountFactory to Radius MAINNET, bound to the
 * custom EntryPoint the relay/paymaster/bundler use (0xfA15...B04F).
 *
 * This is the canonical PQ factory pinned in networks.ts (RADIUS_MAINNET.mldsaFactory).
 * Deployer key: /tmp/pq-deployer/wallet.json (file store, 0600). On Radius an
 * EOA's SBC folds into native RUSD, so a faucet-funded EOA pays the gas.
 *
 * Usage: npx tsx scripts/deploy-pq-factory-mainnet.mjs
 */
import { readFileSync } from "node:fs";
import { createPublicClient, createWalletClient, http, defineChain, getAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const RPC = "https://rpc.radiustech.xyz";
const ENTRYPOINT = getAddress("0xfA15FF1e8e3a66737fb161e4f9Fa8935daD7B04F");
const STORE = process.env.PQ_STORE ?? "/tmp/pq-deployer";

const chain = defineChain({
  id: 723487,
  name: "Radius",
  nativeCurrency: { name: "RUSD", symbol: "RUSD", decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
});

const w = JSON.parse(readFileSync(`${STORE}/wallet.json`, "utf8"));
if (!/^0x[0-9a-fA-F]{64}$/.test(w.privateKey)) throw new Error("no deployer key");
const deployer = privateKeyToAccount(w.privateKey);

const art = JSON.parse(readFileSync("contracts/out/MLDSAAccountFactory.sol/MLDSAAccountFactory.json", "utf8"));
const bytecode = art.bytecode?.object ?? art.bytecode;

const pub = createPublicClient({ chain, transport: http(RPC) });
const wallet = createWalletClient({ account: deployer, chain, transport: http(RPC) });

const bal = await pub.getBalance({ address: deployer.address });
const gasPrice = await pub.getGasPrice();
console.log(`deployer ${deployer.address} native ${Number(bal) / 1e18} RUSD · gasPrice ${Number(gasPrice) / 1e9} gwei`);

console.log("deploying MLDSAAccountFactory(custom EntryPoint v0.7)…");
const hash = await wallet.deployContract({ abi: art.abi, bytecode, args: [ENTRYPOINT], gas: 2_000_000n, gasPrice, type: "legacy" });
const rcpt = await pub.waitForTransactionReceipt({ hash });
if (rcpt.status !== "success" || !rcpt.contractAddress) throw new Error(`deploy failed: ${hash}`);

const factory = getAddress(rcpt.contractAddress);
const code = await pub.getCode({ address: factory });
console.log(JSON.stringify({
  ok: true,
  mldsaFactory: factory,
  entryPoint: ENTRYPOINT,
  deployTx: hash,
  gasUsed: rcpt.gasUsed.toString(),
  codeBytes: code ? (code.length - 2) / 2 : 0,
}, null, 2));
