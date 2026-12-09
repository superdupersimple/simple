/**
 * Network constants for the Simple agent SDK.
 *
 * These top-level constants are the **mainnet** defaults (Radius chain 723487)
 * and are kept for backward compatibility — existing imports get the exact same
 * values. They are derived from the mainnet network profile so there is a single
 * source of truth (see `./networks`). For network-aware code, prefer importing a
 * profile via `resolveNetwork()` / `activeNetwork()`.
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
  type AgentNetwork,
  type RadiusNetworkName,
} from "./networks";

export const CHAIN_ID = MAINNET.chainId;
export const RADIUS_RPC = MAINNET.rpc;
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

/** Radius chain definition for viem */
export const RADIUS_CHAIN = {
  id: CHAIN_ID,
  name: "Radius",
  nativeCurrency: { name: "RUSD", symbol: "RUSD", decimals: 18 },
  rpcUrls: { default: { http: [RADIUS_RPC] } },
} as const;
