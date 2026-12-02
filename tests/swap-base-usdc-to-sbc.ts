/**
 * Test: Swap USDC on Base → SBC on Base via swap.stablecoin.xyz /api/prepare
 *
 * Uses the documented agent flow:
 *   1. POST /api/prepare → get sign items
 *   2. Sign each EIP-712 payload
 *   3. POST to submit.path with filled signatures
 *   4. Poll track.path until terminal
 */
import { loadCredentials } from "../packages/cli/src/store.js";
import {
  createPublicClient,
  http,
  erc20Abi,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";

const SWAP_API = "https://swap.stablecoin.xyz";
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Hex;

function log(step: string, data?: unknown) {
  console.log(
    `[${new Date().toISOString().slice(11, 19)}] ${step}`,
    data ? JSON.stringify(data, null, 2) : "",
  );
}

async function main() {
  const storePath = process.argv[2] || "/tmp/simple-swap-2";
  const amount = process.argv[3] || "0.005";

  log("Loading wallet from " + storePath);
  const creds = loadCredentials(storePath);
  if (!creds) throw new Error("No wallet found at " + storePath);

  const owner = privateKeyToAccount(creds.privateKey as Hex);
  log("Wallet loaded", { eoa: creds.eoa, sa: creds.smartAccount });

  const baseClient = createPublicClient({ chain: base, transport: http() });
  const usdcBal = await baseClient.readContract({
    address: USDC_BASE,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: [creds.eoa as Hex],
  });
  const balUsd = (Number(usdcBal) / 1e6).toFixed(4);
  log("EOA USDC balance on Base", { raw: usdcBal.toString(), usd: `$${balUsd}` });

  if (usdcBal < BigInt(Number(amount) * 1e6)) {
    throw new Error(`Insufficient USDC: $${balUsd}, need $${amount}`);
  }

  // 1. POST /api/prepare
  log("Preparing swap via /api/prepare", {
    user: creds.eoa,
    inSym: "USDC",
    fromChain: "base",
    outSym: "SBC",
    toChain: "base",
    uiAmount: amount,
  });

  const prepRes = await fetch(`${SWAP_API}/api/prepare`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      user: creds.eoa,
      inSym: "USDC",
      fromChain: "base",
      outSym: "SBC",
      toChain: "base",
      uiAmount: amount,
    }),
  });

  if (!prepRes.ok) {
    const err = await prepRes.text();
    throw new Error(`Prepare failed (${prepRes.status}): ${err}`);
  }

  const prep = await prepRes.json() as {
    prepareId: string;
    net: string;
    route: { inSym: string; fromChain: string; outSym: string; toChain: string };
    amounts: { inBase: string; outBase: string; minOutBase: string; inDecimals: number; outDecimals: number };
    recipient: string;
    expiresAt: number;
    gasNeeded: boolean;
    prerequisites: Array<{ id: string; kind: string; payload: unknown }>;
    sign: Array<{ id: string; kind: string; payload: { domain: unknown; types: unknown; primaryType: string; message: unknown } }>;
    submit: { type: string; path: string; body: Record<string, unknown>; fill: Record<string, string> };
    track: { statusId: string; path: string };
  };

  log("Prepare response", {
    prepareId: prep.prepareId,
    net: prep.net,
    route: prep.route,
    amounts: prep.amounts,
    recipient: prep.recipient,
    gasNeeded: prep.gasNeeded,
    signItems: prep.sign.map((s) => ({ id: s.id, kind: s.kind, primaryType: s.payload?.primaryType })),
    submitType: prep.submit.type,
    submitPath: prep.submit.path,
    trackPath: prep.track.path,
    prerequisites: prep.prerequisites.length,
  });

  // 2. Handle prerequisites (e.g., Permit2 approval)
  if (prep.prerequisites.length > 0) {
    log("Prerequisites needed", prep.prerequisites);
    for (const prereq of prep.prerequisites) {
      if (prereq.kind === "evm-tx") {
        log(`Sending prerequisite tx: ${prereq.id}`, prereq.payload);
        // Would need to send the approval tx — requires ETH for gas
        throw new Error(
          `Prerequisite ${prereq.id} requires an on-chain tx (needs ETH for gas). ` +
          `This is a one-time Permit2 approval.`,
        );
      }
    }
  }

  // 3. Sign each item
  log("Signing payloads...");
  const signatures: Record<string, Hex> = {};

  for (const signItem of prep.sign) {
    if (signItem.kind !== "eip712") {
      throw new Error(`Unsupported sign kind: ${signItem.kind}`);
    }

    log(`  Signing ${signItem.id} (${signItem.payload.primaryType})...`);

    const sig = await owner.signTypedData({
      domain: signItem.payload.domain as Record<string, unknown>,
      types: signItem.payload.types as Record<string, Array<{ name: string; type: string }>>,
      primaryType: signItem.payload.primaryType,
      message: signItem.payload.message as Record<string, unknown>,
    });

    signatures[signItem.id] = sig;
    log(`  ✅ Signed ${signItem.id}`, { sig: sig.slice(0, 20) + "..." });
  }

  // 4. Build submission body
  const submitBody = { ...prep.submit.body };
  for (const [bodyField, signRef] of Object.entries(prep.submit.fill)) {
    if (signRef.includes(".")) {
      // Split signature: id.v, id.r, id.s
      const [sigId, part] = signRef.split(".");
      const fullSig = signatures[sigId];
      if (!fullSig) throw new Error(`Missing signature for ${sigId}`);

      const sigBytes = fullSig.slice(2); // remove 0x
      const r = "0x" + sigBytes.slice(0, 64);
      const s = "0x" + sigBytes.slice(64, 128);
      const v = parseInt(sigBytes.slice(128, 130), 16);

      if (part === "v") (submitBody as Record<string, unknown>)[bodyField] = v;
      else if (part === "r") (submitBody as Record<string, unknown>)[bodyField] = r;
      else if (part === "s") (submitBody as Record<string, unknown>)[bodyField] = s;
    } else {
      // Whole signature
      (submitBody as Record<string, unknown>)[bodyField] = signatures[signRef];
    }
  }

  // 5. Submit
  log("Submitting swap...", {
    method: "POST",
    path: prep.submit.path,
    bodyKeys: Object.keys(submitBody),
  });

  const submitRes = await fetch(`${SWAP_API}${prep.submit.path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(submitBody),
  });

  const submitData = await submitRes.json();
  if (!submitRes.ok) {
    log("❌ Submit failed", { status: submitRes.status, data: submitData });
    throw new Error(`Submit failed (${submitRes.status}): ${JSON.stringify(submitData)}`);
  }

  log("✅ Swap submitted", submitData);

  // 6. Poll for status
  log("Polling status...");
  const startMs = Date.now();
  let lastStatus = "unknown";

  for (let i = 0; i < 60; i++) {
    try {
      const statusRes = await fetch(`${SWAP_API}${prep.track.path}`);
      if (statusRes.ok) {
        const data = (await statusRes.json()) as {
          status: string;
          terminal?: boolean;
          deliverRef?: string;
          reason?: string;
        };
        lastStatus = data.status;
        log(`  Status: ${data.status}${data.terminal ? " (terminal)" : ""}`, data.deliverRef ? { deliverRef: data.deliverRef } : undefined);

        if (data.terminal) {
          break;
        }
      }
    } catch {
      /* retry */
    }
    await new Promise((res) => setTimeout(res, 3000));
  }

  const totalMs = Date.now() - startMs;

  // Check post-swap balances
  const newUsdcBal = await baseClient.readContract({
    address: USDC_BASE,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: [creds.eoa as Hex],
  });

  const SBC_BASE = "0xfdcC3dd6671eaB0709A4C0f3F53De9a333d80798" as Hex;
  const newSbcBal = await baseClient.readContract({
    address: SBC_BASE,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: [creds.eoa as Hex],
  });

  console.log("\n══════════════════════════════════════════");
  console.log("  Base Same-Chain Swap Summary");
  console.log("══════════════════════════════════════════");
  console.log(`  Corridor:     Base USDC → Base SBC`);
  console.log(`  Amount:       $${amount}`);
  console.log(`  Status:       ${lastStatus}`);
  console.log(`  Time:         ${totalMs}ms`);
  console.log(`  USDC after:   ${(Number(newUsdcBal) / 1e6).toFixed(6)}`);
  console.log(`  SBC after:    ${(Number(newSbcBal) / 1e18).toFixed(6)}`);
  console.log("══════════════════════════════════════════\n");
}

main().catch((e) => {
  console.error("❌ Fatal:", e.message);
  process.exit(1);
});
