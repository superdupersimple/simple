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

// The relay Worker URL — proxies to the AA paymaster/bundler, keeps API keys server-side.
const RELAY_URL = "https://relay.superdupersimple.com";
const RELAY_URL_RADIUS = `${RELAY_URL}/rpc/radius`;

const AUTO_LOCK_MS = 5 * 60 * 1000; // 5 minutes
const AUTO_LOCK_ALARM = "simple-auto-lock";

// Patch globalThis.fetch so viem's http() transports get auth headers on relay requests.
// Pass the original fetch to avoid infinite recursion.
const _originalFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = createSignedFetch(RELAY_URL, _originalFetch);

export default defineBackground(() => {
  console.log("[Simple] Background service worker started");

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
        pollBalance();
        pollActivity();
        return false;

      case "GET_ACTIVITY":
        handleGetActivity().then(sendResponse);
        return true;

      case "ACTIVITY":
        resetAutoLockTimer();
        return false;

      case "POPUP_OPENED":
        chrome.action.setBadgeText({ text: "" });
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

// ── CREATE_WALLET ──
async function handleCreateWallet(password: string) {
  if (!password || password.length < 12) {
    return { ok: false, error: "Password must be at least 12 characters" };
  }

  const { vault: existing } = await chrome.storage.local.get("vault");
  if (existing && typeof existing.ct === "string") {
    return { ok: false, error: "Wallet already exists" };
  }

  const mnemonic = createMnemonic();
  const keys = deriveKeys(mnemonic);

  try {
    const addresses = await deriveAddresses(keys.evmPrivateKeyHex);
    const { vault, aesKeyExported } = await encryptVault(mnemonic, password);

    await chrome.storage.local.set({
      vault,
      addresses,
      balance: "0.00",
    });

    await chrome.storage.session.set({ aesKey: aesKeyExported, tempMnemonic: mnemonic });
    setSignedFetchConfig(buildSignedFetchConfig(keys.evmPrivateKeyHex, addresses.eoa));
    resetAutoLockTimer();

    pollBalance();
    pollActivity();
    tryAutoSettle();

    // Fire-and-forget: fund the new wallet via lighthouse
    requestLighthouseFunding(addresses.eoa);

    return { ok: true, addresses };
  } finally {
    zeroKeys(keys);
  }
}

/** Request $0.11 SBC from the lighthouse for a new wallet. Fire-and-forget — failures are logged but don't block. */
function requestLighthouseFunding(eoaAddress: string) {
  _originalFetch(`${LIGHTHOUSE_URL}/fund`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ address: eoaAddress }),
  })
    .then((r) => r.json())
    .then((res: unknown) => {
      const result = res as { ok?: boolean; reason?: string };
      if (result.ok) {
        console.warn("[Simple] Lighthouse funded new wallet");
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

  const { vault: existing } = await chrome.storage.local.get("vault");
  if (existing && typeof existing.ct === "string") {
    return { ok: false, error: "Wallet already exists" };
  }

  const trimmed = mnemonic.trim();
  const keys = deriveKeys(trimmed);

  try {
    const addresses = await deriveAddresses(keys.evmPrivateKeyHex);
    const { vault, aesKeyExported } = await encryptVault(trimmed, password);

    await chrome.storage.local.set({
      vault,
      addresses,
      balance: "0.00",
    });

    await chrome.storage.session.set({ aesKey: aesKeyExported });
    setSignedFetchConfig(buildSignedFetchConfig(keys.evmPrivateKeyHex, addresses.eoa));
    resetAutoLockTimer();

    pollBalance();
    pollActivity();
    tryAutoSettle();

    return { ok: true, addresses };
  } finally {
    zeroKeys(keys);
  }
}

// ── UNLOCK (with brute-force protection) ──
async function handleUnlock(password: string) {
  const { vault } = (await chrome.storage.local.get("vault")) as {
    vault?: VaultCiphertext;
  };
  if (!vault) return { ok: false, error: "No wallet found" };

  // Check lockout state
  const lockout = await getLockout();
  const decision = canAttempt(lockout, Date.now());

  if (decision.wipe) {
    await chrome.storage.local.remove(["vault", "balance", "addresses", "activity", "settling", "pendingSettle", "pendingSend", "lockout"]);
    await chrome.storage.session.remove("aesKey");
    setSignedFetchConfig(null);
    return { ok: false, error: "Too many failed attempts. Wallet wiped for security." };
  }

  if (!decision.allowed) {
    const secs = Math.ceil((decision.retryAfterMs ?? 0) / 1000);
    return { ok: false, error: `Too many attempts. Try again in ${secs}s.` };
  }

  try {
    const { mnemonic, aesKeyExported } = await decryptVault(vault, password);
    const keys = deriveKeys(mnemonic);

    try {
      await chrome.storage.session.set({ aesKey: aesKeyExported });
      await setLockout(recordSuccess());
      resetAutoLockTimer();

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
      pollActivity();
      tryAutoSettle();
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
      await chrome.storage.local.remove(["vault", "balance", "addresses", "activity", "settling", "pendingSettle", "pendingSend", "lockout"]);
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
  const { vault, balance, addresses, activity, settling, pendingSend, username, paylinkHolds } = await chrome.storage.local.get([
    "vault",
    "balance",
    "addresses",
    "activity",
    "settling",
    "pendingSend",
    "username",
    "paylinkHolds",
  ]);

  const validVault = vault && typeof vault.ct === "string";
  if (vault && !validVault) {
    await chrome.storage.local.remove(["vault", "balance", "addresses"]);
  }

  const { aesKey } = await chrome.storage.session.get("aesKey");
  return {
    hasWallet: !!validVault,
    isUnlocked: !!aesKey,
    balance: validVault ? (balance ?? "0.00") : "0.00",
    addresses: validVault ? (addresses ?? null) : null,
    activity: validVault ? (activity ?? []) : [],
    settling: validVault ? (settling ?? null) : null,
    pendingSend: validVault ? (pendingSend ?? null) : null,
    username: validVault ? (username ?? undefined) : undefined,
    paylinkHolds: validVault ? (paylinkHolds ?? "0") : "0",
  };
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

// ── Balance polling ──
async function pollBalance() {
  try {
    const { addresses } = await chrome.storage.local.get("addresses");
    if (!addresses?.radius) return;

    // One balance = lighthouse displayTotal (SA + EOA float as a single number).
    // Do not surface SA/EOA as two balances in the UI.
    let balance = await getDisplayBalance(addresses.radius);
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
  } catch (e) {
    console.warn("[Simple] Balance poll failed:", e);
  }
}

// ── Activity polling ──
async function pollActivity() {
  try {
    const { addresses, activity: cachedActivity } = await chrome.storage.local.get([
      "addresses",
      "activity",
    ]);
    if (!addresses?.radius) return;

    // Pass Kernel Base address as baseAddress — never the Radius EOA (#174).
    // Corrupt Activity amounts were sticky when EOA was wrongly used as Base
    // and when chrome.storage cache outranked fresh Brale amount_raw.
    const items = await getActivity(
      addresses.radius,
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
  settleInProgress = true;

  try {
    const { addresses } = await chrome.storage.local.get("addresses");
    if (!addresses?.base || !addresses?.radius) return;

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

    // Consolidate EOA Radius SBC → SimpleAccount
    // Skip if we already know this address can't consolidate (no EIP-3009)
    if (consolidationSkippedForAddress !== addresses.radius) {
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
              addresses.radius,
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

const SIMPLE_DIRECTORY_URL = "https://directory.superdupersimple.com";
const LIGHTHOUSE_URL = "https://api.superdupersimple.com";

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

  const walletAddress = addresses.eoa as string;
  const message = `Register @${username} for ${walletAddress}`;
  const signature = await signMessageInternal(message);

  try {
    const res = await _originalFetch(`${SIMPLE_DIRECTORY_URL}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, walletAddress, signature }),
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

    const res = await _originalFetch(`${SIMPLE_DIRECTORY_URL}/resolve/${encodeURIComponent(username)}`);
    if (res.ok) {
      const data = await res.json() as { routes?: { destination: string }[] };
      const dest = data.routes?.[0]?.destination?.toLowerCase();
      if (dest === addresses.eoa.toLowerCase()) return; // correct — nothing to do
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

/** Handle a dApp JSON-RPC request from the content script */
async function handleDappRequest(
  method: string,
  params: unknown,
  origin: string,
): Promise<unknown> {
  const { addresses } = await chrome.storage.local.get("addresses");
  const { aesKey } = await chrome.storage.session.get("aesKey");
  const isUnlocked = !!aesKey;
  const eoaAddress = addresses?.eoa;

  switch (method) {
    case "eth_requestAccounts": {
      // If already unlocked and already connected, return immediately
      if (isUnlocked && eoaAddress) {
        const connected = await getConnectedOrigins();
        if (connected.has(origin)) {
          return [eoaAddress];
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
      const { addresses: postAddrs } = await chrome.storage.local.get("addresses");
      const { aesKey: postKey } = await chrome.storage.session.get("aesKey");
      if (!postKey || !postAddrs?.eoa) {
        throw Object.assign(new Error("Wallet is locked"), { code: 4100 });
      }

      const connected = await getConnectedOrigins();
      connected.add(origin);
      await saveConnectedOrigins(connected);
      return [postAddrs.eoa];
    }

    case "eth_accounts": {
      if (!isUnlocked || !eoaAddress) return [];
      const connected = await getConnectedOrigins();
      return connected.has(origin) ? [eoaAddress] : [];
    }

    case "eth_chainId":
      return "0xb0a1f"; // Radius: 723487

    case "net_version":
      return "723487";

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

    case "wallet_switchEthereumChain": {
      const [{ chainId }] = params as [{ chainId: string }];
      if (chainId !== "0xb0a1f") {
        throw Object.assign(new Error("Simple only supports Radius (chainId 723487)"), { code: 4902 });
      }
      return null;
    }

    case "wallet_addEthereumChain": {
      throw Object.assign(new Error("Simple only supports Radius"), { code: 4902 });
    }

    // Read-only RPC methods — proxy to Radius
    case "eth_blockNumber":
    case "eth_getBalance":
    case "eth_getCode":
    case "eth_getTransactionCount":
    case "eth_getTransactionByHash":
    case "eth_getTransactionReceipt":
    case "eth_call":
    case "eth_estimateGas":
    case "eth_gasPrice": {
      const res = await fetch("https://rpc.radiustech.xyz", {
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
