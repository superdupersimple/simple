/**
 * simple sweep [--json]
 *
 * Consolidate EOA balance → SA using the lighthouse 3-step flow.
 * Falls back to SDK sweepEoaToSa (EIP-3009) on paymaster error.
 */
import { parseArgs } from "node:util";
import { LIGHTHOUSE_URL } from "@s-i-m-p-l-e/agent";
import { privateKeyToAccount } from "viem/accounts";
import { resolveStore, loadCredentials } from "../store.js";
import { fail, succeed } from "../output.js";
import { resolveCliNetwork, formatSbcUsd } from "../network.js";
import type { Hex } from "viem";

export async function sweep(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`
  simple sweep [options]

  Move EOA balance → SA (gasless). Uses the lighthouse 3-step flow,
  falls back to SDK EIP-3009 on paymaster error.

  OPTIONS
    --store <path>  Override wallet store
    --json          Machine-readable JSON output

  EXAMPLES
    simple sweep
    simple sweep --json
`);
    return;
  }
  const { values } = parseArgs({
    args,
    options: { store: { type: "string" }, json: { type: "boolean" } },
    allowPositionals: true,
    strict: false,
  });
  const json = !!values.json;
  const store = (values.store as string | undefined) ?? resolveStore(args);
  const creds = loadCredentials(store);
  if (!creds) fail(json, "No wallet found. Run 'simple onboard' first.");

  const account = privateKeyToAccount(creds!.privateKey as Hex);
  if (!json) console.log("🔄 Sweeping EOA → SA...\n");

  // Step 1: Prepare
  if (!json) console.log("   Step 1: Prepare...");
  const prepRes = await fetch(`${LIGHTHOUSE_URL}/consolidate/prepare`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ from: creds!.eoa }),
  });
  const prep = (await prepRes.json()) as {
    ok: boolean; sessionId?: string; typedData?: unknown; reason?: string; hint?: string;
  };

  if (!prep.ok) {
    // Nothing to sweep is not an error — these reasons mean EOA has zero balance
    const benignReasons = ["no_balance", "nothing_to_consolidate", "zero_balance"];
    if (benignReasons.includes(prep.reason ?? "") || prep.hint?.includes("Nothing")) {
      succeed(json, { swept: false, reason: prep.reason ?? prep.hint });
      if (!json) console.log(`ℹ️  ${prep.reason ?? prep.hint ?? "Nothing to sweep"} — EOA balance is zero.`);
      return;
    }
    fail(json, prep.reason ?? prep.hint ?? "Prepare failed");
  }

  // Step 2: Sign typedData
  if (!json) console.log("   Step 2: Sign EIP-712...");
  const typedSig = await account.signTypedData(prep.typedData as Parameters<typeof account.signTypedData>[0]);

  // Step 3: Execute
  if (!json) console.log("   Step 3: Execute...");
  const execRes = await fetch(`${LIGHTHOUSE_URL}/consolidate/execute`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId: prep.sessionId, signature: typedSig }),
  });
  const exec = (await execRes.json()) as {
    ok: boolean; execSessionId?: string; userOpHash?: string; reason?: string;
  };

  if (!exec.ok) {
    // Fallback: try SDK EIP-3009 path
    if (!json) console.log("   ⚠️  Lighthouse sweep failed, trying SDK EIP-3009 fallback...");
    try {
      const { sweepEoaToSa } = await import("@s-i-m-p-l-e/agent");
      const result = await sweepEoaToSa(creds!);
      if (result.confirmed) {
        succeed(json, { swept: true, amount: result.amount.toString(), txHash: result.txHash, method: "eip3009" });
        console.log(`\n✅ Swept ${formatSbcUsd(result.amount, resolveCliNetwork(args))} EOA → SA (EIP-3009 fallback)`);
        if (result.txHash) console.log(`   Tx: ${result.txHash}`);
        return;
      }
    } catch (e) {
      fail(json, `Both sweep paths failed. Lighthouse: ${exec.reason}. SDK: ${(e as Error).message}`);
    }
    fail(json, exec.reason ?? "Execute failed");
  }

  // Step 4: Sign UserOp hash
  if (!json) console.log("   Step 4: Sign UserOp...");
  const userOpSig = await account.signMessage({ message: { raw: exec.userOpHash as Hex } });

  // Step 5: Submit
  if (!json) console.log("   Step 5: Submit...");
  const submitRes = await fetch(`${LIGHTHOUSE_URL}/consolidate/submit`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ execSessionId: exec.execSessionId, signature: userOpSig }),
  });
  const submit = (await submitRes.json()) as {
    ok: boolean; txHash?: string; amount?: string; reason?: string;
  };

  if (!submit.ok) fail(json, submit.reason ?? "Submit failed");

  const amt = submit.amount ? ` ${formatSbcUsd(submit.amount, resolveCliNetwork(args))}` : "";
  succeed(json, { swept: true, amount: submit.amount, txHash: submit.txHash, method: "lighthouse" });
  console.log(`\n✅ Swept${amt || ""} EOA → SA`);
  if (submit.txHash) console.log(`   Tx: ${submit.txHash}`);
}
