/**
 * MV3 background service worker for Simple.
 *
 * Key architecture (from BRAIN.md research):
 * - Vault ciphertext in chrome.storage.local (persists)
 * - AES key in chrome.storage.session with TRUSTED_CONTEXTS (memory-only)
 * - Private keys exist only during signing, zeroed after
 * - Balance read from storage instantly on popup open (MetaMask pattern)
 * - Persist state before resolving any action (MetaMask PR #15978 lesson)
 */
import { defineBackground } from "wxt/sandbox";
import {
  createMnemonic,
  isValidMnemonic,
  deriveKeys,
  zeroKeys,
  encryptVault,
  decryptVault,
  decryptVaultWithKey,
  deriveAddresses,
  getDisplayBalance,
  getActivity,
  setActivityProxyUrl,
  sendSbc,
  sendUserOp,
  isLegacyPasswordLength,
  canAttempt,
  recordFailure,
  recordSuccess,
  EMPTY_LOCKOUT,
  setSignedFetchConfig,
  buildSignedFetchConfig,
  createSignedFetch,
  type VaultCiphertext,
  type DerivedKeys,
  type LockoutState,
} from "@simple/core";
import type { Hex } from "viem";
import {
  handleFundAgentBudget as _fundBudget,
  handleGetAgentBudget as _getBudget,
  handleCloseAgentBudget as _closeBudget,
  handleGetGrants as _getGrants,
  handleCreateGrant as _createGrant,
  handleRevokeGrant as _revokeGrant,
  handleCreatePaylink as _createPaylink,
  handleGetApprovals as _getApprovals,
  handleSignApproval as _signApproval,
  handleRejectApproval as _rejectApproval,
  type BudgetDeps,
} from "../lib/budget-handlers";
import {
  getStoredNetwork,
  setStoredNetwork,
  servicesForNetwork,
  networkProfile,
  type ExtNetworkName,
} from "../lib/network";

// Service URLs — mainnet by default; refreshed from chrome.storage `network`.
let ACTIVE_NETWORK: ExtNetworkName = "mainnet";
let RELAY_URL = "https://relay.superdupersimple.com";
let RELAY_URL_BASE = `${RELAY_URL}/rpc/base`;
let LIGHTHOUSE_URL = "https://api.superdupersimple.com";

const AUTO_LOCK_MS = 5 * 60 * 1000; // 5 minutes
const AUTO_LOCK_ALARM = "simple-auto-lock";

// Patch globalThis.fetch so viem's http() transports get auth headers on relay requests.
// Pass the original fetch to avoid infinite recursion.
const _originalFetch = globalThis.fetch.bind(globalThis);
let _signedFetch = createSignedFetch(RELAY_URL, _originalFetch);
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
  _signedFetch(input, init)) as typeof fetch;

async function refreshNetworkServices(): Promise<ExtNetworkName> {
  ACTIVE_NETWORK = await getStoredNetwork();
  const s = servicesForNetwork(ACTIVE_NETWORK);
  RELAY_URL = s.relay.replace(/\/rpc\/base$/, "");
  RELAY_URL_BASE = s.relay;
  LIGHTHOUSE_URL = s.lighthouse;
  _signedFetch = createSignedFetch(RELAY_URL, _originalFetch);
  return ACTIVE_NETWORK;
}

function isTestnet(): boolean {
  return ACTIVE_NETWORK === "testnet";
}

