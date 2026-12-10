/**
 * CLI network resolution + badge helpers.
 *
 * Simple runs on two Radius networks that share one product surface:
 *   - **mainnet** (default): chain 723487, ECDSA SimpleAccounts, the production
 *     `*.superdupersimple.com` stack. Real money. This is what every existing
 *     user is on — nothing changes for them.
 *   - **testnet**: chain 72344, post-quantum ML-DSA-87 smart accounts, the
 *     `*-test.superdupersimple.com` stack. Opt-in dogfood of Radius's ML-DSA-87
 *     precompile. On testnet the wallet exposes ONLY the post-quantum SA.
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

export type RadiusNetworkName = "mainnet" | "testnet";

export interface CliNetwork {
  readonly name: RadiusNetworkName;
  readonly chainId: number;
  readonly rpc: string;
  readonly explorer: string;
  readonly lighthouse: string;
  readonly relay: string;
  readonly directory: string;
  readonly mcp: string;
  readonly auth: string;
  readonly sbc: `0x${string}`;
  readonly entryPoint: `0x${string}`;
  readonly factory?: `0x${string}`;
  readonly mldsaFactory?: `0x${string}`;
  readonly mldsaPrecompile?: `0x${string}`;
  readonly accountModel: "ecdsa-simple" | "mldsa87";
  readonly realMoney: boolean;
}

export const MAINNET: CliNetwork = {
  name: "mainnet",
  chainId: 723487,
  rpc: "https://rpc.radiustech.xyz",
  explorer: "https://network.radiustech.xyz",
  lighthouse: "https://api.superdupersimple.com",
  relay: "https://relay.superdupersimple.com/rpc/radius",
  directory: "https://directory.superdupersimple.com",
  mcp: "https://mcp.superdupersimple.com",
  auth: "https://auth.superdupersimple.com",
  sbc: "0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb",
  entryPoint: "0xfA15FF1e8e3a66737fb161e4f9Fa8935daD7B04F",
  factory: "0x7d8fB3E53d345601a02C3214e314f28668510b03",
  mldsaFactory: "0x6bD3AD141d21A51Cc5262dF225F084f36EE45CB8",
  mldsaPrecompile: "0xeC97cF6eE789a751B948eB92758a7cbA929E8F22",
  // PQ is the default for NEW mainnet wallets; existing ECDSA wallets keep working
  // (detected per-store via pq-wallet.json vs wallet.json).
  accountModel: "mldsa87",
  realMoney: true,
};

export const TESTNET: CliNetwork = {
  name: "testnet",
  chainId: 72344,
  rpc: "https://rpc.testnet.radiustech.xyz",
  explorer: "https://testnet.radiustech.xyz",
  lighthouse: "https://api-test.superdupersimple.com",
  relay: "https://relay-test.superdupersimple.com/rpc/radius",
  directory: "https://directory-test.superdupersimple.com",
  mcp: "https://mcp-test.superdupersimple.com",
  auth: "https://auth-test.superdupersimple.com",
  sbc: "0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb",
  entryPoint: "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
  factory: "0xd2f3f79699d0bbb5c3ce24328cfacb87b08e6dc5",
  mldsaFactory: "0xd2f3f79699d0bbb5c3ce24328cfacb87b08e6dc5",
  mldsaPrecompile: "0xeC97cF6eE789a751B948eB92758a7cbA929E8F22",
  accountModel: "mldsa87",
  realMoney: false,
};

export const NETWORKS: Record<RadiusNetworkName, CliNetwork> = {
  mainnet: MAINNET,
  testnet: TESTNET,
};

/**
 * Normalize a free-form token to a canonical name. Accepts friendly aliases.
 * Unknown tokens fail closed to `mainnet` — testnet must be named explicitly.
 */
export function normalizeNetworkName(raw: string | null | undefined): RadiusNetworkName {
  if (raw == null) return "mainnet";
  const t = String(raw).trim().toLowerCase();
  if (t === "testnet" || t === "test" || t === "radius-test" || t === "pq") return "testnet";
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

/** Whether the net uses post-quantum ML-DSA-87 accounts (testnet). */
export function isPostQuantum(net: CliNetwork): boolean {
  return net.accountModel === "mldsa87";
}

/** Human label — PQ call-out reserved for testnet; mainnet PQ stays invisible. */
export function networkLabel(net: CliNetwork): string {
  return net.realMoney
    ? "mainnet (real money)"
    : "testnet (post-quantum · ML-DSA-87)";
}

/** Compact badge, e.g. `[mainnet]` / `[testnet · post-quantum]`. */
export function badge(net: CliNetwork): string {
  return net.realMoney ? "[mainnet]" : "[testnet · post-quantum]";
}

/** Network fields merged into JSON results so agents never miss the net. */
export function netFields(net: CliNetwork): {
  network: string;
  realMoney: boolean;
  postQuantum: boolean;
  networkLabel: string;
} {
  return {
    network: net.name,
    realMoney: net.realMoney,
    postQuantum: isPostQuantum(net),
    networkLabel: networkLabel(net),
  };
}
