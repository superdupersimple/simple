#!/usr/bin/env node
/**
 * PROVE MLDSAAccountV2 on Radius TESTNET (chain 72344), end to end:
 *
 *   A. Deploy MLDSAAccountV2 (implementation, ML-DSA-44 by default) + MLDSAAccountV2Factory
 *   B. New PQ wallet: first UserOp deploys it via initCode (factory → MLDSAProxy) and sends SBC;
 *      a bit-flipped signature is rejected with AA24; a second (steady-state) send measures cost
 *   C. x402 WITHOUT an ECDSA courier: the PQ SA signs EIP-3009 transferWithAuthorization via ERC-1271
 *      (createPqTypedDataSigner) and Radius's testnet x402 facilitator /verify + /settle it
 *   D. Migration: an account from the production ECDSA SimpleAccount factory (byte-identical on testnet and
 *      mainnet) upgrades IN PLACE to MLDSAAccountV2 with one ECDSA-signed UserOp; afterwards the ECDSA owner
 *      is locked out and the ML-DSA key moves funds from the same address
 *
 * Usage:
 *   (cd contracts && forge build)                       # artifacts in contracts/out/
 *   RADIUS_TEST_PK=0x… packages/cli/node_modules/.bin/tsx scripts/prove-pq-v2-testnet.mjs [--yes]
 *
 * RADIUS_TEST_PK: a TESTNET-ONLY funder key, read from the environment only (never written anywhere).
 * Every transaction is simulated first and asks for y (or 'all') unless --yes. ~0.03 SBC + ~0.02 RUSD.
 * Optional env: PQ_SET=44|65|87 (default 44), V2_FACTORY=0x… (reuse a deployed factory; skips step A).
 */
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import {
  createPublicClient, createWalletClient, defineChain, http, encodeDeployData, encodeFunctionData, erc20Abi,
  getAddress, parseEventLogs, domainSeparator, bytesToHex, hexToBytes, formatUnits, toHex, keccak256,
} from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { entryPoint07Abi, getUserOperationHash, toPackedUserOperation } from "viem/account-abstraction";
import {
  MLDSA_SETS, generateMlDsaKeypair, encodeV2CreateAccountCalldata, encodeInitMLDSACalldata, signV2UserOpHash,
  createPqTypedDataSigner, mldsaV2FactoryAbi, mldsaV2AccountAbi,
} from "../packages/core/src/mldsa-v2.ts";

const CHAIN_ID = 72344;
const RPC = "https://rpc.testnet.radiustech.xyz";
const EXPLORER = "https://testnet.radiustech.xyz/tx/";
const FACILITATOR = "https://facilitator.testnet.radiustech.xyz";
const EP = getAddress("0xfA15FF1e8e3a66737fb161e4f9Fa8935daD7B04F");          // relay EntryPoint (v0.7 code), as on mainnet
const SBC = getAddress("0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb");
const ECDSA_FACTORY = getAddress("0x7d8fB3E53d345601a02C3214e314f28668510b03"); // production SimpleAccount factory
const IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const SET = process.env.PQ_SET ?? "44";
if (!MLDSA_SETS[SET]) throw new Error(`PQ_SET must be 44, 65 or 87`);

const chain = defineChain({ id: CHAIN_ID, name: "Radius Testnet", nativeCurrency: { name: "RUSD", symbol: "RUSD", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC) });
if ((await pub.getChainId()) !== CHAIN_ID) throw new Error("RPC is not Radius testnet — refusing");
const rawKey = (process.env.RADIUS_TEST_PK ?? "").trim();
if (!rawKey) throw new Error("RADIUS_TEST_PK is not set in this shell (export it first; testnet-only funder key)");
const key = rawKey.startsWith("0x") ? rawKey : `0x${rawKey}`; // accept with or without 0x, like eth-account
if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error("RADIUS_TEST_PK is set but is not a 32-byte hex key");
const funder = privateKeyToAccount(key);
const wallet = createWalletClient({ account: funder, chain, transport: http(RPC) });
const gasPrice = await pub.getGasPrice();