export default defineBackground(() => {
  console.log("[Simple] Background service worker started");

  // Load network preference (mainnet default) before handling messages.
  void refreshNetworkServices();

  // ── Side panel: open on toolbar click instead of popup (#54) ──
  // Read saved preference, default to side panel
  chrome.storage.local.get("displayMode", ({ displayMode }) => {
    applyDisplayMode(displayMode === "popup" ? "popup" : "panel");
  });

  /** Apply display mode: side panel or classic popup (#54) */
  function applyDisplayMode(mode: "panel" | "popup") {
    if (mode === "popup") {
      // Classic popup dropdown
      chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: false }).catch(() => {});
      chrome.action.setPopup({ popup: "popup.html" });
    } else {
      // Side panel (default)
      chrome.action.setPopup({ popup: "" }); // clear popup so clicks open side panel
      chrome.sidePanel?.setOptions?.({ enabled: true }).catch(() => {});
      chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});
    }
  }

  function setDisplayMode(mode: "panel" | "popup") {
    chrome.storage.local.set({ displayMode: mode });
    applyDisplayMode(mode);
  }

  // Activity fetches go directly to Brale (CORS: Access-Control-Allow-Origin: *)

  // Set session storage access level on install
  chrome.runtime.onInstalled.addListener(() => {
    chrome.storage.session.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
  });

  // ── Auto-lock via chrome.alarms ──
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === AUTO_LOCK_ALARM) {
      handleLock();
    }
  });

  // ── Message handler ──
  chrome.runtime.onMessage.addListener((msg: Record<string, unknown>, _sender: unknown, sendResponse: (r: unknown) => void) => {
    switch (msg.type) {
      case "CREATE_WALLET":
        handleCreateWallet(msg.password as string).then(sendResponse).catch((e: Error) =>
          sendResponse({ ok: false, error: e.message }),
        );
        return true;

      case "IMPORT_WALLET":
        handleImportWallet(msg.mnemonic as string, msg.password as string).then(sendResponse).catch((e: Error) =>
          sendResponse({ ok: false, error: e.message }),
        );
        return true;

      case "UNLOCK":
        handleUnlock(msg.password as string).then(sendResponse).catch((e: Error) =>
          sendResponse({ ok: false, error: e.message }),
        );
        return true;

      case "SEND":
        handleSend(msg.to as string, msg.amount as string).then(sendResponse).catch((e: Error) =>
          sendResponse({ ok: false, error: e.message }),
        );
        return true;

      case "GET_STATE":
        handleGetState().then(sendResponse);
        return true;

      case "SIGN_OUT":
        handleSignOut().then(sendResponse);
        return true;

      case "REFRESH_BALANCE":
        Promise.all([pollBalance(), pollActivity()])
          .then(() => sendResponse({ ok: true }))
          .catch((e: Error) => sendResponse({ ok: false, error: e.message }));
        return true;

      case "GET_ACTIVITY":
        handleGetActivity().then(sendResponse);
        return true;

      case "ACTIVITY":
        resetAutoLockTimer();
        return false;

      case "POPUP_OPENED":
        chrome.action.setBadgeText({ text: "" });
        // Side panel / popup open — refresh testnet activity immediately
        void refreshNetworkServices().then(() => {
          if (isTestnet()) void pollActivity();
        });
        return false;

      case "UPGRADE_PASSWORD":
        handleUpgradePassword(msg.oldPassword as string, msg.newPassword as string).then(sendResponse).catch((e: Error) =>
          sendResponse({ ok: false, error: e.message }),
        );
        return true;

      case "CLEAR_TEMP_MNEMONIC":
        chrome.storage.session.remove("tempMnemonic");
        return false;

      // ── dApp provider requests (EIP-1193 via content script) ──
      case "DAPP_REQUEST":
        handleDappRequest(
          msg.method as string,
          msg.params as unknown,
          msg.origin as string,
        ).then((result) => sendResponse({ result }))
          .catch((e: Error) => sendResponse({ error: { code: (e as unknown as Record<string, unknown>).code ?? 4001, message: e.message } }));
        return true;

      // Popup approves/rejects a pending dApp request
      case "DAPP_APPROVE":
        resolvePendingApproval(msg.approvalId as string, true, msg.data as unknown);
        return false;

      case "DAPP_REJECT":
        resolvePendingApproval(msg.approvalId as string, false);
        return false;

      case "GET_PENDING_APPROVAL":
        sendResponse(getPendingApproval());
        return false;

      case "REGISTER_USERNAME":
        handleRegisterUsername(msg.username as string).then(sendResponse).catch((e: Error) =>
          sendResponse({ ok: false, error: e.message }),
        );
        return true;

      case "FUND_AGENT_BUDGET":
        handleFundAgentBudget(msg.amount as string).then(sendResponse).catch((e: Error) =>
          sendResponse({ ok: false, error: e.message }),
        );
        return true;

      case "GET_AGENT_BUDGET":
        handleGetAgentBudget().then(sendResponse);
        return true;

      case "CLOSE_AGENT_BUDGET":
        handleCloseAgentBudget().then(sendResponse).catch((e: Error) =>
          sendResponse({ ok: false, error: e.message }),
        );
        return true;

      // ── Grant management ──
      case "GET_GRANTS":
        handleGetGrants().then(sendResponse);
        return true;

      case "CREATE_GRANT":
        handleCreateGrant(
          msg.agentEoa as string,
          msg.maxAmountUsd as string,
          (msg.durationHours as number) ?? 24,
        ).then(sendResponse).catch((e: Error) =>
          sendResponse({ ok: false, error: e.message }),
        );
        return true;

      case "REVOKE_GRANT":
        handleRevokeGrant(msg.agentEoa as string).then(sendResponse).catch((e: Error) =>
          sendResponse({ ok: false, error: e.message }),
        );
        return true;

      // ── Paylinks ──
      case "CREATE_PAYLINK":
        handleCreatePaylink(msg.amount as string, (msg.note as string) ?? "").then(sendResponse).catch((e: Error) =>
          sendResponse({ ok: false, error: e.message }),
        );
        return true;

      // ── Approvals ──
      case "GET_APPROVALS":
        handleGetApprovals().then(sendResponse);
        return true;

      case "SIGN_APPROVAL":
        handleSignApproval(msg.approvalId as string).then(sendResponse).catch((e: Error) =>
          sendResponse({ ok: false, error: e.message }),
        );
        return true;

      case "REJECT_APPROVAL":
        handleRejectApproval(msg.approvalId as string).then(sendResponse).catch((e: Error) =>
          sendResponse({ ok: false, error: e.message }),
        );
        return true;

      // ── Display mode toggle (#54) ──
      case "SET_DISPLAY_MODE":
        setDisplayMode(msg.mode as "panel" | "popup");
        return false;

      // ── Network: mainnet (Base) ↔ testnet (Base Sepolia) ──
      case "SET_NETWORK":
        handleSetNetwork(msg.network as string).then(sendResponse).catch((e: Error) =>
          sendResponse({ ok: false, error: e.message }),
        );
        return true;

      // ── Human feedback submission ──
      case "SUBMIT_FEEDBACK":
        handleSubmitFeedback(
          msg.message as string,
          msg.feedbackType as string | undefined,
          msg.screenshot as string | undefined,
        ).then(sendResponse).catch((e: Error) =>
          sendResponse({ ok: false, error: e.message }),
        );
        return true;
    }
  });

  // ── Balance + activity polling ──
  setInterval(pollBalance, 15_000);
  setInterval(pollActivity, 60_000);
  // On service worker startup, rebuild signedFetchConfig if the wallet is
  // already unlocked (aesKey in session storage). MV3 workers can be killed
  // and restarted at any time — in-memory state like signedFetchConfig is lost
  // but session storage persists. Without this, relay calls fail silently
  // after a worker restart because auth headers aren't attached.
  (async () => {
    try {
      const { aesKey } = await chrome.storage.session.get("aesKey");
      if (aesKey) {
        const { vault } = (await chrome.storage.local.get("vault")) as { vault?: VaultCiphertext };
        const { addresses } = await chrome.storage.local.get("addresses");
        if (vault && addresses?.eoa) {
          const mnemonic = await decryptVaultWithKey(vault, aesKey);
          const keys = deriveKeys(mnemonic);
          try {
            setSignedFetchConfig(buildSignedFetchConfig(keys.evmPrivateKeyHex, addresses.eoa));
            resetAutoLockTimer();
          } finally {
            zeroKeys(keys);
          }
        }
      }
    } catch (e) {
      console.warn("[Simple] Failed to rebuild signed fetch on startup:", e);
    }
  })();

  // Repair stale addresses first (needs aesKey in session, may be a no-op
  // if wallet is locked), then start polling
  repairAddresses().then(() => {
    pollBalance();
    pollActivity();
    verifyDirectoryRegistration();
  });
});

// ── Repair: fix stale or wrong addresses from older code versions ──
async function repairAddresses() {
  try {
    const { addresses } = await chrome.storage.local.get("addresses");
    if (!addresses) return;

    let changed = false;

    // Remove legacy solana field if present
    if ("solana" in addresses) {
      delete addresses.solana;
      changed = true;
      console.warn("[Simple] Repaired: removed legacy Solana address");
    }

    // Re-derive the Base SimpleAccount address. Wallets created with older code
    // may have stored a stale/legacy SA address; re-derive to verify. The
    // account of record is the Base SA (exposed as `addresses.radius` for
    // backwards-compat with the popup state contract) and `addresses.base`.
    if (addresses.eoa) {
      const { aesKey } = await chrome.storage.session.get("aesKey");
      if (aesKey) {
        try {
          const { vault } = (await chrome.storage.local.get("vault")) as { vault: VaultCiphertext };
          const mnemonic = await decryptVaultWithKey(vault, aesKey);
          const keys = deriveKeys(mnemonic);
          try {
            const correct = await deriveAddresses(keys.evmPrivateKeyHex);
            if (correct.base.toLowerCase() !== addresses.radius?.toLowerCase()) {
              console.warn(`[Simple] Repaired: Base SA ${addresses.radius} → ${correct.base}`);
              addresses.radius = correct.base;
              addresses.base = correct.base;
              changed = true;
            }
            if (correct.eoa.toLowerCase() !== addresses.eoa?.toLowerCase()) {
              addresses.eoa = correct.eoa;
              changed = true;
            }
          } finally {
            zeroKeys(keys);
          }
        } catch (e) {
          console.warn("[Simple] Base address repair skipped:", (e as Error).message?.slice(0, 100));
        }
      }
    }

    if (changed) {
      await chrome.storage.local.set({ addresses });
    }
  } catch (e) {
    console.warn("[Simple] Address repair failed:", e);
  }
}

