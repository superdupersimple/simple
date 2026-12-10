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
  consolidateEoaToSimpleAccount,
  checkSettleStatus,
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
  createPqWallet,
  pqSeedFromMnemonic,
  getPqBalance,
  fundPqAccount,
  fundPqNative,
  sendPqSbc,
  pqSendSponsored,
  TESTNET_DOGFOOD_KEY,
  TESTNET_DOGFOOD_EOA,
  RADIUS_TESTNET,
  RADIUS_MAINNET,
  type VaultCiphertext,
  type DerivedKeys,
  type LockoutState,
  type Hex,
} from "@simple/core";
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
let RELAY_URL_RADIUS = `${RELAY_URL}/rpc/radius`;
let LIGHTHOUSE_URL = "https://api.superdupersimple.com";
let SETTLE_URL = "https://settle.superdupersimple.com";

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
  RELAY_URL = s.relay.replace(/\/rpc\/radius$/, "");
  RELAY_URL_RADIUS = s.relay;
  LIGHTHOUSE_URL = s.lighthouse;
  SETTLE_URL = s.settle;
  _signedFetch = createSignedFetch(RELAY_URL, _originalFetch);
  return ACTIVE_NETWORK;
}

function isTestnet(): boolean {
  return ACTIVE_NETWORK === "testnet";
}

/**
 * The Radius account model for the ACTIVE network.
 * - testnet is always post-quantum (ML-DSA-87).
 * - mainnet depends on the wallet's stored `radiusModel`: NEW wallets created
 *   after the PQ rollout are "mldsa87"; existing/imported wallets default to
 *   "ecdsa-simple" so their funds (held in the ECDSA SA) stay visible. This is
 *   migration-safe — we never silently re-point an existing wallet to an empty
 *   PQ account.
 */
async function getRadiusModel(): Promise<"ecdsa-simple" | "mldsa87"> {
  if (isTestnet()) return "mldsa87";
  const { radiusModel } = await chrome.storage.local.get("radiusModel");
  return radiusModel === "mldsa87" ? "mldsa87" : "ecdsa-simple";
}

