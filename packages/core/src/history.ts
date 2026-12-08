/**
 * Transaction history — hybrid approach:
 *
 * 1. On-chain: eth_getLogs for SBC Transfer events (last ~16 min window)
 * 2. Brale Network API: historical data beyond the on-chain window
 * 3. Lighthouse /history: KV-backed sends from this app
 * 4. Local cache: previous poll results (lowest trust — never overrides fresh amounts)
 *
 * Detail links point to brale.network for each transaction.
 *
 * Amount authority (#174 / activity nonsense):
 * Prefer amount_raw+decimals from Brale / on-chain logs. Never sum amounts across
 * different sources for the same leg — that inflated Activity to hundreds of dollars
 * while /balance stayed correct.
 */
import { createPublicClient, http, parseAbiItem, formatUnits, type Hex } from "viem";
import { base } from "viem/chains";
import { CHAINS } from "./chains";

export interface ActivityItem {
  id: string;
  type: "receive" | "send";
  amount: string;
  chain: string;
  counterparty: string;
  txHash: string;
  timestamp: string;
  detailUrl: string;
  asset: string;
  label?: string; // e.g. "Bounty", "Deposit" — special transaction labels (#170)
  /** Destination address for this Transfer leg (#176) */
  to?: string;
  /** Provenance — higher wins on merge; cache never overrides fresh sources */
  source?: "onchain" | "brale" | "lighthouse" | "cache";
}

const SOURCE_RANK: Record<NonNullable<ActivityItem["source"]>, number> = {
  onchain: 4,
  brale: 3,
  lighthouse: 2,
  cache: 1,
};

/**
 * Known infrastructure addresses — transactions involving these are settlement
 * plumbing and should be hidden or relabeled in the activity feed.
 */
const INFRA_ADDRESSES = new Set([
  "0x75770a6c6746d8b5b1c82c149b61b5bbc3dedde5", // Solver/filler
  "0x4f0c8045479dd9163977f3511c11a13d0dd666da", // Base escrow
  "0xd6b99696c2a1363b30b47b850027d38fe177fc55", // Radius escrow
  "0x562560bf0a80c509113120f754ac5c54ca0fc63d", // Radius settlement contract
]);

const SOLVER_ADDRESS = "0x75770a6c6746d8b5b1c82c149b61b5bbc3dedde5";
const BOUNTY_SA = "0x179ed8a4cf4f23a52b585a38df473433d2557a10"; // @bounty wallet SA
const LIGHTHOUSE_SA = "0x63f7a6d3ae4f9fe7769e8b306ee7b795a815d3c1"; // @lighthouse funder SA

/** Placeholder counterparties from buggy lighthouse KV rows — never show these */
const INVALID_COUNTERPARTIES = new Set(["sa", "unknown", ""]);

/** Allowed URL prefixes for activity detail links. Rejects anything else. */
const ALLOWED_DETAIL_URL_PREFIXES = ["https://brale.network/"];

export function sanitizeDetailUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return "";
    const full = parsed.href;
    if (ALLOWED_DETAIL_URL_PREFIXES.some((prefix) => full.startsWith(prefix))) {
      return full;
    }
    return "";
  } catch {
    return "";
  }
}

/** Format a dollar amount for Activity — keep sub-cents, trim junk zeros */
export function formatActivityAmount(usd: number): string {
  if (!Number.isFinite(usd) || usd < 0) return "0.00";
  if (usd === 0) return "0.00";
  if (usd < 0.01) return usd.toFixed(6).replace(/0+$/, "").replace(/\.$/, "") || "0.00";
  if (usd < 1) return usd.toFixed(4).replace(/0+$/, "").replace(/\.$/, "") || "0.00";
  return usd.toFixed(2);
}

function formatRawAmount(raw: bigint | string, decimals = 6): string {
  const n = typeof raw === "bigint" ? raw : BigInt(raw);
  return formatActivityAmount(Number(formatUnits(n, decimals)));
}

const SBC_TRANSFER_EVENT = parseAbiItem(
  "event Transfer(address indexed from, address indexed to, uint256 value)",
);