const art = (f, n) => {
  const a = JSON.parse(readFileSync(`contracts/out/${f}.sol/${n}.json`, "utf8"));
  return { abi: a.abi, bytecode: a.bytecode?.object ?? a.bytecode };
};
const ecdsaFactoryAbi = [
  { type: "function", name: "getAddress", stateMutability: "view", inputs: [{ name: "owner", type: "address" }, { name: "salt", type: "uint256" }], outputs: [{ type: "address" }] },
  { type: "function", name: "createAccount", stateMutability: "nonpayable", inputs: [{ name: "owner", type: "address" }, { name: "salt", type: "uint256" }], outputs: [{ type: "address" }] },
];
const executeAbi = [{ type: "function", name: "execute", stateMutability: "nonpayable", inputs: [{ name: "dest", type: "address" }, { name: "value", type: "uint256" }, { name: "func", type: "bytes" }], outputs: [] }];
const eip3009Abi = [{
  type: "function", name: "transferWithAuthorization", stateMutability: "nonpayable",
  inputs: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }, { name: "signature", type: "bytes" }], outputs: [],
}, { type: "function", name: "DOMAIN_SEPARATOR", stateMutability: "view", inputs: [], outputs: [{ type: "bytes32" }] }];

// ── helpers ──
let approveAll = process.argv.includes("--yes");
const rl = createInterface({ input: process.stdin, output: process.stdout });
const rows = [];
const row = (test, ok, detail, tx) => { rows.push({ test, ok, detail, tx }); console.log(`   ${ok ? "PASS" : "FAIL"}  ${test}: ${detail}`); };
const short = (e) => (e?.shortMessage ?? e?.message ?? String(e)).split("\n")[0].slice(0, 160);
const reason = (e) => { const m = `${e?.shortMessage ?? ""} ${e?.message ?? ""} ${e?.metaMessages?.join(" ") ?? ""}`.match(/AA\d\d[^"\n)]*/); return m ? m[0].trim() : short(e); };
const sbcBal = (a) => pub.readContract({ address: SBC, abi: erc20Abi, functionName: "balanceOf", args: [a] });
const randAddr = () => privateKeyToAccount(generatePrivateKey()).address;

async function confirm(desc) {
  if (approveAll) return console.log(`\n>>> SENDING (approved): ${desc}`);
  const a = (await rl.question(`\n>>> ABOUT TO SEND A TESTNET TRANSACTION: ${desc}\n    Type y to send, 'all' for every remaining one, anything else to stop: `)).trim().toLowerCase();
  if (a === "all") approveAll = true; else if (a !== "y") { console.log("Stopped. Not sent."); process.exit(1); }
}
async function sendTx(desc, { to, data, value = 0n, gas }) {
  try { await pub.call({ account: funder.address, to, data, value, gas }); }
  catch (e) { throw new Error(`dry run failed before "${desc}": ${reason(e)} (nothing sent)`); }
  await confirm(`${desc} (gas limit ${gas.toLocaleString()})`);
  const hash = await wallet.sendTransaction({ to, data, value, gas, gasPrice, type: "legacy" });
  const r = await pub.waitForTransactionReceipt({ hash });
  console.log(`    ${EXPLORER}${hash}  status=${r.status}  gas=${r.gasUsed.toLocaleString()}`);
  if (r.status !== "success") throw new Error(`${desc} reverted`);
  return r;
}
async function deploy(desc, { abi, bytecode }, args) {
  const r = await sendTx(desc, { data: encodeDeployData({ abi, bytecode, args }), gas: 3_000_000n });
  return getAddress(r.contractAddress);
}
async function fund(addr, sbcRaw, rusdWei, label) {
  await sendTx(`Move $${formatUnits(sbcRaw, 6)} SBC into ${label}`, { to: SBC, data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [addr, sbcRaw] }), gas: 300_000n });
  await sendTx(`Move ${formatUnits(rusdWei, 18)} RUSD into ${label} (EntryPoint prefund)`, { to: addr, value: rusdWei, gas: 150_000n });
}
const transferCall = (to, amt) => encodeFunctionData({ abi: executeAbi, functionName: "execute", args: [SBC, 0n, encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, amt] })] });
function makeOp({ sender, nonce, callData, factory, factoryData, vgl, cgl, pvg }) {
  return { sender, nonce, factory, factoryData, callData, callGasLimit: cgl, verificationGasLimit: vgl, preVerificationGas: pvg, maxFeePerGas: gasPrice, maxPriorityFeePerGas: gasPrice, signature: "0x" };
}
const opHash = (op) => getUserOperationHash({ userOperation: op, entryPointAddress: EP, entryPointVersion: "0.7", chainId: CHAIN_ID });
const handleOpsData = (op) => encodeFunctionData({ abi: entryPoint07Abi, functionName: "handleOps", args: [[toPackedUserOperation(op)], funder.address] });
async function simulateOp(op) {
  try { await pub.simulateContract({ account: funder.address, address: EP, abi: entryPoint07Abi, functionName: "handleOps", args: [[toPackedUserOperation(op)], funder.address], gas: 4_000_000n }); return "ACCEPTED"; }
  catch (e) { return reason(e); }
}
function outcome(receipt, hash) {
  const ev = parseEventLogs({ abi: entryPoint07Abi, logs: receipt.logs, eventName: "UserOperationEvent" }).find((l) => l.args.userOpHash === hash);
  return ev ? { success: ev.args.success, gas: ev.args.actualGasUsed } : { success: false, gas: 0n };
}
async function sendOp(desc, op) {
  const r = await sendTx(desc, { to: EP, data: handleOpsData(op), gas: 4_000_000n });
  return { r, ...outcome(r, opHash(op)) };
}

