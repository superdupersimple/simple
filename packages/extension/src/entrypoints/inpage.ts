/**
 * Injected provider script (runs in the PAGE context, not extension context).
 *
 * Announces Simple as a wallet via EIP-6963 and implements the EIP-1193
 * JSON-RPC provider interface. Communication with the extension happens
 * through window.postMessage ↔ content script ↔ chrome.runtime.
 */
import { defineUnlistedScript } from "wxt/sandbox";

export default defineUnlistedScript(() => {
  // ── Types ──
  interface RequestArguments {
    method: string;
    params?: unknown[] | Record<string, unknown>;
  }

  type EventCallback = (...args: unknown[]) => void;

  // ── Provider state ──
  // Default mainnet; background eth_chainId / chainChanged updates for testnet.
  let _chainId = "0x2105"; // Base mainnet 8453; testnet is 0x14a34 (Base Sepolia 84532)
  let _accounts: string[] = [];
  const _listeners = new Map<string, Set<EventCallback>>();

  // ── Message bridge to content script ──
  let _requestId = 0;
  const _pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  function sendToContentScript(method: string, params?: unknown): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = ++_requestId;
      _pending.set(id, { resolve, reject });
      window.postMessage(
        { type: "SIMPLE_PROVIDER_REQUEST", id, method, params },
        window.location.origin,
      );
      setTimeout(() => {
        if (_pending.has(id)) {
          _pending.delete(id);
          reject(new Error("Request timed out"));
        }
      }, 300_000);
    });
  }

  // Listen for responses from content script
  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    if (event.data?.type === "SIMPLE_PROVIDER_RESPONSE") {
      const { id, result, error } = event.data;
      const pending = _pending.get(id);
      if (!pending) return;
      _pending.delete(id);
      if (error) {
        const err = new Error(error.message ?? "Unknown error");
        (err as unknown as Record<string, unknown>).code = error.code;
        pending.reject(err);
      } else {
        pending.resolve(result);
      }
    }

    if (event.data?.type === "SIMPLE_PROVIDER_EVENT") {
      const { eventName, data } = event.data;
      if (eventName === "accountsChanged") {
        _accounts = data as string[];
      } else if (eventName === "chainChanged") {
        _chainId = data as string;
      }
      emit(eventName, data);
    }
  });

  function emit(eventName: string, ...args: unknown[]) {
    const callbacks = _listeners.get(eventName);
    if (callbacks) {
      for (const cb of callbacks) {
        try { cb(...args); } catch {}
      }
    }
  }

  // ── EIP-1193 Provider ──
  const provider = {
    isSimple: true as const,

    async request({ method, params }: RequestArguments): Promise<unknown> {
      switch (method) {
        case "eth_chainId":
          return _chainId;

        case "eth_accounts": {
          const accts = await sendToContentScript("eth_accounts") as string[];
          _accounts = accts;
          return accts;
        }

        case "net_version":
          return String(parseInt(_chainId, 16));

        case "eth_requestAccounts": {
          const accounts = await sendToContentScript("eth_requestAccounts");
          _accounts = accounts as string[];
          return _accounts;
        }

        case "wallet_switchEthereumChain":
        case "wallet_addEthereumChain":
        case "personal_sign":
        case "eth_signTypedData_v4":
        case "eth_sendTransaction":
          return sendToContentScript(method, params);

        default:
          return sendToContentScript(method, params);
      }
    },

    on(event: string, callback: EventCallback) {
      if (!_listeners.has(event)) _listeners.set(event, new Set());
      _listeners.get(event)!.add(callback);
      return provider;
    },

    removeListener(event: string, callback: EventCallback) {
      _listeners.get(event)?.delete(callback);
      return provider;
    },

    get chainId() { return _chainId; },
    get selectedAddress() { return _accounts[0] ?? null; },
    get isMetaMask() { return false; },
    get isConnected() { return true; },
  };

  // ── EIP-6963: Announce provider ──
  const ICON_SVG = `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128"><rect width="128" height="128" rx="28" fill="#22c55e"/><text x="64" y="92" text-anchor="middle" fill="white" font-family="-apple-system,BlinkMacSystemFont,sans-serif" font-size="80" font-weight="500">$</text></svg>`)}`;

  const providerInfo = {
    uuid: "d4f3c1a0-simple-wallet-eip6963",
    name: "Simple",
    icon: ICON_SVG,
    rdns: "com.superdupersimple.wallet",
  };

  function announceProvider() {
    window.dispatchEvent(
      new CustomEvent("eip6963:announceProvider", {
        detail: Object.freeze({ info: providerInfo, provider }),
      }),
    );
  }

  window.addEventListener("eip6963:requestProvider", announceProvider);
  announceProvider();

  // ── Sync chain + auto-reconnect from background ──
  sendToContentScript("eth_chainId").then((id) => {
    if (typeof id === "string" && id !== _chainId) {
      _chainId = id;
      emit("chainChanged", id);
    }
  }).catch(() => {});

  sendToContentScript("eth_accounts").then((accts) => {
    const accounts = accts as string[];
    if (accounts.length > 0) {
      _accounts = accounts;
      emit("accountsChanged", accounts);
    }
  }).catch(() => {});

  // ── Legacy detection: window.ethereum + window.simpleWallet ──
  // Analytics and older dApps check window.ethereum for wallet presence.
  // Only claim window.ethereum if no other wallet (MetaMask, etc.) has set it.
  // Always expose window.simpleWallet for direct detection.
  (window as Record<string, unknown>).simpleWallet = provider;

  if (typeof (window as Record<string, unknown>).ethereum === "undefined") {
    (window as Record<string, unknown>).ethereum = provider;
  } else {
    // Another wallet claimed window.ethereum — register in its providers array
    // (EIP-5749 / MetaMask multi-provider pattern)
    const existing = (window as Record<string, unknown>).ethereum as Record<string, unknown>;
    if (Array.isArray(existing.providers)) {
      (existing.providers as unknown[]).push(provider);
    }
  }
});
