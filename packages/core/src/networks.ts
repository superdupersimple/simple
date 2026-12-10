/**
 * Central network configuration for Simple on Radius.
 *
 * Two networks share one codebase and the same provider shape:
 *   - **mainnet** (default): Radius chain 723487, ECDSA SimpleAccounts, the
 *     production `*.superdupersimple.com` stack. This is what every existing
 *     user is on; nothing here changes their behavior.
 *   - **testnet**: Radius chain 72344, post-quantum ML-DSA-87 smart accounts
 *     (validated by the Radius precompile), the `*-test.superdupersimple.com`
 *     stack. Opt-in only.
 *
 * This is the single source of truth for chain ids, contract addresses, and
 * service URLs. Clients must never hardcode a lighthouse/relay URL — always go
 * through `servicesFor(net)`.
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
  chainId: 723487,
  chainIdHex: "0xb0a1f",
  rpc: "https://rpc.radiustech.xyz",
  explorer: "https://network.radiustech.xyz",
  sbc: "0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb",
  sbcDecimals: 6,
  entryPoint: "0xfA15FF1e8e3a66737fb161e4f9Fa8935daD7B04F",
  // Legacy ECDSA SimpleAccount factory — existing ECDSA wallets keep resolving here.
  factory: "0x7d8fB3E53d345601a02C3214e314f28668510b03",
  // Production ML-DSA-87 factory bound to the custom EntryPoint above.
  // Deployed 2026-12-10, tx 0x425e6428fd3472fd9733173e49e33e9f61f9679e6b831c9cf3ca5a4867c12020.
  mldsaFactory: "0x6bD3AD141d21A51Cc5262dF225F084f36EE45CB8",
  paymaster: "0xeAe0528eCfa059D96421268dc8FaeC7DcAf5b9F0",
  // Same address as testnet — live accept/reject as of 2026-12-10 (F4).
  mldsaPrecompile: "0xeC97cF6eE789a751B948eB92758a7cbA929E8F22",
  // PQ is the default for NEW Radius mainnet wallets. Existing ECDSA wallets
  // keep working (resolved per-wallet via `factory`); Base stays ECDSA.
  accountModel: "mldsa87",
  legacyGas: true,
  realMoney: true,
  services: {
    lighthouse: "https://api.superdupersimple.com",
    relay: "https://relay.superdupersimple.com/rpc/radius",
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
  chainId: 72344,
  chainIdHex: "0x11a98",
  rpc: "https://rpc.testnet.radiustech.xyz",
  explorer: "https://testnet.radiustech.xyz",
  // SBC shares its address on Radius testnet per the Dec 9 testing overview.
  sbc: "0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb",
  sbcDecimals: 6,
  // Canonical ERC-4337 EntryPoint v0.7 (deployed on Radius testnet).
  entryPoint: "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
  // Deployed 2026-12-09 via Anvil0 on Radius testnet (dogfood deployer).
  // Proven: CLI onboard → fund → ML-DSA handleOps send (see docs/radius-mldsa87-findings.md F2).
  factory: "0xd2f3f79699d0bbb5c3ce24328cfacb87b08e6dc5",
  mldsaFactory: "0xd2f3f79699d0bbb5c3ce24328cfacb87b08e6dc5",
  paymaster: undefined,
  // Radius ML-DSA-87 (FIPS 204) verification precompile, empty context.
  mldsaPrecompile: "0xeC97cF6eE789a751B948eB92758a7cbA929E8F22",
  accountModel: "mldsa87",
  legacyGas: true,
  realMoney: false,
  services: {
    lighthouse: "https://api-test.superdupersimple.com",
    relay: "https://relay-test.superdupersimple.com/rpc/radius",
    directory: "https://directory-test.superdupersimple.com",
    mcp: "https://mcp-test.superdupersimple.com",
    auth: "https://auth-test.superdupersimple.com",
    site: "https://superdupersimple.com",
    settle: "https://settle-test.superdupersimple.com",
    // Brale swap testnet (Base Sepolia ↔ Radius 72344). Not on swap.stablecoin.xyz.
    // Source of truth: GET …/api/instructions · docs.stablecoin.xyz/swap/agents
    swap: "https://better-intents-ui-testnet.stablecoinxyz.workers.dev",
  },
  baseSettle: {
    chainId: 84532,
    name: "Base Sepolia",
    rpcs: ["https://sepolia.base.org", "https://base-sepolia-rpc.publicnode.com"],
    explorer: "https://sepolia.basescan.org",
    entryPoint: "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
    saFactory: "0x91E60e0613810449d098b0b5Ec8b51A0FE8c8985",
    // Brale /api/config reports gasless:false on testnet — AA sponsorship for
    // Base Sepolia UserOps is not guaranteed; settle still builds the same
    // sponsored path and surfaces paymaster errors if AA rejects.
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
        // 6 decimals on Base Sepolia (unlike 18-decimal Base mainnet SBC).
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

/**
 * Human label for a network. Decoupled from `name`: the post-quantum call-out
 * is reserved for the testnet dogfood (play money). Mainnet stays deliberately
 * quiet about the signing scheme — PQ is invisible to end users there, who see
 * one real-money SA. Keyed off `realMoney` so a PQ mainnet never self-labels.
 */
export function networkLabel(net: RadiusNetwork): string {
  return net.realMoney
    ? "mainnet (real money)"
    : "testnet (post-quantum · ML-DSA-87)";
}

/** Compact badge token, e.g. `[mainnet]` / `[testnet · post-quantum]`. */
export function networkBadge(net: RadiusNetwork): string {
  return net.realMoney ? "[mainnet]" : "[testnet · post-quantum]";
}

/** Explorer deep-link to an address page. */
export function explorerAddressLink(net: RadiusNetwork, address: string): string {
  return `${net.explorer}/address/${address}`;
}

/** Explorer deep-link to a transaction page. */
export function explorerTxLink(net: RadiusNetwork, txHash: string): string {
  return `${net.explorer}/tx/${txHash}`;
}