console.log(`Funder ${funder.address} · SBC $${formatUnits(await sbcBal(funder.address), 6)} · ML-DSA-${SET} · gas price ${formatUnits(gasPrice, 9)} gwei`);
const V2 = art("MLDSAAccountV2", "MLDSAAccountV2"), FAC = art("MLDSAAccountV2Factory", "MLDSAAccountV2Factory");
const { precompile, publicKeyBytes, signatureBytes } = MLDSA_SETS[SET];

// ── A. implementation + factory ──
console.log("\n=== A. MLDSAAccountV2 implementation + factory");
let factory = process.env.V2_FACTORY ? getAddress(process.env.V2_FACTORY) : null;
let impl;
if (factory) {
  impl = await pub.readContract({ address: factory, abi: mldsaV2FactoryAbi, functionName: "implementation" });
  console.log(`   reusing factory ${factory} → implementation ${impl}`);
} else {
  impl = await deploy(`Deploy MLDSAAccountV2 implementation (ML-DSA-${SET}, EntryPoint ${EP.slice(0, 10)}…, holds no key)`, V2,
    [EP, precompile, BigInt(publicKeyBytes), BigInt(signatureBytes), "0x"]);
  factory = await deploy("Deploy MLDSAAccountV2Factory", FAC, [impl]);
  console.log(`   implementation ${impl}\n   factory        ${factory}`);
}

// ── B. new PQ wallet via initCode ──
console.log(`\n=== B. New ML-DSA-${SET} wallet (deployed by its first UserOp)`);
const kp = generateMlDsaKeypair(SET);
const sa = await pub.readContract({ address: factory, abi: mldsaV2FactoryAbi, functionName: "getAddress", args: [bytesToHex(kp.publicKey), 0n] });
const payee = randAddr();
const op0 = makeOp({ sender: sa, nonce: 0n, callData: transferCall(payee, 500n), factory, factoryData: encodeV2CreateAccountCalldata(kp.publicKey, 0n), vgl: 1_500_000n, cgl: 150_000n, pvg: 50_000n });
op0.signature = signV2UserOpHash(SET, kp.secretKey, opHash(op0)); // signed BEFORE funding
console.log(`   counterfactual SA ${sa} (signature ${hexToBytes(op0.signature).length} B — no public key)`);
await fund(sa, 4_000n, 6_000_000_000_000_000n, `PQ SA ${sa.slice(0, 10)}…`);
let res = await sendOp(`First UserOp: deploy the SA via initCode + send $0.0005`, op0);
row("V2 SA deployed via initCode + first send", res.success && (await sbcBal(payee)) === 500n, `UserOp success=${res.success}; tx gas ${res.r.gasUsed.toLocaleString()}`, res.r.transactionHash);
const op1 = makeOp({ sender: sa, nonce: 1n, callData: transferCall(payee, 500n), vgl: 250_000n, cgl: 130_000n, pvg: 40_000n });
op1.signature = signV2UserOpHash(SET, kp.secretKey, opHash(op1));
const flipped = hexToBytes(op1.signature); flipped[11] ^= 1;
const sim = await simulateOp({ ...op1, signature: bytesToHex(flipped) });
row("Bit-flipped signature rejected", /AA24/.test(sim), sim);
res = await sendOp("Steady-state send $0.0005 (SA already deployed)", op1);
row("Steady-state send", res.success, `tx gas ${res.r.gasUsed.toLocaleString()} (UserOp ${res.gas.toLocaleString()})`, res.r.transactionHash);