const radiusClient = createPublicClient({
  chain: CHAINS.radius.chain,
  transport: http(),
});

const baseClient = createPublicClient({
  chain: base,
  transport: http("https://mainnet.base.org"),
});

// ── On-chain log scanning (Radius) ──

/**
 * Scan recent SBC Transfer events on Radius for a given address.
 * Radius block numbers are millisecond timestamps; eth_getLogs is capped at
 * ~1_000_000 ms (~16 min). Historical activity must come from Brale/lighthouse.
 */
async function scanRadiusLogs(address: Hex): Promise<ActivityItem[]> {
  try {
    const currentBlock = await radiusClient.getBlockNumber();
    // 900_000 ms ≈ 15 min — safe under the ~1M ms RPC range cap
    const fromBlock = currentBlock - 900_000n;

    const addrLower = address.toLowerCase() as Hex;

    const inLogs = await radiusClient.getLogs({
      address: CHAINS.radius.sbc.address,
      event: SBC_TRANSFER_EVENT,
      args: { to: addrLower },
      fromBlock,
      toBlock: currentBlock,
    });

    const outLogs = await radiusClient.getLogs({
      address: CHAINS.radius.sbc.address,
      event: SBC_TRANSFER_EVENT,
      args: { from: addrLower },
      fromBlock,
      toBlock: currentBlock,
    });

    // Batch-fetch block.timestamp (unix seconds) — not blockNumber-as-ms (#176)
    const blockTimestamps = new Map<bigint, bigint>();
    const uniqueBlocks = new Set<bigint>();
    for (const log of [...inLogs, ...outLogs]) {
      if (log.blockNumber != null) uniqueBlocks.add(log.blockNumber);
    }
    await Promise.all(
      [...uniqueBlocks].map(async (bn) => {
        try {
          const block = await radiusClient.getBlock({ blockNumber: bn });
          blockTimestamps.set(bn, block.timestamp);
        } catch {
          /* leave missing */
        }
      }),
    );
    const tsFor = (bn: bigint | null | undefined): string => {
      if (bn != null && blockTimestamps.has(bn)) {
        return new Date(Number(blockTimestamps.get(bn)!) * 1000).toISOString();
      }
      // Radius block numbers are already ms timestamps — usable fallback
      if (bn != null && bn > 1_000_000_000_000n) {
        return new Date(Number(bn)).toISOString();
      }
      return new Date().toISOString();
    };

    const items: ActivityItem[] = [];

    for (const log of inLogs) {
      if (!log.args.from || !log.args.value) continue;
      const amt = formatRawAmount(log.args.value, 6);
      items.push({
        id: `${log.transactionHash}:${log.args.from}:${addrLower}:${log.args.value.toString()}`,
        type: "receive",
        amount: amt,
        chain: "radius",
        counterparty: log.args.from,
        txHash: log.transactionHash!,
        timestamp: tsFor(log.blockNumber),
        detailUrl: `https://brale.network/tx/radius/sbc/${log.transactionHash}`,
        asset: "SBC",
        to: addrLower,
        source: "onchain",
      });
    }

    for (const log of outLogs) {
      if (!log.args.to || !log.args.value) continue;
      const amt = formatRawAmount(log.args.value, 6);
      items.push({
        id: `${log.transactionHash}:${addrLower}:${log.args.to}:${log.args.value.toString()}`,
        type: "send",
        amount: amt,
        chain: "radius",
        counterparty: log.args.to,
        txHash: log.transactionHash!,
        timestamp: tsFor(log.blockNumber),
        detailUrl: `https://brale.network/tx/radius/sbc/${log.transactionHash}`,
        asset: "SBC",
        to: log.args.to.toLowerCase(),
        source: "onchain",
      });
    }

    return items;
  } catch (e) {
    console.warn("[Simple] Radius log scan failed:", (e as Error).message?.slice(0, 100));
    return [];
  }
}

// ── Brale Network API (historical data, direct fetch) ──

