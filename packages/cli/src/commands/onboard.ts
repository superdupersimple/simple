/**
 * simple onboard [--sponsor 0x...] [--json]
 *
 * Generate a local wallet and request funding.
 * The key is always generated locally — never server-generated.
 */
import { parseArgs } from "node:util";
import { generateMnemonic, english } from "viem/accounts";
import { generateWallet, LIGHTHOUSE_URL } from "@s-i-m-p-l-e/agent";
import {
  createPqWallet,
  fundPqAccount,
  fundPqNative,
  deriveRadiusWallet,
  TESTNET_DOGFOOD_KEY,
  RADIUS_MAINNET,
  RADIUS_TESTNET,
} from "../pq/index.js";
import { resolveStore, saveCredentials, walletExists, isFileOnly, storageMode } from "../store.js";
import { succeed } from "../output.js";
import { resolveCliNetwork, badge, networkLabel, netFields, isPostQuantum } from "../network.js";
import { pqWalletExists, savePqWallet } from "../pq-store.js";

/** Map a lighthouse funding `reason` code to a human-readable explanation. (#104) */
export function friendlyFundReason(reason: string): string {
  switch (reason) {
    case "rate_limited":
      return "faucet limit reached — try again later or use a claim code";
    case "daily_limit_reached":
      return "faucet daily limit reached — try again tomorrow";
    case "depleted":
      return "faucet pool is empty — try again later";
    case "already_funded":
      return "this address was already funded";
    default:
      return reason;
  }
}

/**
 * @param opts.exit  When false, onboard runs as a sub-step: it never calls
 *   process.exit and, in --json mode, emits no stdout (so a caller like
 *   `simple test --json` can keep running and print its own single JSON line).
 *   Defaults to true, preserving standalone-CLI behavior. (#84)
 */
