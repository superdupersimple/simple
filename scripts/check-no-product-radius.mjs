#!/usr/bin/env node
/**
 * Fail when product surfaces reintroduce Radius / PQ as the live home chain.
 *
 * Narrow signals (avoid CSS `border-radius` and archival prose):
 *   - chain id 723487 outside evacuation/denylist
 *   - live `/rpc/radius` (not marked legacy/decommissioned)
 *   - retired funder SA hardcoded as current
 *   - "on Radius" / "Radius (chain" as home-chain copy in key docs/packages
 */
import { execSync } from "node:child_process";

const ROOTS = [
  "AGENTS.md",
  "README.md",
  "ARCHITECTURE.md",
  "docs/networks.md",
  "docs/paymaster-funding.md",
  ".cursor/rules",
  "packages",
  "workers",
];

const ALLOW_PATH = [
  /radius-block/,
  /packages\/core\/src\/chains\.ts$/,
  /docs\/archive\//,
  /check-no-product-radius/,
  /CHANGELOG\.md$/,
  /node_modules\//,
  /\/dist\//,
  /\.output\//,
];

const ALLOW_LINE = [
  /legacy/i,
  /decommission/i,
  /evacuat/i,
  /denylist/i,
  /@deprecated/i,
  /no longer the home/i,
  /not a home chain/i,
  /historical/i,
  /prior Radius/i,
  /retired Radius/i,
  /RadiusNetworkName/,
  /RADIUS_MAINNET/,
  /RADIUS_TESTNET/,
  /RADIUS_CHAIN_IDS/,
  /RADIUS_ADDRESSES/,
  /type RadiusNetwork\b/,
  /CHAINS\.radius/,
  /export const radius/,
  /radius:\s*new Set/,
  /chain !== "radius"/,
  /ALLOWED_TRANSFER_TYPES/,
  /brale\.network\/.*radius/i, // third-party URL shape
  /unsupported_account_model/,
  /ML-DSA-87\) (funding|registration|sends) (is|are) retired/,
  /Post-quantum \(ML-DSA-87\)/,
  /body\.model === "mldsa87"/, // hard-reject guards
  /radius_disabled/,
  /Radius (path|settlement) is (retired|disabled)/i,
  /Cross-chain Radius/i,
  /never \/rpc\/radius/,
  /normalize legacy.*rpc\/radius/,
  /\.not\.toContain\("\/rpc\/radius"\)/,
];

const PATTERNS = [
  String.raw`723487`,
  String.raw`0x63f7A6D3Ae4f9Fe7769e8b306EE7b795A815D3C1`,
  String.raw`/rpc/radius`,
  String.raw`\bon Radius\b`,
  String.raw`Radius \(chain`,
  String.raw`home chain is Radius`,
  String.raw`accountModel:\s*"mldsa87"`,
  String.raw`post-quantum testnet for humans`,
];

let out = "";
const roots = ROOTS.join(" ");
for (const pat of PATTERNS) {
  try {
    out += execSync(
      `rg -n -e '${pat}' ${roots} --glob '!**/node_modules/**' --glob '!**/dist/**' --glob '!**/.output/**' || true`,
      { encoding: "utf8", maxBuffer: 10 * 1024 * 1024 },
    );
  } catch (e) {
    out += e.stdout?.toString?.() ?? "";
  }
}

const seen = new Set();
const offenders = [];
for (const line of out.split("\n")) {
  if (!line.trim() || seen.has(line)) continue;
  seen.add(line);
  const path = line.split(":", 1)[0];
  if (ALLOW_PATH.some((re) => re.test(path))) continue;
  if (ALLOW_LINE.some((re) => re.test(line))) continue;
  offenders.push(line);
}

if (offenders.length) {
  console.error(`check-no-product-radius: ${offenders.length} product hit(s):\n`);
  console.error(offenders.slice(0, 100).join("\n"));
  if (offenders.length > 100) console.error(`… +${offenders.length - 100} more`);
  process.exit(1);
}

console.log("check-no-product-radius: ok");