interface BraleWalletResponse {
  data?: {
    transactions: {
      hash: string;
      transfer_type: string;
      value_type: string;
      direction: "in" | "out";
      amount: string;
      amount_raw?: string;
      decimals?: number;
      counterparty: string;
      block_timestamp: string;
      detail_url: string;
    }[];
  };
  status?: string;
  x402Version?: unknown;
}

/** Rate limiter — space requests at least 20s apart per key */
const lastFetchTime = new Map<string, number>();
/** Last successful Brale payload — returned on rate-limit instead of null (#174) */
const lastBraleResult = new Map<string, ActivityItem[]>();

async function fetchBraleActivity(
  transferType: string,
  address: string,
): Promise<ActivityItem[] | null> {
  const key = `brale:${transferType}:${address.toLowerCase()}`;
  const now = Date.now();
  if (now - (lastFetchTime.get(key) ?? 0) < 20_000) {
    // Do NOT return null — that left corrupt chrome.storage amounts stuck forever.
    return lastBraleResult.get(key) ?? null;
  }
  lastFetchTime.set(key, now);

  try {
    const normalizedAddr = address.toLowerCase();
    const url = `https://brale.network/api/wallet/${transferType}/${normalizedAddr}`;
    const res = await fetch(url);

    if (!res.ok || res.status === 202) {
      if (res.status !== 402) {
        console.warn(`[Simple] Brale ${transferType}: HTTP ${res.status}`);
      }
      return lastBraleResult.get(key) ?? null;
    }

    const body = (await res.json()) as BraleWalletResponse;
    if (body.status === "indexing" || body.x402Version) {
      console.warn(`[Simple] Brale ${transferType}: indexing/x402`);
      return lastBraleResult.get(key) ?? null;
    }
    if (!body.data?.transactions) {
      console.warn(`[Simple] Brale ${transferType}: no transactions array`);
      return [];
    }

    const items = body.data.transactions.map((tx) => {
      const decimals = tx.decimals ?? 6;
      // Prefer amount_raw — human `amount` alone once produced nonsense after merges (#174)
      const amount =
        tx.amount_raw != null && tx.amount_raw !== ""
          ? formatRawAmount(tx.amount_raw, decimals)
          : formatActivityAmount(parseFloat(tx.amount));
      const type = tx.direction === "in" ? ("receive" as const) : ("send" as const);
      // For receives, destination is the wallet we queried; for sends, counterparty is `to`
      const to =
        type === "receive" ? normalizedAddr : tx.counterparty.toLowerCase();
      return {
        id: `${tx.hash}:${type}:${to}:${tx.amount_raw ?? tx.amount}`,
        type,
        amount,
        chain: transferType,
        counterparty: tx.counterparty,
        txHash: tx.hash,
        timestamp: tx.block_timestamp,
        detailUrl: sanitizeDetailUrl(`https://brale.network${tx.detail_url}`),
        asset: tx.value_type,
        to,
        source: "brale" as const,
      };
    });

    lastBraleResult.set(key, items);
    return items;
  } catch (e) {
    console.warn(`[Simple] Brale fetch failed (${transferType}):`, (e as Error).message?.slice(0, 120));
    return lastBraleResult.get(key) ?? null;
  }
}

// ── Lighthouse history API (replaces Brale x402 paywalled endpoint) ──

const LIGHTHOUSE_HISTORY_URL = "https://api.superdupersimple.com/history";

interface LighthouseTx {
  txHash: string;
  from: string;
  to: string;
  amount: string;
  timestamp: string;
  isSelfTransfer?: boolean;
}