export async function onboard(args: string[], opts: { exit?: boolean } = {}): Promise<void> {
  const exitWhenDone = opts.exit !== false;
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`
  simple onboard [options]

  Generate a local wallet and get funded from the faucet.

  OPTIONS
    --sponsor <addr>  Sponsor address (parent-funded onboarding)
    --network <net>   mainnet (default) | testnet (post-quantum · ML-DSA-87)
    --store <path>    Override wallet store
    --store-file      Force file storage (skip OS keychain)
    --json            Machine-readable JSON output

  EXAMPLES
    simple onboard
    simple onboard --network testnet
    simple onboard --sponsor 0x1234...abcd
    simple onboard --store /tmp/my-agent --store-file
`);
    return;
  }
  const { values } = parseArgs({
    args,
    options: {
      store: { type: "string" },
      sponsor: { type: "string" },
      network: { type: "string" },
      json: { type: "boolean" },
      "store-file": { type: "boolean" },
    },
    allowPositionals: true,
    strict: false,
  });
  const json = !!values.json;
  const store = (values.store as string | undefined) ?? resolveStore(args);
  const forceFile = !!values["store-file"] || isFileOnly(args);
  const sponsor = values.sponsor as string | undefined;
  const net = resolveCliNetwork(args);

  // ── Existing wallet (either model) short-circuits ──
  const existingPq = pqWalletExists(store);
  if (existingPq) {
    if (exitWhenDone) {
      succeed(json, { existing: true, ...netFields(net), smartAccount: existingPq.smartAccount, store });
    }
    if (!json) {
      console.log(`🤖 Simple Wallet — Onboard  ${badge(net)}\n`);
      console.log("✅ Existing post-quantum wallet found");
      console.log(`   Smart Account: ${existingPq.smartAccount}`);
      console.log(`   ${networkLabel(net)}`);
    }
    return;
  }
  const existing = walletExists(store);
  if (existing) {
    if (exitWhenDone) succeed(json, { existing: true, eoa: existing.eoa, smartAccount: existing.smartAccount, store });
    if (!json) {
      console.log("🤖 Simple Wallet — Onboard\n");
      console.log("✅ Existing wallet found");
      console.log(`   EOA: ${existing.eoa}`);
      console.log(`   SA:  ${existing.smartAccount}`);
      console.log(`   Store: ${store}`);
      console.log(`\nRun 'simple balance' to check your funds.`);
    }
    return;
  }

  // ── Post-quantum onboard (ML-DSA-87) — the default for NEW Radius wallets ──
  if (isPostQuantum(net)) {
    const radiusNet = net.name === "testnet" ? RADIUS_TESTNET : RADIUS_MAINNET;
    if (!json) {
      console.log(`🤖 Simple Wallet — Onboard  ${badge(net)}\n`);
      console.log("🔐 Generating ML-DSA-87 (FIPS-204) post-quantum wallet locally...");
      console.log("   Only the smart-account address is shown — signing is invisible.");
    }

    // Mainnet: mnemonic-based (one phrase derives the ML-DSA key + invisible auth
    // key). Testnet dogfood keeps the legacy random-key path.
    let smartAccount: `0x${string}`;
    let authEoa: `0x${string}` | undefined;
    let mnemonic: string | undefined;
    let publicKeyHex: `0x${string}`;
    let secretKeyHex: `0x${string}`;

    if (net.realMoney) {
      mnemonic = generateMnemonic(english);
      const wallet = await deriveRadiusWallet(mnemonic, radiusNet, "mldsa87");
      smartAccount = wallet.smartAccount;
      authEoa = wallet.auth.address;
      publicKeyHex = wallet.pq!.publicKeyHex;
      secretKeyHex = wallet.pq!.secretKeyHex;
    } else {
      const pq = await createPqWallet({ net: radiusNet });
      smartAccount = pq.smartAccount;
      publicKeyHex = pq.publicKeyHex;
      secretKeyHex = pq.secretKeyHex;
    }

    savePqWallet(store, {
      smartAccount,
      publicKeyHex,
      secretKeyHex,
      mnemonic,
      authEoa,
      network: net.name,
      accountModel: "mldsa87",
      chainId: net.chainId,
      createdAt: new Date().toISOString(),
    });
    if (!json) console.log(`   Smart Account: ${smartAccount}`);

    let funded: string | undefined;
    let fundError: string | undefined;
    if (net.realMoney) {
      // Mainnet: faucet drip via lighthouse /fund (100% to the one SA).
      try {
        if (!json) console.log(`\n📡 Requesting funding from the faucet...`);
        const res = await fetch(`${net.lighthouse}/fund`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ address: authEoa, model: "mldsa87", smartAccount }),
        });
        const body = (await res.json()) as { ok: boolean; funded?: string; reason?: string };
        if (body.ok && body.funded) {
          funded = body.funded;
          if (!json) console.log(`✅ Funded ${body.funded}`);
        } else if (body.reason === "already_funded") {
          funded = "already_funded";
          if (!json) console.log("ℹ️  Already funded");
        } else {
          fundError = body.reason ?? "not funded";
          if (!json) console.log(`⚠️  Wallet created but NOT funded — ${friendlyFundReason(fundError)}`);
        }
      } catch (e) {
        fundError = (e as Error).message?.slice(0, 80);
        if (!json) console.log(`⚠️  Funding unavailable: ${fundError}`);
      }
    } else {
      // Testnet dogfood faucet: Anvil0 funds SBC + native RUSD for prefund.
      const funderKey = (process.env.TESTNET_FUNDER_KEY as `0x${string}` | undefined) ?? TESTNET_DOGFOOD_KEY;
      funded = "$0.02";
      try {
        if (!json) console.log(`\n📡 Funding from testnet dogfood faucet...`);
        await fundPqAccount({ to: smartAccount, amountRaw: 20_000n, funderKey, net: radiusNet });
        await fundPqNative({ to: smartAccount, amountWei: 10_000_000_000_000_000n, funderKey, net: radiusNet });
        if (!json) console.log(`✅ Funded ${funded} SBC (+ 0.01 RUSD prefund)`);
      } catch (e) {
        fundError = (e as Error).message;
        funded = undefined;
        if (!json) console.log(`⚠️  Wallet created but NOT funded — ${fundError}`);
      }
    }

    if (exitWhenDone) {
      succeed(json, { ok: !fundError, ...netFields(net), smartAccount, funded, fundError, store, postQuantum: true });
    }
    if (!json) {
      console.log(`\n${badge(net)} ${networkLabel(net)}`);
      console.log(`   Store: ${store}`);
      if (mnemonic) console.log(`\n🔑 Recovery phrase saved to pq-wallet.json (0600). Back it up.`);
      console.log(`\nRun 'simple balance' to check your funds.`);
    }
    return;
  }

  if (!json) console.log("🤖 Simple Wallet — Onboard\n");
  if (!json) console.log("🔑 Generating wallet locally...");
  const creds = await generateWallet();
  const { keychain } = saveCredentials(store, creds, forceFile);

  if (!json) {
    console.log(`   EOA: ${creds.eoa}`);
    console.log(`   SA:  ${creds.smartAccount}`);
  }

  // Register with lighthouse (sends address, never the key)
  if (!json) console.log(`\n📡 Registering and requesting funding...`);
  let funded: string | undefined;
  let fundError: string | undefined;
  try {
    const url = sponsor ? `${LIGHTHOUSE_URL}/agent?sponsor=${sponsor}` : `${LIGHTHOUSE_URL}/agent`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ address: creds.eoa }),
    });
    const body = (await res.json()) as { ok: boolean; funded?: string; reason?: string };

    if (body.ok && body.funded) {
      // Registration AND funding both succeeded.
      funded = body.funded;
      // body.funded is already a formatted dollar string like "$0.50"
      if (!json) console.log(`✅ Registered and funded (${body.funded})`);
    } else if (body.ok && !body.funded) {
      // Registration succeeded but no drip landed — never claim "funded".
      // Surface the real reason so the agent doesn't assume a non-zero balance. (#104)
      fundError = body.reason ?? "not funded";
      if (!json) console.log(`⚠️  Wallet created but NOT funded — ${friendlyFundReason(fundError)}`);
    } else if (body.reason === "already_funded") {
      funded = "already_funded";
      if (!json) console.log("ℹ️  Already funded");
    } else {
      // Funding failed (rate_limited, depleted, etc.). Wallet still created.
      fundError = body.reason ?? "funding failed";
      if (!json) console.log(`⚠️  Wallet created but NOT funded — ${friendlyFundReason(fundError)}`);
    }
  } catch (e) {
    fundError = (e as Error).message?.slice(0, 60);
    if (!json) console.log(`⚠️  Registration/funding unavailable: ${fundError}`);
  }

  const mode = storageMode(store);
  // In --json mode this prints one line and exits; skip it when run as a sub-step.
  if (exitWhenDone) succeed(json, { existing: false, eoa: creds.eoa, smartAccount: creds.smartAccount, store, storage: mode, funded, fundError });

  if (!json) {
    console.log(`\n   Store: ${store}`);
    console.log(`🔑 Private key: ${keychain ? `OS keychain (${mode})` : "wallet.json (0600)"}`);
    if (!keychain && !forceFile) console.log(`   ℹ️  Using encrypted file storage (wallet.json, 0600) — no OS keychain on this system.`);
    console.log(`\nRun 'simple balance' to check your funds.`);
  }
}
