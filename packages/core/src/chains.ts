// Chain and token configuration. The user sees dollars; these are internal.
import { defineChain } from "viem";
import { base } from "viem/chains";

export const radius = defineChain({
  id: 723487,
  name: "Radius",
  nativeCurrency: { name: "RUSD", symbol: "RUSD", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.radiustech.xyz"] } },
  blockExplorers: {
    default: { name: "Radius Explorer", url: "https://network.radiustech.xyz" },
  },
});

export const CHAINS = {
  radius: {
    chain: radius,
    // Radius is no longer the home chain. It is retained only so the one-way
    // evacuation tooling (Radius SBC -> Base) can still derive legacy accounts
    // and read historical balances. Nothing routes TO Radius (see radius-block).
    isHome: false,
    sbc: {
      address: "0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb" as const,
      decimals: 6,
    },
    entryPoint: "0xfA15FF1e8e3a66737fb161e4f9Fa8935daD7B04F" as const,
    // SimpleAccount factory on Radius. The permissionless default factory (0x91E60e06...)
    // has NO CODE on Radius — it was never deployed there. This custom factory is the only
    // one that exists. IMPORTANT: permissionless's local CREATE2 computation does NOT match
    // this factory's actual CREATE2, so always query getAddress() on-chain rather than
    // relying on the library's address derivation.
    simpleAccountFactory: "0x7d8fB3E53d345601a02C3214e314f28668510b03" as const,
    accountType: "simple" as const,
    legacyGas: true,
  },
  base: {
    chain: base,
    isHome: true,
    sbc: {
      address: "0xfdcC3dd6671eaB0709A4C0f3F53De9a333d80798" as const,
      decimals: 18,
    },
    usdc: {
      address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as const,
      decimals: 6,
    },
    entryPoint: "0x0000000071727De22E5E9d8BAf0edAc6f37da032" as const,
    // The account of record on Base is a SimpleAccount (canonical EntryPoint
    // v0.7, permissionless factory). SBC on Base is the single display balance.
    simpleAccountFactory: "0x91E60e0613810449d098b0b5Ec8b51A0FE8c8985" as const,
    accountType: "simple" as const,
    legacyGas: false,
  },
} as const;

export type ChainKey = keyof typeof CHAINS;

/** Home chain = Base. The displayed dollar balance is SBC on Base. */
export const HOME_CHAIN = CHAINS.base;

// Supported receive assets per chain (what users can send to the wallet)
export const RECEIVE_ASSETS = {
  radius: [{ symbol: "SBC", ...CHAINS.radius.sbc }],
  base: [
    { symbol: "SBC", ...CHAINS.base.sbc },
    { symbol: "USDC", ...CHAINS.base.usdc! },
    { symbol: "cfUSD", address: "0x131409B31bF446737dD04353D43DACada544b6fA" as const, decimals: 6 },
    { symbol: "USDGLO", address: "0x4F604735c1cF31399C6E711D5962b2B3E0225AD3" as const, decimals: 18 },
  ],
} as const;
