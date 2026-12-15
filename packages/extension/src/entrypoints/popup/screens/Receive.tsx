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
  // Which token the user wants to receive. SBC (Dollars) lands directly in the
  // Base SimpleAccount — the account of record. USDC lands on the owner EOA and
  // auto-converts to SBC on Base via the same-chain swap.
  const [tab, setTab] = useState<"sbc" | "usdc">("sbc");
  useEffect(() => {
    chrome.storage.local.get("network", ({ network }) => {
      setNetwork(network === "testnet" ? "testnet" : "mainnet");
    });
  }, []);

  // Account of record = Base SimpleAccount. Never show a signer key here.
  const saAddr = addresses?.base ?? addresses?.radius ?? "";
  // USDC deposits land on the owner EOA, which the swap flow converts to SBC.
  const eoaAddr = addresses?.eoa ?? "";
  const isTestnet = network === "testnet";
  // USDC → SBC swap is a mainnet feature and needs the EOA to be known.
  const canReceiveUsdc = !isTestnet && !!eoaAddr;
  const onUsdc = tab === "usdc" && canReceiveUsdc;
  const address = onUsdc ? eoaAddr : saAddr;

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

      {/* Token selector — only when USDC receiving is available (mainnet) */}
      {canReceiveUsdc && (
        <div className="px-6 pt-1">
          <div className="flex p-1 bg-surface border border-border rounded-xl text-sm font-medium">
            <button
              onClick={() => setTab("sbc")}
              className={`flex-1 py-2 rounded-lg transition-colors ${
                !onUsdc ? "bg-white shadow-sm text-text" : "text-text-secondary"
              }`}
            >
              Dollars · SBC
            </button>
            <button
              onClick={() => setTab("usdc")}
              className={`flex-1 py-2 rounded-lg transition-colors ${
                onUsdc ? "bg-white shadow-sm text-text" : "text-text-secondary"
              }`}
            >
              USDC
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
          {onUsdc ? (
            <>
              <div className="flex flex-wrap gap-2">
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-blue-50 border border-blue-200 rounded-full text-xs font-medium text-blue-700">
                  <span className="w-1.5 h-1.5 bg-blue-500 rounded-full" />
                  USDC on Base
                </span>
              </div>
              <p className="text-sm text-text-secondary leading-relaxed">
                Send USDC on Base to this address. It auto-converts to your SBC
                balance within seconds. This is your owner address — different
                from your Dollars address, so only send USDC here.
              </p>
            </>
          ) : isTestnet ? (
            <>
              <div className="flex flex-wrap gap-2">
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-green-50 border border-green-200 rounded-full text-xs font-medium text-green-800">
                  <span className="w-1.5 h-1.5 bg-green-500 rounded-full" />
                  SBC on Base Sepolia
                  <span className="text-green-600 font-normal">· primary</span>
                </span>
              </div>
              <p className="text-sm text-text-secondary leading-relaxed">
                This is your Base Sepolia smart account. Send testnet SBC on
                Base Sepolia here.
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
                Send dollars (SBC) on Base to this address. They'll appear in
                your balance automatically. To add funds as USDC, switch to{" "}
                <span className="font-medium text-text">USDC</span> above.
              </p>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