// ── Auto-lock timer ──
function resetAutoLockTimer() {
  chrome.alarms.create(AUTO_LOCK_ALARM, { delayInMinutes: AUTO_LOCK_MS / 60_000 });
}

// ── Lockout helpers ──
async function getLockout(): Promise<LockoutState> {
  const { lockout } = await chrome.storage.local.get("lockout");
  return lockout ?? { ...EMPTY_LOCKOUT };
}
async function setLockout(state: LockoutState) {
  await chrome.storage.local.set({ lockout: state });
}

/** Derive the Base ECDSA SimpleAccount + owner EOA from one mnemonic. */
async function deriveWalletAddresses(mnemonic: string) {
  const keys = deriveKeys(mnemonic);
  try {
    const derived = await deriveAddresses(keys.evmPrivateKeyHex);
    // Account-of-record = Base SimpleAccount. `radius` is kept in the state
    // contract for popup backwards-compat, but points at the Base SA.
    const addresses = {
      radius: derived.base,
      base: derived.base,
      eoa: derived.eoa,
      accountModel: "ecdsa-simple" as const,
    };
    return { addresses, keys };
  } catch (e) {
    zeroKeys(keys);
    throw e;
  }
}

/** Persist the Base wallet; caller owns key zeroing. */
async function persistWallet(opts: {
  mnemonic: string;
  password: string;
  storeTempMnemonic?: boolean;
}) {
  const { addresses, keys } = await deriveWalletAddresses(opts.mnemonic);
  try {
    const { vault, aesKeyExported } = await encryptVault(opts.mnemonic, opts.password);
    await chrome.storage.local.set({
      vault,
      addresses,
      balance: "0.00",
    });
    // Drop legacy PQ/settle storage from older builds.
    await chrome.storage.local.remove([
      "pqVault", "pqUsername", "pqAddresses", "pqBalance", "pqActivity", "radiusModel",
    ]);
    const session: Record<string, unknown> = { aesKey: aesKeyExported };
    if (opts.storeTempMnemonic) session.tempMnemonic = opts.mnemonic;
    await chrome.storage.session.set(session);
    setSignedFetchConfig(buildSignedFetchConfig(keys.evmPrivateKeyHex, addresses.eoa));
    resetAutoLockTimer();
    // Faucet drip lands in the Base SimpleAccount (eoa is the faucet identity).
    requestLighthouseFunding(addresses.eoa);
    pollBalance();
    void pollActivity();
    return { addresses };
  } finally {
    zeroKeys(keys);
  }
}

// ── CREATE_WALLET ──
async function handleCreateWallet(password: string) {
  if (!password || password.length < 12) {
    return { ok: false, error: "Password must be at least 12 characters" };
  }

  await refreshNetworkServices();

  const { vault: existing } = await chrome.storage.local.get("vault");
  if (existing && typeof existing.ct === "string") {
    return { ok: false, error: "Wallet already exists" };
  }

  const mnemonic = createMnemonic();
  const { addresses } = await persistWallet({
    mnemonic,
    password,
    storeTempMnemonic: true,
  });

  return { ok: true, addresses };
}

type ActivityItem = {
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
};

/** Request faucet drip from the lighthouse. Seeds Activity so the feed isn't
 *  empty while the on-chain scan catches up. The drip lands in the Base SA. */
function requestLighthouseFunding(eoaAddress: string) {
  _originalFetch(`${LIGHTHOUSE_URL}/fund`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ address: eoaAddress }),
  })
    .then((r) => r.json())
    .then(async (res: unknown) => {
      const result = res as { ok?: boolean; reason?: string; txHash?: string; funded?: string };
      if (result.ok) {
        console.warn("[Simple] Lighthouse funded new wallet");
        const txHash = result.txHash || `fund:${eoaAddress}:${Date.now()}`;
        const { activity } = await chrome.storage.local.get("activity");
        const prev = (activity ?? []) as ActivityItem[];
        if (!prev.some((x) => x.label === "Funded" || x.txHash === txHash)) {
          const item: ActivityItem = {
            id: `fund:${txHash}`,
            type: "receive",
            amount: (result.funded ?? "0.01").replace(/^\$/, "") || "0.01",
            chain: "base",
            counterparty: "Faucet",
            txHash,
            timestamp: new Date().toISOString(),
            detailUrl: txHash.startsWith("0x")
              ? `${networkProfile(ACTIVE_NETWORK).explorer}/tx/${txHash}`
              : "",
            asset: "SBC",
            label: "Funded",
          };
          await chrome.storage.local.set({ activity: [item, ...prev].slice(0, 50) });
        }
        pollBalance();
        void pollActivity();
      } else {
        console.warn("[Simple] Lighthouse declined:", result.reason);
      }
    })
    .catch((e) => {
      console.warn("[Simple] Lighthouse unavailable:", (e as Error).message?.slice(0, 80));
    });
}

// ── IMPORT_WALLET ──
async function handleImportWallet(mnemonic: string, password: string) {
  if (!password || password.length < 12) {
    return { ok: false, error: "Password must be at least 12 characters" };
  }
  if (!mnemonic || !isValidMnemonic(mnemonic.trim())) {
    return { ok: false, error: "Invalid recovery phrase" };
  }

  await refreshNetworkServices();
  const trimmed = mnemonic.trim();

  const { vault: existing } = await chrome.storage.local.get("vault");
  if (existing && typeof existing.ct === "string") {
    return { ok: false, error: "Wallet already exists" };
  }

  const { addresses } = await persistWallet({
    mnemonic: trimmed,
    password,
  });

  return { ok: true, addresses };
}

