import { ArrowUp, ArrowDown, ArrowDownLeft, ArrowUpRight, Settings } from "lucide-react";
import type { Screen } from "../App";

/** Shows a `testnet · post-quantum` badge when the wallet is on the PQ testnet. */
function NetworkBadge({ network }: { network?: "mainnet" | "testnet" }) {
  if (network !== "testnet") return null;
  return (
    <span
      className="ml-2 inline-flex items-center rounded-full bg-amber-100 text-amber-700 text-[10px] font-semibold px-2 py-0.5 align-middle"
      title="Post-quantum testnet — ML-DSA-87 smart accounts on Radius testnet"
    >
      testnet · post-quantum
    </span>
  );
}

interface ActivityItem {
  id: string;
  type: "receive" | "send";
  amount: string;
  chain: string;
  counterparty: string;
  txHash: string;
  timestamp: string;
  detailUrl: string;
  asset: string;
  label?: string;
}

function truncate(addr: string): string {
  if (addr.length <= 12) return addr;
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

function timeAgo(isoTimestamp: string): string {
  const now = Date.now();
  const then = new Date(isoTimestamp).getTime();
  const diff = now - then;

  if (isNaN(then)) return "";

  const seconds = Math.floor(diff / 1000);
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(isoTimestamp).toLocaleDateString();
}

export function Home({
  balance,
  paylinkHolds,
  activity,
  settling,
  username,
  network,
  onNavigate,
  onRefresh,
}: {
  balance: string;
  paylinkHolds?: string;
  activity: ActivityItem[];
  settling: string | null;
  username?: string;
  network?: "mainnet" | "testnet";
  onNavigate: (s: Screen) => void;
  onRefresh: () => void;
}) {
  return (
    <div className="flex flex-col h-screen">
      {/* Header — $ logo (or $username) and settings gear */}
      <div className="px-6 pt-5 pb-2 flex items-center justify-between relative z-10">
        <span className="text-lg font-bold text-accent">
          ${username || ""}
          <NetworkBadge network={network} />
        </span>
        <button
          onClick={() => onNavigate("settings")}
          className="p-2 text-text-secondary hover:text-text-primary transition-colors rounded-lg hover:bg-gray-50"
          title="Settings"
        >
          <Settings size={16} />
        </button>
      </div>

      {/* Balance — tap to refresh. In side panel mode, sits at top instead of vertically centered */}
      <div
        className="flex flex-col items-center px-6 cursor-pointer active:opacity-60 transition-opacity sidepanel-balance"
        onClick={onRefresh}
      >
        <span className="balance-amount text-5xl font-semibold tracking-tight">
          ${balance}
        </span>
        {settling && (
          <div className="flex items-center gap-2 mt-3">
            <div className="w-3 h-3 border-2 border-text-secondary border-t-transparent rounded-full animate-spin" />
            <span className="text-xs text-text-secondary">Processing deposit…</span>
          </div>
        )}
        {paylinkHolds && parseFloat(paylinkHolds) > 0 && (
          <div className="flex items-center gap-1.5 mt-2">
            <span className="text-xs text-text-secondary">
              ${balance} available · ${paylinkHolds} held in paylinks
            </span>
          </div>
        )}
      </div>

      {/* Actions */}
      <div className="px-6 pb-8">
        <div className="flex gap-3">
          <button
            onClick={() => onNavigate("send")}
            className="flex-1 flex items-center justify-center gap-2 py-3.5 bg-[rgb(var(--color-text))] text-white rounded-xl font-medium text-base hover:opacity-90 transition-opacity active:scale-[0.98]"
          >
            <ArrowUp size={18} strokeWidth={2.5} />
            Send
          </button>
          <button
            onClick={() => onNavigate("receive")}
            className="flex-1 flex items-center justify-center gap-2 py-3.5 bg-surface border border-border rounded-xl font-medium text-base hover:bg-gray-100 transition-colors active:scale-[0.98]"
          >
            <ArrowDown size={18} strokeWidth={2.5} />
            Receive
          </button>
        </div>
      </div>

      {/* Activity — expands in side panel mode */}
      <div className="activity-list border-t border-border px-6 pt-4 pb-6 flex-1 min-h-0 overflow-y-auto">
        <p className="text-sm font-medium text-text-secondary mb-3">Activity</p>

        {activity.length === 0 ? (
          <div className="text-center py-6">
            <p className="text-sm text-text-secondary">No transactions yet</p>
            <p className="text-xs text-text-secondary/60 mt-1">
              Receive some dollars to get started
            </p>
          </div>
        ) : (
          <div className="space-y-1">
            {activity.map((item) => (
              <a
                key={item.id}
                href={item.detailUrl || undefined}
                target={item.detailUrl ? "_blank" : undefined}
                rel={item.detailUrl ? "noopener noreferrer" : undefined}
                className="flex items-center gap-3 py-2.5 px-2 -mx-2 rounded-lg hover:bg-gray-50 transition-colors cursor-pointer"
              >
                {/* Icon */}
                <div
                  className={`w-8 h-8 rounded-full flex items-center justify-center flex-shrink-0 ${
                    item.type === "receive"
                      ? "bg-green-50 text-green-600"
                      : "bg-gray-100 text-gray-600"
                  }`}
                >
                  {item.type === "receive" ? (
                    <ArrowDownLeft size={16} strokeWidth={2.5} />
                  ) : (
                    <ArrowUpRight size={16} strokeWidth={2.5} />
                  )}
                </div>

                {/* Details */}
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-1.5">
                    <p className="text-sm font-medium text-text-primary">
                      {item.type === "receive" ? "Received" : "Sent"}
                    </p>
                    {item.label && (
                      <span className={`text-[10px] font-medium px-1.5 py-0.5 rounded ${
                        item.label === "Bounty" ? "bg-amber-50 text-amber-700" :
                        item.label === "Funded" ? "bg-green-50 text-green-700" :
                        "bg-gray-100 text-gray-600"
                      }`}>
                        {item.label}
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-text-secondary truncate">
                    {item.counterparty === "Deposit"
                      ? "Settled from deposit"
                      : item.counterparty === "Bounty"
                      ? "Bounty payment"
                      : item.counterparty === "Faucet"
                      ? "Welcome funds"
                      : `${item.type === "receive" ? "From" : "To"} ${truncate(item.counterparty)}`}
                    {item.timestamp ? ` · ${timeAgo(item.timestamp)}` : ""}
                  </p>
                </div>

                {/* Amount */}
                <div className="text-right flex-shrink-0">
                  <p
                    className={`text-sm font-semibold ${
                      item.type === "receive" ? "text-green-600" : "text-text-primary"
                    }`}
                  >
                    {item.type === "receive" ? "+" : "−"}${item.amount}
                  </p>
                </div>
              </a>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
