/**
 * Balance: SBC on the home (Base) SimpleAccount only.
 *
 * The displayed balance is one number — SBC on Base (18 decimals), shown as
 * dollars. Incoming USDC on Base is converted to SBC same-chain in the
 * background; until it converts it is NOT counted in the display balance.
 */
import { createPublicClient, erc20Abi, formatUnits, http, type Hex } from "viem";
import { base } from "viem/chains";
import { CHAINS, HOME_CHAIN } from "./chains";

const radiusClient = createPublicClient({
  chain: CHAINS.radius.chain,
  transport: http(),
});

const baseClient = createPublicClient({
  chain: base,
  transport: http("https://mainnet.base.org"),
});

/** Read SBC ERC-20 balance (18 decimals) on the home chain (Base). */
export async function getSbcBalance(address: Hex): Promise<bigint> {
  return baseClient.readContract({
    address: HOME_CHAIN.sbc.address,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: [address],
  });
}

/** @deprecated Read SBC balance on legacy Radius (evacuation only). */
export async function getRadiusSbcBalance(address: Hex): Promise<bigint> {
  return radiusClient.readContract({
    address: CHAINS.radius.sbc.address,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: [address],
  });
}

/** Read stablecoin balances on Base (USDC + SBC), normalized to 6 dec */
export async function getBaseStableBalance(address: Hex): Promise<bigint> {
  const [usdc, sbc] = await Promise.all([
    baseClient.readContract({
      address: CHAINS.base.usdc.address,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [address],
    }),
    baseClient.readContract({
      address: CHAINS.base.sbc.address,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [address],
    }),
  ]);
  const sbcAs6 = sbc / 10n ** 12n; // 18 dec → 6 dec
  return usdc + sbcAs6;
}

/** The display balance: SBC on the home (Base) SimpleAccount. */
export async function getSettledBalance(homeAddress: Hex): Promise<bigint> {
  return getSbcBalance(homeAddress);
}

/**
 * Format a token-decimal balance as a USD display string like "2.81".
 * Defaults to the home chain's SBC decimals (18 on Base).
 */
export function formatUsd(raw: bigint, decimals: number = HOME_CHAIN.sbc.decimals): string {
  const str = formatUnits(raw, decimals);
  const [whole, frac = ""] = str.split(".");
  return `${whole}.${(frac + "00").slice(0, 2)}`;
}

/** Fetch and format the display balance — SBC on the home (Base) SA. */
export async function getDisplayBalance(homeAddress: Hex): Promise<string> {
  const raw = await getSettledBalance(homeAddress);
  return formatUsd(raw);
}