/** True when the active Radius wallet signs with ML-DSA-87 (post-quantum). */
async function isPqActive(): Promise<boolean> {
  return (await getRadiusModel()) === "mldsa87";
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

      // ── Network: mainnet ↔ post-quantum testnet ──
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

  // ── Balance + activity + auto-settle polling ──
  setInterval(pollBalance, 15_000);
  setInterval(pollActivity, 60_000);
  setInterval(tryAutoSettle, 20_000);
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
    setTimeout(tryAutoSettle, 5_000);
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

    // Re-derive Radius SA address from the on-chain factory.
    // The permissionless default factory has no code on Radius — only the
    // custom factory (0x7d8fB3E5...) exists. Wallets created with old code
    // may have stored the wrong SA address. Query the factory to verify.
    if (addresses.eoa) {
      const { aesKey } = await chrome.storage.session.get("aesKey");
      if (aesKey) {
        try {
          const { vault } = (await chrome.storage.local.get("vault")) as { vault: VaultCiphertext };
          const mnemonic = await decryptVaultWithKey(vault, aesKey);
          const keys = deriveKeys(mnemonic);
          try {
            const correct = await deriveAddresses(keys.evmPrivateKeyHex);
            if (correct.radius.toLowerCase() !== addresses.radius?.toLowerCase()) {
              console.warn(`[Simple] Repaired: Radius SA ${addresses.radius} → ${correct.radius}`);
              addresses.radius = correct.radius;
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
          console.warn("[Simple] Radius address repair skipped:", (e as Error).message?.slice(0, 100));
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

/** Derive mainnet ECDSA + testnet PQ addresses from one mnemonic. */
async function deriveDualAddresses(mnemonic: string) {
  const keys = deriveKeys(mnemonic);
  try {
    const addresses = await deriveAddresses(keys.evmPrivateKeyHex);
    const pq = await createPqWallet({ seed: pqSeedFromMnemonic(mnemonic) });
    const pqAddresses = {
      radius: pq.smartAccount,
      base: "",
      eoa: "",
      accountModel: "mldsa87" as const,
    };
    return { addresses, pqAddresses, keys };
  } catch (e) {
    zeroKeys(keys);
    throw e;
  }
}

/** Persist both address sets; caller owns key zeroing.
 *  @param opts.radiusModel  mainnet account model for this wallet. NEW wallets
 *    pass "mldsa87" (post-quantum default); imported/existing pass
 *    "ecdsa-simple" so funds already in the ECDSA SA remain visible. */
async function persistDualWallet(opts: {
  mnemonic: string;
  password: string;
  storeTempMnemonic?: boolean;
  radiusModel?: "ecdsa-simple" | "mldsa87";
}) {
  const { addresses, pqAddresses, keys } = await deriveDualAddresses(opts.mnemonic);
  const radiusModel = opts.radiusModel ?? "ecdsa-simple";
  try {
    const { vault, aesKeyExported } = await encryptVault(opts.mnemonic, opts.password);
    await chrome.storage.local.set({
      vault,
      addresses,
      balance: "0.00",
      pqAddresses,
      pqBalance: "0.00",
      pqActivity: [],
      radiusModel,
    });
    // Drop legacy separate PQ vault if present
    await chrome.storage.local.remove(["pqVault", "pqUsername"]);
    const session: Record<string, unknown> = { aesKey: aesKeyExported };
    if (opts.storeTempMnemonic) session.tempMnemonic = opts.mnemonic;
    await chrome.storage.session.set(session);
    await chrome.storage.session.remove("pqUnlocked");
    setSignedFetchConfig(buildSignedFetchConfig(keys.evmPrivateKeyHex, addresses.eoa));
    resetAutoLockTimer();
    // Funding: a post-quantum mainnet wallet drips into its ML-DSA SA via the
    // lighthouse (the invisible auth EOA is the faucet identity). ECDSA mainnet
    // wallets drip into their ECDSA SA as before. Testnet seeds the PQ SA from
    // the dogfood faucet.
    if (isTestnet()) {
      void requestPqDogfoodFunding(pqAddresses.radius);
    } else if (radiusModel === "mldsa87") {
      requestLighthouseFunding(addresses.eoa, { model: "mldsa87", smartAccount: pqAddresses.radius });
    } else {
      requestLighthouseFunding(addresses.eoa);
    }
    pollBalance();
    // Always scan activity (mainnet lighthouse/on-chain + testnet PQ logs).
    void pollActivity();
    if (!isTestnet()) {
      // Auto-settle now targets the ML-DSA holding SA for PQ wallets (#203),
      // so it's safe to kick off for both account models on mainnet.
      tryAutoSettle();
    }
    return { addresses, pqAddresses };
  } finally {
    zeroKeys(keys);
  }
}

/** If unlocked and pqAddresses missing (pre-dual wallets), derive from mnemonic. */
async function ensurePqAddressesFromSession(): Promise<void> {
  const { pqAddresses } = await chrome.storage.local.get("pqAddresses");
  if (pqAddresses?.radius) return;
  const { aesKey } = await chrome.storage.session.get("aesKey");
  const { vault } = (await chrome.storage.local.get("vault")) as { vault?: VaultCiphertext };
  if (!aesKey || !vault) return;
  try {
    const mnemonic = await decryptVaultWithKey(vault, aesKey);
    const pq = await createPqWallet({ seed: pqSeedFromMnemonic(mnemonic) });
    await chrome.storage.local.set({
      pqAddresses: {
        radius: pq.smartAccount,
        base: "",
        eoa: "",
        accountModel: "mldsa87",
      },
      pqBalance: "0.00",
    });
    void requestPqDogfoodFunding(pq.smartAccount);
  } catch (e) {
    console.warn("[Simple] ensurePqAddresses failed:", (e as Error).message?.slice(0, 100));
  }
}

// ── CREATE_WALLET ──
// One mnemonic → mainnet ECDSA SA + testnet PQ SA. Network toggle just switches view.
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
  // NEW wallets default to post-quantum on mainnet (ML-DSA-87). Testnet is
  // always PQ. The ECDSA key derived from the same phrase becomes the invisible
  // auth key (relay/directory) + Base incoming address.
  const { addresses, pqAddresses } = await persistDualWallet({
    mnemonic,
    password,
    storeTempMnemonic: true,
    radiusModel: "mldsa87",
  });

  return {
    ok: true,
    addresses: isTestnet() ? pqAddresses : mainnetAddressView(addresses, pqAddresses, "mldsa87"),
  };
}

/** Build the single-SA address view the UI shows for a given model.
 *  Post-quantum: Radius = ML-DSA SA; Base/eoa stay ECDSA (incoming + invisible
 *  auth). ECDSA: unchanged. */
function mainnetAddressView(
  addresses: { radius: string; base: string; eoa: string },
  pqAddresses: { radius: string },
  model: "ecdsa-simple" | "mldsa87",
) {
  if (model === "mldsa87") {
    return { radius: pqAddresses.radius, base: addresses.base, eoa: addresses.eoa, accountModel: "mldsa87" as const };
  }
  return { ...addresses, accountModel: "ecdsa-simple" as const };
}

type PqActivityItem = {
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

/** Always show all 6 SBC decimals on testnet. */
function formatUnits6(raw: bigint): string {
  const neg = raw < 0n;
  const v = neg ? -raw : raw;
  const whole = v / 1_000_000n;
  const frac = (v % 1_000_000n).toString().padStart(6, "0");
  return `${neg ? "-" : ""}${whole}.${frac}`;
}

async function appendPqActivity(item: PqActivityItem) {
  const { pqActivity } = await chrome.storage.local.get("pqActivity");
  const prev = (pqActivity ?? []) as PqActivityItem[];
  if (prev.some((x) => x.id === item.id || (item.txHash && x.txHash === item.txHash && x.type === item.type))) {
    return;
  }
  await chrome.storage.local.set({ pqActivity: [item, ...prev].slice(0, 50) });
}

/** Seed a new PQ SA with SBC + native RUSD from the testnet dogfood key. */
async function requestPqDogfoodFunding(smartAccount: string) {
  try {
    await fundPqNative({
      to: smartAccount as Hex,
      amountWei: 10_000_000_000_000_000n, // 0.01 RUSD
      funderKey: TESTNET_DOGFOOD_KEY,
    });
    const sbcTx = await fundPqAccount({
      to: smartAccount as Hex,
      amountRaw: 10_000n, // $0.01
      funderKey: TESTNET_DOGFOOD_KEY,
    });
    console.warn("[Simple] PQ dogfood funded", smartAccount);
    await appendPqActivity({
      id: `fund:${sbcTx}`,
      type: "receive",
      amount: "0.010000",
      chain: "radius",
      counterparty: "Faucet",
      txHash: sbcTx,
      timestamp: new Date().toISOString(),
      detailUrl: `${RADIUS_TESTNET.explorer}/tx/${sbcTx}`,
      asset: "SBC",
      label: "Funded",
    });
    pollBalance();
    void pollActivity();
  } catch (e) {
    console.warn("[Simple] PQ dogfood fund failed:", (e as Error).message?.slice(0, 120));
  }
}

/** Request faucet drip from the lighthouse. Seeds Activity so the feed isn't empty while on-chain scan catches up.
 *  For post-quantum wallets, pass { model:"mldsa87", smartAccount } so the drip
 *  lands 100% in the ML-DSA SA (eoaAddress is the invisible auth-key identity). */
function requestLighthouseFunding(eoaAddress: string, pq?: { model: "mldsa87"; smartAccount: string }) {
  const body: Record<string, unknown> = { address: eoaAddress };
  if (pq) { body.model = pq.model; body.smartAccount = pq.smartAccount; }
  _originalFetch(`${LIGHTHOUSE_URL}/fund`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
    .then((r) => r.json())
    .then(async (res: unknown) => {
      const result = res as { ok?: boolean; reason?: string; txHash?: string; funded?: string };
      if (result.ok) {
        console.warn("[Simple] Lighthouse funded new wallet");
        const txHash = result.txHash || `fund:${eoaAddress}:${Date.now()}`;
        const { activity } = await chrome.storage.local.get("activity");
        const prev = (activity ?? []) as PqActivityItem[];
        if (!prev.some((x) => x.label === "Funded" || x.txHash === txHash)) {
          const item: PqActivityItem = {
            id: `fund:${txHash}`,
            type: "receive",
            amount: (result.funded ?? "0.01").replace(/^\$/, "") || "0.01",
            chain: "radius",
            counterparty: "Faucet",
            txHash,
            timestamp: new Date().toISOString(),
            detailUrl: txHash.startsWith("0x")
              ? `https://brale.network/tx/radius/sbc/${txHash}`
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

  const { addresses, pqAddresses } = await persistDualWallet({
    mnemonic: trimmed,
    password,
  });

  return {
    ok: true,
    addresses: isTestnet() ? pqAddresses : addresses,
  };
}

// ── UNLOCK (with brute-force protection) ──
async function handleUnlock(password: string) {
  await refreshNetworkServices();

  // Check lockout state
  const lockout = await getLockout();
  const decision = canAttempt(lockout, Date.now());

  if (decision.wipe) {
    await chrome.storage.local.remove([
      "vault", "balance", "addresses", "activity", "settling", "pendingSettle", "pendingSend", "lockout",
      "pqVault", "pqAddresses", "pqBalance", "pqActivity",
    ]);
    await chrome.storage.session.remove(["aesKey", "pqUnlocked"]);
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
      await chrome.storage.session.remove("pqUnlocked");
      await setLockout(recordSuccess());
      resetAutoLockTimer();

      // Ensure PQ addresses exist (new installs get both; older vaults migrate here)
      const { pqAddresses } = await chrome.storage.local.get("pqAddresses");
      if (!pqAddresses?.radius) {
        const pq = await createPqWallet({ seed: pqSeedFromMnemonic(mnemonic) });
        await chrome.storage.local.set({
          pqAddresses: {
            radius: pq.smartAccount,
            base: "",
            eoa: "",
            accountModel: "mldsa87",
          },
          pqBalance: "0.00",
        });
        void requestPqDogfoodFunding(pq.smartAccount);
      }

      // Repair stale addresses (e.g. wrong factory from older code), then poll
      await repairAddresses();

      // Set signed fetch config with the (now-repaired) address
      const { addresses } = await chrome.storage.local.get("addresses");
      if (addresses?.eoa) {
        setSignedFetchConfig(buildSignedFetchConfig(keys.evmPrivateKeyHex, addresses.eoa));
      }

      // Reset settle skip flags on every unlock — a previous transient failure
      // (e.g. Base RPC timeout) shouldn't permanently block settlement
      baseSettleSkippedForAddress = null;
      consolidationSkippedForAddress = null;

      // Drop stale Activity cache on unlock — corrupt amounts (e.g. $920 for a
      // $5 receive) used to stick in chrome.storage when Brale was rate-limited (#185)
      await chrome.storage.local.remove("activity");

      pollBalance();
      // Always scan activity — testnet uses on-chain PQ Transfer logs (pollPqActivity).
      // Skipping this left the Activity feed stuck on "No transactions yet".
      void pollActivity();
      if (!isTestnet()) {
        tryAutoSettle();
        verifyDirectoryRegistration();
      }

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
        "vault", "balance", "addresses", "activity", "settling", "pendingSettle", "pendingSend", "lockout",
        "pqVault", "pqAddresses", "pqBalance", "pqActivity",
      ]);
      await chrome.storage.session.remove(["aesKey", "pqUnlocked"]);
      setSignedFetchConfig(null);
      return { ok: false, error: "Too many failed attempts. Wallet wiped for security." };
    }

    return { ok: false, error: "Wrong password" };
  }
}

// ── AUTO-LOCK — clears session key, requires password to re-enter ──
async function handleLock() {
  await chrome.storage.session.remove(["aesKey", "pqUnlocked"]);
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
    settling,
    pendingSend,
    username,
    paylinkHolds,
    pqAddresses,
    pqBalance,
    pqActivity,
    radiusModel,
  } = await chrome.storage.local.get([
    "vault",
    "balance",
    "addresses",
    "activity",
    "settling",
    "pendingSend",
    "username",
    "paylinkHolds",
    "pqAddresses",
    "pqBalance",
    "pqActivity",
    "radiusModel",
  ]);

  const validVault = vault && typeof vault.ct === "string";
  if (vault && !validVault) {
    await chrome.storage.local.remove(["vault", "balance", "addresses"]);
  }

  // One vault = both networks. Toggle only changes which address/balance we surface.
  if (isTestnet()) {
    const act = validVault ? ((pqActivity as PqActivityItem[] | undefined) ?? []) : [];
    // If unlocked with a PQ SA but no activity yet, kick a scan now (storage
    // listener + next GET_STATE will paint the feed).
    if (validVault && aesKey && pqAddresses?.radius && act.length === 0) {
      void pollActivity();
    }
    return {
      hasWallet: !!validVault,
      isUnlocked: !!aesKey,
      balance: validVault ? (pqBalance ?? "0.00") : "0.00",
      addresses: validVault ? (pqAddresses ?? null) : null,
      activity: act,
      settling: null,
      pendingSend: null,
      username: validVault ? (username ?? undefined) : undefined,
      paylinkHolds: "0",
      network: "testnet" as const,
      accountModel: "mldsa87" as const,
    };
  }

  // Mainnet post-quantum: surface the ML-DSA SA as the one Radius address while
  // keeping Base (ECDSA) for incoming. Balance + activity come from the same
  // lighthouse/Brale paths, just keyed to the PQ SA (see pollBalance/pollActivity).
  const mainnetPq = radiusModel === "mldsa87";
  const mainnetAddresses = validVault
    ? (mainnetPq && pqAddresses?.radius && addresses
        ? mainnetAddressView(addresses, pqAddresses, "mldsa87")
        : (addresses ?? null))
    : null;

  return {
    hasWallet: !!validVault,
    isUnlocked: !!aesKey,
    balance: validVault ? (balance ?? "0.00") : "0.00",
    addresses: mainnetAddresses,
    activity: validVault ? (activity ?? []) : [],
    settling: validVault ? (settling ?? null) : null,
    pendingSend: validVault ? (pendingSend ?? null) : null,
    username: validVault ? (username ?? undefined) : undefined,
    paylinkHolds: validVault ? (paylinkHolds ?? "0") : "0",
    network: "mainnet" as const,
    accountModel: (mainnetPq ? "mldsa87" : "ecdsa-simple") as "ecdsa-simple" | "mldsa87",
  };
}

/** Switch mainnet ↔ testnet without locking — both wallets share one vault. */
async function handleSetNetwork(raw: string) {
  const next: ExtNetworkName = raw === "testnet" ? "testnet" : "mainnet";
  await setStoredNetwork(next);
  await refreshNetworkServices();
  if (next === "testnet") {
    await ensurePqAddressesFromSession();
  }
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

  // Post-quantum wallets (always on testnet; opt-in-by-default for new mainnet
  // wallets) send via the ML-DSA smart account.
  if (await isPqActive()) {
    return handleSendPq(to, amount);
  }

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
      RELAY_URL_RADIUS,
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

/** Send SBC from the ML-DSA smart account.
 *  - mainnet: gasless sponsored UserOp via the relay/paymaster (pqSendSponsored).
 *    The invisible ECDSA auth key signs the relay request; the ML-DSA key signs
 *    the userOpHash. The user never sees either — just the one SA.
 *  - testnet: self-submitted handleOps with the dogfood submitter. */
async function handleSendPq(to: string, amount: string) {
  const { aesKey } = await chrome.storage.session.get("aesKey");
  if (!aesKey) return { ok: false, error: "Wallet is locked" };

  const { vault } = (await chrome.storage.local.get("vault")) as { vault?: VaultCiphertext };
  if (!vault) return { ok: false, error: "No wallet" };

  const net = isTestnet() ? RADIUS_TESTNET : RADIUS_MAINNET;
  const mnemonic = await decryptVaultWithKey(vault, aesKey);
  const seed = pqSeedFromMnemonic(mnemonic);
  const wallet = await createPqWallet({ seed, net });

  const amountRaw = BigInt(Math.round(parseFloat(amount) * 1e6));
  if (!(amountRaw > 0n)) return { ok: false, error: "Invalid amount" };

  try {
    let txHash: string | null;
    let userOpHash: string;
    if (net.realMoney) {
      // Mainnet: gasless sponsored send. The ECDSA key derived from the same
      // phrase is the invisible auth key that signs the relay request.
      const keys = deriveKeys(mnemonic);
      try {
        const { encodeFunctionData, erc20Abi, getAddress } = await import("viem");
        const result = await pqSendSponsored({
          net,
          signer: { smartAccount: wallet.smartAccount, publicKey: wallet.publicKey, secretKey: wallet.secretKey },
          authKey: keys.evmPrivateKeyHex as Hex,
          calls: [{
            to: getAddress(net.sbc),
            data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to as Hex, amountRaw] }),
          }],
        });
        txHash = result.txHash;
        userOpHash = result.userOpHash;
      } finally {
        zeroKeys(keys);
      }
    } else {
      const result = await sendPqSbc({ wallet, to: to as Hex, amountRaw, submitterKey: TESTNET_DOGFOOD_KEY, net });
      txHash = result.txHash;
      userOpHash = result.userOpHash;
    }

    // Testnet feed is on-chain-scanned locally; seed a row so it shows instantly.
    if (!net.realMoney && txHash) {
      await appendPqActivity({
        id: `send:${txHash}`,
        type: "send",
        amount: formatUnits6(amountRaw),
        chain: "radius",
        counterparty: to,
        txHash,
        timestamp: new Date().toISOString(),
        detailUrl: `${RADIUS_TESTNET.explorer}/tx/${txHash}`,
        asset: "SBC",
      });
    }
    resetAutoLockTimer();
    pollBalance();
    void pollActivity();
    return { ok: true, success: true, txHash, userOpHash };
  } catch (e) {
    return { ok: false, error: (e as Error).message?.slice(0, 160) ?? "Send failed" };
  }
}

// ── Balance polling ──
async function pollBalance() {
  try {
    await refreshNetworkServices();

    if (isTestnet()) {
      const { pqAddresses } = await chrome.storage.local.get("pqAddresses");
      if (!pqAddresses?.radius) return;
      const raw = await getPqBalance(pqAddresses.radius as Hex);
      // Full 6-decimal precision on testnet (dogfood amounts are tiny).
      const pqBalance = formatUnits6(raw);
      await chrome.storage.local.set({ pqBalance });
      return;
    }

    const { addresses, pqAddresses, radiusModel } = await chrome.storage.local.get(["addresses", "pqAddresses", "radiusModel"]);
    if (!addresses?.radius) return;

    // Post-quantum mainnet: the one Radius address is the ML-DSA SA. Query the
    // lighthouse by the SA (it reverse-indexes sa:<SA> at /fund). ECDSA keys by EOA.
    const pqMain = radiusModel === "mldsa87" && !!pqAddresses?.radius;
    const radiusSA = pqMain ? (pqAddresses.radius as string) : addresses.radius;
    const balanceKey = pqMain ? (pqAddresses.radius as string) : addresses.eoa;

    // One balance = lighthouse displayTotal (SA + EOA float as a single number).
    // Do not surface SA/EOA as two balances in the UI.
    let balance = await getDisplayBalance(radiusSA);
    let paylinkHolds = "0";
    try {
      const res = await _originalFetch(`${LIGHTHOUSE_URL}/balance/${balanceKey}`);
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
      const prev = (activity ?? []) as PqActivityItem[];
      if (prev.length === 0) {
        await chrome.storage.local.set({
          activity: [{
            id: `funded-stub:${radiusSA}`,
            type: "receive",
            amount: balance,
            chain: "radius",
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
    if (isTestnet()) {
      await pollPqActivity();
      return;
    }

    const { addresses, activity: cachedActivity, pqAddresses, radiusModel } = await chrome.storage.local.get([
      "addresses",
      "activity",
      "pqAddresses",
      "radiusModel",
    ]);
    if (!addresses?.radius) return;

    // Post-quantum mainnet: scan the ML-DSA SA (the one shown address). Base
    // incoming + the invisible auth EOA are unchanged.
    const pqMain = radiusModel === "mldsa87" && !!pqAddresses?.radius;
    const radiusSA = pqMain ? (pqAddresses.radius as string) : addresses.radius;

    // Pass Kernel Base address as baseAddress — never the Radius EOA (#174).
    // Corrupt Activity amounts were sticky when EOA was wrongly used as Base
    // and when chrome.storage cache outranked fresh Brale amount_raw.
    const items = await getActivity(
      radiusSA,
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

/** Testnet activity: on-chain SBC Transfer logs + local cache (no Brale). */
async function pollPqActivity() {
  const { pqAddresses, pqActivity: cached } = await chrome.storage.local.get([
    "pqAddresses",
    "pqActivity",
  ]);
  if (!pqAddresses?.radius) {
    console.warn("[Simple] pollPqActivity: no pqAddresses.radius");
    return;
  }

  const { createPublicClient, http, parseAbiItem, getAddress } = await import("viem");
  const client = createPublicClient({
    transport: http(RADIUS_TESTNET.rpc),
  });
  const transferEvent = parseAbiItem(
    "event Transfer(address indexed from, address indexed to, uint256 value)",
  );
  // Checksum SA + token — eth_getLogs topic matching is picky about encoding
  let sa: `0x${string}`;
  let sbc: `0x${string}`;
  try {
    sa = getAddress(pqAddresses.radius);
    sbc = getAddress(RADIUS_TESTNET.sbc);
  } catch (e) {
    console.warn("[Simple] pollPqActivity bad address:", (e as Error).message?.slice(0, 80));
    return;
  }
  const current = await client.getBlockNumber();
  // Radius testnet block numbers are ms timestamps; RPC caps ~1M ms (~15 min).
  // Scan in 14-minute chunks walking back ~24h so faucet + sends still show.
  const CHUNK = 840_000n;
  const LOOKBACK = 86_400_000n; // ~24h
  const earliest = current > LOOKBACK ? current - LOOKBACK : 0n;

  const dogfood = TESTNET_DOGFOOD_EOA.toLowerCase();
  const fromChain: PqActivityItem[] = [];
  const seenTx = new Set<string>();
  const prev = (cached ?? []) as PqActivityItem[];

  async function persist() {
    const byId = new Map<string, PqActivityItem>();
    for (const item of [...fromChain, ...prev]) {
      if (!byId.has(item.id)) byId.set(item.id, item);
    }
    const byTx = new Map<string, PqActivityItem>();
    for (const item of byId.values()) {
      const key = `${item.txHash}:${item.type}`;
      const existing = byTx.get(key);
      if (!existing || (item.amount.includes(".") && item.amount.split(".")[1]?.length === 6)) {
        byTx.set(key, item);
      }
    }
    const merged = [...byTx.values()].sort(
      (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime(),
    );
    await chrome.storage.local.set({ pqActivity: merged.slice(0, 100) });
  }

  let chunks = 0;
  for (let toBlock = current; toBlock > earliest; ) {
    const fromBlock = toBlock > CHUNK ? toBlock - CHUNK : earliest;
    try {
      const [inLogs, outLogs] = await Promise.all([
        client.getLogs({
          address: sbc,
          event: transferEvent,
          args: { to: sa },
          fromBlock,
          toBlock,
        }),
        client.getLogs({
          address: sbc,
          event: transferEvent,
          args: { from: sa },
          fromBlock,
          toBlock,
        }),
      ]);

      let added = 0;
      for (const log of inLogs) {
        if (!log.args.from || log.args.value == null || !log.transactionHash) continue;
        const id = `${log.transactionHash}:in:${log.args.value}`;
        if (seenTx.has(id)) continue;
        seenTx.add(id);
        added++;
        const from = (log.args.from as string).toLowerCase();
        const isFaucet = from === dogfood;
        fromChain.push({
          id,
          type: "receive",
          amount: formatUnits6(log.args.value as bigint),
          chain: "radius",
          counterparty: isFaucet ? "Faucet" : (log.args.from as string),
          txHash: log.transactionHash,
          timestamp: new Date(Number(log.blockNumber)).toISOString(),
          detailUrl: `${RADIUS_TESTNET.explorer}/tx/${log.transactionHash}`,
          asset: "SBC",
          label: isFaucet ? "Funded" : undefined,
        });
      }
      for (const log of outLogs) {
        if (!log.args.to || log.args.value == null || !log.transactionHash) continue;
        const id = `${log.transactionHash}:out:${log.args.value}`;
        if (seenTx.has(id)) continue;
        seenTx.add(id);
        added++;
        fromChain.push({
          id,
          type: "send",
          amount: formatUnits6(log.args.value as bigint),
          chain: "radius",
          counterparty: log.args.to as string,
          txHash: log.transactionHash,
          timestamp: new Date(Number(log.blockNumber)).toISOString(),
          detailUrl: `${RADIUS_TESTNET.explorer}/tx/${log.transactionHash}`,
          asset: "SBC",
        });
      }
      // Paint the UI as soon as the newest chunk finds anything
      if (added > 0) await persist();
    } catch (e) {
      console.warn("[Simple] pollPqActivity chunk failed:", (e as Error).message?.slice(0, 100));
    }
    chunks++;
    // Stop early once we have recent history — don't burn the SW on a full-day scan
    if (fromChain.length > 0 && chunks >= 8) break;
    if (fromBlock === earliest) break;
    toBlock = fromBlock > 0n ? fromBlock - 1n : 0n;
  }

  console.warn(`[Simple] pollPqActivity ${sa}: ${fromChain.length} on-chain transfers (${chunks} chunks)`);
  await persist();
}

// ── Auto-settle ──
let settleInProgress = false;
// Track consolidation failures to avoid retrying every 20s when EIP-3009 isn't supported.
// Resets on account switch or new deposits.
let consolidationSkippedForAddress: string | null = null;
let baseSettleSkippedForAddress: string | null = null;

async function setSettling(status: string | null) {
  if (status) {
    await chrome.storage.local.set({ settling: status });
  } else {
    await chrome.storage.local.remove("settling");
  }
}

async function getKeys(aesKey: JsonWebKey): Promise<DerivedKeys> {
  const { vault } = (await chrome.storage.local.get("vault")) as { vault: VaultCiphertext };
  const mnemonic = await decryptVaultWithKey(vault, aesKey);
  return deriveKeys(mnemonic);
}

async function tryAutoSettle() {
  if (settleInProgress) return;
  await refreshNetworkServices();
  // Base Sepolia → Radius PQ settle is available via settle-test, but the
  // extension auto-settle path still assumes an ECDSA Base SA + mainnet AA.
  // Skip until that path is PQ/Sepolia-aware.
  if (isTestnet()) return;

  settleInProgress = true;

  try {
    const { addresses, pqAddresses, radiusModel } = await chrome.storage.local.get(["addresses", "pqAddresses", "radiusModel"]);
    if (!addresses?.base || !addresses?.radius) return;

    // The settle recipient is the wallet's HOLDING SA. On a post-quantum wallet
    // that's the ML-DSA SA (pqAddresses.radius); the ECDSA addresses.radius is a
    // different account the PQ wallet never shows. Base/EOA stay ECDSA (the
    // settle permit is signed by the ECDSA key). See #203.
    const pqMain = radiusModel === "mldsa87" && !!pqAddresses?.radius;
    const radiusHolding = (pqMain ? pqAddresses.radius : addresses.radius) as string;

    const { aesKey } = await chrome.storage.session.get("aesKey");
    if (!aesKey) return;

    // Check pending cross-chain settle orders (clear stale ones older than 10 minutes)
    let { pendingSettle } = await chrome.storage.local.get("pendingSettle");
    if (pendingSettle?.orderId && pendingSettle.ts && Date.now() - pendingSettle.ts > 600_000) {
      console.warn("[Simple] Clearing stale pendingSettle (>10 min old)");
      await chrome.storage.local.remove("pendingSettle");
      pendingSettle = null;
    }
    if (pendingSettle?.orderId) {
      try {
        const status = await checkSettleStatus(pendingSettle.orderId);
        console.log("[Simple] Settle status:", status.status, status.message);
        if (status.status === "done") {
          await chrome.storage.local.remove("pendingSettle");
          pollBalance();
          pollActivity();
        } else if (status.status === "error") {
          console.warn("[Simple] Settle failed:", status.message);
          await chrome.storage.local.remove("pendingSettle");
        }
        if (status.status === "settling" || status.status === "pending") {
          await setSettling("processing");
          return;
        }
      } catch (e) {
        console.warn("[Simple] checkSettleStatus error:", e);
      }
    }

    // Consolidate EOA Radius SBC → SimpleAccount.
    // Only for ECDSA wallets: the consolidation UserOp is submitted from the
    // ECDSA SA, which isn't the holding account on a PQ wallet. PQ wallets
    // receive on Radius directly into the ML-DSA SA, so there's no EOA float to
    // sweep via this path.
    if (!pqMain && consolidationSkippedForAddress !== addresses.radius) {
      let settleKeys: DerivedKeys | null = null;
      try {
        settleKeys = await getKeys(aesKey);
        await setSettling("processing");
        const result = await consolidateEoaToSimpleAccount(settleKeys.evmPrivateKeyHex, addresses.radius, RELAY_URL_RADIUS);

        if (result.ok && result.amount !== "0.00") {
          console.warn("[Simple] Consolidated $" + result.amount, "tx:", result.txHash);
          pollBalance();
        } else if (!result.ok) {
          // Permanent failure — stop retrying for this address until account switch
          if (result.error?.includes("No relay URL") || result.error?.includes("reverted")) {
            consolidationSkippedForAddress = addresses.radius;
            console.warn("[Simple] Consolidation failed permanently, won't retry:", result.error?.slice(0, 80));
          }
        }
      } catch (e) {
        console.warn("[Simple] Consolidation error:", e);
      } finally {
        if (settleKeys) zeroKeys(settleKeys);
      }
    }

    // Step 2: Check for unsettled stablecoins on Base → settle to Radius
    const { pendingSettle: currentSettle } = await chrome.storage.local.get("pendingSettle");
    if (!currentSettle?.orderId && baseSettleSkippedForAddress !== addresses.eoa) {
      let baseKeys: DerivedKeys | null = null;
      try {
        baseKeys = await getKeys(aesKey);
        const { getUnsettledBalance, settleToRadius } = await import("@simple/core");
        const unsettled = await getUnsettledBalance(addresses.eoa);

        if (unsettled.tokens.length > 0 && parseFloat(unsettled.totalUsd) > 0.001) {
          // Sort by USD value (not raw balance — SBC is 18 decimals vs USDC 6)
          const sorted = unsettled.tokens.sort(
            (a, b) => parseFloat(b.usdAmount) - parseFloat(a.usdAmount),
          );
          const biggest = sorted[0];
          const usdAmount = parseFloat(biggest.usdAmount);

          if (usdAmount >= 0.01) {
            await setSettling("processing");
            console.warn(`[Simple] Settling $${biggest.usdAmount} ${biggest.symbol} from Base → Radius`);

            const RELAY_URL_BASE = `${RELAY_URL}/rpc/base`;
            const result = await settleToRadius(
              baseKeys.evmPrivateKeyHex,
              radiusHolding,
              biggest.symbol,
              usdAmount,
              RELAY_URL_BASE,
            );

            if (result.ok && result.orderId) {
              await chrome.storage.local.set({ pendingSettle: { orderId: result.orderId, ts: Date.now() } });
              console.warn("[Simple] Base settle submitted, orderId:", result.orderId);
            } else if (!result.ok) {
              console.warn("[Simple] Base settle failed:", result.error?.slice(0, 120));
              // Don't retry on permanent failures
              baseSettleSkippedForAddress = addresses.eoa;
            }
          }
        }
      } catch (e) {
        console.warn("[Simple] Base settle error:", e);
        baseSettleSkippedForAddress = addresses.eoa;
      } finally {
        if (baseKeys) zeroKeys(baseKeys);
      }
    }

    await setSettling(null);
    pollBalance();
  } catch (e) {
    console.warn("[Simple] Auto-settle error:", e);
    await setSettling(null);
  } finally {
    settleInProgress = false;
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

  const { addresses, pqAddresses, radiusModel } = await chrome.storage.local.get(["addresses", "pqAddresses", "radiusModel"]);
  if (!addresses?.eoa) return { ok: false, error: "No wallet found" };

  // The signer is always the ECDSA auth key (addresses.eoa). For a post-quantum
  // wallet the directory stores the ML-DSA SA as the holding address (where @name
  // resolves to), while the auth EOA proves ownership. Message shape mirrors the
  // directory worker's PQ branch.
  const walletAddress = addresses.eoa as string;
  const pqMain = radiusModel === "mldsa87" && !!pqAddresses?.radius;
  const holdingAddress = pqMain ? (pqAddresses.radius as string) : walletAddress;
  const message = pqMain
    ? `Register @${username} for ${walletAddress} holding ${holdingAddress}`
    : `Register @${username} for ${walletAddress}`;
  const signature = await signMessageInternal(message);

  try {
    const directoryUrl = servicesForNetwork(ACTIVE_NETWORK).directory;
    const regBody: Record<string, unknown> = { username, walletAddress, signature };
    if (pqMain) { regBody.model = "mldsa87"; regBody.holdingAddress = holdingAddress; }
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
    const { username, addresses, pqAddresses, radiusModel } = await chrome.storage.local.get(["username", "addresses", "pqAddresses", "radiusModel"]);
    if (!username || !addresses?.eoa) return;

    // For post-quantum wallets, @name resolves to the ML-DSA SA (holding address),
    // not the auth EOA. Compare against the expected destination for the model.
    const pqMain = radiusModel === "mldsa87" && !!pqAddresses?.radius;
    const expectedDest = (pqMain ? (pqAddresses.radius as string) : (addresses.eoa as string)).toLowerCase();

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
    relayUrl: RELAY_URL_RADIUS,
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
 * require a secp256k1 signer. On testnet the PQ SA is the balance account of
 * record in the extension UI; explorers should be opened at that SA address
 * (activity detailUrl → testnet.radiustech.xyz).
 */
async function dappAccountAddress(): Promise<string | null> {
  const { addresses } = await chrome.storage.local.get("addresses");
  return addresses?.eoa ?? null;
}

/** Radius SBC — the only token the relay will sponsor on mainnet. */
const RADIUS_SBC = "0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb".toLowerCase();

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
      error: "Simple only sponsors SBC token calls (no native RUSD value). Use an SBC transfer.",
    };
  }
  if (to !== RADIUS_SBC) {
    return {
      ok: false,
      error: "Simple only sponsors calls to the SBC token on Radius. Arbitrary contracts are not gas-sponsored.",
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
  const formatUsd = (raw: bigint) => {
    const whole = raw / 1_000_000n;
    const frac = (raw % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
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
      // Simple executes dApp transactions as sponsored UserOps from the Radius
      // SimpleAccount. The post-quantum testnet uses a different (ML-DSA-87)
      // account + submitter path, so reject there rather than sign on the wrong net.
      if (isTestnet()) {
        throw Object.assign(
          new Error("eth_sendTransaction is not supported on the post-quantum testnet yet"),
          { code: 4200 },
        );
      }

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

      // Post-quantum mainnet wallet: execute the (SBC) call from the ML-DSA SA
      // as a gasless sponsored UserOp. The invisible ECDSA auth key signs the
      // relay request; the ML-DSA key signs the userOpHash.
      if (await isPqActive()) {
        const { vault } = (await chrome.storage.local.get("vault")) as { vault?: VaultCiphertext };
        if (!vault) throw Object.assign(new Error("No wallet"), { code: 4100 });
        const mnemonic = await decryptVaultWithKey(vault, aesKey!);
        const wallet = await createPqWallet({ seed: pqSeedFromMnemonic(mnemonic), net: RADIUS_MAINNET });
        const keys = deriveKeys(mnemonic);
        try {
          const result = await pqSendSponsored({
            net: RADIUS_MAINNET,
            signer: { smartAccount: wallet.smartAccount, publicKey: wallet.publicKey, secretKey: wallet.secretKey },
            authKey: keys.evmPrivateKeyHex as Hex,
            calls: [{
              to: tx.to as Hex,
              data: (tx.data ?? "0x") as Hex,
              value: tx.value ? BigInt(tx.value) : 0n,
            }],
          });
          resetAutoLockTimer();
          pollBalance();
          void pollActivity();
          if (result.txHash) return result.txHash;
          return result.userOpHash;
        } finally {
          zeroKeys(keys);
        }
      }

      const keys = await getUnlockedKeys();
      try {
        const result = await sendUserOp(
          keys.evmPrivateKeyHex,
          [{
            to: tx.to as Hex,
            data: (tx.data ?? "0x") as Hex,
            value: tx.value ? BigInt(tx.value) : 0n,
          }],
          RELAY_URL_RADIUS,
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
      // Accept the active network's chain, or the other Radius net (auto-switch).
      if (wanted === chain.chainIdHex.toLowerCase()) return null;
      if (wanted === "0xb0a1f") {
        // dApp asked for mainnet
        if (ACTIVE_NETWORK !== "mainnet") await handleSetNetwork("mainnet");
        return null;
      }
      if (wanted === "0x11a98") {
        if (ACTIVE_NETWORK !== "testnet") await handleSetNetwork("testnet");
        return null;
      }
      throw Object.assign(
        new Error(`Simple only supports Radius (mainnet 723487 / testnet 72344), got ${chainId}`),
        { code: 4902 },
      );
    }

    case "wallet_addEthereumChain": {
      // Allow adding either Radius net; switch to it.
      const [{ chainId }] = (params as [{ chainId?: string }] ) ?? [{}];
      if (!chainId) {
        throw Object.assign(new Error("Simple only supports Radius"), { code: 4902 });
      }
      return handleDappRequest("wallet_switchEthereumChain", [{ chainId }], origin);
    }

    // Read-only RPC methods — proxy to the active Radius network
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
