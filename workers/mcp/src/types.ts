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
  NETWORK?: string; // "testnet" → this MCP serves Base Sepolia (play money)
}

/** Network stamp for MCP surfaces. Base mainnet (real money) / Base Sepolia (play money). */
export function mcpNetworkInfo(env: Env): {
  network: "mainnet" | "testnet";
  chainId: number;
  realMoney: boolean;
  networkLabel: string;
  postQuantum: boolean;
} {
  const isTestnet = String(env.NETWORK ?? "").trim().toLowerCase() === "testnet";
  return isTestnet
    ? { network: "testnet", chainId: 84532, realMoney: false, postQuantum: false, networkLabel: "testnet (Base Sepolia)" }
    : { network: "mainnet", chainId: 8453, realMoney: true, postQuantum: false, networkLabel: "mainnet (Base · real money)" };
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
