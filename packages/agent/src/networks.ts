/**
 * Network profiles for the Simple agent SDK.
 *
 * Self-contained (this package publishes standalone to npm and must not depend
 * on the workspace `@simple/core`). Mirrors `@simple/core`'s networks module so
 * agents get the same mainnet/testnet shape.
 *
 * - **mainnet** (default): Radius 723487, ECDSA SimpleAccounts, production
 *   `*.superdupersimple.com`. Existing behavior — unchanged.
 * - **testnet**: Radius 72344, post-quantum ML-DSA-87 smart accounts, the
 *   `*-test.superdupersimple.com` stack. Opt-in.
 *
 * Fail-closed to mainnet: unknown tokens never select testnet.
 */
import type { Hex } from "viem";

export type RadiusNetworkName = "mainnet" | "testnet";

export interface AgentNetwork {
  readonly name: RadiusNetworkName;
  readonly chainId: number;
  readonly rpc: string;
  readonly relay: string;
  readonly lighthouse: string;
  readonly directory: string;
  readonly sbc: Hex;
  readonly entryPoint: Hex;
  readonly factory?: Hex;
  readonly mldsaPrecompile?: Hex;
  readonly accountModel: "ecdsa-simple" | "mldsa87";
  readonly realMoney: boolean;
  /** x402 network tag for `/report` payments. */
  readonly x402Network: "mainnet" | "testnet";
}

export const MAINNET: AgentNetwork = {
  name: "mainnet",
  chainId: 723487,
  rpc: "https://rpc.radiustech.xyz",
  relay: "https://relay.superdupersimple.com/rpc/radius",
  lighthouse: "https://api.superdupersimple.com",
  directory: "https://directory.superdupersimple.com",
  sbc: "0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb",
  entryPoint: "0xfA15FF1e8e3a66737fb161e4f9Fa8935daD7B04F",
  factory: "0x7d8fB3E53d345601a02C3214e314f28668510b03",
  accountModel: "ecdsa-simple",
  realMoney: true,
  x402Network: "mainnet",
};

export const TESTNET: AgentNetwork = {
  name: "testnet",
  chainId: 72344,
  rpc: "https://rpc.testnet.radiustech.xyz",
  relay: "https://relay-test.superdupersimple.com/rpc/radius",
  lighthouse: "https://api-test.superdupersimple.com",
  directory: "https://directory-test.superdupersimple.com",
  sbc: "0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb",
  entryPoint: "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
  factory: "0xd2f3f79699d0bbb5c3ce24328cfacb87b08e6dc5",
  mldsaPrecompile: "0xeC97cF6eE789a751B948eB92758a7cbA929E8F22",
  accountModel: "mldsa87",
  realMoney: false,
  x402Network: "testnet",
};

export const AGENT_NETWORKS: Record<RadiusNetworkName, AgentNetwork> = {
  mainnet: MAINNET,
  testnet: TESTNET,
};

/** Normalize a free-form token; fail-closed to mainnet for unknown values. */
export function normalizeNetworkName(
  raw: string | null | undefined,
): RadiusNetworkName | undefined {
  if (raw == null) return undefined;
  const t = String(raw).trim().toLowerCase();
  if (!t) return undefined;
  if (t === "mainnet" || t === "main" || t === "prod" || t === "radius") return "mainnet";
  if (t === "testnet" || t === "test" || t === "radius-test" || t === "pq") return "testnet";
  return "mainnet";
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

export function isPostQuantum(net: AgentNetwork): boolean {
  return net.accountModel === "mldsa87";
}

export function networkLabel(net: AgentNetwork): string {
  return net.name === "testnet"
    ? "testnet (post-quantum · ML-DSA-87)"
    : "mainnet (real money)";
}

export function networkBadge(net: AgentNetwork): string {
  return net.name === "testnet" ? "[testnet · post-quantum]" : "[mainnet]";
}
