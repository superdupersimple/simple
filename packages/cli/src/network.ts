/**
 * CLI network resolution + badge helpers.
 *
 * Simple runs on two Base networks that share one product surface:
 *   - **mainnet** (default): Base 8453, ECDSA SimpleAccounts, the production
 *     `*.superdupersimple.com` stack. Real money. SBC on Base (18 decimals).
 *   - **testnet**: Base Sepolia 84532, ECDSA SimpleAccounts, the
 *     `*-test.superdupersimple.com` stack. Opt-in.
 *
 * Radius has been removed (it is being decommissioned).
 *
 * Self-contained: the published `@s-i-m-p-l-e/agent@0.9.x` does not yet carry
 * network profiles, so the CLI owns this table. Values mirror
 * `@simple/core`'s `networks.ts`.
 *
 * Precedence: `--network` flag > `SIMPLE_NETWORK` env > stored preference
 * (network.txt, else address.txt) > **mainnet** (fail-closed).
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { resolveStore } from "./store.js";

export type NetworkName = "mainnet" | "testnet";

export interface CliNetwork {
  readonly name: NetworkName;
  readonly chainId: number;
  readonly rpc: string;
  readonly explorer: string;
  readonly lighthouse: string;
  readonly relay: string;
  readonly directory: string;
  readonly mcp: string;
  readonly auth: string;
  readonly sbc: `0x${string}`;
  /** SBC token decimals — 18 on Base mainnet, 6 on Base Sepolia. */
  readonly sbcDecimals: number;
  readonly entryPoint: `0x${string}`;
  readonly factory?: `0x${string}`;
  readonly accountModel: "ecdsa-simple";
  readonly realMoney: boolean;
}

export const MAINNET: CliNetwork = {
  name: "mainnet",
  chainId: 8453,
  rpc: "https://mainnet.base.org",
  explorer: "https://basescan.org",
  lighthouse: "https://api.superdupersimple.com",
  relay: "https://relay.superdupersimple.com/rpc/base",
  directory: "https://directory.superdupersimple.com",
  mcp: "https://mcp.superdupersimple.com",
  auth: "https://auth.superdupersimple.com",
  sbc: "0xfdcC3dd6671eaB0709A4C0f3F53De9a333d80798",
  sbcDecimals: 18,
  entryPoint: "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
  factory: "0x91E60e0613810449d098b0b5Ec8b51A0FE8c8985",
  accountModel: "ecdsa-simple",
  realMoney: true,
};

export const TESTNET: CliNetwork = {
  name: "testnet",
  chainId: 84532,
  rpc: "https://sepolia.base.org",
  explorer: "https://sepolia.basescan.org",
  lighthouse: "https://api-test.superdupersimple.com",
  relay: "https://relay-test.superdupersimple.com/rpc/base",
  directory: "https://directory-test.superdupersimple.com",
  mcp: "https://mcp-test.superdupersimple.com",
  auth: "https://auth-test.superdupersimple.com",
  sbc: "0xf9FB20B8E097904f0aB7d12e9DbeE88f2dcd0F16",
  sbcDecimals: 6,
  entryPoint: "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
  factory: "0x91E60e0613810449d098b0b5Ec8b51A0FE8c8985",
  accountModel: "ecdsa-simple",
  realMoney: false,
};

export const NETWORKS: Record<NetworkName, CliNetwork> = {
  mainnet: MAINNET,
  testnet: TESTNET,
};

/**
 * Normalize a free-form token to a canonical name. Accepts friendly aliases.
 * Unknown tokens fail closed to `mainnet` — testnet must be named explicitly.
 */
export function normalizeNetworkName(raw: string | null | undefined): NetworkName {
  if (raw == null) return "mainnet";
  const t = String(raw).trim().toLowerCase();
  if (t === "testnet" || t === "test" || t === "base-sepolia" || t === "sepolia") return "testnet";
  return "mainnet";
}

/** Resolve a network by name. Fail-closed to mainnet. */
export function resolveNetwork(name: string | null | undefined): CliNetwork {
  return normalizeNetworkName(name) === "testnet" ? TESTNET : MAINNET;
}

/** Read the stored network preference for a store (network.txt, else address.txt). */
function storedNetwork(storePath: string): string | undefined {
  try {
    const prefPath = join(storePath, "network.txt");
    if (existsSync(prefPath)) {
      const v = readFileSync(prefPath, "utf-8").trim();
      if (v) return v;
    }
    const addrPath = join(storePath, "address.txt");
    if (existsSync(addrPath)) {
      const m = readFileSync(addrPath, "utf-8").match(/^network=(.+)$/m);
      if (m) return m[1].trim();
    }
  } catch {
    /* ignore */
  }
  return undefined;
}

/**
 * Resolve the active network: `--network` flag > `SIMPLE_NETWORK` env > stored
 * preference > mainnet. Any unrecognized value fails closed to mainnet so a
 * production user is never silently moved onto testnet.
 */
export function resolveCliNetwork(args: string[]): CliNetwork {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--network" && args[i + 1]) return resolveNetwork(args[i + 1]);
    if (args[i].startsWith("--network=")) return resolveNetwork(args[i].slice("--network=".length));
  }
  if (process.env.SIMPLE_NETWORK) return resolveNetwork(process.env.SIMPLE_NETWORK);
  return resolveNetwork(storedNetwork(resolveStore(args)));
}

/** Persist the network preference for a store. */
export function setNetworkPref(storePath: string, name: string): CliNetwork {
  const net = resolveNetwork(name);
  mkdirSync(storePath, { recursive: true });
  writeFileSync(join(storePath, "network.txt"), net.name + "\n");
  return net;
}

/** Whether the net moves real money (mainnet). */
export function realMoney(net: CliNetwork): boolean {
  return net.realMoney;
}

/** Human label for a network. */
export function networkLabel(net: CliNetwork): string {
  return net.realMoney ? "mainnet (real money)" : "testnet (Base Sepolia)";
}

/** Compact badge, e.g. `[mainnet]` / `[testnet]`. */
export function badge(net: CliNetwork): string {
  return net.realMoney ? "[mainnet]" : "[testnet]";
}

/** Network fields merged into JSON results so agents never miss the net. */
export function netFields(net: CliNetwork): {
  network: string;
  realMoney: boolean;
  networkLabel: string;
} {
  return {
    network: net.name,
    realMoney: net.realMoney,
    networkLabel: networkLabel(net),
  };
}

/** Format raw SBC units as a dollar string using the network's decimals. */
export function formatSbcUsd(raw: bigint | number | string, net: CliNetwork, digits = 4): string {
  const n = typeof raw === "bigint" ? Number(raw) : Number(raw);
  if (!Number.isFinite(n)) return "$NaN";
  return `$${(n / 10 ** net.sbcDecimals).toFixed(digits)}`;
}
