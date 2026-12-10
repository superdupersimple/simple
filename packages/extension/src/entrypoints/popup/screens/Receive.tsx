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
  // Which chain the user wants to receive on. Radius (Dollars) is the account of
  // record; Base (USDC) deposits land on the ECDSA signing address and
  // auto-convert to the Radius balance via the settle flow.
  const [tab, setTab] = useState<"radius" | "base">("radius");
  useEffect(() => {
    chrome.storage.local.get("network", ({ network }) => {
      setNetwork(network === "testnet" ? "testnet" : "mainnet");
    });
  }, []);

  // Account of record = Radius SA (the ML-DSA SA on a post-quantum wallet, the
  // ECDSA SA otherwise). Never show a signer key as the Radius address.
  const radiusAddr = addresses?.radius ?? "";
  // Base deposits can't go to the Radius SA — on a PQ wallet that SA is an
  // ML-DSA contract that only exists on Radius (no key on Base, funds strand).
  // The Base receiving address is the ECDSA EOA, which the settle flow permits
  // from and converts to SBC on Radius. See #203.
  const baseAddr = addresses?.eoa ?? "";
  const isTestnet = network === "testnet";
  // Base settle is a mainnet feature and needs the ECDSA EOA to be known.
  const canReceiveBase = !isTestnet && !!baseAddr;
  const onBase = tab === "base" && canReceiveBase;
  const address = onBase ? baseAddr : radiusAddr;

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

      {/* Chain selector — only when Base receiving is available (mainnet) */}
      {canReceiveBase && (
        <div className="px-6 pt-1">
          <div className="flex p-1 bg-surface border border-border rounded-xl text-sm font-medium">
            <button
              onClick={() => setTab("radius")}
              className={`flex-1 py-2 rounded-lg transition-colors ${
                !onBase ? "bg-white shadow-sm text-text" : "text-text-secondary"
              }`}
            >
              Dollars · Radius
            </button>
            <button
              onClick={() => setTab("base")}
              className={`flex-1 py-2 rounded-lg transition-colors ${
                onBase ? "bg-white shadow-sm text-text" : "text-text-secondary"
              }`}
            >
              USDC · Base
            </button>
          </div>
        </div>
      )}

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
          {onBase ? (
            <>
              <div className="flex flex-wrap gap-2">
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-blue-50 border border-blue-200 rounded-full text-xs font-medium text-blue-700">
                  <span className="w-1.5 h-1.5 bg-blue-500 rounded-full" />
                  USDC on Base
                </span>
              </div>
              <p className="text-sm text-text-secondary leading-relaxed">
                Send USDC on Base to this address. It auto-converts to your
                balance on Radius within seconds. This is your Base address — it
                is different from your Radius address, so only send on Base here.
              </p>
            </>
          ) : isTestnet ? (
            <>
              <div className="flex flex-wrap gap-2">
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-green-50 border border-green-200 rounded-full text-xs font-medium text-green-800">
                  <span className="w-1.5 h-1.5 bg-green-500 rounded-full" />
                  SBC on Radius testnet
                  <span className="text-green-600 font-normal">· primary</span>
                </span>
              </div>
              <p className="text-sm text-text-secondary leading-relaxed">
                This is your post-quantum smart account. Only the SA address is
                shown — send SBC on Radius testnet here.
              </p>
            </>
          ) : (
            <>
              <div className="flex flex-wrap gap-2">
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-green-50 border border-green-200 rounded-full text-xs font-medium text-green-800">
                  <span className="w-1.5 h-1.5 bg-green-500 rounded-full" />
                  Dollars
                  <span className="text-green-600 font-normal">· primary</span>
                </span>
              </div>
              <p className="text-sm text-text-secondary leading-relaxed">
                Send dollars on Radius to this address. They'll appear in your
                balance automatically. To add funds from Base, switch to{" "}
                <span className="font-medium text-text">USDC · Base</span> above.
              </p>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
