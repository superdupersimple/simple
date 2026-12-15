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
 * Radius has been removed as a home chain (it is being decommissioned). Nothing
 * routes to Radius; see `radius-block.ts`. The type/export names retain their
 * historical spelling (`RadiusNetwork`, `RADIUS_MAINNET`) pending a rename.
 *
 * SAFETY: `resolveNetwork()` is fail-closed to **mainnet**. Testnet must be
 * requested explicitly (CLI `--network testnet`, `SIMPLE_NETWORK=testnet`, a
 * stored preference, or the extension toggle). An unknown/garbled value never
 * silently drops a production user onto testnet.
 */

export type RadiusNetworkName = "mainnet" | "testnet";

/** Simple Worker service URLs for a network. Directory is per-network here so
 * testnet `@names` resolve to PQ SAs without colliding with mainnet. */
export interface Services {
  readonly lighthouse: string;
  readonly relay: string;
  readonly directory: string;
  readonly mcp: string;
  readonly auth: string;
  readonly site: string;
  /** Base → Radius settle worker. */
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
 * Base (EVM origin) profile used for cross-chain settle via Brale swap.
 * Mainnet = Base 8453 + swap.stablecoin.xyz.
 * Testnet = Base Sepolia 84532 + better-intents-ui-testnet (Brale swap testnet).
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

/** Full on-chain + service profile for one Radius network. */
export interface RadiusNetwork {
  readonly name: RadiusNetworkName;
  readonly chainId: number;
  readonly chainIdHex: string;
  readonly rpc: string;
  readonly explorer: string;
  /** SBC dollar token (6 decimals on Radius). */
  readonly sbc: `0x${string}`;
  readonly sbcDecimals: number;
  /** ERC-4337 EntryPoint. Mainnet = custom; testnet = canonical v0.7. */
  readonly entryPoint: `0x${string}`;
  /** Legacy ECDSA SimpleAccount factory. Mainnet = the original factory that
   * existing ECDSA wallets were created with (kept so they keep working).
   * Testnet historically pointed `factory` at the ML-DSA factory. */
  readonly factory?: `0x${string}`;
  /** ML-DSA-87 account factory (CREATE2, bound to `entryPoint`). This is the
   * factory NEW wallets use when `accountModel === "mldsa87"`. Mainnet value
   * deployed 2026-12-10 (see docs/radius-mldsa87-findings.md F6/F7). */
  readonly mldsaFactory?: `0x${string}`;
  /** Paymaster deposit account (mainnet sponsored path). */
  readonly paymaster?: `0x${string}`;
  /** Radius ML-DSA-87 verification precompile. Live on testnet AND mainnet at
   * the same address (confirmed 2026-12-10 — see docs/radius-mldsa87-findings.md F4).
   * Presence of the precompile ≠ PQ product path: mainnet still needs a PQ
   * factory + bundler before `accountModel` can flip. */
  readonly mldsaPrecompile?: `0x${string}`;
  /** Account model exposed to the product on this network. */
  readonly accountModel: "ecdsa-simple" | "mldsa87";
  /** Legacy (type-0) gas required? Radius rejects EIP-1559. */
  readonly legacyGas: boolean;
  /** Whether this network moves real money. */
  readonly realMoney: boolean;
  readonly services: Services;
  /** Cross-chain Base → Radius settle / swap.stablecoin.xyz profile. */
  readonly baseSettle: BaseSettleProfile;
}

export const RADIUS_MAINNET: RadiusNetwork = {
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
  // Post-quantum (ML-DSA-87) is not available on Base — there is no precompile.
  mldsaFactory: undefined,
  paymaster: undefined,
  mldsaPrecompile: undefined,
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

export const RADIUS_TESTNET: RadiusNetwork = {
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
  mldsaFactory: undefined,
  paymaster: undefined,
  mldsaPrecompile: undefined,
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

export const NETWORKS: Record<RadiusNetworkName, RadiusNetwork> = {
  mainnet: RADIUS_MAINNET,
  testnet: RADIUS_TESTNET,
};

/**
 * Normalize a free-form network token (CLI flag, env var, stored preference)
 * to a canonical name. Accepts friendly aliases. Returns `undefined` for an
 * empty input so callers can fall through to the next precedence source.
 */
export function normalizeNetworkName(
  raw: string | null | undefined,
): RadiusNetworkName | undefined {
  if (raw == null) return undefined;
  const t = String(raw).trim().toLowerCase();
  if (!t) return undefined;
  if (t === "mainnet" || t === "main" || t === "prod" || t === "radius") return "mainnet";
  if (t === "testnet" || t === "test" || t === "radius-test" || t === "pq") return "testnet";
  // Unknown token: fail closed to mainnet (never silently pick testnet).
  return "mainnet";
}

/**
 * Resolve a network by name. Fail-closed: anything that is not an explicit,
 * recognized testnet token resolves to **mainnet**.
 */
export function resolveNetwork(name: string | null | undefined): RadiusNetwork {
  return normalizeNetworkName(name) === "testnet" ? RADIUS_TESTNET : RADIUS_MAINNET;
}

/**
 * Active network from the environment. Defaults to **mainnet** — testnet must
 * be selected explicitly via `SIMPLE_NETWORK=testnet`.
 */
export function activeNetwork(env?: Record<string, string | undefined>): RadiusNetwork {
  const e = env ?? (typeof process !== "undefined" ? process.env : undefined);
  return resolveNetwork(e?.SIMPLE_NETWORK);
}

/** Single source of truth for which services a client talks to. */
export function servicesFor(net: RadiusNetwork = activeNetwork()): Services {
  return net.services;
}

/** Brale swap API host for this network. */
export function swapApiFor(net: RadiusNetwork = activeNetwork()): string {
  return net.services.swap;
}

/** Base (origin) settle profile — tokens, RPCs, factory — for this network. */
export function baseSettleFor(net: RadiusNetwork = activeNetwork()): BaseSettleProfile {
  return net.baseSettle;
}

/** Whether a network moves real money (mainnet). */
export function isRealMoney(net: RadiusNetwork): boolean {
  return net.realMoney;
}

/** Whether a network uses post-quantum (ML-DSA-87) smart accounts. */
export function isPostQuantum(net: RadiusNetwork): boolean {
  return net.accountModel === "mldsa87";
}

/**
 * The account factory NEW wallets use on this network, given its default
 * `accountModel`. PQ networks hand back `mldsaFactory`; ECDSA networks the
 * legacy `factory`. Existing wallets are resolved per-wallet, not here.
 */
export function mldsaFactoryFor(net: RadiusNetwork): `0x${string}` | undefined {
  return net.accountModel === "mldsa87" ? net.mldsaFactory ?? net.factory : net.factory;
}

/** Human label for a network. */
export function networkLabel(net: RadiusNetwork): string {
  return net.realMoney ? "mainnet (real money)" : "testnet (Base Sepolia)";
}

/** Compact badge token, e.g. `[mainnet]` / `[testnet]`. */
export function networkBadge(net: RadiusNetwork): string {
  return net.realMoney ? "[mainnet]" : "[testnet]";
}

/** Explorer deep-link to an address page. */
export function explorerAddressLink(net: RadiusNetwork, address: string): string {
  return `${net.explorer}/address/${address}`;
}

/** Explorer deep-link to a transaction page. */
export function explorerTxLink(net: RadiusNetwork, txHash: string): string {
  return `${net.explorer}/tx/${txHash}`;
}
