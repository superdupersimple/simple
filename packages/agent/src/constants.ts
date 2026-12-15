/**
 * Network constants for the Simple agent SDK.
 *
 * These top-level constants are the **mainnet** defaults (Base chain 8453) and
 * are kept for backward compatibility — existing imports keep resolving. They
 * are derived from the mainnet network profile so there is a single source of
 * truth (see `./networks`). For network-aware code, prefer importing a profile
 * via `resolveNetwork()` / `activeNetwork()`.
 */
import type { Hex } from "viem";
import { MAINNET } from "./networks";

export {
  MAINNET,
  TESTNET,
  AGENT_NETWORKS,
  resolveNetwork,
  activeNetwork,
  normalizeNetworkName,
  isPostQuantum,
  networkLabel,
  networkBadge,
  sbcDecimalsForChain,
  microToRaw,
  rawToMicro,
  formatRawUsd,
  type AgentNetwork,
  type NetworkName,
  type RadiusNetworkName,
} from "./networks";

export const CHAIN_ID = MAINNET.chainId;
export const BASE_RPC = MAINNET.rpc;
export const RELAY_URL = MAINNET.relay;
export const LIGHTHOUSE_URL = MAINNET.lighthouse;
export const DIRECTORY_URL = MAINNET.directory;

export const SBC: Hex = MAINNET.sbc;
export const ENTRY_POINT: Hex = MAINNET.entryPoint;
export const FACTORY: Hex = MAINNET.factory as Hex;

/** Gas ceilings — always set these to avoid AA95 on new accounts */
export const GAS_CEILINGS = {
  preVerificationGas: 25_000n,
  verificationGasLimit: 240_000n,
  callGasLimit: 150_000n,
  paymasterVerificationGasLimit: 60_000n,
  paymasterPostOpGasLimit: 30_000n,
} as const;

/** Home chain definition for viem (Base). */
export const BASE_CHAIN = {
  id: CHAIN_ID,
  name: "Base",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [BASE_RPC] } },
} as const;