// ── UNLOCK (with brute-force protection) ──
async function handleUnlock(password: string) {
  await refreshNetworkServices();

  // Check lockout state
  const lockout = await getLockout();
  const decision = canAttempt(lockout, Date.now());

  if (decision.wipe) {
    await chrome.storage.local.remove([
      "vault", "balance", "addresses", "activity", "pendingSend", "lockout",
      "pqVault", "pqAddresses", "pqBalance", "pqActivity", "radiusModel", "settling", "pendingSettle",
    ]);
    await chrome.storage.session.remove("aesKey");
    setSignedFetchConfig(null);
    return { ok: false, error: "Too many failed attempts. Wallet wiped for security." };
  }

  if (!decision.allowed) {
    const secs = Math.ceil((decision.retryAfterMs ?? 0) / 1000);
    return { ok: false, error: `Too many attempts. Try again in ${secs}s.` };
  }

  const { vault } = (await chrome.storage.local.get("vault")) as {
    vault?: VaultCiphertext;
  };
  if (!vault) return { ok: false, error: "No wallet found" };

  try {
    const { mnemonic, aesKeyExported } = await decryptVault(vault, password);
    const keys = deriveKeys(mnemonic);

    try {
      await chrome.storage.session.set({ aesKey: aesKeyExported });
      await setLockout(recordSuccess());
      resetAutoLockTimer();

      // Repair stale addresses (e.g. wrong SA from older code), then poll
      await repairAddresses();

      // Set signed fetch config with the (now-repaired) address
      const { addresses } = await chrome.storage.local.get("addresses");
      if (addresses?.eoa) {
        setSignedFetchConfig(buildSignedFetchConfig(keys.evmPrivateKeyHex, addresses.eoa));
      }

      // Drop legacy PQ/settle storage from older builds.
      await chrome.storage.local.remove([
        "pqVault", "pqAddresses", "pqBalance", "pqActivity", "radiusModel", "settling", "pendingSettle",
      ]);

      // Drop stale Activity cache on unlock — corrupt amounts (e.g. $920 for a
      // $5 receive) used to stick in chrome.storage when Brale was rate-limited (#185)
      await chrome.storage.local.remove("activity");

      pollBalance();
      void pollActivity();
      verifyDirectoryRegistration();

      const needsUpgrade = isLegacyPasswordLength(password);
      return { ok: true, passwordUpgradeRequired: needsUpgrade };
    } finally {
      zeroKeys(keys);
    }
  } catch {
    const newLockout = recordFailure(lockout, Date.now());
    await setLockout(newLockout);

    if (newLockout.fails >= 10) {
      await chrome.storage.local.remove([
        "vault", "balance", "addresses", "activity", "pendingSend", "lockout",
        "pqVault", "pqAddresses", "pqBalance", "pqActivity", "radiusModel", "settling", "pendingSettle",
      ]);
      await chrome.storage.session.remove("aesKey");
      setSignedFetchConfig(null);
      return { ok: false, error: "Too many failed attempts. Wallet wiped for security." };
    }

    return { ok: false, error: "Wrong password" };
  }
}

// ── AUTO-LOCK — clears session key, requires password to re-enter ──
async function handleLock() {
  await chrome.storage.session.remove("aesKey");
  setSignedFetchConfig(null);
  chrome.alarms.clear(AUTO_LOCK_ALARM);
}

// ── SIGN OUT — wipe everything, user starts fresh ──
async function handleSignOut() {
  await chrome.storage.session.clear();
  await chrome.storage.local.clear();
  setSignedFetchConfig(null);
  chrome.alarms.clear(AUTO_LOCK_ALARM);
  return { ok: true };
}

// ── SUBMIT_FEEDBACK — human user feedback via POST /report ──
async function handleSubmitFeedback(message: string, type?: string, screenshot?: string) {
  if (!message || message.trim().length < 5) {
    return { ok: false, error: "Feedback must be at least 5 characters" };
  }
  const { addresses } = await chrome.storage.local.get("addresses");
  if (!addresses?.eoa) return { ok: false, error: "No wallet found" };

  const context: Record<string, unknown> = { source: "extension", platform: "chrome" };
  if (screenshot) context.screenshot = screenshot;

  // Sign a canonical message to prove wallet ownership and bypass x402.
  // Extension users are already authenticated (installed + unlocked) —
  // the signature proves identity without requiring a $0.001 payment.
  let reportSig = "";
  try {
    reportSig = await signMessageInternal("Simple: Submit feedback");
  } catch {
    return { ok: false, error: "Could not sign — is your wallet unlocked?" };
  }

  try {
    const res = await _originalFetch(`${LIGHTHOUSE_URL}/report`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Simple-Report-Sig": reportSig,
        "X-Simple-Address": addresses.eoa,
      },
      body: JSON.stringify({
        agent: addresses.eoa,
        type: type || "suggestion",
        message: message.trim(),
        context,
      }),
    });
    const body = await res.json() as { ok: boolean; id?: string; reason?: string };
    if (body.ok) {
      return { ok: true, reportId: body.id };
    }
    return { ok: false, error: body.reason ?? "Report failed" };
  } catch (e) {
    return { ok: false, error: (e as Error).message?.slice(0, 100) ?? "Network error" };
  }
}

// ── GET_STATE ──
async function handleGetState() {
  await refreshNetworkServices();
  const { aesKey } = await chrome.storage.session.get("aesKey");

  const {
    vault,
    balance,
    addresses,
    activity,
    pendingSend,
    username,
    paylinkHolds,
  } = await chrome.storage.local.get([
    "vault",
    "balance",
    "addresses",
    "activity",
    "pendingSend",
    "username",
    "paylinkHolds",
  ]);

  const validVault = vault && typeof vault.ct === "string";
  if (vault && !validVault) {
    await chrome.storage.local.remove(["vault", "balance", "addresses"]);
  }

  // One vault, one ECDSA Base SimpleAccount. The network toggle only changes
  // which Base network (mainnet 8453 / Sepolia 84532) services are used.
  return {
    hasWallet: !!validVault,
    isUnlocked: !!aesKey,
    balance: validVault ? (balance ?? "0.00") : "0.00",
    addresses: validVault ? (addresses ?? null) : null,
    activity: validVault ? (activity ?? []) : [],
    settling: null,
    pendingSend: validVault ? (pendingSend ?? null) : null,
    username: validVault ? (username ?? undefined) : undefined,
    paylinkHolds: validVault ? (paylinkHolds ?? "0") : "0",
    network: isTestnet() ? ("testnet" as const) : ("mainnet" as const),
    accountModel: "ecdsa-simple" as const,
  };
}

/** Switch mainnet ↔ testnet without locking — one vault serves both. */
async function handleSetNetwork(raw: string) {
  const next: ExtNetworkName = raw === "testnet" ? "testnet" : "mainnet";
  await setStoredNetwork(next);
  await refreshNetworkServices();
  pollBalance();
  pollActivity();
  console.warn(`[Simple] Network set to ${next} (session kept)`);
  return { ok: true, network: next };
}

// ── GET_ACTIVITY ──
async function handleGetActivity() {
  const { activity } = await chrome.storage.local.get("activity");
  return { ok: true, activity: activity ?? [] };
}

