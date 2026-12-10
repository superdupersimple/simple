#!/usr/bin/env node
/**
 * PROVE the post-quantum ERC-4337 path on Radius MAINNET (chain 723487).
 *
 * End-to-end, with real funds:
 *   1. Deploy our own MLDSAAccountFactory (EntryPoint v0.7) to mainnet
 *   2. Generate an ML-DSA-87 wallet, compute its smart-account address
 *   3. Fund the PQ SA: SBC (to transfer) + native RUSD (EntryPoint prefund)
 *   4. EntryPoint.handleOps: deploy the SA via initCode + ML-DSA validateUserOp
 *      (7 KB sig verified by the mainnet precompile) + SBC transfer
 *   5. Verify: SA deployed, SBC moved
 *
 * Gas is NOT sponsored here (a deploy + raw handleOps are not paymaster UserOps);
 * the deployer EOA pays mainnet RUSD. On Radius an EOA's SBC *is* its native
 * RUSD (same balance), so the faucet-funded, consolidated EOA can pay.
 *
 * Deployer key read from /tmp/pq-deployer/wallet.json (file-store, 0600).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { execSync } from "node:child_process";
import {
  createPublicClient,
  createWalletClient,
  http,
  defineChain,
  encodeFunctionData,
  erc20Abi,
  getAddress,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  entryPoint07Abi,
  getUserOperationHash,
  toPackedUserOperation,
} from "viem/account-abstraction";
import { generateMlDsa87Keypair, signUserOpHash, mldsaHexUtils } from "../packages/core/src/mldsa.js";
import {
  encodeCreateAccountCalldata,
  mldsaFactoryAbi,
} from "../packages/core/src/mldsa-account.js";

// ── mainnet constants ──
const CHAIN_ID = 723487;
const RPC = "https://rpc.radiustech.xyz";
const ENTRYPOINT = getAddress("0x0000000071727De22E5E9d8BAf0edAc6f37da032"); // v0.7
const SBC = getAddress("0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb");
const STORE = process.env.PQ_STORE ?? "/tmp/pq-deployer";
const FUNDER_STORE = process.env.PQ_FUNDER_STORE ?? "/tmp/pq-funder"; // real-SBC SA
const REUSE_FACTORY = process.env.FACTORY; // reuse an already-deployed factory

const SEND_SBC = 500n;                 // $0.0005 the PQ SA will transfer
const SA_SBC_FUND = 1_000n;            // $0.001 SBC into the PQ SA
const SA_NATIVE_FUND = 2_500_000_000_000_000n; // 0.0025 RUSD prefund headroom

const chain = defineChain({
  id: CHAIN_ID,
  name: "Radius",
  nativeCurrency: { name: "RUSD", symbol: "RUSD", decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
});

function loadDeployerKey() {
  const w = JSON.parse(readFileSync(`${STORE}/wallet.json`, "utf8"));
  const pk = w.privateKey;
  if (!/^0x[0-9a-fA-F]{64}$/.test(pk)) throw new Error("no valid privateKey in wallet.json");
  return pk;
}

function loadFactoryBytecode() {
  const a = JSON.parse(readFileSync("contracts/out/MLDSAAccountFactory.sol/MLDSAAccountFactory.json", "utf8"));
  const bc = a.bytecode?.object ?? a.bytecode;
  if (!bc || !bc.startsWith("0x")) throw new Error("no factory bytecode");
  return { bytecode: bc, abi: a.abi };
}

async function main() {
  const pub = createPublicClient({ chain, transport: http(RPC) });
  const deployerKey = loadDeployerKey();
  const deployer = privateKeyToAccount(deployerKey);
  const wallet = createWalletClient({ account: deployer, chain, transport: http(RPC) });
  const gasPrice = await pub.getGasPrice();

  console.log(`\n🔐 PROVE post-quantum path on Radius MAINNET (chain ${CHAIN_ID})`);
  console.log(`  deployer/submitter EOA ${deployer.address}`);
  const nat0 = await pub.getBalance({ address: deployer.address });
  console.log(`  deployer native: ${Number(nat0) / 1e18} RUSD · gasPrice ${Number(gasPrice) / 1e9} gwei\n`);

  // ── 1. Deploy the factory (or reuse) ──
  let factory;
  let deployHash = REUSE_FACTORY ?? null;
  if (REUSE_FACTORY) {
    factory = getAddress(REUSE_FACTORY);
    console.log(`1️⃣  reusing MLDSAAccountFactory @ ${factory}\n`);
  } else {
    const { bytecode, abi } = loadFactoryBytecode();
    console.log("1️⃣  deploying MLDSAAccountFactory(EntryPoint v0.7)…");
    deployHash = await wallet.deployContract({ abi, bytecode, args: [ENTRYPOINT], gas: 2_000_000n, gasPrice, type: "legacy" });
    const deployRcpt = await pub.waitForTransactionReceipt({ hash: deployHash });
    if (deployRcpt.status !== "success" || !deployRcpt.contractAddress) throw new Error(`factory deploy failed: ${deployHash}`);
    factory = getAddress(deployRcpt.contractAddress);
    console.log(`   ✓ factory @ ${factory}  (tx ${deployHash}, gas ${deployRcpt.gasUsed})\n`);
  }

  // ── 2. ML-DSA-87 wallet + counterfactual SA (keypair persisted) ──
  console.log("2️⃣  generating ML-DSA-87 wallet…");
  const kp = generateMlDsa87Keypair();
  const smartAccount = getAddress(
    await pub.readContract({ address: factory, abi: mldsaFactoryAbi, functionName: "getAddress", args: [mldsaHexUtils.toHex(kp.publicKey), 0n] }),
  );
  writeFileSync(`${STORE}/pq-keypair.json`, JSON.stringify({ smartAccount, factory, publicKey: mldsaHexUtils.toHex(kp.publicKey), secretKey: mldsaHexUtils.toHex(kp.secretKey) }), { mode: 0o600 });
  console.log(`   ✓ PQ SA ${smartAccount} (pk ${kp.publicKey.length} B, sig 4627 B · keypair saved 0600)\n`);

  // ── 3. Fund the PQ SA ──
  console.log("3️⃣  funding PQ SA…");
  // Native prefund: from the deployer EOA (its SBC is folded native RUSD).
  const fundNat = await wallet.sendTransaction({ to: smartAccount, value: SA_NATIVE_FUND, gas: 50_000n, gasPrice, type: "legacy" });
  await pub.waitForTransactionReceipt({ hash: fundNat });
  // Real ERC-20 SBC: from a funded Smart Account via the lighthouse (sponsored UserOp).
  // (The deployer EOA holds folded native, not transferable ERC-20 SBC.)
  const sbcAmt = (Number(SA_SBC_FUND) / 1e6).toFixed(6);
  console.log(`   • depositing $${sbcAmt} real SBC into SA via lighthouse (store ${FUNDER_STORE})…`);
  execSync(`npx tsx packages/cli/src/cli.ts send ${smartAccount} ${sbcAmt} --store ${FUNDER_STORE} --json`, { stdio: "inherit" });
  const saSbc = await pub.readContract({ address: SBC, abi: erc20Abi, functionName: "balanceOf", args: [smartAccount] });
  const saNat = await pub.getBalance({ address: smartAccount });
  console.log(`   ✓ SA SBC $${(Number(saSbc) / 1e6).toFixed(4)} · native ${Number(saNat) / 1e18} RUSD\n`);
  if (BigInt(saSbc) < SEND_SBC) throw new Error(`SA SBC ${saSbc} < send ${SEND_SBC}; funding failed`);

  // ── 4. Build + ML-DSA-sign UserOp, submit handleOps ──
  console.log("4️⃣  handleOps: deploy SA + ML-DSA validate + SBC transfer…");
  const nonce = await pub.readContract({ address: ENTRYPOINT, abi: entryPoint07Abi, functionName: "getNonce", args: [smartAccount, 0n] });
  const callData = encodeFunctionData({
    abi: [{ type: "function", name: "execute", stateMutability: "nonpayable", inputs: [{ name: "dest", type: "address" }, { name: "value", type: "uint256" }, { name: "func", type: "bytes" }], outputs: [] }],
    functionName: "execute",
    args: [SBC, 0n, encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [deployer.address, SEND_SBC] })],
  });
  const unsigned = {
    sender: smartAccount,
    nonce,
    factory,
    factoryData: encodeCreateAccountCalldata(kp.publicKey, 0n),
    callData,
    callGasLimit: 200_000n,
    verificationGasLimit: 1_200_000n,
    preVerificationGas: 150_000n,
    maxFeePerGas: gasPrice,
    maxPriorityFeePerGas: gasPrice,
    signature: "0x",
  };
  const userOpHash = getUserOperationHash({ userOperation: unsigned, entryPointAddress: ENTRYPOINT, entryPointVersion: "0.7", chainId: CHAIN_ID });
  const signature = signUserOpHash({ publicKey: kp.publicKey, secretKey: kp.secretKey }, userOpHash);
  const packed = toPackedUserOperation({ ...unsigned, signature });

  const opHash = await wallet.writeContract({
    address: ENTRYPOINT, abi: entryPoint07Abi, functionName: "handleOps",
    args: [[packed], deployer.address], gas: 2_500_000n, gasPrice, type: "legacy",
  });
  const opRcpt = await pub.waitForTransactionReceipt({ hash: opHash });
  if (opRcpt.status !== "success") throw new Error(`handleOps reverted: ${opHash}`);
  console.log(`   ✓ handleOps tx ${opHash} (gas ${opRcpt.gasUsed})`);
  console.log(`   userOpHash ${userOpHash}\n`);

  // ── 5. Verify ──
  const code = await pub.getCode({ address: smartAccount });
  const saSbcAfter = await pub.readContract({ address: SBC, abi: erc20Abi, functionName: "balanceOf", args: [smartAccount] });
  const deployed = !!code && code !== "0x";
  const moved = BigInt(saSbc) - BigInt(saSbcAfter);
  console.log("5️⃣  verify:");
  console.log(`   SA deployed: ${deployed} (code ${deployed ? (code.length - 2) / 2 + " B" : "none"})`);
  console.log(`   SBC moved out of SA: $${(Number(moved) / 1e6).toFixed(4)} (expected $${(Number(SEND_SBC) / 1e6).toFixed(4)})`);

  const ok = deployed && moved === SEND_SBC;
  console.log(`\n${ok ? "✅ PROVEN" : "❌ FAILED"}: ML-DSA-87 ERC-4337 account works on Radius MAINNET\n`);
  console.log(JSON.stringify({ ok, chain: CHAIN_ID, factory, smartAccount, deployTx: deployHash, handleOpsTx: opHash, userOpHash, sbcMoved: `$${(Number(moved) / 1e6).toFixed(4)}` }, null, 2));
  if (!ok) process.exit(1);
}

main().catch((e) => { console.error("\n❌", e); process.exit(1); });
