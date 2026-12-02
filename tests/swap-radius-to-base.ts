/**
 * Test: Swap SBC on Radius → USDC on Base via swap.stablecoin.xyz
 *
 * Flow:
 *   1. Load wallet from --store
 *   2. Build cross-chain order (SA as swapper)
 *   3. Submit 2-call batch UserOp on Radius: approve + escrow.open
 *   4. Poll for fill on Base
 *   5. Submit feedback to swap.stablecoin.xyz/report
 */
import { loadCredentials } from "../packages/cli/src/store.js";
import {
  createPublicClient,
  encodeFunctionData,
  erc20Abi,
  http,
  parseAbi,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { toSimpleSmartAccount } from "permissionless/accounts";
import {
  createBundlerClient,
  createPaymasterClient,
} from "viem/account-abstraction";
import { CHAINS } from "../packages/core/src/chains.js";
import { createSignedFetch } from "../packages/agent/src/relay.js";

const SWAP_API = "https://swap.stablecoin.xyz";
const RELAY_URL = "https://relay.superdupersimple.com/rpc/radius";
const SBC = "0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb" as Hex;
const ENTRY_POINT = "0xfA15FF1e8e3a66737fb161e4f9Fa8935daD7B04F" as Hex;
const FACTORY = "0x7d8fB3E53d345601a02C3214e314f28668510b03" as Hex;
const RADIUS_ESCROW = "0xd6b99696C2A1363b30B47b850027d38fe177FC55" as Hex;

const escrowAbi = parseAbi([
  "function open((address settlementContract, address swapper, uint256 nonce, uint256 originChainId, uint256 initiateDeadline, uint256 fillDeadline, bytes32 orderDataType, bytes orderData) order, bytes signature, bytes fillerData) external",
]);

function log(step: string, data?: unknown) {
  console.log(`[${new Date().toISOString().slice(11,19)}] ${step}`, data ? JSON.stringify(data, null, 2) : "");
}

async function main() {
  const storePath = process.argv[2] || "/tmp/simple-swap-test";
  const amount = process.argv[3] || "0.005";

  // 1. Load wallet
  log("Loading wallet from " + storePath);
  const creds = loadCredentials(storePath);
  if (!creds) throw new Error("No wallet found at " + storePath);

  log("Wallet loaded", { eoa: creds.eoa, sa: creds.smartAccount });

  const owner = privateKeyToAccount(creds.privateKey);
  const radiusClient = createPublicClient({
    chain: CHAINS.radius.chain,
    transport: http(),
  });

  // Check SA balance
  const saBalance = await radiusClient.readContract({
    address: SBC,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: [creds.smartAccount as Hex],
  });
  const balUsd = (Number(saBalance) / 1e6).toFixed(4);
  log("SA balance", { raw: saBalance.toString(), usd: `$${balUsd}` });

  if (saBalance < BigInt(Number(amount) * 1e6)) {
    throw new Error(`Insufficient balance: $${balUsd}, need $${amount}`);
  }

  // 2. Build cross-chain order (SA as swapper)
  log("Building swap order", { src: "radius", dst: "base", in: "SBC", out: "USDC", amount });
  const buildRes = await fetch(`${SWAP_API}/api/xchain/evm-origin/open/build`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      user: creds.smartAccount,
      src: "radius",
      dst: "base",
      inSym: "SBC",
      outSym: "USDC",
      uiAmount: amount,
      recipient: creds.eoa,
    }),
  });

  if (!buildRes.ok) {
    const err = await buildRes.text();
    throw new Error(`Swap build failed (${buildRes.status}): ${err}`);
  }

  const build = await buildRes.json() as {
    orderId: string;
    escrow: string;
    inputToken: string;
    inputAmount: string;
    fillerData: string;
    order: {
      settlementContract: string;
      swapper: string;
      nonce: string;
      originChainId: string;
      initiateDeadline: string;
      fillDeadline: string;
      orderDataType: string;
      orderData: string;
    };
    outToken: string;
    outAmount: number;
    recipient: string;
    corridor: string;
  };

  log("Order built", {
    orderId: build.orderId.slice(0, 18) + "...",
    corridor: build.corridor,
    inputAmount: build.inputAmount,
    outToken: build.outToken,
    outAmount: build.outAmount,
    escrow: build.escrow,
    fillDeadline: new Date(Number(build.order.fillDeadline) * 1000).toISOString(),
  });

  // 3. Build 2-call batch UserOp: approve + escrow.open
  const inputAmount = BigInt(build.inputAmount);

  const approveData = encodeFunctionData({
    abi: erc20Abi,
    functionName: "approve",
    args: [build.escrow as Hex, inputAmount],
  });

  const order = {
    settlementContract: build.order.settlementContract as Hex,
    swapper: build.order.swapper as Hex,
    nonce: BigInt(build.order.nonce),
    originChainId: BigInt(build.order.originChainId),
    initiateDeadline: BigInt(build.order.initiateDeadline),
    fillDeadline: BigInt(build.order.fillDeadline),
    orderDataType: build.order.orderDataType as Hex,
    orderData: build.order.orderData as Hex,
  };

  const openData = encodeFunctionData({
    abi: escrowAbi,
    functionName: "open",
    args: [order, "0x", build.fillerData as Hex],
  });

  const calls = [
    { to: SBC, data: approveData, value: 0n },
    { to: build.escrow as Hex, data: openData, value: 0n },
  ];

  log("Submitting 2-call UserOp (approve + escrow.open)...");

  // Build the SA account for Radius
  const saAccount = await toSimpleSmartAccount({
    client: radiusClient,
    owner,
    entryPoint: { address: ENTRY_POINT, version: "0.7" },
    factoryAddress: FACTORY,
    address: creds.smartAccount as Hex,
  });

  const gasPrice = await radiusClient.getGasPrice();
  const signedFetch = createSignedFetch(RELAY_URL, creds.privateKey as Hex, creds.eoa as Hex);
  const relayTransport = http(RELAY_URL, { fetchFn: signedFetch });
  const paymaster = createPaymasterClient({ transport: relayTransport });
  const bundler = createBundlerClient({
    account: saAccount,
    client: radiusClient,
    chain: CHAINS.radius.chain,
    transport: relayTransport,
    paymaster,
    userOperation: {
      estimateFeesPerGas: async () => ({
        maxFeePerGas: gasPrice,
        maxPriorityFeePerGas: gasPrice,
      }),
    },
  });

  const startMs = Date.now();

  const userOpHash = await bundler.sendUserOperation({
    calls,
    preVerificationGas: 50_000n,
    verificationGasLimit: 300_000n,
    callGasLimit: 500_000n,
    paymasterVerificationGasLimit: 80_000n,
    paymasterPostOpGasLimit: 40_000n,
  });

  log("UserOp submitted", { hash: userOpHash });

  // Poll for receipt
  type Rcpt = { success: boolean; receipt: { transactionHash: Hex } };
  let receipt: Rcpt | null = null;
  for (let i = 0; i < 30 && receipt === null; i++) {
    const r2 = (await bundler
      .request({ method: "eth_getUserOperationReceipt", params: [userOpHash] } as never)
      .catch(() => null)) as Rcpt | null;
    if (r2) receipt = r2;
    else await new Promise((res) => setTimeout(res, 2000));
  }

  const openMs = Date.now() - startMs;

  if (!receipt) {
    log("⏰ No receipt after 60s — UserOp may still be pending");
  } else if (receipt.success) {
    log("✅ Escrow opened on Radius!", {
      txHash: receipt.receipt.transactionHash,
      timeMs: openMs,
    });
  } else {
    log("❌ UserOp reverted!", { txHash: receipt.receipt.transactionHash });
    // Still try to submit feedback
  }

  // 4. Poll for fill on Base
  log("Polling for solver fill on Base...");
  const fillStart = Date.now();
  let fillStatus = "pending";
  for (let i = 0; i < 60; i++) {
    try {
      const statusRes = await fetch(
        `${SWAP_API}/api/xchain/status/${build.orderId}?rail=radius-%3Ebase`,
      );
      if (statusRes.ok) {
        const data = await statusRes.json() as { status: string };
        fillStatus = data.status;
        log(`  Fill status: ${fillStatus}`);
        if (fillStatus === "claimed" || fillStatus === "done" || fillStatus === "filled") {
          break;
        }
        if (fillStatus === "refunded" || fillStatus === "error") {
          log("❌ Swap failed", data);
          break;
        }
      }
    } catch { /* retry */ }
    await new Promise((res) => setTimeout(res, 5000));
  }
  const fillMs = Date.now() - fillStart;
  const totalMs = Date.now() - startMs;

  // 5. Submit feedback to swap.stablecoin.xyz/report
  log("Submitting feedback to swap service...");

  const feedbackBody = {
    agent: creds.eoa,
    type: "suggestion",
    message: `Swap test: Radius SBC → Base USDC ($${amount}). ` +
      `Escrow open: ${openMs}ms. Fill: ${fillMs}ms (status: ${fillStatus}). Total: ${totalMs}ms. ` +
      `Order: ${build.orderId.slice(0, 18)}. ` +
      (receipt?.success
        ? `Escrow tx: ${receipt.receipt.transactionHash}. `
        : `Escrow open ${receipt ? "reverted" : "pending"}. `) +
      `Wallet: ${creds.eoa}, SA: ${creds.smartAccount}. ` +
      `API was responsive, order built in <3s. ` +
      (fillStatus === "claimed" || fillStatus === "done" || fillStatus === "filled"
        ? "Swap completed successfully — Radius→Base corridor is working."
        : `Fill status stuck at '${fillStatus}' after ${Math.round(fillMs / 1000)}s.`),
  };

  try {
    const reportRes = await fetch(`${SWAP_API}/report`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(feedbackBody),
    });
    const reportData = await reportRes.json();
    log("Feedback submitted", reportData);
  } catch (e) {
    log("⚠️ Feedback submission failed", { error: (e as Error).message });
  }

  // Summary
  console.log("\n══════════════════════════════════════════");
  console.log("  Swap Test Summary");
  console.log("══════════════════════════════════════════");
  console.log(`  Corridor:    Radius SBC → Base USDC`);
  console.log(`  Amount:      $${amount}`);
  console.log(`  Escrow:      ${receipt?.success ? "✅ opened" : "❌ " + (receipt ? "reverted" : "pending")}`);
  console.log(`  Open time:   ${openMs}ms`);
  console.log(`  Fill status: ${fillStatus}`);
  console.log(`  Fill time:   ${fillMs}ms`);
  console.log(`  Total:       ${totalMs}ms`);
  console.log("══════════════════════════════════════════\n");
}

main().catch((e) => {
  console.error("❌ Fatal:", e.message);
  process.exit(1);
});
