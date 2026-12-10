import { useState, useEffect } from "react";
import { ArrowLeft, Copy, Check } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";

export function Receive({
  addresses,
  onBack,
}: {
  addresses: { radius: string; base: string; eoa: string; accountModel?: string } | null;
  onBack: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [network, setNetwork] = useState<"mainnet" | "testnet">("mainnet");
  useEffect(() => {
    chrome.storage.local.get("network", ({ network }) => {
      setNetwork(network === "testnet" ? "testnet" : "mainnet");
    });
  }, []);

  // Account of record = Radius SA (the ML-DSA SA on a post-quantum wallet, the
  // ECDSA SA otherwise). Never show a signer key. On mainnet the post-quantum
  // model is invisible — the receive UX is identical to an ECDSA wallet (Dollars
  // + USDC on Base), only the shown SA address differs. The testnet-specific
  // copy below is gated on the network, not the account model.
  const address = addresses?.radius ?? "";
  const isPq = network === "testnet";

  const handleCopy = () => {
    if (!address) return;
    navigator.clipboard.writeText(address);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="flex flex-col h-screen">
      {/* Header */}
      <div className="flex items-center gap-3 px-4 pt-4 pb-2">
        <button
          onClick={onBack}
          className="p-2 -ml-2 hover:bg-surface rounded-lg transition-colors"
        >
          <ArrowLeft size={20} />
        </button>
        <h1 className="text-lg font-semibold">Receive</h1>
      </div>

      {/* QR and address */}
      <div className="flex-1 flex flex-col items-center justify-center px-6 gap-5">
        <div className="p-4 bg-white border border-border rounded-2xl">
          <QRCodeSVG
            value={address || "0x0"}
            size={180}
            level="M"
            bgColor="#ffffff"
            fgColor="#171717"
          />
        </div>

        <button
          onClick={handleCopy}
          className="flex items-center gap-2 px-4 py-2.5 bg-surface border border-border rounded-xl text-sm font-mono hover:bg-gray-100 transition-colors active:scale-[0.98] max-w-full"
        >
          <span className="truncate">
            {address
              ? `${address.slice(0, 8)}…${address.slice(-6)}`
              : "Loading…"}
          </span>
          {copied ? (
            <Check size={14} className="text-accent shrink-0" />
          ) : (
            <Copy size={14} className="text-text-secondary shrink-0" />
          )}
        </button>
      </div>

      {/* Accepted assets + instructions */}
      <div className="px-6 pb-8">
        <div className="bg-surface border border-border rounded-xl p-4 space-y-3">
          <p className="text-xs font-medium text-text-secondary uppercase tracking-wide">
            Accepts
          </p>
          <div className="flex flex-wrap gap-2">
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-green-50 border border-green-200 rounded-full text-xs font-medium text-green-800">
              <span className="w-1.5 h-1.5 bg-green-500 rounded-full" />
              {isPq ? "SBC on Radius testnet" : "Dollars"}
              <span className="text-green-600 font-normal">· primary</span>
            </span>
            {!isPq && (
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-blue-50 border border-blue-200 rounded-full text-xs font-medium text-blue-700">
                USDC on Base
              </span>
            )}
          </div>
          <p className="text-sm text-text-secondary leading-relaxed">
            {isPq
              ? "This is your post-quantum smart account. Only the SA address is shown — send SBC on Radius testnet here."
              : "Send dollars to this address. They'll appear in your balance automatically."}
          </p>
        </div>
      </div>
    </div>
  );
}
