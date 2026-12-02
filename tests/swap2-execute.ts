import { readFileSync } from "fs";
import { http, type Hex } from "viem";
import { loadCredentials } from "../packages/cli/src/store.js";
import { createSignedFetch } from "../packages/agent/src/relay.js";
import { CHAINS } from "../packages/core/src/chains.js";
import { deriveSmartAccount } from "../packages/core/src/smart-account.js";
import { sendBatch } from "../packages/agent/src/send.js";

const RELAY_URL = "https://relay.superdupersimple.com/rpc/radius";
const STORE = "/tmp/simple-swap-2";

async function main() {
  const creds = await loadCredentials(STORE);
  if (!creds?.privateKey) throw new Error("No credentials");
  console.log("EOA:", creds.eoa);
  
  const sa = await deriveSmartAccount(creds.eoa as Hex);
  console.log("SA:", sa);

  const prepare = JSON.parse(readFileSync("/tmp/swap2-prepare.json", "utf8"));
  
  const calls = prepare.sign.map((s: any) => ({
    to: s.payload.to as Hex,
    data: s.payload.data as Hex,
    value: BigInt(s.payload.value || "0"),
  }));
  
  console.log(`Sending batch of ${calls.length} calls (approve + open)...`);

  const signedFetch = createSignedFetch(RELAY_URL, creds.privateKey as Hex, creds.eoa as Hex);
  const relayTransport = http(RELAY_URL, { fetchFn: signedFetch });

  const result = await sendBatch({
    calls,
    privateKey: creds.privateKey as Hex,
    eoa: creds.eoa as Hex,
    sa,
    relayTransport,
    entryPoint: CHAINS.radius.entryPoint as Hex,
    factory: CHAINS.radius.factory as Hex,
  });

  console.log("TX Hash:", result.receipt?.transactionHash || result.userOpHash);
  console.log("Success:", result.receipt?.success ?? "pending");
  
  // Poll for fill
  const trackPath = prepare.track.path;
  console.log(`\nPolling: https://swap.stablecoin.xyz${trackPath}`);
  
  for (let i = 0; i < 30; i++) {
    await new Promise(r => setTimeout(r, 5000));
    try {
      const res = await fetch(`https://swap.stablecoin.xyz${trackPath}`);
      const status = await res.json() as any;
      console.log(`  [${(i+1)*5}s] status=${status.status}, delivered=${status.delivered ?? 'null'}`);
      
      if (status.status === "claimed" || status.status === "refunded") {
        console.log("\n✅ Final:", JSON.stringify(status, null, 2));
        break;
      }
    } catch (e: any) {
      console.log(`  [${(i+1)*5}s] poll error: ${e.message}`);
    }
  }
}

main().catch(e => { console.error("❌", e.message); process.exit(1); });
