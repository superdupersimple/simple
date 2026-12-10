import type { AuthorizationServerBinding } from "@cloudflare/workers-oauth-provider";

export interface AuthProps {
  walletAddress: string;
  eoa: string;
}

export interface Env {
  AUTH_SERVER: AuthorizationServerBinding<AuthProps>;
  AUTH_SERVER_URL: string;
  MCP_SERVER_URL: string;
  LIGHTHOUSE_URL: string;
  DIRECTORY_URL: string;
  LIGHTHOUSE_SERVICE: Fetcher;
  DIRECTORY_SERVICE?: Fetcher;
  MCP_INTERNAL_SECRET?: string; // shared secret for authenticated internal calls to lighthouse (#48)
  NETWORK?: string; // "testnet" → this MCP serves the post-quantum (ML-DSA-87) Radius testnet (play money)
}

/** Network stamp for MCP surfaces. Both nets are post-quantum; testnet is play money. */
export function mcpNetworkInfo(env: Env): {
  network: "mainnet" | "testnet";
  chainId: number;
  realMoney: boolean;
  networkLabel: string;
  postQuantum: boolean;
} {
  const isTestnet = String(env.NETWORK ?? "").trim().toLowerCase() === "testnet";
  return isTestnet
    ? { network: "testnet", chainId: 72344, realMoney: false, postQuantum: true, networkLabel: "testnet (post-quantum · ML-DSA-87)" }
    : { network: "mainnet", chainId: 723487, realMoney: true, postQuantum: true, networkLabel: "mainnet (real money · post-quantum · ML-DSA-87)" };
}

/**
 * Build headers for authenticated internal MCP→lighthouse calls.
 * Includes the shared secret so the lighthouse can distinguish real
 * service-binding calls from forged public requests. (#48)
 */
export function internalMcpHeaders(env: Env, extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { "X-Internal-MCP": "1" };
  if (env.MCP_INTERNAL_SECRET) {
    headers["X-MCP-Secret"] = env.MCP_INTERNAL_SECRET;
  }
  return extra ? { ...headers, ...extra } : headers;
}