// ── UPGRADE_PASSWORD ──
async function handleUpgradePassword(oldPassword: string, newPassword: string) {
  if (!newPassword || newPassword.length < 12) {
    return { ok: false, error: "New password must be at least 12 characters" };
  }

  const { vault } = (await chrome.storage.local.get("vault")) as {
    vault?: VaultCiphertext;
  };
  if (!vault) return { ok: false, error: "No wallet found" };

  const { mnemonic } = await decryptVault(vault, oldPassword);
  const { vault: newVault, aesKeyExported } = await encryptVault(mnemonic, newPassword);

  await chrome.storage.local.set({ vault: newVault });
  await chrome.storage.session.set({ aesKey: aesKeyExported });

  return { ok: true };
}

// ── SEND ──
async function handleSend(to: string, amount: string) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(to)) {
    return { ok: false, error: "Invalid recipient address" };
  }

  await refreshNetworkServices();

  // Block send if there's a pending UserOp
  const { pendingSend } = await chrome.storage.local.get("pendingSend");
  if (pendingSend?.userOpHash) {
    return { ok: false, error: "A send is already pending" };
  }

  const { aesKey } = await chrome.storage.session.get("aesKey");
  if (!aesKey) return { ok: false, error: "Wallet is locked" };

  const { vault } = (await chrome.storage.local.get("vault")) as {
    vault: VaultCiphertext;
  };
  const mnemonic = await decryptVaultWithKey(vault, aesKey);
  const keys = deriveKeys(mnemonic);

  try {
    const result = await sendSbc(
      keys.evmPrivateKeyHex,
      to as `0x${string}`,
      amount,
      RELAY_URL_BASE,
    );

    // Track pending sends
    if (!result.success && result.userOpHash) {
      await chrome.storage.local.set({ pendingSend: { userOpHash: result.userOpHash, to, amount, ts: Date.now() } });
    } else {
      await chrome.storage.local.remove("pendingSend");
    }

    resetAutoLockTimer();
    pollBalance();
    pollActivity();

    return { ok: true, ...result };
  } finally {
    zeroKeys(keys);
  }
}

// ── Balance polling ──
async function pollBalance() {
  try {
    await refreshNetworkServices();

    const { addresses } = await chrome.storage.local.get("addresses");
    if (!addresses?.base) return;

    // The account of record is the Base SimpleAccount. The faucet drips into it;
    // the lighthouse keys balances by the owner EOA.
    const sa = addresses.base as `0x${string}`;

    // One balance = lighthouse displayTotal (SA + EOA float as a single number).
    // Do not surface SA/EOA as two balances in the UI.
    let balance = await getDisplayBalance(sa);
    let paylinkHolds = "0";
    try {
      const res = await _originalFetch(`${LIGHTHOUSE_URL}/balance/${addresses.eoa}`);
      if (res.ok) {
        const data = await res.json() as {
          displayTotal?: string;
          balances?: { paylinkHolds?: string; available?: string };
        };
        if (data.displayTotal) {
          // Strip leading $ — Home renders `$` + balance
          balance = data.displayTotal.replace(/^\$/, "");
        }
        const holdsRaw = BigInt(data.balances?.paylinkHolds ?? "0");
        if (holdsRaw > 0n) {
          paylinkHolds = (Number(holdsRaw) / 1e6).toFixed(2);
        }
      }
    } catch { /* lighthouse unavailable — fall back to on-chain SA balance */ }

    await chrome.storage.local.set({ balance, paylinkHolds });

    // If we have dollars but no Activity rows yet (common right after faucet —
    // /fund doesn't write lighthouse history KV), seed a Funded line so Home
    // isn't stuck on "No transactions yet".
    const balNum = parseFloat(balance);
    if (Number.isFinite(balNum) && balNum > 0) {
      const { activity } = await chrome.storage.local.get("activity");
      const prev = (activity ?? []) as ActivityItem[];
      if (prev.length === 0) {
        await chrome.storage.local.set({
          activity: [{
            id: `funded-stub:${sa}`,
            type: "receive",
            amount: balance,
            chain: "base",
            counterparty: "Faucet",
            txHash: "",
            timestamp: new Date().toISOString(),
            detailUrl: "",
            asset: "SBC",
            label: "Funded",
          }],
        });
        void pollActivity(); // upgrade stub with on-chain/lighthouse rows when available
      }
    }
  } catch (e) {
    console.warn("[Simple] Balance poll failed:", e);
  }
}

// ── Activity polling ──
async function pollActivity() {
  try {
    await refreshNetworkServices();

    const { addresses, activity: cachedActivity } = await chrome.storage.local.get([
      "addresses",
      "activity",
    ]);
    if (!addresses?.base) return;

    const items = await getActivity(
      addresses.base,
      addresses.base,
      cachedActivity ?? [],
      addresses.eoa,
    );
    // Check for new receives the user hasn't seen
    const prevIds = new Set((cachedActivity ?? []).map((i: { id: string }) => i.id));
    const newReceives = items.filter(
      (i: { id: string; type: string }) => i.type === "receive" && !prevIds.has(i.id),
    );
    if (newReceives.length > 0 && prevIds.size > 0) {
      chrome.action.setBadgeBackgroundColor({ color: "#16a34a" }); // green-600
      chrome.action.setBadgeText({ text: "●" });
    }

    await chrome.storage.local.set({ activity: items });
  } catch (e) {
    const err = e instanceof Error ? e.message : String(e);
    console.warn("[Simple] Activity poll failed:", err);
    // Error already logged above
  }
}

// ── Username registration ──

/** Sign a message with the unlocked wallet key (EIP-191 personal_sign, internal use) */
async function signMessageInternal(message: string): Promise<string> {
  const keys = await getUnlockedKeys();
  try {
    const { privateKeyToAccount } = await import("viem/accounts");
    const account = privateKeyToAccount(keys.evmPrivateKeyHex);
    return account.signMessage({ message });
  } finally {
    zeroKeys(keys);
  }
}

