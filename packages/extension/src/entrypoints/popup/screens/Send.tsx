import { useState, useEffect, useCallback, useRef } from "react";
import { ArrowLeft, Check, Loader2 } from "lucide-react";
import { getAddress, parseUnits } from "viem";
import { resolveDirectoryAddress, isDirectoryAddress, DirectoryError, type DirectoryResult } from "@simple/core";

type SendStep = "form" | "review" | "sending" | "sent";
type ResolveState = "idle" | "resolving" | "resolved" | "error";

/** EIP-55 checksum validation for mixed-case addresses */
function validateAddress(raw: string): { valid: boolean; checksummed: string; warning?: string } {
  if (!/^0x[0-9a-fA-F]{40}$/.test(raw)) {
    return { valid: false, checksummed: raw };
  }
  try {
    const checksummed = getAddress(raw);
    // If input was all-lowercase, accept with a warning
    if (raw === raw.toLowerCase() && raw !== checksummed) {
      return { valid: true, checksummed, warning: "Address not checksummed" };
    }
    // If input was mixed-case but doesn't match checksum, reject
    if (raw !== raw.toLowerCase() && raw !== checksummed) {
      return { valid: false, checksummed: raw, warning: "Invalid checksum — verify the address" };
    }
    return { valid: true, checksummed };
  } catch {
    return { valid: false, checksummed: raw, warning: "Invalid address" };
  }
}

/** Compare amounts as BigInt to avoid floating-point rounding errors (M2 fix) */
function isAmountWithinBalance(amount: string, balance: string): boolean {
  try {
    const amountBig = parseUnits(amount, 6);
    const balanceBig = parseUnits(balance, 6);
    return amountBig > 0n && amountBig <= balanceBig;
  } catch {
    return false;
  }
}

