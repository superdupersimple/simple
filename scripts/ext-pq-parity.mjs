/**
 * Mirrors extension testnet flow:
 * createMnemonic → pqSeedFromMnemonic → createPqWallet → dogfood fund → balance → send
 */
import { createMnemonic, encryptVault, decryptVault, decryptVaultWithKey } from "../packages/core/src/vault.ts";
import {
  createPqWallet,
  pqSeedFromMnemonic,
  getPqBalance,
  fundPqAccount,
  fundPqNative,
  sendPqSbc,
  TESTNET_DOGFOOD_KEY,
} from "../packages/core/src/pq-client.ts";

const PASS = "test-password-12chars";
let failed = 0;
function ok(name, cond, detail = "") {
  if (cond) console.log(`  ✓ ${name}${detail ? " — " + detail : ""}`);
  else {
    console.error(`  ✗ ${name}${detail ? " — " + detail : ""}`);
    failed++;
  }
}

console.log("\n=== Extension PQ parity (live Radius testnet) ===\n");

const mnemonic = createMnemonic();
ok("mnemonic words", mnemonic.trim().split(/\s+/).length === 12, `${mnemonic.split(" ").length} words`);

const seed = pqSeedFromMnemonic(mnemonic);
ok("seed 32 bytes", seed.length === 32);

const pq = await createPqWallet({ seed });
ok("smartAccount address", /^0x[a-fA-F0-9]{40}$/.test(pq.smartAccount), pq.smartAccount);

const { vault, aesKeyExported } = await encryptVault(mnemonic, PASS);
ok("vault ciphertext", typeof vault.ct === "string" && vault.ct.length > 20);

const unlocked = await decryptVault(vault, PASS);
ok("decrypt mnemonic matches", unlocked.mnemonic === mnemonic);
const seed2 = pqSeedFromMnemonic(unlocked.mnemonic);
const pq2 = await createPqWallet({ seed: seed2 });
ok("re-derived SA stable", pq2.smartAccount.toLowerCase() === pq.smartAccount.toLowerCase(), pq2.smartAccount);

const fast = await decryptVaultWithKey(vault, aesKeyExported);
ok("session AES decrypt", fast === mnemonic);

console.log("\n  funding…");
const nativeTx = await fundPqNative({
  to: pq.smartAccount,
  amountWei: 10_000_000_000_000_000n,
  funderKey: TESTNET_DOGFOOD_KEY,
});
ok("native RUSD fund", !!nativeTx, nativeTx);

const sbcTx = await fundPqAccount({
  to: pq.smartAccount,
  amountRaw: 10_000n,
  funderKey: TESTNET_DOGFOOD_KEY,
});
ok("SBC fund $0.01", !!sbcTx, sbcTx);

const bal1 = await getPqBalance(pq.smartAccount);
ok("balance after fund", bal1 >= 10_000n, `$${(Number(bal1) / 1e6).toFixed(2)}`);

const destMnemonic = createMnemonic();
const dest = await createPqWallet({ seed: pqSeedFromMnemonic(destMnemonic) });
console.log("\n  sending $0.003 →", dest.smartAccount);
const send = await sendPqSbc({
  wallet: pq,
  to: dest.smartAccount,
  amountRaw: 3_000n,
  submitterKey: TESTNET_DOGFOOD_KEY,
});
ok("sendPqSbc", send.ok, `tx ${send.txHash}`);
ok("first send deployed SA", send.deployed === true);

const balSender = await getPqBalance(pq.smartAccount);
const balDest = await getPqBalance(dest.smartAccount);
ok("sender remaining ≥ $0.007", balSender >= 7_000n, `$${(Number(balSender) / 1e6).toFixed(2)}`);
ok("dest received $0.003", balDest === 3_000n, `$${(Number(balDest) / 1e6).toFixed(2)}`);

let wrongFailed = false;
try {
  await decryptVault(vault, "wrong-password-xx");
} catch {
  wrongFailed = true;
}
ok("wrong password rejected", wrongFailed);

console.log(failed === 0 ? "\nALL PASSED\n" : `\n${failed} FAILED\n`);
process.exit(failed === 0 ? 0 : 1);
