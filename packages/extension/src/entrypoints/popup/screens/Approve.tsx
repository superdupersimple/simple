import { useState, useEffect } from "react";

interface PendingApproval {
  id: string;
  method: string;
  params: Record<string, unknown>;
  origin: string;
}

export function Approve({ onDone }: { onDone: () => void }) {
  const [approval, setApproval] = useState<PendingApproval | null>(null);
  const isStandaloneWindow = new URLSearchParams(window.location.search).get("approve") === "1";

  const finish = () => {
    setApproval(null);
    if (isStandaloneWindow) {
      window.close();
    } else {
      onDone();
    }
  };

  useEffect(() => {
    chrome.runtime.sendMessage({ type: "GET_PENDING_APPROVAL" }, (res: PendingApproval | null) => {
      setApproval(res);
      if (!res) finish();
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleApprove = () => {
    if (!approval) return;
    chrome.runtime.sendMessage({ type: "DAPP_APPROVE", approvalId: approval.id, data: true });
    finish();
  };

  const handleReject = () => {
    if (!approval) return;
    chrome.runtime.sendMessage({ type: "DAPP_REJECT", approvalId: approval.id });
    finish();
  };

  if (!approval) {
    return (
      <div className="flex items-center justify-center h-screen">
        <div className="w-6 h-6 border-2 border-accent border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  const originDisplay = (() => {
    try { return new URL(approval.origin).hostname; } catch { return approval.origin; }
  })();

  // ── Connect request ──
  if (approval.method === "eth_requestAccounts") {
    return (
      <div className="flex flex-col h-screen">
        <div className="flex-1 flex flex-col items-center justify-center px-8 text-center">
          <div className="w-14 h-14 bg-accent/10 rounded-2xl flex items-center justify-center mb-5">
            <span className="text-2xl font-bold text-accent">$</span>
          </div>
          <h1 className="text-xl font-semibold mb-2">Connect wallet</h1>
          <p className="text-sm text-text-secondary leading-relaxed mb-2">
            <span className="font-medium text-text-primary">{originDisplay}</span>
          </p>
          <p className="text-sm text-text-secondary leading-relaxed mb-8">
            wants to see your wallet address.
          </p>

          <div className="w-full space-y-3">
            <button
              onClick={handleApprove}
              className="w-full py-3.5 bg-[rgb(var(--color-text))] text-white rounded-xl font-medium text-base hover:opacity-90 transition-opacity active:scale-[0.98]"
            >
              Connect
            </button>
            <button
              onClick={handleReject}
              className="w-full py-3.5 border border-border rounded-xl font-medium text-base text-text-secondary hover:bg-surface transition-colors active:scale-[0.98]"
            >
              Cancel
            </button>
          </div>
        </div>
      </div>
    );
  }

  // ── Sign message request ──
  if (approval.method === "personal_sign") {
    const message = approval.params.message as string;
    let displayMessage = message;
    let isRawHash = false;
    try {
      if (message.startsWith("0x")) {
        const bytes = [];
        for (let i = 2; i < message.length; i += 2) {
          bytes.push(parseInt(message.slice(i, i + 2), 16));
        }
        const decoded = new TextDecoder().decode(new Uint8Array(bytes));
        // Check if decoded text is mostly printable (not a raw hash)
        const printable = decoded.replace(/[^\x20-\x7E\n\r\t]/g, "");
        if (printable.length >= decoded.length * 0.8) {
          displayMessage = decoded;
        } else {
          // Raw binary (e.g. UserOp hash) — show hex with label
          displayMessage = message;
          isRawHash = true;
        }
      }
    } catch { /* keep hex */ }

    return (
      <div className="flex flex-col h-screen">
        <div className="flex-1 flex flex-col items-center px-8 pt-8">
          <div className="w-14 h-14 bg-accent/10 rounded-2xl flex items-center justify-center mb-5">
            <span className="text-2xl font-bold text-accent">$</span>
          </div>
          <h1 className="text-xl font-semibold mb-2">Sign message</h1>
          <p className="text-sm text-text-secondary mb-4">
            <span className="font-medium text-text-primary">{originDisplay}</span> wants you to sign:
          </p>
          {isRawHash && (
            <div className="w-full bg-red-500/10 border border-red-500/30 rounded-xl p-3 mb-4">
              <p className="text-sm font-semibold text-red-400 mb-1">⚠️ Raw hash signing</p>
              <p className="text-xs text-red-300/80 leading-relaxed">
                This is a raw transaction hash. Signing it may authorize a transfer
                of funds from your wallet. Only proceed if you trust this site and
                understand what you are approving.
              </p>
            </div>
          )}
          <div className="w-full bg-surface border border-border rounded-xl p-4 mb-6 max-h-48 overflow-y-auto">
            <p className={`text-sm font-mono text-text-primary break-all ${isRawHash ? "" : "whitespace-pre-wrap"}`}>
              {isRawHash && <span className="text-xs text-text-secondary block mb-1">Hash (hex):</span>}
              {displayMessage.slice(0, 500)}
              {displayMessage.length > 500 && "…"}
            </p>
          </div>
        </div>
        <div className="px-8 pb-8 space-y-3">
          <button
            onClick={handleApprove}
            className={`w-full py-3.5 rounded-xl font-medium text-base transition-opacity active:scale-[0.98] ${
              isRawHash
                ? "bg-red-500 text-white hover:bg-red-600"
                : "bg-[rgb(var(--color-text))] text-white hover:opacity-90"
            }`}
          >
            {isRawHash ? "Sign (risky)" : "Sign"}
          </button>
          <button
            onClick={handleReject}
            className="w-full py-3.5 border border-border rounded-xl font-medium text-base text-text-secondary hover:bg-surface transition-colors active:scale-[0.98]"
          >
            Cancel
          </button>
        </div>
      </div>
    );
  }

  // ── Sign typed data request ──
  if (approval.method === "eth_signTypedData_v4") {
    const typedData = approval.params.typedData as Record<string, unknown>;
    const msg = (typedData.message ?? {}) as Record<string, unknown>;
    const primaryType = typedData.primaryType as string | undefined;

    // Decode known typed-data schemas into human-readable summaries (#165)
    const decoded = (() => {
      try {
        const truncAddr = (a: string) => a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "?";
        const formatAmt = (v: string | bigint, decimals = 6) => {
          const n = Number(BigInt(String(v))) / 10 ** decimals;
          return `$${n.toFixed(n < 0.01 ? 6 : n < 1 ? 4 : 2)}`;
        };

        // EIP-3009: TransferWithAuthorization (moves tokens from your wallet)
        if (primaryType === "TransferWithAuthorization" && msg.from && msg.to && msg.value) {
          return {
            title: "Transfer authorization",
            summary: `Send ${formatAmt(msg.value as string)} to ${truncAddr(msg.to as string)}`,
            detail: `From: ${truncAddr(msg.from as string)}`,
            risk: true,
          };
        }

        // EIP-3009: ReceiveWithAuthorization
        if (primaryType === "ReceiveWithAuthorization" && msg.from && msg.to && msg.value) {
          return {
            title: "Receive authorization",
            summary: `Receive ${formatAmt(msg.value as string)} from ${truncAddr(msg.from as string)}`,
            detail: `To: ${truncAddr(msg.to as string)}`,
            risk: false,
          };
        }

        // EIP-2612: Permit (approve spending)
        if (primaryType === "Permit" && msg.owner && msg.spender && msg.value) {
          return {
            title: "Spending approval",
            summary: `Approve ${formatAmt(msg.value as string)} spending by ${truncAddr(msg.spender as string)}`,
            detail: `Owner: ${truncAddr(msg.owner as string)}`,
            risk: true,
          };
        }

        return null;
      } catch {
        return null;
      }
    })();

    return (
      <div className="flex flex-col h-screen">
        <div className="flex-1 flex flex-col items-center px-8 pt-8">
          <div className="w-14 h-14 bg-accent/10 rounded-2xl flex items-center justify-center mb-5">
            <span className="text-2xl font-bold text-accent">$</span>
          </div>
          <h1 className="text-xl font-semibold mb-2">
            {decoded ? decoded.title : "Sign typed data"}
          </h1>
          <p className="text-sm text-text-secondary mb-4">
            <span className="font-medium text-text-primary">{originDisplay}</span> wants you to sign:
          </p>

          {decoded ? (
            <>
              {decoded.risk && (
                <div className="w-full bg-red-500/10 border border-red-500/30 rounded-xl p-3 mb-4">
                  <p className="text-sm font-semibold text-red-400 mb-1">⚠️ Moves funds</p>
                  <p className="text-xs text-red-300/80">
                    This authorizes a transfer of funds from your wallet.
                  </p>
                </div>
              )}
              <div className="w-full bg-surface border border-border rounded-xl p-4 mb-3">
                <p className="text-lg font-semibold text-text-primary mb-1">{decoded.summary}</p>
                <p className="text-xs text-text-secondary">{decoded.detail}</p>
              </div>
              <details className="w-full mb-6">
                <summary className="text-xs text-text-secondary cursor-pointer hover:text-text-primary">
                  Show raw data
                </summary>
                <div className="w-full bg-surface border border-border rounded-xl p-3 mt-2 max-h-32 overflow-y-auto">
                  <p className="text-xs font-mono text-text-primary break-all whitespace-pre-wrap">
                    {JSON.stringify(msg, null, 2).slice(0, 800)}
                  </p>
                </div>
              </details>
            </>
          ) : (
            <div className="w-full bg-surface border border-border rounded-xl p-4 mb-6 max-h-48 overflow-y-auto">
              <p className="text-xs font-mono text-text-primary break-all whitespace-pre-wrap">
                {JSON.stringify(msg, null, 2).slice(0, 800)}
              </p>
            </div>
          )}
        </div>
        <div className="px-8 pb-8 space-y-3">
          <button
            onClick={handleApprove}
            className={`w-full py-3.5 rounded-xl font-medium text-base transition-opacity active:scale-[0.98] ${
              decoded?.risk
                ? "bg-red-500 text-white hover:bg-red-600"
                : "bg-[rgb(var(--color-text))] text-white hover:opacity-90"
            }`}
          >
            {decoded?.risk ? "Approve transfer" : "Sign"}
          </button>
          <button
            onClick={handleReject}
            className="w-full py-3.5 border border-border rounded-xl font-medium text-base text-text-secondary hover:bg-surface transition-colors active:scale-[0.98]"
          >
            Cancel
          </button>
        </div>
      </div>
    );
  }

  // ── Send transaction request ──
  if (approval.method === "eth_sendTransaction") {
    const tx = (approval.params.tx ?? {}) as { to?: string; data?: string; value?: string };
    const summary = (approval.params.summary ?? null) as {
      kind?: string; to?: string; amountUsd?: string; spender?: string;
    } | null;
    const data = tx.data && tx.data !== "0x" ? tx.data : "";
    const trunc = (a?: string) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "—");

    const headline = (() => {
      if (!summary?.kind) return "Approve transaction";
      if (summary.kind === "transfer") return "Send dollars";
      if (summary.kind === "approve") return "Approve spending";
      return `Approve ${summary.kind}`;
    })();

    const movesFunds = summary?.kind === "transfer" || summary?.kind === "transferFrom" || summary?.kind === "transferWithAuthorization";

    return (
      <div className="flex flex-col h-screen">
        <div className="flex-1 flex flex-col items-center px-8 pt-8">
          <div className="w-14 h-14 bg-accent/10 rounded-2xl flex items-center justify-center mb-5">
            <span className="text-2xl font-bold text-accent">$</span>
          </div>
          <h1 className="text-xl font-semibold mb-2">{headline}</h1>
          <p className="text-sm text-text-secondary mb-4">
            <span className="font-medium text-text-primary">{originDisplay}</span> wants to send a transaction:
          </p>

          {movesFunds && (
            <div className="w-full bg-red-500/10 border border-red-500/30 rounded-xl p-3 mb-4">
              <p className="text-sm font-semibold text-red-400 mb-1">⚠️ Moves funds</p>
              <p className="text-xs text-red-300/80">
                This sends dollars from your Simple account.
              </p>
            </div>
          )}

          <div className="w-full bg-surface border border-border rounded-xl p-4 mb-3 space-y-2">
            {summary?.kind === "transfer" && (
              <>
                <div className="flex justify-between gap-3">
                  <span className="text-xs text-text-secondary">Amount</span>
                  <span className="text-lg font-semibold text-text-primary text-right">
                    ${summary.amountUsd ?? "?"}
                  </span>
                </div>
                <div className="flex justify-between gap-3">
                  <span className="text-xs text-text-secondary">To</span>
                  <span className="text-sm font-mono text-text-primary text-right">{trunc(summary.to)}</span>
                </div>
              </>
            )}
            {summary?.kind === "approve" && (
              <>
                <div className="flex justify-between gap-3">
                  <span className="text-xs text-text-secondary">Spender</span>
                  <span className="text-sm font-mono text-text-primary text-right">{trunc(summary.spender)}</span>
                </div>
                <div className="flex justify-between gap-3">
                  <span className="text-xs text-text-secondary">Allowance</span>
                  <span className="text-sm font-medium text-text-primary text-right">
                    ${summary.amountUsd ?? "?"}
                  </span>
                </div>
              </>
            )}
            {summary && summary.kind !== "transfer" && summary.kind !== "approve" && (
              <div className="flex justify-between gap-3">
                <span className="text-xs text-text-secondary">Action</span>
                <span className="text-sm text-text-primary text-right">{summary.kind}</span>
              </div>
            )}
            {!summary && (
              <div className="flex justify-between gap-3">
                <span className="text-xs text-text-secondary">To</span>
                <span className="text-sm font-mono text-text-primary text-right">{trunc(tx.to)}</span>
              </div>
            )}
          </div>

          {data && (
            <details className="w-full mb-3">
              <summary className="text-xs text-text-secondary cursor-pointer hover:text-text-primary">
                Show calldata
              </summary>
              <div className="w-full bg-surface border border-border rounded-xl p-3 mt-2 max-h-32 overflow-y-auto">
                <p className="text-xs font-mono text-text-primary break-all">
                  {data.slice(0, 800)}{data.length > 800 && "…"}
                </p>
              </div>
            </details>
          )}

          <p className="text-xs text-text-secondary leading-relaxed mb-2">
            Executes from your Simple account. Gas is sponsored — no fees.
          </p>
        </div>
        <div className="px-8 pb-8 space-y-3">
          <button
            onClick={handleApprove}
            className={`w-full py-3.5 rounded-xl font-medium text-base transition-opacity active:scale-[0.98] ${
              movesFunds
                ? "bg-red-500 text-white hover:bg-red-600"
                : "bg-[rgb(var(--color-text))] text-white hover:opacity-90"
            }`}
          >
            Approve &amp; send
          </button>
          <button
            onClick={handleReject}
            className="w-full py-3.5 border border-border rounded-xl font-medium text-base text-text-secondary hover:bg-surface transition-colors active:scale-[0.98]"
          >
            Cancel
          </button>
        </div>
      </div>
    );
  }

  // ── Fallback for unknown methods ──
  return (
    <div className="flex flex-col h-screen">
      <div className="flex-1 flex flex-col items-center justify-center px-8 text-center">
        <h1 className="text-xl font-semibold mb-2">Unknown request</h1>
        <p className="text-sm text-text-secondary mb-4">{approval.method}</p>
        <p className="text-sm text-text-secondary mb-8">from {originDisplay}</p>
        <button
          onClick={handleReject}
          className="w-full py-3.5 border border-border rounded-xl font-medium text-base text-text-secondary"
        >
          Dismiss
        </button>
      </div>
    </div>
  );
}
