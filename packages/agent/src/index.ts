/**
 * @s-i-m-p-l-e/agent — Agent SDK for the Simple wallet network.
 *
 * Generate wallets, send SBC, sweep balances, and interact with
 * the relay — all gasless, all from a single import.
 *
 * @example
 * ```ts
 * import { generateWallet, sendSbc, report } from "@s-i-m-p-l-e/agent";
 *
 * const wallet = await generateWallet();
 * const result = await sendSbc(wallet, "0x...", 10_000n);
 * console.log(result.txHash);
 *
 * // File feedback in-process (x402 handled automatically):
 * const r = await report(wallet, "Onboard copy is confusing", { type: "dx" });
 * if (r.ok) console.log("filed", r.id);
 * ```
 */

// Wallet
export { generateWallet, walletFromKey, deriveSmartAccount } from "./wallet.js";

// Relay auth
export { createSignedFetch } from "./relay.js";

// Sending
export { sendSbc, sendBatch, deriveNonceKey } from "./send.js";

// Receipt polling
export { waitForReceipt } from "./receipts.js";

// EOA sweep
export { sweepEoaToSa } from "./sweep.js";

// Feedback reports (x402-aware)
export { report } from "./report.js";
export type { ReportType, ReportOptions, ReportResult } from "./report.js";

// Constants
export {
  CHAIN_ID,
  BASE_RPC,
  RELAY_URL,
  LIGHTHOUSE_URL,
  DIRECTORY_URL,
  SBC,
  ENTRY_POINT,
  FACTORY,
  GAS_CEILINGS,
  BASE_CHAIN,
} from "./constants.js";

// Network profiles (mainnet default, testnet opt-in)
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
} from "./networks.js";
export type { AgentNetwork, NetworkName, RadiusNetworkName } from "./networks.js";

// Types
export type {
  AgentCredentials,
  SendResult,
  BatchSendResult,
  SweepResult,
  SendOptions,
} from "./types.js";
