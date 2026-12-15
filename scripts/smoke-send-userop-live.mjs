/**
 * Live smoke for the eth_sendTransaction backend: sendUserOp() with an SBC
 * transfer (the only call type the relay will sponsor).
 */
import { encodeFunctionData, erc20Abi } from "viem";
import {
  createMnemonic,
  deriveKeys,
  zeroKeys,
  deriveAddresses,
  sendUserOp,
} from "../packages/core/src/index.ts";

const RELAY = "https://relay.superdupersimple.com/rpc/base";
const LIGHTHOUSE = "https://api.superdupersimple.com";
const SBC = "0xfdcC3dd6671eaB0709A4C0f3F53De9a333d80798"; // SBC on Base (18 decimals)
const AMOUNT = 1000n; // $0.001 (above dust threshold of 100)

async function fund(eoa) {
  const res = await fetch(`${LIGHTHOUSE}/fund`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ address: eoa }),
  });
  return res.json();
}

async function main() {
  const mnemonic = createMnemonic();
  const keys = deriveKeys(mnemonic);
  try {
    const addrs = await deriveAddresses(keys.evmPrivateKeyHex);
    console.log("eoa:", addrs.eoa);
    console.log("sa: ", addrs.radius);

    const funded = await fund(addrs.eoa);
    console.log("faucet:", funded);
    if (!funded.ok) throw new Error("faucet failed: " + JSON.stringify(funded));

    await new Promise((r) => setTimeout(r, 4000));

    // Self-transfer $0.001 SBC (SA → EOA) — same shape as a dApp eth_sendTransaction
    const data = encodeFunctionData({
      abi: erc20Abi,
      functionName: "transfer",
      args: [addrs.eoa, AMOUNT],
    });

    console.log("submitting sendUserOp (SBC transfer $0.001 SA → EOA)…");
    const result = await sendUserOp(
      keys.evmPrivateKeyHex,
      [{ to: SBC, data, value: 0n }],
      RELAY,
    );
    console.log("result:", result);
    if (!result.userOpHash) throw new Error("no userOpHash");
    if (!result.txHash && !result.pending) throw new Error("failed on-chain");
    if (!result.success && !result.pending) throw new Error("success=false");

    console.log("\n✅ LIVE sendUserOp PASS");
    console.log("userOpHash:", result.userOpHash);
    console.log("txHash:    ", result.txHash);
    console.log("success:   ", result.success, "pending:", result.pending);
    process.exitCode = 0;
  } catch (e) {
    console.error("\n❌ LIVE sendUserOp FAIL:", e.shortMessage || e.message || e);
    process.exitCode = 1;
  } finally {
    zeroKeys(keys);
  }
}

main();
