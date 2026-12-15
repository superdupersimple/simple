/**
 * Central network configuration for Simple on Base.
 *
 * Two networks share one codebase and the same provider shape:
 *   - **mainnet** (default): Base chain 8453, ECDSA SimpleAccounts, the
 *     production `*.superdupersimple.com` stack. SBC on Base (18 decimals) is
 *     the single display balance.
 *   - **testnet**: Base Sepolia chain 84532, ECDSA SimpleAccounts, the
 *     `*-test.superdupersimple.com` stack. Opt-in only.
 *
 * This is the single source of truth for chain ids, contract addresses, and
 * service URLs. Clients must never hardcode a lighthouse/relay URL — always go
 * through `servicesFor(net)`.
 *
 * Radius is not a home chain. Destination denylist lives in `radius-block.ts`.
 *
 * SAFETY: `resolveNetwork()` is fail-closed to **mainnet**. Testnet must be
 * requested explicitly (CLI `--network testnet`, `SIMPLE_NETWORK=testnet`, a
 * stored preference, or the extension toggle). An unknown/garbled value never
 * silently drops a production user onto testnet.
 */

export type NetworkName = "mainnet" | "testnet";
/** @deprecated Use NetworkName */
export type RadiusNetworkName = NetworkName;

/** Simple Worker service URLs for a network. Directory is per-network here so
 * testnet `@names` resolve without colliding with mainnet. */
export interface Services {
  readonly lighthouse: string;
  readonly relay: string;
  readonly directory: string;
  readonly mcp: string;
  readonly auth: string;
  readonly site: string;
  /** Same-chain / deposit settle worker. */
  readonly settle: string;
  /** Brale swap.stablecoin.xyz host for this net (mainnet vs testnet UI). */
  readonly swap: string;
}

/** EIP-2612 permit domain for a Base settleable token. */
export interface BasePermitToken {
  readonly symbol: string;
  readonly address: `0x${string}`;
  readonly decimals: number;
  readonly permitName: string;
  readonly permitVersion: string;
}

/**
 * Base token / RPC profile (USDC + SBC) for deposits and swap surfaces.
 */
export interface BaseSettleProfile {
  readonly chainId: number;
  readonly name: string;
  readonly rpcs: readonly string[];
  readonly explorer: string;
  readonly entryPoint: `0x${string}`;
  /** permissionless SimpleAccount factory (same address on Base + Sepolia). */
  readonly saFactory: `0x${string}`;
  /** Brale `gasless` flag from GET /api/config — false on Sepolia today. */
  readonly gasless: boolean;
  readonly tokens: readonly BasePermitToken[];
}

/** Full on-chain + service profile for one Simple network. */
export interface SimpleNetwork {
  readonly name: NetworkName;
  readonly chainId: number;
  readonly chainIdHex: string;
  readonly rpc: string;
  readonly explorer: string;
  /** SBC dollar token (18dp Base mainnet / 6dp Sepolia). */
  readonly sbc: `0x${string}`;
  readonly sbcDecimals: number;
  /** ERC-4337 EntryPoint v0.7 (canonical on Base). */
  readonly entryPoint: `0x${string}`;
  /** permissionless SimpleAccount factory. */
  readonly factory?: `0x${string}`;

  /** Optional paymaster deposit account (monitoring). */
  readonly paymaster?: `0x${string}`;

  /** Account model — Base is ECDSA SimpleAccount only. */
  readonly accountModel: "ecdsa-simple";
  /** Prefer legacy (type-0) gas txs. Always false on Base. */
  readonly legacyGas: boolean;
  /** Whether this network moves real money. */
  readonly realMoney: boolean;
  readonly services: Services;
  /** Base deposit / swap token profile. */
  readonly baseSettle: BaseSettleProfile;
}

/** @deprecated Use SimpleNetwork */
export type RadiusNetwork = SimpleNetwork;

export const MAINNET: SimpleNetwork = {
  name: "mainnet",
  chainId: 8453,
  chainIdHex: "0x2105",
  rpc: "https://mainnet.base.org",
  explorer: "https://basescan.org",
  sbc: "0xfdcC3dd6671eaB0709A4C0f3F53De9a333d80798",
  sbcDecimals: 18,
  entryPoint: "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
  // Canonical permissionless SimpleAccount factory on Base.
  factory: "0x91E60e0613810449d098b0b5Ec8b51A0FE8c8985",
  paymaster: undefined,
  accountModel: "ecdsa-simple",
  legacyGas: false,
  realMoney: true,
  services: {
    lighthouse: "https://api.superdupersimple.com",
    relay: "https://relay.superdupersimple.com/rpc/base",
    directory: "https://directory.superdupersimple.com",
    mcp: "https://mcp.superdupersimple.com",
    auth: "https://auth.superdupersimple.com",
    site: "https://superdupersimple.com",
    settle: "https://settle.superdupersimple.com",
    swap: "https://swap.stablecoin.xyz",
  },
  baseSettle: {
    chainId: 8453,
    name: "Base",
    rpcs: [
      "https://mainnet.base.org",
      "https://base-rpc.publicnode.com",
      "https://base-mainnet.public.blastapi.io",
    ],
    explorer: "https://basescan.org",
    entryPoint: "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
    saFactory: "0x91E60e0613810449d098b0b5Ec8b51A0FE8c8985",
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
  },
};

