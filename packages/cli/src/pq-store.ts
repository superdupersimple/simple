/**
 * Storage for post-quantum (ML-DSA-87) wallets on Radius testnet.
 *
 * Product rule: only the smart-account address is ever the account of record.
 * The ML-DSA secret key is local signing material — never shown as an address.
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync } from "node:fs";
import { join } from "node:path";
import type { Hex, Address } from "viem";
import { setNetworkPref } from "./network.js";

export interface PqStoredWallet {
  smartAccount: Address;
  publicKeyHex: Hex;
  secretKeyHex: Hex;
  network: "testnet";
  accountModel: "mldsa87";
  createdAt: string;
}

const PQ_FILE = "pq-wallet.json";
const ADDRESS_FILE = "address.txt";

export function pqWalletExists(storePath: string): PqStoredWallet | null {
  const path = join(storePath, PQ_FILE);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf-8")) as PqStoredWallet;
  } catch {
    return null;
  }
}

export function savePqWallet(storePath: string, wallet: PqStoredWallet): void {
  mkdirSync(storePath, { recursive: true });
  const path = join(storePath, PQ_FILE);
  writeFileSync(path, JSON.stringify(wallet, null, 2), { mode: 0o600 });
  chmodSync(path, 0o600);
  writeFileSync(
    join(storePath, ADDRESS_FILE),
    [
      `smartAccount=${wallet.smartAccount}`,
      `network=testnet`,
      `accountModel=mldsa87`,
      `chain=72344`,
    ].join("\n") + "\n",
  );
  setNetworkPref(storePath, "testnet");
}

export function loadPqWallet(storePath: string): PqStoredWallet | null {
  return pqWalletExists(storePath);
}
