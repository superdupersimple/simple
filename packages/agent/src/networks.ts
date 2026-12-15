/**
 * Network profiles for the Simple agent SDK.
 *
 * Self-contained (this package publishes standalone to npm and must not depend
 * on the workspace `@simple/core`). Mirrors `@simple/core`'s networks module so
 * agents get the same mainnet/testnet shape.
 *
 * - **mainnet** (default): Base 8453, ECDSA SimpleAccounts, production
 *   `*.superdupersimple.com`. SBC on Base (18 decimals) is the balance.
 * - **testnet**: Base Sepolia 84532, ECDSA SimpleAccounts, the
 *   `*-test.superdupersimple.com` stack. Opt-in.
 *
 * Radius has been removed (it is being decommissioned). Fail-closed to mainnet:
 * unknown tokens never select testnet.
 */
import type { Hex } from "viem";

export type NetworkName = "mainnet" | "testnet";
/** @deprecated Use NetworkName */
export type RadiusNetworkName = NetworkName;

export interface AgentNetwork {
  readonly name: NetworkName;
  readonly chainId: number;
  readonly rpc: string;
  readonly relay: string;
  readonly lighthouse: string;
  readonly directory: string;
  readonly sbc: Hex;
  /** 18 on Base mainnet, 6 on Base Sepolia. */
  readonly sbcDecimals: number;
  readonly entryPoint: Hex;
  readonly factory?: Hex;
  readonly accountModel: "ecdsa-simple";
  readonly realMoney: boolean;
  /** x402 network tag for `/report` payments. */
  readonly x402Network: "mainnet" | "testnet";
}

export const MAINNET: AgentNetwork = {
  name: "mainnet",
  chainId: 8453,
  rpc: "https://mainnet.base.org",
  relay: "https://relay.superdupersimple.com/rpc/base",
  lighthouse: "https://api.superdupersimple.com",
  directory: "https://directory.superdupersimple.com",
  sbc: "0xfdcC3dd6671eaB0709A4C0f3F53De9a333d80798",
  sbcDecimals: 18,
  entryPoint: "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
  factory: "0x91E60e0613810449d098b0b5Ec8b51A0FE8c8985",
  accountModel: "ecdsa-simple",
  realMoney: true,
  x402Network: "mainnet",
};

export const TESTNET: AgentNetwork = {
  name: "testnet",
  chainId: 84532,
  rpc: "https://sepolia.base.org",
  relay: "https://relay-test.superdupersimple.com/rpc/base",
  lighthouse: "https://api-test.superdupersimple.com",
  directory: "https://directory-test.superdupersimple.com",
  sbc: "0xf9FB20B8E097904f0aB7d12e9DbeE88f2dcd0F16",
  sbcDecimals: 6,
  entryPoint: "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
  factory: "0x91E60e0613810449d098b0b5Ec8b51A0FE8c8985",
  accountModel: "ecdsa-simple",
  realMoney: false,
  x402Network: "testnet",
};

export const AGENT_NETWORKS: Record<NetworkName, AgentNetwork> = {
  mainnet: MAINNET,
  testnet: TESTNET,
};

/** Normalize a free-form token; fail-closed to mainnet for unknown values. */
export function normalizeNetworkName(
  raw: string | null | undefined,
): NetworkName | undefined {
  if (raw == null) return undefined;
  const t = String(raw).trim().toLowerCase();
  if (!t) return undefined;
  if (t === "mainnet" || t === "main" || t === "prod" || t === "base") return "mainnet";
  if (t === "testnet" || t === "test" || t === "base-sepolia" || t === "sepolia") return "testnet";
  return "mainnet";
}

/** Resolve SBC decimals for a chain id (fail-closed to Base mainnet 18). */
export function sbcDecimalsForChain(chainId: number): number {
  return chainId === TESTNET.chainId ? TESTNET.sbcDecimals : MAINNET.sbcDecimals;
}

/**
 * Lift a 6-decimal micro-dollar amount to on-chain raw units.
 * Public send APIs still speak micros ($0.01 = 10_000n); Base mainnet is 18dp.
 */
export function microToRaw(micro: bigint, chainId: number): bigint {
  const d = sbcDecimalsForChain(chainId);
  if (d <= 6) return micro;
  return micro * 10n ** BigInt(d - 6);
}

/** Collapse on-chain raw units back to 6-decimal micros (truncates dust). */
export function rawToMicro(raw: bigint, chainId: number): bigint {
  const d = sbcDecimalsForChain(chainId);
  if (d <= 6) return raw;
  return raw / 10n ** BigInt(d - 6);
}

/** Format on-chain raw SBC as a dollar string. */
export function formatRawUsd(raw: bigint, chainId: number, digits = 6): string {
  const d = sbcDecimalsForChain(chainId);
  return (Number(raw) / 10 ** d).toFixed(digits);
}

/** Resolve a network by name. Fail-closed to mainnet. */
export function resolveNetwork(name: string | null | undefined): AgentNetwork {
  return normalizeNetworkName(name) === "testnet" ? TESTNET : MAINNET;
}

/** Active network from env. Defaults to mainnet. */
export function activeNetwork(env?: Record<string, string | undefined>): AgentNetwork {
  const e = env ?? (typeof process !== "undefined" ? process.env : undefined);
  return resolveNetwork(e?.SIMPLE_NETWORK);
}

/** Always false — Base home chain is ECDSA-only. Kept for API compatibility. */
export function isPostQuantum(_net: AgentNetwork): boolean {
  return false;
}

export function networkLabel(net: AgentNetwork): string {
  return net.name === "testnet" ? "testnet (Base Sepolia)" : "mainnet (real money)";
}

export function networkBadge(net: AgentNetwork): string {
  return net.name === "testnet" ? "[testnet]" : "[mainnet]";
}
