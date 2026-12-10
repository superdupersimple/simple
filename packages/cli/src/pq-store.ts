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
  /** BIP-39 mnemonic — derives both the ML-DSA key and the invisible auth key.
   * Present for mnemonic-based wallets (mainnet PQ). Legacy testnet wallets may omit it. */
  mnemonic?: string;
  /** The invisible ECDSA auth EOA (request signing / directory / Base). */
  authEoa?: Address;
  network: "mainnet" | "testnet";
  accountModel: "mldsa87";
  chainId?: number;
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
  const chainId = wallet.chainId ?? (wallet.network === "mainnet" ? 723487 : 72344);
  writeFileSync(
    join(storePath, ADDRESS_FILE),
    [
      // Expose the SA as the account of record. `eoa` carries the invisible auth
      // EOA so generic tooling (walletExists/info) has an address to show.
      ...(wallet.authEoa ? [`eoa=${wallet.authEoa}`] : []),
      `smartAccount=${wallet.smartAccount}`,
      `network=${wallet.network}`,
      `accountModel=mldsa87`,
      `chain=${chainId}`,
    ].join("\n") + "\n",
  );
  setNetworkPref(storePath, wallet.network);
}

export function loadPqWallet(storePath: string): PqStoredWallet | null {
  return pqWalletExists(storePath);
}