async function fetchLighthouseHistory(address: Hex): Promise<ActivityItem[] | null> {
  try {
    const res = await fetch(`${LIGHTHOUSE_HISTORY_URL}/${address.toLowerCase()}?limit=50`);
    if (!res.ok) return null;
    const body = (await res.json()) as { ok: boolean; transactions?: LighthouseTx[] };
    if (!body.ok || !body.transactions) return null;

    return body.transactions
      .filter((tx) => !tx.isSelfTransfer)
      .filter((tx) => {
        // Drop placeholder destinations from older lighthouse bugs (to: "SA")
        const to = (tx.to ?? "").toLowerCase();
        return !INVALID_COUNTERPARTIES.has(to) && /^0x[0-9a-f]{40}$/.test(to);
      })
      .map((tx) => {
        const type =
          tx.from.toLowerCase() === address.toLowerCase()
            ? ("send" as const)
            : ("receive" as const);
        // Lighthouse stores raw 6-dp units
        const amt = formatRawAmount(tx.amount, 6);
        const to = tx.to.toLowerCase();
        return {
          id: `${tx.txHash}:${tx.from.toLowerCase()}:${to}:${tx.amount}`,
          type,
          amount: amt,
          chain: "radius",
          counterparty:
            tx.from.toLowerCase() === address.toLowerCase() ? tx.to : tx.from,
          txHash: tx.txHash,
          timestamp: tx.timestamp,
          detailUrl: `https://brale.network/tx/radius/sbc/${tx.txHash}`,
          asset: "SBC",
          to,
          source: "lighthouse" as const,
        };
      });
  } catch {
    return null;
  }
}

/** Canonical merge key: one Activity row per transfer leg */
function legKey(item: ActivityItem): string {
  const dest =
    item.to?.toLowerCase() ??
    (item.type === "receive" ? "wallet" : item.counterparty.toLowerCase());
  return `${item.txHash.toLowerCase()}:${item.type}:${dest}`;
}

function mergeItem(
  map: Map<string, ActivityItem>,
  item: ActivityItem,
): void {
  const key = legKey(item);
  const existing = map.get(key);
  if (!existing) {
    map.set(key, { ...item });
    return;
  }
  const existingRank = SOURCE_RANK[existing.source ?? "cache"] ?? 0;
  const incomingRank = SOURCE_RANK[item.source ?? "cache"] ?? 0;
  // Higher-trust source wins entirely — never sum across sources (#174)
  if (incomingRank > existingRank) {
    map.set(key, { ...item });
    return;
  }
  if (incomingRank < existingRank) return;
  // Same source: keep existing (first write) — identical legs already share a key
}

// ── Combined activity ──

/**
 * Fetch recent activity across all sources.
 * Merges on-chain logs (fresh, last ~16 min) with Brale data (historical)
 * and previously cached items. Deduplicates by transfer leg; trust-ranked amounts.
 */
