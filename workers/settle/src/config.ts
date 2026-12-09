/**
 * Network-aware settle config.
 *
 * Mainnet → Base 8453 + https://swap.stablecoin.xyz
 * Testnet → Base Sepolia 84532 + Brale swap testnet
 *           (https://better-intents-ui-testnet.stablecoinxyz.workers.dev)
 *
 * Kept local to this worker (no @simple/core dep). Keep in sync with
 * `packages/core/src/networks.ts` `baseSettle` + `services.swap`/`settle`.
 */
import type { Hex } from "viem";

export type SettleNetworkName = "mainnet" | "testnet";

export type SettleableToken = {
  symbol: string;
  address: Hex;
  decimals: number;
  permitName: string;
  permitVersion: string;
};

export type SettleNetworkConfig = {
  name: SettleNetworkName;
  swapApi: string;
  baseChainId: number;
  baseName: string;
  baseRpcs: readonly string[];
  baseEntryPoint: Hex;
  baseSaFactory: Hex;
  /** ECDSA SimpleAccount factory on Radius — mainnet only. Testnet uses PQ SAs. */
  radiusFactory?: Hex;
  radiusChainId: number;
  gasless: boolean;
  tokens: readonly SettleableToken[];
};

const EP = "0x0000000071727De22E5E9d8BAf0edAc6f37da032" as const;
const BASE_SA_FACTORY = "0x91E60e0613810449d098b0b5Ec8b51A0FE8c8985" as const;

export const MAINNET_SETTLE: SettleNetworkConfig = {
  name: "mainnet",
  swapApi: "https://swap.stablecoin.xyz",
  baseChainId: 8453,
  baseName: "Base",
  baseRpcs: [
    "https://base-rpc.publicnode.com",
    "https://base-mainnet.public.blastapi.io",
    "https://mainnet.base.org",
  ],
  baseEntryPoint: EP,
  baseSaFactory: BASE_SA_FACTORY,
  radiusFactory: "0x7d8fB3E53d345601a02C3214e314f28668510b03",
  radiusChainId: 723487,
  gasless: true,
  tokens: [
    {
      symbol: "USDC",
      address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      decimals: 6,
      permitName: "USD Coin",
      permitVersion: "2",
    },
    {
      symbol: "SBC",
      address: "0xfdcC3dd6671eaB0709A4C0f3F53De9a333d80798",
      decimals: 18,
      permitName: "Stable Coin",
      permitVersion: "1",
    },
  ],
};

export const TESTNET_SETTLE: SettleNetworkConfig = {
  name: "testnet",
  swapApi: "https://better-intents-ui-testnet.stablecoinxyz.workers.dev",
  baseChainId: 84532,
  baseName: "Base Sepolia",
  baseRpcs: ["https://sepolia.base.org", "https://base-sepolia-rpc.publicnode.com"],
  baseEntryPoint: EP,
  baseSaFactory: BASE_SA_FACTORY,
  // PQ ML-DSA factory can't be derived from EOA alone — clients pass radiusAddress.
  radiusFactory: undefined,
  radiusChainId: 72344,
  gasless: false,
  tokens: [
    {
      symbol: "USDC",
      address: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      decimals: 6,
      permitName: "USDC",
      permitVersion: "2",
    },
    {
      symbol: "SBC",
      address: "0xf9FB20B8E097904f0aB7d12e9DbeE88f2dcd0F16",
      decimals: 6,
      permitName: "Stable Coin",
      permitVersion: "1",
    },
  ],
};

export function isTestnetEnv(env: { NETWORK?: string }): boolean {
  return String(env.NETWORK ?? "").trim().toLowerCase() === "testnet";
}

export function settleConfigFor(env: { NETWORK?: string }): SettleNetworkConfig {
  return isTestnetEnv(env) ? TESTNET_SETTLE : MAINNET_SETTLE;
}

export function permitDomainsFor(
  cfg: SettleNetworkConfig,
): Record<string, { name: string; version: string }> {
  const out: Record<string, { name: string; version: string }> = {};
  for (const t of cfg.tokens) {
    out[t.address.toLowerCase()] = { name: t.permitName, version: t.permitVersion };
  }
  return out;
}