async function handleRegisterUsername(username: string) {
  if (!username || username.length < 3 || username.length > 20) {
    return { ok: false, error: "Username must be 3-20 characters" };
  }
  if (!/^[a-z0-9_]+$/.test(username)) {
    return { ok: false, error: "Lowercase letters, numbers, and underscores only" };
  }

  const { addresses } = await chrome.storage.local.get("addresses");
  if (!addresses?.eoa) return { ok: false, error: "No wallet found" };

  // The signer is the ECDSA owner key (addresses.eoa). @name resolves to the
  // Base SimpleAccount (holding address); the owner EOA proves ownership.
  const walletAddress = addresses.eoa as string;
  const holdingAddress = (addresses.base ?? walletAddress) as string;
  const message = `Register @${username} for ${walletAddress} holding ${holdingAddress}`;
  const signature = await signMessageInternal(message);

  try {
    const directoryUrl = servicesForNetwork(ACTIVE_NETWORK).directory;
    const regBody: Record<string, unknown> = {
      username,
      walletAddress,
      signature,
      holdingAddress,
    };
    const res = await _originalFetch(`${directoryUrl}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(regBody),
    });

    if (!res.ok) {
      const body = await res.json().catch(() => ({ detail: "Registration failed" }));
      return { ok: false, error: (body as { detail?: string }).detail ?? "Registration failed" };
    }

    await chrome.storage.local.set({ username });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: "Could not reach directory — check connection" };
  }
}

/**
 * Verify that the stored username still resolves to this wallet in the directory.
 * If the registration is missing (e.g. KV wipe), silently re-register.
 * Fire-and-forget — runs after unlock, never blocks the user.
 */
async function verifyDirectoryRegistration() {
  try {
    const { username, addresses } = await chrome.storage.local.get(["username", "addresses"]);
    if (!username || !addresses?.eoa) return;

    // @name resolves to the Base SimpleAccount (holding address).
    const expectedDest = ((addresses.base ?? addresses.eoa) as string).toLowerCase();

    const directoryUrl = servicesForNetwork(ACTIVE_NETWORK).directory;
    const res = await _originalFetch(`${directoryUrl}/resolve/${encodeURIComponent(username)}`);
    if (res.ok) {
      const data = await res.json() as { routes?: { destination: string }[]; holding_address?: string };
      const dest = (data.holding_address ?? data.routes?.[0]?.destination)?.toLowerCase();
      if (dest === expectedDest) return; // correct — nothing to do
    }

    // Registration missing or points to wrong address — re-register
    console.warn("[Simple] Directory registration stale, re-registering @" + username);
    await handleRegisterUsername(username);
  } catch (e) {
    console.warn("[Simple] Directory verify failed:", (e as Error).message?.slice(0, 80));
  }
}

// ── Agent budget (escrow-based) ──
// Agents generate their own wallets. The user sets a budget via escrow.
// No private keys are shared between user and agent.

function budgetDeps(): BudgetDeps {
  return {
    getAesKey: async () => {
      const { aesKey } = await chrome.storage.session.get("aesKey");
      return aesKey ?? null;
    },
    getVault: async () => {
      const { vault } = (await chrome.storage.local.get("vault")) as { vault: VaultCiphertext };
      return vault ?? null;
    },
    getAddresses: async () => {
      const { addresses } = await chrome.storage.local.get("addresses");
      return addresses ?? null;
    },
    getAgentSponsor: async () => {
      const { agentSponsor } = await chrome.storage.local.get("agentSponsor");
      return agentSponsor ?? null;
    },
    setAgentSponsor: (sponsor: string) => chrome.storage.local.set({ agentSponsor: sponsor }),
    removeAgentSponsor: () => chrome.storage.local.remove("agentSponsor"),
    setClaimId: (id: string) => chrome.storage.local.set({ agentClaimId: id }),
    getClaimId: async () => {
      const { agentClaimId } = await chrome.storage.local.get("agentClaimId");
      return agentClaimId ?? null;
    },
    decryptVault: decryptVaultWithKey,
    deriveKeys,
    zeroKeys,
    sendSbc: async (privateKey, to, amountUsd, relayUrl) => {
      const result = await sendSbc(privateKey, to, amountUsd, relayUrl);
      if (!result.txHash && !result.success) {
        throw new Error(result.pending ? "Transaction pending — no receipt yet" : "Send failed");
      }
      return result.txHash ?? result.userOpHash;
    },
    signMessage: async (privateKey: `0x${string}`, message: string, rawHash?: boolean) => {
      const { privateKeyToAccount } = await import("viem/accounts");
      const account = privateKeyToAccount(privateKey);
      if (rawHash) {
        return account.signMessage({ message: { raw: message as `0x${string}` } });
      }
      return account.signMessage({ message });
    },
    fetch: _originalFetch,
    lighthouseUrl: LIGHTHOUSE_URL,
    relayUrl: RELAY_URL_BASE,
  };
}

async function handleFundAgentBudget(amountUsd: string) {
  return _fundBudget(amountUsd, budgetDeps());
}

async function handleGetAgentBudget() {
  return _getBudget(budgetDeps());
}

async function handleCloseAgentBudget() {
  return _closeBudget(budgetDeps());
}

// ── Grant management ──
async function handleGetGrants() {
  return _getGrants(budgetDeps());
}

async function handleCreateGrant(agentEoa: string, maxAmountUsd: string, durationHours: number) {
  return _createGrant(agentEoa, maxAmountUsd, durationHours, budgetDeps());
}

async function handleRevokeGrant(agentEoa: string) {
  return _revokeGrant(agentEoa, budgetDeps());
}

// ── Paylinks ──
async function handleCreatePaylink(amount: string, note: string) {
  return _createPaylink(amount, note, budgetDeps());
}

// ── Approvals ──
async function handleGetApprovals() {
  return _getApprovals(budgetDeps());
}

async function handleSignApproval(approvalId: string) {
  return _signApproval(approvalId, budgetDeps());
}

async function handleRejectApproval(approvalId: string) {
  return _rejectApproval(approvalId, budgetDeps());
}

// ── dApp provider (EIP-6963 / EIP-1193) ──

/** Derive private keys from the unlocked vault (for signing only, zero after use) */
async function getUnlockedKeys(): Promise<DerivedKeys> {
  const { aesKey } = await chrome.storage.session.get("aesKey");
  if (!aesKey) throw Object.assign(new Error("Wallet is locked"), { code: 4100 });
  const { vault } = (await chrome.storage.local.get("vault")) as { vault: VaultCiphertext };
  if (!vault) throw Object.assign(new Error("No wallet found"), { code: 4100 });
  const mnemonic = await decryptVaultWithKey(vault, aesKey);
  return deriveKeys(mnemonic);
}

/** Connected origins — persisted in chrome.storage.local */
async function getConnectedOrigins(): Promise<Set<string>> {
  const { connectedOrigins } = await chrome.storage.local.get("connectedOrigins");
  return new Set(connectedOrigins ?? []);
}

async function saveConnectedOrigins(origins: Set<string>) {
  await chrome.storage.local.set({ connectedOrigins: [...origins] });
}

/** Pending approval — opened as a popup window for user to approve/reject */
interface PendingApproval {
  id: string;
  method: string;
  params: unknown;
  origin: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

let pendingApproval: PendingApproval | null = null;

function getPendingApproval() {
  if (!pendingApproval) return null;
  return {
    id: pendingApproval.id,
    method: pendingApproval.method,
    params: pendingApproval.params,
    origin: pendingApproval.origin,
  };
}

function resolvePendingApproval(approvalId: string, approved: boolean, data?: unknown) {
  if (!pendingApproval || pendingApproval.id !== approvalId) return;
  if (approved) {
    pendingApproval.resolve(data);
  } else {
    const err = new Error("User rejected the request");
    (err as unknown as Record<string, unknown>).code = 4001;
    pendingApproval.reject(err);
  }
  pendingApproval = null;
}

async function requestApproval(method: string, params: unknown, origin: string): Promise<unknown> {
  if (pendingApproval) {
    throw Object.assign(new Error("Another request is pending"), { code: -32002 });
  }

  return new Promise((resolve, reject) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    pendingApproval = { id, method, params, origin, resolve, reject };

    // Notify any open side panel / popup about the new approval
    chrome.runtime.sendMessage({ type: "APPROVAL_PENDING" }).catch(() => {});

    // Open side panel for user approval, fall back to popup window (#54)
    const openPanel = async () => {
      try {
        // Get the active tab to open the side panel in its window
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (tab?.id && chrome.sidePanel?.open) {
          await chrome.sidePanel.open({ tabId: tab.id });
          return;
        }
      } catch {}
      // Fallback: try popup, then window
      chrome.action.openPopup().catch(() => {
        chrome.windows.create({
          url: chrome.runtime.getURL("popup.html?approve=1"),
          type: "popup",
          width: 400,
          height: 600,
          focused: true,
        });
      });
    };
    openPanel();
  });
}

/** Active chain for dApp provider — follows extension network toggle. */
function dappChain(): { chainIdHex: string; chainIdDec: string; rpc: string } {
  const net = networkProfile(ACTIVE_NETWORK);
  return {
    chainIdHex: net.chainIdHex,
    chainIdDec: String(net.chainId),
    rpc: net.rpc,
  };
}

/**
 * Address shown to dApps. Always the ECDSA EOA — Privy / SIWE and personal_sign
 * require a secp256k1 signer.
 */
async function dappAccountAddress(): Promise<string | null> {
  const { addresses } = await chrome.storage.local.get("addresses");
  return addresses?.eoa ?? null;
}

/** Base SBC token for the active network — the only token the relay sponsors. */
function activeSbc(): string {
  return networkProfile(ACTIVE_NETWORK).sbc.toLowerCase();
}

/** ERC-20 selectors the relay allowlists for SBC (mirrors workers/relay). */
const SPONSORABLE_SELECTORS: Record<string, string> = {
  "a9059cbb": "transfer",
  "23b872dd": "transferFrom",
  "095ea7b3": "approve",
  "e3ee160e": "transferWithAuthorization",
  "d505accf": "permit",
};

/**
 * eth_sendTransaction is only useful when the call is something the relay will
 * actually sponsor. Decode common SBC ERC-20 ops for the approval UI; reject
 * everything else with a clear error (instead of a bundler 403).
 */
function decodeSponsorableTx(tx: { to?: string; data?: string; value?: string }):
  | { ok: true; summary: { kind: string; to?: string; amountUsd?: string; spender?: string } }
  | { ok: false; error: string } {
  const to = (tx.to ?? "").toLowerCase();
  const data = (tx.data ?? "0x").toLowerCase().replace(/^0x/, "");
  const value = tx.value ? BigInt(tx.value) : 0n;

  if (value !== 0n) {
    return {
      ok: false,
      error: "Simple only sponsors SBC token calls (no native ETH value). Use an SBC transfer.",
    };
  }
  if (to !== activeSbc()) {
    return {
      ok: false,
      error: "Simple only sponsors calls to the SBC token on Base. Arbitrary contracts are not gas-sponsored.",
    };
  }
  if (data.length < 8) {
    return { ok: false, error: "Missing calldata — expected an SBC ERC-20 call (transfer/approve/…)." };
  }
  const selector = data.slice(0, 8);
  const kind = SPONSORABLE_SELECTORS[selector];
  if (!kind) {
    return {
      ok: false,
      error: `Unsupported SBC method 0x${selector}. Sponsored: transfer, transferFrom, approve, permit, transferWithAuthorization.`,
    };
  }

  const readAddr = (offset: number) => `0x${data.slice(offset + 24, offset + 64)}`;
  const readUint = (offset: number) => {
    try { return BigInt(`0x${data.slice(offset, offset + 64)}`); } catch { return 0n; }
  };
  const dec = networkProfile(ACTIVE_NETWORK).sbcDecimals;
  const unit = 10n ** BigInt(dec);
  const formatUsd = (raw: bigint) => {
    const whole = raw / unit;
    const frac = (raw % unit).toString().padStart(dec, "0").replace(/0+$/, "");
    return frac ? `${whole}.${frac}` : `${whole}`;
  };

  if (kind === "transfer") {
    return {
      ok: true,
      summary: { kind, to: readAddr(8), amountUsd: formatUsd(readUint(8 + 64)) },
    };
  }
  if (kind === "approve") {
    return {
      ok: true,
      summary: { kind, spender: readAddr(8), amountUsd: formatUsd(readUint(8 + 64)) },
    };
  }
  return { ok: true, summary: { kind } };
}

/** Handle a dApp JSON-RPC request from the content script */
async function handleDappRequest(
  method: string,
  params: unknown,
  origin: string,
): Promise<unknown> {
  await refreshNetworkServices();
  const { addresses } = await chrome.storage.local.get("addresses");
  const { aesKey } = await chrome.storage.session.get("aesKey");
  const isUnlocked = !!aesKey;
  const eoaAddress = addresses?.eoa;
  const displayAddress = await dappAccountAddress();
  const chain = dappChain();

  switch (method) {
    case "eth_requestAccounts": {
      // If already unlocked and already connected, return immediately
      if (isUnlocked && displayAddress) {
        const connected = await getConnectedOrigins();
        if (connected.has(origin)) {
          return [displayAddress];
        }
      }

      // If no wallet exists at all, reject
      const { vault: v } = await chrome.storage.local.get("vault");
      if (!v && !eoaAddress) {
        throw Object.assign(new Error("No wallet found. Open Simple to create one."), { code: 4100 });
      }

      // Request user approval — popup opens, handles unlock-first-then-approve
      await requestApproval("eth_requestAccounts", { origin }, origin);

      // After approval, re-read state (user may have unlocked during the flow)
      const { aesKey: postKey } = await chrome.storage.session.get("aesKey");
      const postDisplay = await dappAccountAddress();
      if (!postKey || !postDisplay) {
        throw Object.assign(new Error("Wallet is locked"), { code: 4100 });
      }

      const connected = await getConnectedOrigins();
      connected.add(origin);
      await saveConnectedOrigins(connected);
      return [postDisplay];
    }

    case "eth_accounts": {
      if (!isUnlocked || !displayAddress) return [];
      const connected = await getConnectedOrigins();
      return connected.has(origin) ? [displayAddress] : [];
    }

    case "eth_chainId":
      return chain.chainIdHex;

    case "net_version":
      return chain.chainIdDec;

    case "personal_sign": {
      if (!isUnlocked || !eoaAddress) {
        throw Object.assign(new Error("Wallet is locked"), { code: 4100 });
      }
      const connected = await getConnectedOrigins();
      if (!connected.has(origin)) {
        throw Object.assign(new Error("Not connected"), { code: 4100 });
      }
      const [message] = params as [string, string];
      // Request user approval
      await requestApproval("personal_sign", { message, origin }, origin);
      // Sign the message
      const keys = await getUnlockedKeys();
      try {
        const { privateKeyToAccount } = await import("viem/accounts");
        const account = privateKeyToAccount(keys.evmPrivateKeyHex);
        const hexMsg = message.startsWith("0x")
          ? message
          : `0x${Array.from(new TextEncoder().encode(message)).map(b => b.toString(16).padStart(2, "0")).join("")}`;
        const sig = await account.signMessage({ message: { raw: hexMsg as `0x${string}` } });
        return sig;
      } finally {
        zeroKeys(keys);
      }
    }

    case "eth_signTypedData_v4": {
      if (!isUnlocked || !eoaAddress) {
        throw Object.assign(new Error("Wallet is locked"), { code: 4100 });
      }
      const connected = await getConnectedOrigins();
      if (!connected.has(origin)) {
        throw Object.assign(new Error("Not connected"), { code: 4100 });
      }
      const [, typedDataJson] = params as [string, string];
      const typedData = JSON.parse(typedDataJson);
      await requestApproval("eth_signTypedData_v4", { typedData, origin }, origin);
      const keys = await getUnlockedKeys();
      try {
        const { privateKeyToAccount } = await import("viem/accounts");
        const account = privateKeyToAccount(keys.evmPrivateKeyHex);
        const sig = await account.signTypedData({
          domain: typedData.domain,
          types: typedData.types,
          primaryType: typedData.primaryType,
          message: typedData.message,
        });
        return sig;
      } finally {
        zeroKeys(keys);
      }
    }

    case "eth_sendTransaction": {
      if (!isUnlocked || !eoaAddress) {
        throw Object.assign(new Error("Wallet is locked"), { code: 4100 });
      }
      const connected = await getConnectedOrigins();
      if (!connected.has(origin)) {
        throw Object.assign(new Error("Not connected"), { code: 4100 });
      }
      // Simple executes dApp transactions as sponsored UserOps from the Base
      // ECDSA SimpleAccount (same path on mainnet and Base Sepolia testnet).
      const txList = params as Array<{ to?: string; data?: string; value?: string; from?: string }>;
      const tx = txList?.[0];
      if (!tx || typeof tx !== "object") {
        throw Object.assign(new Error("Missing transaction parameters"), { code: -32602 });
      }
      if (!tx.to || !/^0x[0-9a-fA-F]{40}$/.test(tx.to)) {
        throw Object.assign(
          new Error("Missing or invalid `to` (contract creation is not supported)"),
          { code: -32602 },
        );
      }

      // Relay allowlists only SBC ERC-20 ops (transfer/approve/permit/…) and
      // Base escrow. Reject anything else up front with a clear error instead of
      // a cryptic bundler 403 "Only SBC transfers are allowed".
      const decoded = decodeSponsorableTx(tx);
      if (!decoded.ok) {
        throw Object.assign(new Error(decoded.error), { code: 4200 });
      }

      // Show the tx for user approval (summary + raw data in Approve.tsx)
      await requestApproval(
        "eth_sendTransaction",
        { tx, origin, summary: decoded.summary },
        origin,
      );

      const keys = await getUnlockedKeys();
      try {
        const result = await sendUserOp(
          keys.evmPrivateKeyHex,
          [{
            to: tx.to as Hex,
            data: (tx.data ?? "0x") as Hex,
            value: tx.value ? BigInt(tx.value) : 0n,
          }],
          RELAY_URL_BASE,
        );
        resetAutoLockTimer();
        pollBalance();
        void pollActivity();
        // dApps expect a transaction hash. Fall back to the UserOp hash only if
        // the receipt timed out (the op was submitted but not yet mined).
        if (result.txHash) return result.txHash;
        if (result.pending) return result.userOpHash;
        throw Object.assign(new Error("Transaction failed on-chain"), { code: -32603 });
      } finally {
        zeroKeys(keys);
      }
    }

    case "wallet_switchEthereumChain": {
      const [{ chainId }] = params as [{ chainId: string }];
      const wanted = (chainId || "").toLowerCase();
      // Accept the active network's chain, or the other Base net (auto-switch).
      if (wanted === chain.chainIdHex.toLowerCase()) return null;
      if (wanted === "0x2105") {
        // dApp asked for Base mainnet (8453)
        if (ACTIVE_NETWORK !== "mainnet") await handleSetNetwork("mainnet");
        return null;
      }
      if (wanted === "0x14a34") {
        // dApp asked for Base Sepolia (84532)
        if (ACTIVE_NETWORK !== "testnet") await handleSetNetwork("testnet");
        return null;
      }
      throw Object.assign(
        new Error(`Simple only supports Base (mainnet 8453 / Sepolia 84532), got ${chainId}`),
        { code: 4902 },
      );
    }

    case "wallet_addEthereumChain": {
      // Allow adding either Base net; switch to it.
      const [{ chainId }] = (params as [{ chainId?: string }] ) ?? [{}];
      if (!chainId) {
        throw Object.assign(new Error("Simple only supports Base"), { code: 4902 });
      }
      return handleDappRequest("wallet_switchEthereumChain", [{ chainId }], origin);
    }

    // Read-only RPC methods — proxy to the active Base network
    case "eth_blockNumber":
    case "eth_getBalance":
    case "eth_getCode":
    case "eth_getTransactionCount":
    case "eth_getTransactionByHash":
    case "eth_getTransactionReceipt":
    case "eth_call":
    case "eth_estimateGas":
    case "eth_gasPrice": {
      const res = await fetch(chain.rpc, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", method, params, id: 1 }),
      });
      const json = await res.json() as { result?: unknown; error?: { message: string; code: number } };
      if (json.error) throw Object.assign(new Error(json.error.message), { code: json.error.code });
      return json.result;
    }

    default:
      throw Object.assign(new Error(`Unsupported method: ${method}`), { code: 4200 });
  }
}