export async function getActivity(
  radiusAddress: Hex,
  baseAddress?: Hex,
  previousActivity?: ActivityItem[],
  radiusEoaAddress?: Hex,
): Promise<ActivityItem[]> {
  const all = new Map<string, ActivityItem>();

  // 1. Cache first (lowest trust) — fresh sources overwrite by leg key
  if (previousActivity) {
    for (const item of previousActivity) {
      mergeItem(all, { ...item, source: item.source ?? "cache" });
    }
  }

  // 2. On-chain logs (Radius — last ~16 min)
  const scanPromises: Promise<ActivityItem[]>[] = [scanRadiusLogs(radiusAddress)];
  if (radiusEoaAddress && radiusEoaAddress.toLowerCase() !== radiusAddress.toLowerCase()) {
    scanPromises.push(scanRadiusLogs(radiusEoaAddress));
  }
  const scanResults = await Promise.all(scanPromises);
  for (const items of scanResults) {
    for (const item of items) mergeItem(all, item);
  }

  // 3. Lighthouse history — once, via EOA when known (account-of-record view).
  // Fetching both EOA + SA double-counted faucet after /history collapsed legs.
  const historyAddr =
    radiusEoaAddress && radiusEoaAddress.toLowerCase() !== radiusAddress.toLowerCase()
      ? radiusEoaAddress
      : radiusAddress;
  const lighthouseHistory = await fetchLighthouseHistory(historyAddr);
  if (lighthouseHistory) {
    for (const item of lighthouseHistory) mergeItem(all, item);
  }

  // 4. Brale API (authoritative for historical amounts)
  const [braleRadius, braleBase] = await Promise.all([
    fetchBraleActivity("radius", radiusAddress),
    // Only fetch Base for a real Base address — never the Radius EOA (#174)
    baseAddress &&
    baseAddress.toLowerCase() !== radiusAddress.toLowerCase() &&
    baseAddress.toLowerCase() !== radiusEoaAddress?.toLowerCase()
      ? fetchBraleActivity("base", baseAddress)
      : Promise.resolve(null),
  ]);

  if (braleRadius) {
    for (const item of braleRadius) mergeItem(all, item);
  }
  if (braleBase) {
    for (const item of braleBase) mergeItem(all, item);
  }

  const ownAddresses = new Set<string>();
  ownAddresses.add(radiusAddress.toLowerCase());
  if (radiusEoaAddress) ownAddresses.add(radiusEoaAddress.toLowerCase());

  const visible: ActivityItem[] = [];
  for (const item of all.values()) {
    const cp = item.counterparty.toLowerCase();

    if (item.chain === "base") continue;
    if (INVALID_COUNTERPARTIES.has(cp)) continue;
    if (item.type === "send" && INFRA_ADDRESSES.has(cp)) continue;
    if (ownAddresses.has(cp)) continue;

    if (item.type === "receive" && cp === SOLVER_ADDRESS) {
      // Base/cross-chain settle fill → credits the Radius SA (account of record)
      visible.push({
        ...item,
        counterparty: "Deposit",
        label: "Deposit",
        to: radiusAddress.toLowerCase(),
      });
      continue;
    }
    if (item.type === "receive" && cp === BOUNTY_SA) {
      visible.push({ ...item, counterparty: "Bounty", label: "Bounty" });
      continue;
    }
    if (item.type === "receive" && cp === LIGHTHOUSE_SA) {
      visible.push({ ...item, counterparty: "Faucet", label: "Funded" });
      continue;
    }

    visible.push(item);
  }

  // SA = account of record: collapse faucet 70/30 into one Funded line on the
  // holding address so Activity matches the single balance users watch.
  const coalesced = coalesceFaucetToHoldingAddress(visible, radiusAddress);

  coalesced.sort((a, b) => {
    return new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime();
  });

  return coalesced;
}

/**
 * Faucet drips $0.007→SA + $0.003→EOA in one tx. For display, that's one
 * "Funded $0.01" on the holding address — not two plumbing legs.
 */
function coalesceFaucetToHoldingAddress(
  items: ActivityItem[],
  holdingAddress: Hex,
): ActivityItem[] {
  const holding = holdingAddress.toLowerCase();
  const faucetByTx = new Map<string, ActivityItem[]>();
  const rest: ActivityItem[] = [];

  for (const item of items) {
    const isFaucet =
      item.type === "receive" &&
      (item.label === "Funded" ||
        item.counterparty === "Faucet" ||
        item.counterparty.toLowerCase() === LIGHTHOUSE_SA);
    if (isFaucet) {
      const key = item.txHash.toLowerCase();
      const legs = faucetByTx.get(key) ?? [];
      legs.push(item);
      faucetByTx.set(key, legs);
    } else {
      rest.push(item);
    }
  }

  for (const [txHash, legs] of faucetByTx) {
    // One amount per destination (avoid SA leg from Brale + onchain + lighthouse)
    const perDest = new Map<string, number>();
    for (const leg of legs) {
      const dest = (leg.to ?? holding).toLowerCase();
      const amt = parseFloat(leg.amount);
      if (!Number.isFinite(amt)) continue;
      perDest.set(dest, Math.max(perDest.get(dest) ?? 0, amt));
    }
    // Prefer legs that credit the holding SA / known wallet destinations only
    const sum = [...perDest.values()].reduce((s, n) => s + n, 0);
    const primary = legs[0]!;
    rest.push({
      ...primary,
      id: `${txHash}:funded:${holding}`,
      amount: formatActivityAmount(sum),
      counterparty: "Faucet",
      label: "Funded",
      to: holding,
    });
  }

  return rest;
}

/** @deprecated No longer needed — fetches directly from Brale */
export function setActivityProxyUrl(_url: string) {}

/** Truncate address for display: 0x1234…5678 */
export function truncateAddress(addr: string): string {
  if (addr.length <= 12) return addr;
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}