export const TESTNET: SimpleNetwork = {
  name: "testnet",
  chainId: 84532,
  chainIdHex: "0x14a34",
  rpc: "https://sepolia.base.org",
  explorer: "https://sepolia.basescan.org",
  sbc: "0xf9FB20B8E097904f0aB7d12e9DbeE88f2dcd0F16",
  // 6 decimals on Base Sepolia (unlike 18-decimal Base mainnet SBC).
  sbcDecimals: 6,
  entryPoint: "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
  factory: "0x91E60e0613810449d098b0b5Ec8b51A0FE8c8985",
  paymaster: undefined,
  accountModel: "ecdsa-simple",
  legacyGas: false,
  realMoney: false,
  services: {
    lighthouse: "https://api-test.superdupersimple.com",
    relay: "https://relay-test.superdupersimple.com/rpc/base",
    directory: "https://directory-test.superdupersimple.com",
    mcp: "https://mcp-test.superdupersimple.com",
    auth: "https://auth-test.superdupersimple.com",
    site: "https://superdupersimple.com",
    settle: "https://settle-test.superdupersimple.com",
    // Brale swap testnet (Base Sepolia). Source of truth:
    // GET …/api/instructions · docs.stablecoin.xyz/swap/agents
    swap: "https://better-intents-ui-testnet.stablecoinxyz.workers.dev",
  },
  baseSettle: {
    chainId: 84532,
    name: "Base Sepolia",
    rpcs: ["https://sepolia.base.org", "https://base-sepolia-rpc.publicnode.com"],
    explorer: "https://sepolia.basescan.org",
    entryPoint: "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
    saFactory: "0x91E60e0613810449d098b0b5Ec8b51A0FE8c8985",
    // Brale /api/config reports gasless:false on Base Sepolia — AA sponsorship
    // is not guaranteed; the same-chain swap surfaces paymaster errors if AA rejects.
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
  },
};

export const NETWORKS: Record<NetworkName, SimpleNetwork> = {
  mainnet: MAINNET,
  testnet: TESTNET,
};

/** @deprecated Use MAINNET */
export const RADIUS_MAINNET = MAINNET;
/** @deprecated Use TESTNET */
export const RADIUS_TESTNET = TESTNET;

/**
 * Normalize a free-form network token (CLI flag, env var, stored preference)
 * to a canonical name. Accepts friendly aliases. Returns `undefined` for an
 * empty input so callers can fall through to the next precedence source.
 */
export function normalizeNetworkName(
  raw: string | null | undefined,
): NetworkName | undefined {
  if (raw == null) return undefined;
  const t = String(raw).trim().toLowerCase();
  if (!t) return undefined;
  if (t === "mainnet" || t === "main" || t === "prod" || t === "base") return "mainnet";
  if (t === "testnet" || t === "test" || t === "base-sepolia" || t === "sepolia") return "testnet";
  // Unknown token: fail closed to mainnet (never silently pick testnet).
  return "mainnet";
}

/**
 * Resolve a network by name. Fail-closed: anything that is not an explicit,
 * recognized testnet token resolves to **mainnet**.
 */
export function resolveNetwork(name: string | null | undefined): SimpleNetwork {
  return normalizeNetworkName(name) === "testnet" ? TESTNET : MAINNET;
}

/**
 * Active network from the environment. Defaults to **mainnet** — testnet must
 * be selected explicitly via `SIMPLE_NETWORK=testnet`.
 */
export function activeNetwork(env?: Record<string, string | undefined>): SimpleNetwork {
  const e = env ?? (typeof process !== "undefined" ? process.env : undefined);
  return resolveNetwork(e?.SIMPLE_NETWORK);
}

/** Single source of truth for which services a client talks to. */
export function servicesFor(net: SimpleNetwork = activeNetwork()): Services {
  return net.services;
}

/** Brale swap API host for this network. */
export function swapApiFor(net: SimpleNetwork = activeNetwork()): string {
  return net.services.swap;
}

/** Base (origin) settle profile — tokens, RPCs, factory — for this network. */
export function baseSettleFor(net: SimpleNetwork = activeNetwork()): BaseSettleProfile {
  return net.baseSettle;
}

/** Whether a network moves real money (mainnet). */
export function isRealMoney(net: SimpleNetwork): boolean {
  return net.realMoney;
}

/** Always false on Base (ECDSA-only). Kept for API compatibility. */
export function isPostQuantum(_net: SimpleNetwork): boolean {
  return false;
}

/**
/** Account factory for new wallets on this network. */
export function factoryFor(net: SimpleNetwork): `0x${string}` | undefined {
  return net.factory;
}
/** @deprecated Use factoryFor */
export function mldsaFactoryFor(net: SimpleNetwork): `0x${string}` | undefined {
  return factoryFor(net);
}

/** Human label for a network. */
export function networkLabel(net: SimpleNetwork): string {
  return net.realMoney ? "mainnet (real money)" : "testnet (Base Sepolia)";
}

/** Compact badge token, e.g. `[mainnet]` / `[testnet]`. */
export function networkBadge(net: SimpleNetwork): string {
  return net.realMoney ? "[mainnet]" : "[testnet]";
}

/** Explorer deep-link to an address page. */
export function explorerAddressLink(net: SimpleNetwork, address: string): string {
  return `${net.explorer}/address/${address}`;
}

/** Explorer deep-link to a transaction page. */
export function explorerTxLink(net: SimpleNetwork, txHash: string): string {
  return `${net.explorer}/tx/${txHash}`;
}