export function Send({
  balance,
  onBack,
  onSent,
  onLocked,
}: {
  balance: string;
  onBack: () => void;
  onSent: () => void;
  onLocked?: () => void;
}) {
  const [step, setStep] = useState<SendStep>("form");
  const [amount, setAmount] = useState("");
  const [recipient, setRecipient] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [addressWarning, setAddressWarning] = useState("");
  const [checksummedAddress, setChecksummedAddress] = useState("");

  // Directory resolution state
  const [resolveState, setResolveState] = useState<ResolveState>("idle");
  const [resolvedResult, setResolvedResult] = useState<DirectoryResult | null>(null);
  const [resolveError, setResolveError] = useState("");
  const resolveTimerRef = useRef<ReturnType<typeof setTimeout>>();

  // $100+ delay state
  const [confirmCountdown, setConfirmCountdown] = useState(0);

  const isDirectory = isDirectoryAddress(recipient);
  const addressCheck = isDirectory ? { valid: false, checksummed: recipient } : validateAddress(recipient);

  // Directory resolution — use resolved destination for review
  const effectiveAddress = resolvedResult?.destination ?? "";
  const canProceedToReview =
    amount &&
    isAmountWithinBalance(amount, balance) &&
    (isDirectory
      ? resolveState === "resolved" && !!effectiveAddress
      : addressCheck.valid);

  // Debounced Directory resolution
  useEffect(() => {
    if (!isDirectory || recipient.length < 2) {
      setResolveState("idle");
      setResolvedResult(null);
      setResolveError("");
      return;
    }

    clearTimeout(resolveTimerRef.current);
    setResolveState("idle");

    resolveTimerRef.current = setTimeout(async () => {
      setResolveState("resolving");
      setResolveError("");
      setResolvedResult(null);

      try {
        const result = await resolveDirectoryAddress(recipient);
        setResolvedResult(result);
        setResolveState("resolved");
      } catch (e) {
        setResolveState("error");
        if (e instanceof DirectoryError) {
          switch (e.code) {
            case "NOT_FOUND": setResolveError("Username not found"); break;
            case "DISCOVERY_ERROR": setResolveError("No Directory service found for this domain"); break;
            case "NO_ROUTES": setResolveError("Recipient can't receive dollars here"); break;
            case "NETWORK_ERROR": setResolveError("Could not reach directory — check connection"); break;
            default: setResolveError(e.message);
          }
        } else {
          setResolveError("Could not verify routing — try again");
        }
      }
    }, 500);

    return () => clearTimeout(resolveTimerRef.current);
  }, [recipient, isDirectory]);

  const handleReview = useCallback(() => {
    if (!canProceedToReview) return;
    // Use resolved destination for Directory addresses, checksummed for raw 0x
    setChecksummedAddress(isDirectory ? effectiveAddress : addressCheck.checksummed);
    setAddressWarning(isDirectory ? "" : (addressCheck.warning ?? ""));
    setError("");

    // Start 3-second countdown for amounts > $100
    const amountNum = parseFloat(amount);
    if (amountNum > 100) {
      setConfirmCountdown(3);
    } else {
      setConfirmCountdown(0);
    }

    setStep("review");
  }, [canProceedToReview, addressCheck, amount, isDirectory, effectiveAddress]);

  // Countdown timer for $100+ sends
  useEffect(() => {
    if (step !== "review" || confirmCountdown <= 0) return;
    const timer = setTimeout(() => setConfirmCountdown((c) => c - 1), 1000);
    return () => clearTimeout(timer);
  }, [step, confirmCountdown]);

  const handleSend = useCallback(async () => {
    setStep("sending");
    setSending(true);
    setError("");
    chrome.runtime.sendMessage(
      { type: "SEND", to: checksummedAddress, amount },
      (res: { ok: boolean; txHash?: string; error?: string }) => {
        setSending(false);
        if (res.ok) {
          setStep("sent");
          setTimeout(onSent, 2500);
        } else if (res.error === "Wallet is locked" && onLocked) {
          onLocked();
        } else {
          setError(res.error ?? "Send failed");
          setStep("review");
        }
      },
    );
  }, [checksummedAddress, amount, onSent, onLocked]);

  // ── Sent ──
  if (step === "sent") {
    return (
      <div className="flex flex-col items-center justify-center h-screen gap-4">
        <div className="w-14 h-14 bg-accent/10 rounded-full flex items-center justify-center">
          <Check size={28} className="text-accent" strokeWidth={2.5} />
        </div>
        <p className="text-lg font-medium">Sent ${amount}</p>
      </div>
    );
  }

  // ── Review / Sending ──
  if (step === "review" || step === "sending") {
    return (
      <div className="flex flex-col h-screen">
        <div className="flex items-center gap-3 px-4 pt-4 pb-2">
          <button
            onClick={() => setStep("form")}
            disabled={sending}
            className="p-2 -ml-2 hover:bg-surface rounded-lg transition-colors"
          >
            <ArrowLeft size={20} />
          </button>
          <h1 className="text-lg font-semibold">Confirm Send</h1>
        </div>

        <div className="flex-1 px-6 pt-6 space-y-6">
          <div className="bg-surface border border-border rounded-xl p-5 space-y-4">
            <div>
              <p className="text-xs text-text-secondary mb-1">Amount</p>
              <p className="text-2xl font-semibold">${amount}</p>
            </div>
            <div>
              <p className="text-xs text-text-secondary mb-1">To</p>
              {resolvedResult ? (
                <>
                  <p className="text-sm font-medium">{resolvedResult.directoryAddress}</p>
                  <p className="text-xs text-text-secondary font-mono mt-0.5">{checksummedAddress}</p>
                </>
              ) : (
                <p className="text-sm font-mono break-all">{checksummedAddress}</p>
              )}
              {addressWarning && (
                <p className="text-xs text-warning mt-1">{addressWarning}</p>
              )}
            </div>
          </div>

          {error && <p className="text-sm text-danger px-1">{error}</p>}
        </div>

        <div className="px-6 pb-8">
          <button
            onClick={handleSend}
            disabled={sending || confirmCountdown > 0}
            className="w-full py-3.5 bg-[rgb(var(--color-text))] text-white rounded-xl font-medium text-base disabled:opacity-40 hover:opacity-90 transition-opacity active:scale-[0.98]"
          >
            {sending ? (
              <span className="flex items-center justify-center gap-2">
                <span className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                Sending…
              </span>
            ) : confirmCountdown > 0 ? (
              `Confirm in ${confirmCountdown}s`
            ) : (
              "Confirm Send"
            )}
          </button>
        </div>
      </div>
    );
  }

  // ── Form ──
  return (
    <div className="flex flex-col h-screen">
      <div className="flex items-center gap-3 px-4 pt-4 pb-2">
        <button
          onClick={onBack}
          className="p-2 -ml-2 hover:bg-surface rounded-lg transition-colors"
        >
          <ArrowLeft size={20} />
        </button>
        <h1 className="text-lg font-semibold">Send</h1>
      </div>

      <div className="flex-1 px-6 pt-6 space-y-6">
        <div>
          <label className="block text-sm font-medium text-text-secondary mb-2">
            Amount
          </label>
          <div className="relative">
            <span className="absolute left-4 top-1/2 -translate-y-1/2 text-2xl font-medium text-text-secondary">
              $
            </span>
            <input
              type="number"
              inputMode="decimal"
              placeholder="0.00"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              className="w-full pl-10 pr-4 py-4 text-2xl font-medium bg-surface border border-border rounded-xl focus:outline-none focus:ring-2 focus:ring-accent/30 focus:border-accent transition-all balance-amount"
              autoFocus
            />
          </div>
          <p className={`text-xs mt-1.5 px-1 ${
            amount && !isAmountWithinBalance(amount, balance) && parseFloat(amount) > 0
              ? "text-danger"
              : "text-text-secondary"
          }`}>
            {amount && !isAmountWithinBalance(amount, balance) && parseFloat(amount) > 0
              ? `Exceeds balance ($${balance})`
              : `Balance: $${balance}`}
          </p>
        </div>

        <div>
          <label className="block text-sm font-medium text-text-secondary mb-2">
            To
          </label>
          <input
            type="text"
            placeholder="Address, @username, or user@domain"
            value={recipient}
            onChange={(e) => setRecipient(e.target.value)}
            className={`w-full px-4 py-3.5 bg-surface border rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-accent/30 focus:border-accent transition-all ${
              isDirectory ? "" : "font-mono"
            } ${
              resolveState === "resolved" ? "border-green-300" :
              resolveState === "error" ? "border-danger" : "border-border"
            }`}
          />
          {/* Directory resolution feedback */}
          {isDirectory && resolveState === "resolving" && (
            <p className="text-xs text-text-secondary mt-1.5 px-1 flex items-center gap-1">
              <Loader2 size={12} className="animate-spin" /> Resolving…
            </p>
          )}
          {isDirectory && resolveState === "resolved" && resolvedResult && (
            <p className="text-xs text-green-600 mt-1.5 px-1 flex items-center gap-1">
              <Check size={12} /> {resolvedResult.directoryAddress} → {resolvedResult.destination.slice(0, 6)}…{resolvedResult.destination.slice(-4)}
            </p>
          )}
          {isDirectory && resolveState === "error" && (
            <p className="text-xs text-danger mt-1.5 px-1">{resolveError}</p>
          )}
          {/* Raw address validation */}
          {!isDirectory && recipient && !addressCheck.valid && addressCheck.warning && (
            <p className="text-xs text-danger mt-1 px-1">{addressCheck.warning}</p>
          )}
        </div>

        {error && <p className="text-sm text-danger px-1">{error}</p>}
      </div>

      <div className="px-6 pb-8">
        <button
          onClick={handleReview}
          disabled={!canProceedToReview}
          className="w-full py-3.5 bg-[rgb(var(--color-text))] text-white rounded-xl font-medium text-base disabled:opacity-40 hover:opacity-90 transition-opacity active:scale-[0.98]"
        >
          Review
        </button>
      </div>
    </div>
  );
}
