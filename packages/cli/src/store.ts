/**
 * Wallet persistence for the CLI.
 *
 * Default: OS keychain for the private key + address.txt for public data.
 * Fallback: wallet.json (0600) if keychain is unavailable.
 * Override: --store-file forces file-only mode (CI, headless, containers).
 *
 * Default store path: ~/.simple/
 * Override: SIMPLE_STORE env var or --store flag
 *
 * Files:
 *   address.txt       — public addresses only (always, safe to share/log)
 *   wallet.json       — full credentials (only when keychain unavailable or --store-file)
 *   meta.json         — storage mode indicator {"keychain": true}
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  CHAIN_ID, BASE_RPC, RELAY_URL, SBC, ENTRY_POINT, FACTORY,
  DIRECTORY_URL, LIGHTHOUSE_URL,
  type AgentCredentials,
} from "@s-i-m-p-l-e/agent";
import { keychainAvailable, keychainSave, keychainLoad, keychainBackend } from "./keychain.js";

const DEFAULT_STORE = join(homedir(), ".simple");

/** Resolve the store path from --store flag, env var, or default */
export function resolveStore(args: string[]): string {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--store" && args[i + 1]) return args[i + 1];
  }
  return process.env.SIMPLE_STORE || DEFAULT_STORE;
}

/** Check if --store-file is set (forces file-only, no keychain) */
export function isFileOnly(args: string[]): boolean {
  return args.includes("--store-file");
}

/** Account key for keychain — derived from store path for multi-wallet support */
function keychainAccount(storePath: string): string {
  // Normalize to avoid path separator issues
  return storePath.replace(/[/\\]/g, "_").replace(/^_+/, "");
}

/** Read the meta.json to check storage mode */
function readMeta(storePath: string): { keychain?: boolean } {
  const metaPath = join(storePath, "meta.json");
  if (!existsSync(metaPath)) return {};
  try { return JSON.parse(readFileSync(metaPath, "utf-8")); } catch { return {}; }
}

/** Write meta.json */
function writeMeta(storePath: string, meta: { keychain: boolean }): void {
  mkdirSync(storePath, { recursive: true });
  writeFileSync(join(storePath, "meta.json"), JSON.stringify(meta, null, 2));
}

/** Write the public address file (always, regardless of keychain) */
function writeAddressFile(storePath: string, creds: AgentCredentials): void {
  mkdirSync(storePath, { recursive: true });
  writeFileSync(
    join(storePath, "address.txt"),
    [
      `eoa=${creds.eoa}`,
      `smartAccount=${creds.smartAccount}`,
      `chain=${creds.chain.id}`,
    ].join("\n") + "\n",
  );
}

/** Reconstruct full credentials from a loaded private key + address.txt data */
function reconstructCredentials(
  storePath: string,
  privateKey: string,
): AgentCredentials | null {
  const addressPath = join(storePath, "address.txt");
  if (!existsSync(addressPath)) return null;

  const lines = readFileSync(addressPath, "utf-8").split("\n");
  const map: Record<string, string> = {};
  for (const line of lines) {
    const eq = line.indexOf("=");
    if (eq > 0) map[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }

  if (!map.eoa || !map.smartAccount) return null;

  // Use the constants imported at top-level from @s-i-m-p-l-e/agent
  return {
    privateKey: privateKey as `0x${string}`,
    eoa: map.eoa as `0x${string}`,
    smartAccount: map.smartAccount as `0x${string}`,
    chain: { id: Number(map.chain ?? CHAIN_ID), rpc: BASE_RPC },
    relay: RELAY_URL,
    sbc: SBC,
    entryPoint: ENTRY_POINT,
    factory: FACTORY,
    directory: DIRECTORY_URL,
    lighthouse: LIGHTHOUSE_URL,
  };
}

/**
 * Save credentials to store.
 *
 * Default: private key → OS keychain, addresses → address.txt
 * Fallback: wallet.json (0600) if keychain unavailable
 * Force file: set forceFile=true (from --store-file)
 */
export function saveCredentials(
  storePath: string,
  creds: AgentCredentials,
  forceFile: boolean = false,
): { keychain: boolean } {
  mkdirSync(storePath, { recursive: true });
  writeAddressFile(storePath, creds);

  // Try keychain first (unless forced to file)
  if (!forceFile && keychainAvailable()) {
    const account = keychainAccount(storePath);
    const saved = keychainSave(account, creds.privateKey);
    if (saved) {
      writeMeta(storePath, { keychain: true });
      // Remove wallet.json if it exists (migration from file → keychain)
      const walletPath = join(storePath, "wallet.json");
      if (existsSync(walletPath)) {
        try { unlinkSync(walletPath); } catch { /* best effort */ }
      }
      return { keychain: true };
    }
  }

  // File fallback
  const walletPath = join(storePath, "wallet.json");
  writeFileSync(walletPath, JSON.stringify(creds, null, 2), { mode: 0o600 });
  chmodSync(walletPath, 0o600);
  writeMeta(storePath, { keychain: false });
  return { keychain: false };
}

/**
 * Load credentials from store.
 *
 * Checks meta.json to determine storage mode:
 *   keychain: true  → load private key from OS keychain
 *   keychain: false → load from wallet.json
 *   no meta         → try wallet.json (backward compat)
 */
export function loadCredentials(storePath: string): AgentCredentials | null {
  const meta = readMeta(storePath);

  // Keychain mode
  if (meta.keychain) {
    const account = keychainAccount(storePath);
    const privateKey = keychainLoad(account);
    if (privateKey) {
      return reconstructCredentials(storePath, privateKey);
    }
    // Keychain entry missing — try file fallback
  }

  // File mode (or fallback)
  const walletPath = join(storePath, "wallet.json");
  if (!existsSync(walletPath)) return null;
  return JSON.parse(readFileSync(walletPath, "utf-8")) as AgentCredentials;
}

/** Check if a wallet exists (without loading the private key). */
export function walletExists(storePath: string): { eoa: string; smartAccount: string } | null {
  const addressPath = join(storePath, "address.txt");
  if (!existsSync(addressPath)) return null;

  const lines = readFileSync(addressPath, "utf-8").split("\n");
  const map: Record<string, string> = {};
  for (const line of lines) {
    const eq = line.indexOf("=");
    if (eq > 0) map[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }

  if (!map.eoa || !map.smartAccount) return null;
  return { eoa: map.eoa, smartAccount: map.smartAccount };
}

/** Get a human-readable description of the storage mode for a store path */
export function storageMode(storePath: string): string {
  const meta = readMeta(storePath);
  if (meta.keychain) return `keychain (${keychainBackend()})`;
  if (existsSync(join(storePath, "wallet.json"))) return "file (wallet.json)";
  return "none";
}
