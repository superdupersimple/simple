#!/usr/bin/env node
/**
 * PROVE that the EXISTING SBC paymaster + relay + bundler can sponsor a UserOp
 * from our post-quantum (ML-DSA-87) smart account on Radius MAINNET — i.e. PQ
 * sends are GASLESS through the infra we already run, with no paymaster/relay
 * redeploy.
 *
 * Difference vs scripts/prove-pq-mainnet.mjs (self-submitted handleOps):
 *   - factory is bound to the CUSTOM Radius EntryPoint the relay uses
 *     (0xfA15…B04F), not canonical v0.7
 *   - the UserOp carries paymasterAndData from the relay's paymaster
 *   - it is submitted via the relay's bundler (eth_sendUserOperation), gasless
 *   - the PQ SA needs NO native RUSD (paymaster pays gas)
 *
 * The open question this answers: does the existing bundler accept a precompile
 * staticcall during validation + a ~7 KB signature?
 */
import { readFileSync, writeFileSync } from "node:fs";
import { execSync } from "node:child_process";
import {
  createPublicClient, createWalletClient, http, defineChain,
  encodeFunctionData, erc20Abi, getAddress, toHex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createPaymasterClient, getUserOperationHash } from "viem/account-abstraction";
import { generateMlDsa87Keypair, signUserOpHash, mldsaHexUtils } from "../packages/core/src/mldsa.js";
import { encodeCreateAccountCalldata, mldsaFactoryAbi } from "../packages/core/src/mldsa-account.js";

const CHAIN_ID = 723487;
const RPC = "https://rpc.radiustech.xyz";
const RELAY = "https://relay.superdupersimple.com/rpc/radius";
const ENTRYPOINT = getAddress("0xfA15FF1e8e3a66737fb161e4f9Fa8935daD7B04F"); // custom EP the relay uses
const SBC = getAddress("0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb");
const STORE = process.env.PQ_STORE ?? "/tmp/pq-deployer";
const FUNDER_STORE = process.env.PQ_FUNDER_STORE ?? "/tmp/pq-funder2";
const REUSE_FACTORY = process.env.CUSTOM_FACTORY;

const SEND_SBC = 500n;        // $0.0005 to move (clears the relay dust floor)
const SA_SBC_FUND = 2_000n;   // $0.002 deposited into the PQ SA

const chain = defineChain({ id: CHAIN_ID, name: "Radius", nativeCurrency: { name: "RUSD", symbol: "RUSD", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });

function deployerKey() {
  const w = JSON.parse(readFileSync(`${STORE}/wallet.json`, "utf8"));
  if (!/^0x[0-9a-fA-F]{64}$/.test(w.privateKey)) throw new Error("bad deployer key");
  return w.privateKey;
}
function factoryArtifact() {
  const a = JSON.parse(readFileSync("contracts/out/MLDSAAccountFactory.sol/MLDSAAccountFactory.json", "utf8"));
  return { bytecode: a.bytecode?.object ?? a.bytecode, abi: a.abi };
}

/** Relay JSON-RPC with the signed headers the relay expects (auth by EOA). */
function makeRelayRpc(privKey) {
  const account = privateKeyToAccount(privKey);
  return async (method, params) => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
    const timestamp = Date.now().toString();
    const pathname = new URL(RELAY).pathname;
    const enc = new TextEncoder().encode(body);
    const digest = await crypto.subtle.digest("SHA-256", enc);
    const bodyHash = Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
    const signature = await account.signMessage({ message: `simple:${timestamp}:${pathname}:${bodyHash}` });
    const res = await fetch(RELAY, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Simple-Address": account.address, "X-Simple-Timestamp": timestamp, "X-Simple-Signature": signature },
      body,
    });
    const j = await res.json().catch(() => ({ parseError: true, status: res.status }));
    return j;
  };
}

