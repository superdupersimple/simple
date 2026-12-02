/**
 * Test: SBC → cfUSD on Base (same-chain, gasless via rfq+permit)
 */
import { loadCredentials } from "../packages/cli/src/store.js";
import { createPublicClient, http, erc20Abi, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";

const SWAP_API = "https://swap.stablecoin.xyz";
const SBC_BASE = "0xfdcC3dd6671eaB0709A4C0f3F53De9a333d80798" as Hex;
const CFUSD_BASE = "0x131409B31bF446737dD04353D43DACada544b6fA" as Hex;

function log(step: string, data?: unknown) {
  console.log(`[${new Date().toISOString().slice(11, 19)}] ${step}`, data ? JSON.stringify(data, null, 2) : "");
}

async function main() {
  const storePath = process.argv[2] || "/tmp/simple-swap-2";
  const amount = process.argv[3] || "0.003";

  log("Loading wallet from " + storePath);
  const creds = loadCredentials(storePath);
  if (!creds) throw new Error("No wallet found at " + storePath);
  const owner = privateKeyToAccount(creds.privateKey as Hex);

  const baseClient = createPublicClient({ chain: base, transport: http() });
  const sbcBal = await baseClient.readContract({ address: SBC_BASE, abi: erc20Abi, functionName: "balanceOf", args: [creds.eoa as Hex] });
  log("EOA SBC balance on Base", { usd: `$${(Number(sbcBal) / 1e18).toFixed(6)}` });

  // Prepare
  const prepRes = await fetch(`${SWAP_API}/api/prepare`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      user: creds.eoa,
      inSym: "SBC", fromChain: "base",
      outSym: "cfUSD", toChain: "base",
      uiAmount: amount,
    }),
  });

  if (!prepRes.ok) {
    const err = await prepRes.text();
    throw new Error(`Prepare failed (${prepRes.status}): ${err}`);
  }

  const prep = (await prepRes.json()) as {
    prepareId: string;
    amounts: { inBase: string; outBase: string };
    gasNeeded: boolean;
    sign: Array<{ id: string; kind: string; payload: { domain: unknown; types: unknown; primaryType: string; message: unknown } }>;
    submit: { type: string; path: string; body: Record<string, unknown>; fill: Record<string, string> };
    track: { statusId: string; path: string };
  };

  log("Prepared", { prepareId: prep.prepareId, gasNeeded: prep.gasNeeded, signItems: prep.sign.map(s => s.id) });

  // Sign
  const sigs: Record<string, Hex> = {};
  for (const item of prep.sign) {
    const sig = await owner.signTypedData({
      domain: item.payload.domain as Record<string, unknown>,
      types: item.payload.types as Record<string, Array<{ name: string; type: string }>>,
      primaryType: item.payload.primaryType,
      message: item.payload.message as Record<string, unknown>,
    });
    sigs[item.id] = sig;
    log(`Signed ${item.id}`);
  }

  // Build submit body
  const body = { ...prep.submit.body };
  for (const [field, ref] of Object.entries(prep.submit.fill)) {
    if (ref.includes(".")) {
      const [sigId, part] = ref.split(".");
      const bytes = sigs[sigId].slice(2);
      if (part === "v") (body as Record<string, unknown>)[field] = parseInt(bytes.slice(128, 130), 16);
      else if (part === "r") (body as Record<string, unknown>)[field] = "0x" + bytes.slice(0, 64);
      else if (part === "s") (body as Record<string, unknown>)[field] = "0x" + bytes.slice(64, 128);
    } else {
      (body as Record<string, unknown>)[field] = sigs[ref];
    }
  }

  // Submit
  const submitRes = await fetch(`${SWAP_API}${prep.submit.path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const submitData = await submitRes.json();
  if (!submitRes.ok) throw new Error(`Submit failed: ${JSON.stringify(submitData)}`);
  log("Submitted", submitData);

  // Poll
  const start = Date.now();
  for (let i = 0; i < 30; i++) {
    const r = await fetch(`${SWAP_API}${prep.track.path}`);
    if (r.ok) {
      const d = (await r.json()) as { status: string; terminal?: boolean };
      log(`Status: ${d.status}${d.terminal ? " (terminal)" : ""}`);
      if (d.terminal) break;
    }
    await new Promise(res => setTimeout(res, 2000));
  }

  // Post-swap
  const newSbc = await baseClient.readContract({ address: SBC_BASE, abi: erc20Abi, functionName: "balanceOf", args: [creds.eoa as Hex] });
  const newCfusd = await baseClient.readContract({ address: CFUSD_BASE, abi: erc20Abi, functionName: "balanceOf", args: [creds.eoa as Hex] });

  console.log(`\n  SBC→cfUSD on Base: $${amount}`);
  console.log(`  SBC after:   $${(Number(newSbc) / 1e18).toFixed(6)}`);
  console.log(`  cfUSD after: $${(Number(newCfusd) / 1e6).toFixed(6)}`);
  console.log(`  Time: ${Date.now() - start}ms\n`);
}
main().catch(e => { console.error("❌ Fatal:", e.message); process.exit(1); });
