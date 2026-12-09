import { useState, useEffect, useCallback } from "react";
import { Home } from "./screens/Home";
import { Send } from "./screens/Send";
import { Receive } from "./screens/Receive";
import { Settings } from "./screens/Settings";
import { Onboarding } from "./screens/Onboarding";
import { Unlock } from "./screens/Unlock";
import { Approve } from "./screens/Approve";

export type Screen = "onboarding" | "unlock" | "home" | "send" | "receive" | "approve" | "settings";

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

interface AppState {
  hasWallet: boolean;
  isUnlocked: boolean;
  balance: string;
  addresses: { radius: string; base: string; eoa: string; accountModel?: string } | null;
  activity: ActivityItem[];
  settling: string | null;
  pendingSend: { userOpHash: string; to: string; amount: string } | null;
  username?: string;
  paylinkHolds?: string;
  network?: "mainnet" | "testnet";
  accountModel?: string;
}

export function App() {
  const [screen, setScreen] = useState<Screen>("home");
  const [state, setState] = useState<AppState | null>(null);

  const refreshState = useCallback((): Promise<AppState> => {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage({ type: "GET_STATE" }, (s: AppState) => {
        setState(s);
        resolve(s);
      });
    });
  }, []);

  const refreshBalance = useCallback(() => {
    chrome.runtime.sendMessage({ type: "REFRESH_BALANCE" }, () => {
      chrome.runtime.sendMessage({ type: "GET_STATE" }, (s: AppState) => {
        if (s) setState(s);
      });
    });
    // Activity scan can land mid-flight via storage — pull again shortly
    window.setTimeout(() => {
      chrome.runtime.sendMessage({ type: "GET_STATE" }, (s: AppState) => {
        if (s) setState(s);
      });
    }, 1500);
    window.setTimeout(() => {
      chrome.runtime.sendMessage({ type: "GET_STATE" }, (s: AppState) => {
        if (s) setState(s);
      });
    }, 4000);
  }, []);

  // Report user activity for auto-lock timer
  const reportActivity = useCallback(() => {
    chrome.runtime.sendMessage({ type: "ACTIVITY" });
  }, []);

  // Check for pending dApp approvals on mount (or if opened via ?approve=1)
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const isApprovalWindow = params.get("approve") === "1";

    chrome.runtime.sendMessage({ type: "GET_PENDING_APPROVAL" }, (res: unknown) => {
      if (res) setScreen("approve");
      else if (isApprovalWindow) {
        // Opened as a fallback window but approval was already handled — close
        window.close();
      }
    });

    // Side panel stays mounted — listen for new approvals arriving (#54)
    const listener = (msg: Record<string, unknown>) => {
      if (msg.type === "APPROVAL_PENDING") {
        setScreen("approve");
      }
    };
    chrome.runtime.onMessage.addListener(listener);
    return () => chrome.runtime.onMessage.removeListener(listener);
  }, []);

  useEffect(() => {
    refreshState();
    refreshBalance();
    reportActivity();
    chrome.runtime.sendMessage({ type: "POPUP_OPENED" });

    const listener = (changes: Record<string, chrome.storage.StorageChange>) => {
      if (changes.network) {
        // Stay on home if unlocked — dual wallets share one session
        void refreshState().then((s) => {
          if (!s.hasWallet) setScreen("onboarding");
          else setScreen("home");
        });
        return;
      }
      if (
        changes.balance ||
        changes.pqBalance ||
        changes.activity ||
        changes.pqActivity ||
        changes.settling ||
        changes.pendingSend
      ) {
        // Always re-fetch full state so testnet pqActivity can't get stuck empty
        void refreshState();
      }
    };
    chrome.storage.local.onChanged.addListener(listener);

    // Report activity on user interactions
    const activityHandler = () => reportActivity();
    document.addEventListener("click", activityHandler);
    document.addEventListener("keydown", activityHandler);

    // Heartbeat: periodically check if the wallet is still unlocked.
    // MV3 service workers can restart at any time, potentially losing
    // session storage (aesKey). Detect this early so the user sees the
    // Unlock screen instead of a confusing "Wallet is locked" error mid-flow.
    const heartbeat = setInterval(() => {
      chrome.runtime.sendMessage({ type: "GET_STATE" }, (s: AppState) => {
        if (s && !s.isUnlocked) {
          setState((prev) => prev ? { ...prev, isUnlocked: false } : prev);
        }
      });
    }, 15_000);

    return () => {
      chrome.storage.local.onChanged.removeListener(listener);
      document.removeEventListener("click", activityHandler);
      document.removeEventListener("keydown", activityHandler);
      clearInterval(heartbeat);
    };
  }, [refreshState, refreshBalance, reportActivity]);

  if (state === null) {
    return (
      <div className="flex items-center justify-center h-screen">
        <div className="w-6 h-6 border-2 border-accent border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  if (!state.hasWallet) {
    return (
      <Onboarding
        onCreated={async () => {
          await refreshState();
          // Check if a dApp triggered this popup
          chrome.runtime.sendMessage({ type: "GET_PENDING_APPROVAL" }, (res: unknown) => {
            if (res) setScreen("approve");
            else setScreen("home");
          });
        }}
      />
    );
  }

  if (!state.isUnlocked) {
    return (
      <Unlock
        onUnlocked={async () => {
          await refreshState();
          // Check if a dApp is waiting for approval (e.g. user clicked connect while locked)
          chrome.runtime.sendMessage({ type: "GET_PENDING_APPROVAL" }, (res: unknown) => {
            if (res) setScreen("approve");
            else setScreen("home");
          });
        }}
        onReset={async () => {
          await refreshState();
        }}
      />
    );
  }

  switch (screen) {
    case "approve":
      return <Approve onDone={() => setScreen("home")} />;
    case "send":
      return (
        <Send
          balance={state.balance}
          onBack={() => setScreen("home")}
          onSent={async () => {
            await refreshState();
            setScreen("home");
          }}
          onLocked={() => {
            setState((prev) => prev ? { ...prev, isUnlocked: false } : prev);
          }}
        />
      );
    case "receive":
      return <Receive addresses={state.addresses} onBack={() => setScreen("home")} />;
    case "settings":
      return (
        <Settings
          username={state.username}
          onBack={() => setScreen("home")}
          onSignOut={() => {
            chrome.runtime.sendMessage({ type: "SIGN_OUT" }, async () => {
              await refreshState();
              setScreen("onboarding");
            });
          }}
          onUsernameChanged={async () => {
            await refreshState();
          }}
        />
      );
    default:
      return (
        <Home
          balance={state.balance}
          paylinkHolds={state.paylinkHolds}
          activity={state.activity ?? []}
          settling={state.settling}
          username={state.username}
          network={state.network}
          onNavigate={setScreen}
          onRefresh={refreshBalance}
        />
      );
  }
}