async function main() {
  const pub = createPublicClient({ chain, transport: http(RPC) });
  const dkey = deployerKey();
  const deployer = privateKeyToAccount(dkey);
  const wallet = createWalletClient({ account: deployer, chain, transport: http(RPC) });
  const gasPrice = await pub.getGasPrice();
  const relayRpc = makeRelayRpc(dkey);

  console.log(`\n⚡ PROVE paymaster-sponsored (GASLESS) PQ UserOp on Radius MAINNET`);
  console.log(`  relay ${RELAY}`);
  console.log(`  custom EntryPoint ${ENTRYPOINT}\n`);

  // ── 1. factory bound to the custom EntryPoint ──
  let factory;
  if (REUSE_FACTORY) {
    factory = getAddress(REUSE_FACTORY);
    console.log(`1️⃣  reusing custom-EP factory @ ${factory}\n`);
  } else {
    const { bytecode, abi } = factoryArtifact();
    console.log("1️⃣  deploying MLDSAAccountFactory(custom EntryPoint)…");
    const h = await wallet.deployContract({ abi, bytecode, args: [ENTRYPOINT], gas: 2_000_000n, gasPrice, type: "legacy" });
    const r = await pub.waitForTransactionReceipt({ hash: h });
    if (r.status !== "success" || !r.contractAddress) throw new Error(`factory deploy failed: ${h}`);
    factory = getAddress(r.contractAddress);
    console.log(`   ✓ factory @ ${factory} (tx ${h}, gas ${r.gasUsed})\n`);
  }

  // ── 2. PQ wallet + counterfactual SA ──
  const kp = generateMlDsa87Keypair();
  const sender = getAddress(await pub.readContract({ address: factory, abi: mldsaFactoryAbi, functionName: "getAddress", args: [mldsaHexUtils.toHex(kp.publicKey), 0n] }));
  writeFileSync(`${STORE}/pq-sponsored-keypair.json`, JSON.stringify({ sender, factory, publicKey: mldsaHexUtils.toHex(kp.publicKey), secretKey: mldsaHexUtils.toHex(kp.secretKey) }), { mode: 0o600 });
  console.log(`2️⃣  PQ SA ${sender}\n`);

  // ── 3. fund SBC only (NO native — paymaster pays gas) ──
  console.log("3️⃣  depositing real SBC (no native prefund — gasless)…");
  execSync(`npx tsx packages/cli/src/cli.ts send ${sender} ${(Number(SA_SBC_FUND) / 1e6).toFixed(6)} --store ${FUNDER_STORE} --json`, { stdio: "inherit" });
  const saSbc = await pub.readContract({ address: SBC, abi: erc20Abi, functionName: "balanceOf", args: [sender] });
  const saNat = await pub.getBalance({ address: sender });
  console.log(`   ✓ SA SBC $${(Number(saSbc) / 1e6).toFixed(4)} · native ${Number(saNat) / 1e18} RUSD (expect 0)\n`);

  // ── 4. build sponsored UserOp, ML-DSA sign, submit via relay bundler ──
  console.log("4️⃣  building paymaster-sponsored UserOp…");
  const nonce = await pub.readContract({ address: ENTRYPOINT, abi: [{ type: "function", name: "getNonce", stateMutability: "view", inputs: [{ name: "sender", type: "address" }, { name: "key", type: "uint192" }], outputs: [{ type: "uint256" }] }], functionName: "getNonce", args: [sender, 0n] });
  const factoryData = encodeCreateAccountCalldata(kp.publicKey, 0n);
  const callData = encodeFunctionData({
    abi: [{ type: "function", name: "execute", stateMutability: "nonpayable", inputs: [{ name: "dest", type: "address" }, { name: "value", type: "uint256" }, { name: "func", type: "bytes" }], outputs: [] }],
    functionName: "execute",
    args: [SBC, 0n, encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [deployer.address, SEND_SBC] })],
  });

  const gas = { callGasLimit: 250_000n, verificationGasLimit: 1_600_000n, preVerificationGas: 300_000n };
  const dummySig = signUserOpHash({ publicKey: kp.publicKey, secretKey: kp.secretKey }, ("0x" + "00".repeat(32)));

  const paymasterClient = createPaymasterClient({ transport: http(RELAY, {
    fetchFn: async (_url, init) => {
      const b = JSON.parse(init.body);
      const j = await relayRpc(b.method, b.params);
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: b.id, ...(j.error ? { error: j.error } : { result: j.result }) }), { headers: { "Content-Type": "application/json" } });
    },
  }) });

  const baseOp = { sender, nonce, factory, factoryData, callData, ...gas, maxFeePerGas: gasPrice, maxPriorityFeePerGas: gasPrice };
  let pm;
  try {
    pm = await paymasterClient.getPaymasterData({ ...baseOp, chainId: CHAIN_ID, entryPointAddress: ENTRYPOINT });
    console.log(`   ✓ paymaster sponsored: ${pm.paymaster}`);
  } catch (e) {
    console.error(`   ✗ paymaster refused: ${(e?.message || e).toString().slice(0, 300)}`);
    throw e;
  }

  const fullOp = {
    ...baseOp,
    paymaster: pm.paymaster,
    paymasterData: pm.paymasterData,
    paymasterVerificationGasLimit: pm.paymasterVerificationGasLimit ?? 100_000n,
    paymasterPostOpGasLimit: pm.paymasterPostOpGasLimit ?? 60_000n,
    signature: dummySig,
  };
  const userOpHash = getUserOperationHash({ userOperation: fullOp, entryPointAddress: ENTRYPOINT, entryPointVersion: "0.7", chainId: CHAIN_ID });
  const signature = signUserOpHash({ publicKey: kp.publicKey, secretKey: kp.secretKey }, userOpHash);

  const rpcOp = {
    sender, nonce: toHex(nonce), factory, factoryData, callData,
    callGasLimit: toHex(gas.callGasLimit), verificationGasLimit: toHex(gas.verificationGasLimit), preVerificationGas: toHex(gas.preVerificationGas),
    maxFeePerGas: toHex(gasPrice), maxPriorityFeePerGas: toHex(gasPrice),
    paymaster: pm.paymaster, paymasterVerificationGasLimit: toHex(fullOp.paymasterVerificationGasLimit), paymasterPostOpGasLimit: toHex(fullOp.paymasterPostOpGasLimit), paymasterData: pm.paymasterData,
    signature,
  };

  console.log("   submitting eth_sendUserOperation via relay bundler…");
  const sent = await relayRpc("eth_sendUserOperation", [rpcOp, ENTRYPOINT]);
  if (sent.error) {
    console.error(`   ✗ bundler rejected: ${JSON.stringify(sent.error).slice(0, 400)}`);
    throw new Error("bundler rejected sponsored PQ UserOp");
  }
  const opHash = sent.result;
  console.log(`   ✓ accepted · userOpHash ${opHash}\n`);

  // ── 5. poll receipt + verify ──
  console.log("5️⃣  polling for receipt…");
  let rcpt = null;
  for (let i = 0; i < 60 && !rcpt; i++) {
    const r = await relayRpc("eth_getUserOperationReceipt", [opHash]);
    if (r.result) rcpt = r.result; else await new Promise((s) => setTimeout(s, 1500));
  }
  const code = await pub.getCode({ address: sender });
  const saSbcAfter = await pub.readContract({ address: SBC, abi: erc20Abi, functionName: "balanceOf", args: [sender] });
  const moved = BigInt(saSbc) - BigInt(saSbcAfter);
  const deployed = !!code && code !== "0x";
  console.log(`   tx ${rcpt?.receipt?.transactionHash ?? "(timeout)"} · success ${rcpt?.success}`);
  console.log(`   SA deployed ${deployed} · SBC moved $${(Number(moved) / 1e6).toFixed(4)} (expected $${(Number(SEND_SBC) / 1e6).toFixed(4)})`);

  const ok = deployed && moved === SEND_SBC && rcpt?.success !== false;
  console.log(`\n${ok ? "✅ PROVEN" : "❌ FAILED"}: existing paymaster sponsors PQ UserOps — PQ is GASLESS on mainnet\n`);
  console.log(JSON.stringify({ ok, factory, sender, userOpHash: opHash, tx: rcpt?.receipt?.transactionHash ?? null, sbcMoved: `$${(Number(moved) / 1e6).toFixed(4)}`, nativeUsedBySA: "0 (paymaster paid)" }, null, 2));
  if (!ok) process.exit(1);
}

main().catch((e) => { console.error("\n❌", e?.message || e); process.exit(1); });