// ── C. x402 via the hosted facilitator, signed by the PQ SA itself (ERC-1271) ──
console.log("\n=== C. x402 payment signed by the PQ smart account (no ECDSA courier)");
const domain = { name: "Stable Coin", version: "1", chainId: CHAIN_ID, verifyingContract: SBC };
const onchainDS = await pub.readContract({ address: SBC, abi: eip3009Abi, functionName: "DOMAIN_SEPARATOR" });
if (domainSeparator({ domain }) !== onchainDS) throw new Error("SBC EIP-712 domain mismatch");
const signer = createPqTypedDataSigner({ set: SET, secretKey: kp.secretKey, account: sa, chainId: CHAIN_ID });
const merchant = randAddr();
const auth = { from: sa, to: merchant, value: 1000n, validAfter: 0n, validBefore: BigInt(Math.floor(Date.now() / 1000) + 600), nonce: keccak256(toHex(generatePrivateKey())) };
const types = { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] };
const sig = await signer.signTypedData({ domain, types, primaryType: "TransferWithAuthorization", message: auth });
const accepted = { scheme: "exact", network: `eip155:${CHAIN_ID}`, amount: "1000", asset: SBC, payTo: merchant, maxTimeoutSeconds: 600, extra: { assetTransferMethod: "eip3009", name: "Stable Coin", version: "1" } };
const body = (s, value = "1000") => JSON.stringify({ x402Version: 2, paymentRequirements: accepted, paymentPayload: { x402Version: 2, accepted, payload: { signature: s,
  authorization: { from: sa, to: merchant, value, validAfter: "0", validBefore: auth.validBefore.toString(), nonce: auth.nonce } } } });
const post = async (path, b) => { const r = await fetch(FACILITATOR + path, { method: "POST", headers: { "content-type": "application/json" }, body: b }); return r.json().catch(() => ({ http: r.status })); };
const vBad = await post("/verify", body(sig, "999"));
row("Facilitator /verify rejects a changed amount", vBad.isValid === false, JSON.stringify(vBad).slice(0, 140));
const v = await post("/verify", body(sig));
row(`Facilitator /verify accepts the PQ SA's ${hexToBytes(sig).length}-byte ERC-1271 signature`, v.isValid === true, JSON.stringify(v).slice(0, 140));
let paidVia = null;
if (v.isValid) {
  const s = await post("/settle", body(sig));
  const got = await sbcBal(merchant);
  row("Facilitator /settle pays the merchant from the PQ SA", s.success === true && got === 1000n, `${JSON.stringify(s).slice(0, 160)}; merchant $${formatUnits(got, 6)}`, s.transaction);
  if (s.success) paidVia = "facilitator";
}
if (!paidVia) {
  console.log("   Hosted facilitator did not settle — proving the on-chain path with a self-relayed transferWithAuthorization(…, bytes)");
  const r = await sendTx("Relay the PQ SA's EIP-3009 authorization ourselves", { to: SBC, data: encodeFunctionData({ abi: eip3009Abi, functionName: "transferWithAuthorization", args: [sa, merchant, 1000n, 0n, auth.validBefore, auth.nonce, sig] }), gas: 600_000n });
  row("Self-relayed EIP-3009 from the PQ SA (ERC-1271)", (await sbcBal(merchant)) === 1000n, `merchant $${formatUnits(await sbcBal(merchant), 6)}`, r.transactionHash);
}

