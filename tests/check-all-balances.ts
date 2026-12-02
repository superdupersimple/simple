import { createPublicClient, http, erc20Abi, formatEther, type Hex } from "viem";
import { base } from "viem/chains";
import { CHAINS } from "../packages/core/src/chains.js";

const SBC_RADIUS = "0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb" as Hex;
const SBC_BASE = "0xfdcC3dd6671eaB0709A4C0f3F53De9a333d80798" as Hex;
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Hex;

const wallets = [
  { name: "new", eoa: "0x347B32d1279c43d95e062ACd3724878c987C5894", sa: "0x819561c33c58950460Ba65729873f04Ccea1bcED" },
  { name: "old", eoa: "0xc97350357a17Eca9b69cce85c3B1d4dfe9fDd440", sa: "0x3d27DebA66FdF789e55b74b581a82c29baf63822" },
];

async function main() {
  const baseClient = createPublicClient({ chain: base, transport: http() });
  const radiusClient = createPublicClient({ chain: CHAINS.radius.chain, transport: http() });

  for (const w of wallets) {
    console.log(`\n=== ${w.name} wallet ===`);
    console.log(`  EOA: ${w.eoa}`);
    console.log(`  SA:  ${w.sa}`);

    const sbcSa = await radiusClient.readContract({ address: SBC_RADIUS, abi: erc20Abi, functionName: "balanceOf", args: [w.sa as Hex] });
    console.log(`  Radius SA SBC:  $${(Number(sbcSa) / 1e6).toFixed(4)}`);

    const ethBal = await baseClient.getBalance({ address: w.eoa as Hex });
    const sbcBase = await baseClient.readContract({ address: SBC_BASE, abi: erc20Abi, functionName: "balanceOf", args: [w.eoa as Hex] });
    const usdcBase = await baseClient.readContract({ address: USDC_BASE, abi: erc20Abi, functionName: "balanceOf", args: [w.eoa as Hex] });
    console.log(`  Base EOA ETH:   ${formatEther(ethBal)}`);
    console.log(`  Base EOA SBC:   $${(Number(sbcBase) / 1e18).toFixed(6)}`);
    console.log(`  Base EOA USDC:  $${(Number(usdcBase) / 1e6).toFixed(6)}`);
  }
}
main();