// ── D. migrate a production ECDSA SimpleAccount in place ──
console.log("\n=== D. In-place migration of an ECDSA SimpleAccount (production factory) to MLDSAAccountV2");
const owner = privateKeyToAccount(generatePrivateKey());
const salt = BigInt(keccak256(toHex(generatePrivateKey()))) & ((1n << 64n) - 1n);
const legacy = await pub.readContract({ address: ECDSA_FACTORY, abi: ecdsaFactoryAbi, functionName: "getAddress", args: [owner.address, salt] });
const ecdsaSign = async (op) => owner.signMessage({ message: { raw: opHash(op) } });
const payee2 = randAddr();
const e0 = makeOp({ sender: legacy, nonce: 0n, callData: transferCall(payee2, 500n), factory: ECDSA_FACTORY, factoryData: encodeFunctionData({ abi: ecdsaFactoryAbi, functionName: "createAccount", args: [owner.address, salt] }), vgl: 600_000n, cgl: 150_000n, pvg: 50_000n });
e0.signature = await ecdsaSign(e0);
const kp2 = generateMlDsaKeypair(SET);
console.log(`   legacy ECDSA SA ${legacy}`);
await fund(legacy, 2_000n, 6_000_000_000_000_000n, `legacy SA ${legacy.slice(0, 10)}…`);
res = await sendOp("Create the legacy ECDSA SA (production factory) + send $0.0005 with ECDSA", e0);
row("Legacy ECDSA SA works", res.success, `tx gas ${res.r.gasUsed.toLocaleString()}`, res.r.transactionHash);
const before = await sbcBal(legacy);
const upgrade = encodeFunctionData({ abi: executeAbi, functionName: "execute", args: [legacy, 0n, encodeFunctionData({ abi: mldsaV2AccountAbi, functionName: "upgradeToAndCall", args: [impl, encodeInitMLDSACalldata(kp2.publicKey)] })] });
const e1 = makeOp({ sender: legacy, nonce: 1n, callData: upgrade, vgl: 300_000n, cgl: 1_500_000n, pvg: 60_000n });
e1.signature = await ecdsaSign(e1);
res = await sendOp(`MIGRATE: one ECDSA-signed UserOp upgrades the SA in place to ML-DSA-${SET}`, e1);
const implNow = getAddress(`0x${(await pub.getStorageAt({ address: legacy, slot: IMPL_SLOT })).slice(-40)}`);
const keyPtr = await pub.readContract({ address: legacy, abi: mldsaV2AccountAbi, functionName: "keyPointer" });
const migrated = res.success && implNow === impl && BigInt(keyPtr) !== 0n && (await sbcBal(legacy)) === before;
row("Upgrade in place (same address, same funds, key stored)", migrated, `implementation=${implNow === impl ? "V2" : implNow}; key ${keyPtr}; tx gas ${res.r.gasUsed.toLocaleString()}`, res.r.transactionHash);
const e2 = makeOp({ sender: legacy, nonce: 2n, callData: transferCall(payee2, 500n), vgl: 250_000n, cgl: 130_000n, pvg: 40_000n });
const simOld = await simulateOp({ ...e2, signature: await ecdsaSign(e2) });
row("Old ECDSA owner's UserOp rejected", /AA24/.test(simOld), simOld);
let direct;
try { await pub.call({ account: owner.address, to: legacy, data: transferCall(owner.address, 500n) }); direct = "ACCEPTED (should be rejected!)"; } catch (e) { direct = `Rejected: ${short(e)}`; }
row("Old owner calling execute() directly rejected", direct.startsWith("Rejected"), direct);
e2.signature = signV2UserOpHash(SET, kp2.secretKey, opHash(e2));
res = await sendOp("After migration: send $0.0005 with the new ML-DSA key", e2);
row("New ML-DSA key controls the migrated SA", res.success && (await sbcBal(payee2)) === 1000n, `tx gas ${res.r.gasUsed.toLocaleString()}`, res.r.transactionHash);

// ── summary ──
rl.close();
const passed = rows.filter((r) => r.ok).length;
console.log(`\n${"=".repeat(90)}\n${passed}/${rows.length} passed`);
for (const r of rows) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.test}${r.tx ? `  ${EXPLORER}${r.tx}` : ""}`);
process.exit(passed === rows.length ? 0 : 1);
