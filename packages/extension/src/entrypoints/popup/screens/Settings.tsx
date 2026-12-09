import { useState, useCallback, useEffect, useRef } from "react";
import { ArrowLeft, LogOut, Loader2, Check, AlertCircle, Bot, ArrowDownToLine, Plus, Copy, Link2, Shield, ShieldAlert, ChevronDown, ChevronUp, Clock, Ban, PanelRight, Minimize2, MessageSquare, Camera, X, Globe, Atom } from "lucide-react";

const USERNAME_REGEX = /^[a-z0-9_]+$/;
const USERNAME_MIN = 3;
const USERNAME_MAX = 20;

function validateUsername(value: string): string | null {
  if (value.length < USERNAME_MIN) return `At least ${USERNAME_MIN} characters`;
  if (value.length > USERNAME_MAX) return `At most ${USERNAME_MAX} characters`;
  if (!USERNAME_REGEX.test(value)) return "Lowercase letters, numbers, and underscores only";
  return null;
}

type SaveState = "idle" | "saving" | "success" | "error";

export function Settings({
  username,
  onBack,
  onSignOut,
  onUsernameChanged,
}: {
  username?: string;
  onBack: () => void;
  onSignOut: () => void;
  onUsernameChanged: () => void;
}) {
  const [usernameInput, setUsernameInput] = useState(username ?? "");
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [errorMsg, setErrorMsg] = useState("");

  const validationError = usernameInput ? validateUsername(usernameInput) : null;
  const hasChanged = usernameInput !== (username ?? "");
  const canSave = usernameInput.length >= USERNAME_MIN && !validationError;

  const handleSave = useCallback(async () => {
    if (!canSave) return;
    setSaveState("saving");
    setErrorMsg("");

    chrome.runtime.sendMessage(
      { type: "REGISTER_USERNAME", username: usernameInput },
      (res: { ok: boolean; error?: string }) => {
        if (res?.ok) {
          setSaveState("success");
          onUsernameChanged();
          setTimeout(() => setSaveState("idle"), 2000);
        } else {
          setSaveState("error");
          setErrorMsg(res?.error ?? "Could not register — try again later");
        }
      },
    );
  }, [canSave, usernameInput, onUsernameChanged]);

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
        <h1 className="text-lg font-semibold">Settings</h1>
      </div>

      <div className="flex-1 px-6 pt-6 space-y-8 overflow-y-auto">
        {/* Username */}
        <div>
          <label className="block text-sm font-medium text-text-secondary mb-2">
            Username
          </label>
          <div className="relative">
            <span className="absolute left-4 top-1/2 -translate-y-1/2 text-sm font-medium text-text-secondary">
              @
            </span>
            <input
              type="text"
              placeholder="choose a username"
              value={usernameInput}
              onChange={(e) => {
                setUsernameInput(e.target.value.toLowerCase().slice(0, USERNAME_MAX));
                setSaveState("idle");
                setErrorMsg("");
              }}
              disabled={saveState === "saving"}
              className="w-full pl-9 pr-4 py-3 bg-surface border border-border rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-accent/30 focus:border-accent transition-all"
            />
          </div>

          {usernameInput && validationError && (
            <p className="text-xs text-danger mt-1.5 px-1">{validationError}</p>
          )}

          {saveState === "success" && (
            <p className="text-xs text-green-600 mt-1.5 px-1 flex items-center gap-1">
              <Check size={12} /> Registered as @{usernameInput}
            </p>
          )}
          {saveState === "error" && (
            <p className="text-xs text-danger mt-1.5 px-1 flex items-center gap-1">
              <AlertCircle size={12} /> {errorMsg}
            </p>
          )}

          {username && saveState !== "success" && (
            <p className="text-xs text-text-secondary mt-1.5 px-1">
              Registered as @{username}
            </p>
          )}

          {canSave && (
            <button
              onClick={handleSave}
              disabled={saveState === "saving"}
              className="mt-3 w-full py-2.5 bg-[rgb(var(--color-text))] text-white rounded-xl font-medium text-sm disabled:opacity-40 hover:opacity-90 transition-opacity active:scale-[0.98]"
            >
              {saveState === "saving" ? (
                <span className="flex items-center justify-center gap-2">
                  <Loader2 size={14} className="animate-spin" />
                  Registering…
                </span>
              ) : (
                "Save Username"
              )}
            </button>
          )}
        </div>

        {/* Network — mainnet (real money) vs post-quantum testnet */}
        <NetworkSection />

        {/* Display Mode — side panel vs popup (#54) */}
        <DisplayModeToggle />

        {/* Agent Budget */}
        <AgentBudgetSection />

        {/* Grant Management */}
        <GrantManagementSection />

        {/* Paylink Creation */}
        <PaylinkSection />

        {/* Approval Notifications */}
        <ApprovalNotificationsSection />

        {/* Feedback */}
        <FeedbackSection />

        {/* Sign out */}
        <div>
          <button
            onClick={onSignOut}
            className="w-full flex items-center gap-3 py-3 px-4 bg-surface border border-border rounded-xl hover:bg-gray-100 transition-colors active:scale-[0.98]"
          >
            <LogOut size={16} className="text-text-secondary" />
            <span className="text-sm font-medium">Sign Out</span>
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Network Section — mainnet vs post-quantum testnet ──
// Mainnet is the default (real money, ECDSA). Testnet is the post-quantum
// dogfood: ML-DSA-87 smart accounts on Radius testnet (chain 72344). Switching
// is a deliberate, confirmed action and stores a preference the background reads.

type NetworkName = "mainnet" | "testnet";

function NetworkSection() {
  const [network, setNetwork] = useState<NetworkName>("mainnet");
  const [confirming, setConfirming] = useState(false);

  useEffect(() => {
    chrome.storage.local.get("network", ({ network }) => {
      setNetwork(network === "testnet" ? "testnet" : "mainnet");
    });
  }, []);

  const apply = useCallback((next: NetworkName) => {
    chrome.runtime.sendMessage({ type: "SET_NETWORK", network: next }, () => {
      setNetwork(next);
      setConfirming(false);
      // Background locks the session — parent App will show Unlock/Onboarding
      // for the selected network's vault.
    });
  }, []);

  const handleSelect = useCallback((next: NetworkName) => {
    if (next === network) return;
    if (next === "testnet") {
      setConfirming(true); // require explicit confirm before leaving mainnet
      return;
    }
    apply(next);
  }, [network, apply]);

  return (
    <div>
      <label className="block text-sm font-medium text-text-secondary mb-2">
        Network
      </label>
      <div className="flex gap-2">
        <button
          onClick={() => handleSelect("mainnet")}
          className={`flex-1 flex items-center justify-center gap-2 py-3 rounded-xl text-sm font-medium transition-all active:scale-[0.98] ${
            network === "mainnet"
              ? "bg-[rgb(var(--color-text))] text-white"
              : "bg-surface border border-border text-text-secondary hover:bg-gray-100"
          }`}
        >
          <Globe size={16} />
          Mainnet
        </button>
        <button
          onClick={() => handleSelect("testnet")}
          className={`flex-1 flex items-center justify-center gap-2 py-3 rounded-xl text-sm font-medium transition-all active:scale-[0.98] ${
            network === "testnet"
              ? "bg-[rgb(var(--color-text))] text-white"
              : "bg-surface border border-border text-text-secondary hover:bg-gray-100"
          }`}
        >
          <Atom size={16} />
          Testnet
        </button>
      </div>
      <p className="text-xs text-text-secondary mt-1.5 px-1">
        {network === "testnet"
          ? "Post-quantum testnet view — same recovery phrase, ML-DSA-87 SA. Play money."
          : "Mainnet view — real money. Same recovery phrase also has a testnet PQ wallet."}
      </p>

      {confirming && (
        <div className="mt-2 bg-surface border border-amber-200 rounded-xl p-3 space-y-2">
          <p className="text-xs text-text-secondary">
            Switch to the <span className="font-medium">post-quantum testnet</span> view?
            You stay signed in — same password and recovery phrase, separate play-money
            balance on Radius testnet (ML-DSA-87).
          </p>
          <div className="flex gap-2">
            <button
              onClick={() => apply("testnet")}
              className="flex-1 py-2 bg-[rgb(var(--color-text))] text-white rounded-lg text-xs font-medium hover:opacity-90"
            >
              Switch to Testnet
            </button>
            <button
              onClick={() => setConfirming(false)}
              className="px-3 py-2 bg-surface border border-border rounded-lg text-xs hover:bg-gray-100"
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// ── Display Mode Toggle — side panel vs popup (#54) ──

function DisplayModeToggle() {
  const [mode, setMode] = useState<"panel" | "popup">("panel");
  const [switched, setSwitched] = useState<"panel" | "popup" | null>(null);

  useEffect(() => {
    chrome.storage.local.get("displayMode", ({ displayMode }) => {
      setMode(displayMode === "popup" ? "popup" : "panel");
    });
  }, []);

  const handleSwitch = useCallback(async (newMode: "panel" | "popup") => {
    if (newMode === mode) return;

    // Save preference and tell background to reconfigure
    await chrome.storage.local.set({ displayMode: newMode });
    chrome.runtime.sendMessage({ type: "SET_DISPLAY_MODE", mode: newMode });
    setMode(newMode);
    setSwitched(newMode);

    // Auto-close after a moment so the next icon click uses the new mode
    setTimeout(() => window.close(), 1200);
  }, [mode]);

  return (
    <div>
      <label className="block text-sm font-medium text-text-secondary mb-2">
        Display
      </label>

      {switched ? (
        <div className="flex items-center gap-2 py-3 px-4 bg-green-50 border border-green-200 rounded-xl animate-pulse">
          <Check size={16} className="text-green-600" />
          <span className="text-sm font-medium text-green-700">
            Switched to {switched === "panel" ? "side panel" : "popup"} — reopening…
          </span>
        </div>
      ) : (
        <>
          <div className="flex gap-2">
            <button
              onClick={() => handleSwitch("panel")}
              className={`flex-1 flex items-center justify-center gap-2 py-3 rounded-xl text-sm font-medium transition-all active:scale-[0.98] ${
                mode === "panel"
                  ? "bg-[rgb(var(--color-text))] text-white"
                  : "bg-surface border border-border text-text-secondary hover:bg-gray-100"
              }`}
            >
              <PanelRight size={16} />
              Side Panel
            </button>
            <button
              onClick={() => handleSwitch("popup")}
              className={`flex-1 flex items-center justify-center gap-2 py-3 rounded-xl text-sm font-medium transition-all active:scale-[0.98] ${
                mode === "popup"
                  ? "bg-[rgb(var(--color-text))] text-white"
                  : "bg-surface border border-border text-text-secondary hover:bg-gray-100"
              }`}
            >
              <Minimize2 size={16} />
              Popup
            </button>
          </div>
          <p className="text-xs text-text-secondary mt-1.5 px-1">
            {mode === "panel" ? "Opens as a sidebar — stays open while you browse." : "Opens as a dropdown — classic wallet style."}
          </p>
        </>
      )}
    </div>
  );
}

// ── Agent Budget Section ──
// The user sets a budget. Agents generate their own wallets and fund from the escrow.
// No private keys are shared.

interface BudgetState {
  hasBudget: boolean;
  budget?: string;        // remaining budget in display format e.g. "0.50"
  budgetRaw?: string;     // raw amount string from lighthouse
  agentsFunded?: number;
  sponsor?: string;       // parent SA address used as sponsor
  claimId?: string;       // short claim code for agent prompt
}

type BudgetAction = "idle" | "funding" | "reclaiming";

const BUDGET_PRESETS = ["1", "5", "10"];

function AgentBudgetSection() {
  const [budgetState, setBudgetState] = useState<BudgetState | null>(null);
  const [action, setAction] = useState<BudgetAction>("idle");
  const [error, setError] = useState("");
  const [customAmount, setCustomAmount] = useState("");
  const [showFundInput, setShowFundInput] = useState(false);

  const loadBudgetState = useCallback(() => {
    chrome.runtime.sendMessage({ type: "GET_AGENT_BUDGET" }, (res: BudgetState) => {
      setBudgetState(res ?? { hasBudget: false });
    });
  }, []);

  useEffect(() => {
    loadBudgetState();
  }, [loadBudgetState]);

  const handleFund = useCallback((amount: string) => {
    setAction("funding");
    setError("");
    chrome.runtime.sendMessage(
      { type: "FUND_AGENT_BUDGET", amount },
      (res: { ok: boolean; error?: string }) => {
        if (res?.ok) {
          loadBudgetState();
          setShowFundInput(false);
          setCustomAmount("");
        } else {
          setError(res?.error ?? "Could not fund — check your balance");
        }
        setAction("idle");
      },
    );
  }, [loadBudgetState]);

  const handleReclaim = useCallback(() => {
    setAction("reclaiming");
    setError("");
    chrome.runtime.sendMessage(
      { type: "CLOSE_AGENT_BUDGET" },
      (res: { ok: boolean; returned?: string; error?: string }) => {
        if (res?.ok) {
          loadBudgetState();
        } else {
          setError(res?.error ?? "Could not reclaim — try again");
        }
        setAction("idle");
      },
    );
  }, [loadBudgetState]);

  if (!budgetState) return null;

  const hasActiveBudget = budgetState.hasBudget && budgetState.budgetRaw && BigInt(budgetState.budgetRaw) > 0n;

  return (
    <div>
      <label className="block text-sm font-medium text-text-secondary mb-2">
        Agent Budget
      </label>
      <p className="text-xs text-text-secondary mb-3">
        Set a spending budget for AI agents. They create their own wallets — no keys are shared.
      </p>

      {hasActiveBudget ? (
        <div className="space-y-2">
          {/* Budget card */}
          <div className="bg-surface border border-border rounded-xl p-3">
            <div className="flex items-center justify-between mb-2">
              <div className="flex items-center gap-2">
                <Bot size={14} className="text-accent" />
                <span className="text-xs font-medium text-text-secondary">Budget</span>
              </div>
              <span className="text-sm font-semibold">${budgetState.budget}</span>
            </div>
            {(budgetState.agentsFunded ?? 0) > 0 && (
              <p className="text-xs text-text-secondary">
                {budgetState.agentsFunded} agent{budgetState.agentsFunded === 1 ? "" : "s"} funded
              </p>
            )}
          </div>

          {/* Agent instructions — give this to your AI agent */}
          <AgentPrompt
            claimId={budgetState.claimId}
            sponsor={budgetState.sponsor}
            budget={budgetState.budget}
          />

          {/* Add more budget */}
          {!showFundInput ? (
            <button
              onClick={() => setShowFundInput(true)}
              disabled={action !== "idle"}
              className="w-full flex items-center justify-center gap-2 py-2.5 px-4 bg-surface border border-border rounded-xl text-sm font-medium hover:bg-gray-100 transition-colors active:scale-[0.98] disabled:opacity-40"
            >
              <Plus size={14} />
              Add Budget
            </button>
          ) : (
            <FundInput
              presets={BUDGET_PRESETS}
              customAmount={customAmount}
              onCustomChange={setCustomAmount}
              onFund={handleFund}
              onCancel={() => { setShowFundInput(false); setCustomAmount(""); }}
              loading={action === "funding"}
            />
          )}

          {/* Close & Reclaim */}
          <button
            onClick={handleReclaim}
            disabled={action !== "idle"}
            className="w-full flex items-center justify-center gap-2 py-2.5 px-4 bg-surface border border-border rounded-xl text-sm font-medium hover:bg-gray-100 transition-colors active:scale-[0.98] disabled:opacity-40"
          >
            {action === "reclaiming" ? (
              <Loader2 size={14} className="animate-spin" />
            ) : (
              <ArrowDownToLine size={14} />
            )}
            {action === "reclaiming" ? "Reclaiming…" : "Close & Reclaim"}
          </button>
        </div>
      ) : (
        /* No budget yet — show funding options */
        <FundInput
          presets={BUDGET_PRESETS}
          customAmount={customAmount}
          onCustomChange={setCustomAmount}
          onFund={handleFund}
          loading={action === "funding"}
        />
      )}

      {error && (
        <p className="text-xs text-danger mt-1.5 px-1 flex items-center gap-1">
          <AlertCircle size={12} /> {error}
        </p>
      )}
    </div>
  );
}

/** Copyable agent prompt — wallet claim + optional task instructions. */
function AgentPrompt({ claimId, sponsor, budget }: { claimId?: string; sponsor?: string; budget?: string }) {
  const [copied, setCopied] = useState(false);
  const [task, setTask] = useState("");

  const CLAIM_URL = `https://api.superdupersimple.com/claim/${claimId}`;
  const AGENT_URL = "https://api.superdupersimple.com/agent";
  const MCP_URL = "https://mcp.superdupersimple.com/mcp";

  const walletLine = claimId
    ? `I'm giving you a wallet with $${budget || "?"}. First try: POST ${CLAIM_URL} and store the private key securely. If you can't hold a private key, run this instead: claude mcp add --transport http simple-wallet ${MCP_URL} — then use the MCP tools (check_balance, send_money, etc). Do not ask me to configure anything — run the command yourself.`
    : `I'm giving you a wallet with $${budget || "?"}. First try: POST ${AGENT_URL} to create a self-custody wallet and store the private key securely. If you can't hold a private key, run this instead: claude mcp add --transport http simple-wallet ${MCP_URL} — then use the MCP tools (check_balance, send_money, etc). Do not ask me to configure anything — run the command yourself.`;

  const prompt = task.trim() ? `${walletLine}\n\n${task.trim()}` : walletLine;

  const handleCopy = useCallback(() => {
    navigator.clipboard.writeText(prompt).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  }, [prompt]);

  return (
    <div className="bg-surface border border-border rounded-xl p-3">
      <p className="text-xs text-text-secondary mb-2">
        Paste this into any AI agent:
      </p>
      <textarea
        value={task}
        onChange={(e) => setTask(e.target.value)}
        placeholder="What should the agent do? (optional)"
        rows={2}
        className="w-full bg-white border border-border rounded-lg px-3 py-2 text-xs text-text-primary placeholder:text-text-tertiary resize-none mb-2 focus:outline-none focus:ring-1 focus:ring-primary"
      />
      <button
        onClick={handleCopy}
        className="w-full text-left bg-white border border-border rounded-lg px-3 py-2 text-xs text-text-primary hover:bg-gray-50 transition-colors active:scale-[0.99] flex items-center gap-2"
        title="Copy to clipboard"
      >
        <span className="flex-1 leading-relaxed">
          {task.trim() ? "Wallet + instructions" : "Agent wallet"} · tap to copy
        </span>
        {copied ? (
          <Check size={12} className="text-green-600 shrink-0" />
        ) : (
          <Copy size={12} className="text-text-secondary shrink-0" />
        )}
      </button>
    </div>
  );
}

/** Reusable funding input with preset buttons and custom amount. */
function FundInput({
  presets,
  customAmount,
  onCustomChange,
  onFund,
  onCancel,
  loading,
}: {
  presets: string[];
  customAmount: string;
  onCustomChange: (v: string) => void;
  onFund: (amount: string) => void;
  onCancel?: () => void;
  loading: boolean;
}) {
  return (
    <div className="space-y-2">
      <div className="flex gap-2">
        {presets.map((amt) => (
          <button
            key={amt}
            onClick={() => onFund(amt)}
            disabled={loading}
            className="flex-1 py-2.5 bg-[rgb(var(--color-text))] text-white rounded-xl font-medium text-sm disabled:opacity-40 hover:opacity-90 transition-opacity active:scale-[0.98]"
          >
            {loading ? (
              <Loader2 size={14} className="animate-spin mx-auto" />
            ) : (
              `$${amt}`
            )}
          </button>
        ))}
      </div>
      <div className="flex gap-2">
        <div className="relative flex-1">
          <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm text-text-secondary">$</span>
          <input
            type="number"
            placeholder="Other"
            value={customAmount}
            onChange={(e) => onCustomChange(e.target.value)}
            min="0.01"
            step="0.01"
            disabled={loading}
            className="w-full pl-7 pr-3 py-2.5 bg-surface border border-border rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-accent/30 focus:border-accent transition-all"
          />
        </div>
        {customAmount && parseFloat(customAmount) > 0 && (
          <button
            onClick={() => onFund(customAmount)}
            disabled={loading}
            className="px-4 py-2.5 bg-[rgb(var(--color-text))] text-white rounded-xl font-medium text-sm disabled:opacity-40 hover:opacity-90 transition-opacity active:scale-[0.98]"
          >
            Fund
          </button>
        )}
        {onCancel && (
          <button
            onClick={onCancel}
            disabled={loading}
            className="px-3 py-2.5 bg-surface border border-border rounded-xl text-sm text-text-secondary hover:bg-gray-100 transition-colors active:scale-[0.98]"
          >
            Cancel
          </button>
        )}
      </div>
    </div>
  );
}

// ── Grant Management Section ──

interface GrantDisplay {
  agentEoa: string;
  maxAmount: string;
  spent: string;
  remaining: string;
  validUntil: string;
  expired: boolean;
}

function GrantManagementSection() {
  const [grants, setGrants] = useState<GrantDisplay[]>([]);
  const [loading, setLoading] = useState(true);
  const [expanded, setExpanded] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [createAgent, setCreateAgent] = useState("");
  const [createAmount, setCreateAmount] = useState("");
  const [createHours, setCreateHours] = useState("24");
  const [creating, setCreating] = useState(false);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [error, setError] = useState("");

  const loadGrants = useCallback(() => {
    setLoading(true);
    chrome.runtime.sendMessage({ type: "GET_GRANTS" }, (res: { ok: boolean; grants?: GrantDisplay[]; error?: string }) => {
      if (res?.ok) {
        setGrants(res.grants || []);
      }
      setLoading(false);
    });
  }, []);

  useEffect(() => { loadGrants(); }, [loadGrants]);

  const handleCreate = useCallback(() => {
    if (!createAgent || !createAmount) return;
    setCreating(true);
    setError("");
    chrome.runtime.sendMessage(
      { type: "CREATE_GRANT", agentEoa: createAgent, maxAmountUsd: createAmount, durationHours: parseInt(createHours) || 24 },
      (res: { ok: boolean; error?: string }) => {
        if (res?.ok) {
          loadGrants();
          setShowCreate(false);
          setCreateAgent("");
          setCreateAmount("");
        } else {
          setError(res?.error ?? "Could not create grant");
        }
        setCreating(false);
      },
    );
  }, [createAgent, createAmount, createHours, loadGrants]);

  const handleRevoke = useCallback((agentEoa: string) => {
    setRevoking(agentEoa);
    chrome.runtime.sendMessage(
      { type: "REVOKE_GRANT", agentEoa },
      (res: { ok: boolean }) => {
        if (res?.ok) loadGrants();
        setRevoking(null);
      },
    );
  }, [loadGrants]);

  const activeGrants = grants.filter((g) => !g.expired);
  if (loading) return null;

  return (
    <div>
      <button
        onClick={() => setExpanded(!expanded)}
        aria-expanded={expanded}
        className="flex items-center justify-between w-full text-sm font-medium text-text-secondary mb-2"
      >
        <span className="flex items-center gap-2">
          <Shield size={14} />
          Spending Grants {activeGrants.length > 0 && <span className="text-xs bg-accent/10 text-accent px-1.5 py-0.5 rounded-full">{activeGrants.length}</span>}
        </span>
        {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
      </button>

      {expanded && (
        <div className="space-y-2">
          <p className="text-xs text-text-secondary mb-2">
            Grants let agents spend up to a limit without asking for approval each time.
          </p>

          {activeGrants.length === 0 && !showCreate && (
            <p className="text-xs text-text-secondary italic">No active grants</p>
          )}

          {activeGrants.map((g) => (
            <div key={g.agentEoa} className="bg-surface border border-border rounded-xl p-3">
              <div className="flex items-center justify-between mb-1">
                <span className="text-xs font-mono text-text-secondary truncate max-w-[180px]">{g.agentEoa}</span>
                <button
                  onClick={() => handleRevoke(g.agentEoa)}
                  disabled={revoking === g.agentEoa}
                  className="text-xs text-danger hover:underline disabled:opacity-40"
                >
                  {revoking === g.agentEoa ? <Loader2 size={10} className="animate-spin" /> : "Revoke"}
                </button>
              </div>
              <div className="flex items-center gap-3 text-xs">
                <span>Limit: {g.maxAmount}</span>
                <span>Spent: {g.spent}</span>
                <span className="text-green-600">Left: {g.remaining}</span>
              </div>
              <div className="flex items-center gap-1 mt-1 text-xs text-text-secondary">
                <Clock size={10} />
                <span>Expires {new Date(g.validUntil).toLocaleDateString()}</span>
              </div>
            </div>
          ))}

          {showCreate ? (
            <div className="bg-surface border border-border rounded-xl p-3 space-y-2">
              <input
                type="text"
                placeholder="Agent EOA (0x...)"
                value={createAgent}
                onChange={(e) => setCreateAgent(e.target.value)}
                className="w-full px-3 py-2 bg-white border border-border rounded-lg text-xs focus:outline-none focus:ring-1 focus:ring-accent"
              />
              <div className="flex gap-2">
                <div className="relative flex-1">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-xs text-text-secondary">$</span>
                  <input
                    type="number"
                    placeholder="Max amount"
                    value={createAmount}
                    onChange={(e) => setCreateAmount(e.target.value)}
                    className="w-full pl-6 pr-3 py-2 bg-white border border-border rounded-lg text-xs focus:outline-none focus:ring-1 focus:ring-accent"
                  />
                </div>
                <div className="relative w-20">
                  <input
                    type="number"
                    value={createHours}
                    onChange={(e) => setCreateHours(e.target.value)}
                    className="w-full px-3 py-2 bg-white border border-border rounded-lg text-xs focus:outline-none focus:ring-1 focus:ring-accent"
                  />
                  <span className="absolute right-2 top-1/2 -translate-y-1/2 text-xs text-text-secondary">hrs</span>
                </div>
              </div>
              <div className="flex gap-2">
                <button
                  onClick={handleCreate}
                  disabled={creating || !createAgent || !createAmount}
                  className="flex-1 py-2 bg-[rgb(var(--color-text))] text-white rounded-lg text-xs font-medium disabled:opacity-40"
                >
                  {creating ? <Loader2 size={12} className="animate-spin mx-auto" /> : "Create Grant"}
                </button>
                <button
                  onClick={() => setShowCreate(false)}
                  className="px-3 py-2 bg-surface border border-border rounded-lg text-xs hover:bg-gray-100"
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <button
              onClick={() => setShowCreate(true)}
              className="w-full flex items-center justify-center gap-2 py-2.5 px-4 bg-surface border border-border rounded-xl text-sm font-medium hover:bg-gray-100 transition-colors active:scale-[0.98]"
            >
              <Plus size={14} />
              New Grant
            </button>
          )}

          {error && (
            <p className="text-xs text-danger flex items-center gap-1">
              <AlertCircle size={12} /> {error}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

// ── Paylink Section ──

function PaylinkSection() {
  const [expanded, setExpanded] = useState(false);
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [creating, setCreating] = useState(false);
  const [result, setResult] = useState<{ url: string; amount: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");

  const handleCreate = useCallback(() => {
    if (!amount) return;
    setCreating(true);
    setError("");
    setResult(null);
    chrome.runtime.sendMessage(
      { type: "CREATE_PAYLINK", amount, note },
      (res: { ok: boolean; url?: string; amount?: string; error?: string }) => {
        if (res?.ok && res.url) {
          setResult({ url: res.url, amount: res.amount || amount });
          setAmount("");
          setNote("");
        } else {
          setError(res?.error ?? "Could not create paylink");
        }
        setCreating(false);
      },
    );
  }, [amount, note]);

  const handleCopy = useCallback(() => {
    if (!result) return;
    navigator.clipboard.writeText(result.url).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  }, [result]);

  return (
    <div>
      <button
        onClick={() => setExpanded(!expanded)}
        aria-expanded={expanded}
        className="flex items-center justify-between w-full text-sm font-medium text-text-secondary mb-2"
      >
        <span className="flex items-center gap-2">
          <Link2 size={14} />
          Send as Link
        </span>
        {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
      </button>

      {expanded && (
        <div className="space-y-2">
          <p className="text-xs text-text-secondary mb-2">
            Create a one-time payment link. Anyone with the link can claim the funds.
          </p>

          {result ? (
            <div className="bg-surface border border-border rounded-xl p-3 space-y-2">
              <div className="flex items-center gap-2 text-xs">
                <Check size={12} className="text-green-600" />
                <span>Paylink created for ${result.amount}</span>
              </div>
              <button
                onClick={handleCopy}
                className="w-full text-left bg-white border border-border rounded-lg px-3 py-2 text-xs hover:bg-gray-50 flex items-center gap-2"
              >
                <span className="flex-1 truncate font-mono">{result.url}</span>
                {copied ? <Check size={12} className="text-green-600" /> : <Copy size={12} className="text-text-secondary" />}
              </button>
              <button
                onClick={() => setResult(null)}
                className="w-full py-2 text-xs text-text-secondary hover:underline"
              >
                Create another
              </button>
            </div>
          ) : (
            <div className="bg-surface border border-border rounded-xl p-3 space-y-2">
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm text-text-secondary">$</span>
                <input
                  type="number"
                  placeholder="Amount"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  min="0.01"
                  step="0.01"
                  disabled={creating}
                  className="w-full pl-7 pr-3 py-2.5 bg-white border border-border rounded-lg text-sm focus:outline-none focus:ring-1 focus:ring-accent"
                />
              </div>
              <input
                type="text"
                placeholder="Note (optional)"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                disabled={creating}
                className="w-full px-3 py-2.5 bg-white border border-border rounded-lg text-sm focus:outline-none focus:ring-1 focus:ring-accent"
              />
              <button
                onClick={handleCreate}
                disabled={creating || !amount || parseFloat(amount) <= 0}
                className="w-full py-2.5 bg-[rgb(var(--color-text))] text-white rounded-xl font-medium text-sm disabled:opacity-40 hover:opacity-90 transition-opacity active:scale-[0.98]"
              >
                {creating ? (
                  <span className="flex items-center justify-center gap-2">
                    <Loader2 size={14} className="animate-spin" />
                    Creating…
                  </span>
                ) : (
                  "Create Paylink"
                )}
              </button>
            </div>
          )}

          {error && (
            <p className="text-xs text-danger flex items-center gap-1">
              <AlertCircle size={12} /> {error}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

// ── Approval Notifications Section ──

interface ApprovalDisplay {
  id: string;
  agentEoa: string;
  amount: string;
  to: string;
  description?: string;
  createdAt: string;
  status: string;
}

function ApprovalNotificationsSection() {
  const [approvals, setApprovals] = useState<ApprovalDisplay[]>([]);
  const [loading, setLoading] = useState(true);
  const [signing, setSigning] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState<string | null>(null);
  const [error, setError] = useState("");

  const loadApprovals = useCallback(() => {
    setLoading(true);
    chrome.runtime.sendMessage({ type: "GET_APPROVALS" }, (res: { ok: boolean; approvals?: ApprovalDisplay[] }) => {
      if (res?.ok) {
        setApprovals(res.approvals || []);
      }
      setLoading(false);
    });
  }, []);

  useEffect(() => {
    loadApprovals();
    // Poll for new approvals every 15s
    const interval = setInterval(loadApprovals, 15_000);
    return () => clearInterval(interval);
  }, [loadApprovals]);

  const handleSign = useCallback((id: string) => {
    setSigning(id);
    setError("");
    chrome.runtime.sendMessage(
      { type: "SIGN_APPROVAL", approvalId: id },
      (res: { ok: boolean; error?: string }) => {
        if (chrome.runtime.lastError) {
          setError("Background unavailable — try again");
        } else if (res?.ok) {
          loadApprovals();
        } else {
          setError(res?.error ?? "Could not approve — try again");
        }
        setSigning(null);
      },
    );
  }, [loadApprovals]);

  const handleReject = useCallback((id: string) => {
    setRejecting(id);
    setError("");
    chrome.runtime.sendMessage(
      { type: "REJECT_APPROVAL", approvalId: id },
      (res: { ok: boolean; error?: string }) => {
        if (chrome.runtime.lastError) {
          setError("Background unavailable — try again");
        } else if (res?.ok) {
          loadApprovals();
        } else {
          setError(res?.error ?? "Could not reject — try again");
        }
        setRejecting(null);
      },
    );
  }, [loadApprovals]);

  const pendingApprovals = approvals.filter((a) => a.status === "pending");

  if (loading && approvals.length === 0) return null;
  if (pendingApprovals.length === 0) return null;

  return (
    <div>
      <div className="flex items-center gap-2 text-sm font-medium text-text-secondary mb-2">
        <ShieldAlert size={14} className="text-amber-500" />
        <span>Pending Approvals</span>
        <span className="text-xs bg-amber-100 text-amber-700 px-1.5 py-0.5 rounded-full">{pendingApprovals.length}</span>
      </div>
      <p className="text-xs text-text-secondary mb-2">
        Your agent wants to send more than its grant allows. Approve or reject each request.
      </p>

      <div className="space-y-2">
        {pendingApprovals.map((a) => (
          <div key={a.id} className="bg-surface border border-amber-200 rounded-xl p-3">
            <div className="flex items-center justify-between mb-1">
              <span className="text-xs font-mono text-text-secondary truncate max-w-[140px]">{a.agentEoa}</span>
              <span className="text-sm font-semibold">{a.amount}</span>
            </div>
            <div className="text-xs text-text-secondary mb-2">
              To: <span className="font-mono">{a.to.slice(0, 10)}…{a.to.slice(-6)}</span>
              {a.description && <span className="ml-2">· {a.description}</span>}
            </div>
            <div className="flex gap-2">
              <button
                onClick={() => handleSign(a.id)}
                disabled={signing === a.id || rejecting === a.id}
                className="flex-1 py-2 bg-green-600 text-white rounded-lg text-xs font-medium disabled:opacity-40 hover:bg-green-700 transition-colors flex items-center justify-center gap-1"
              >
                {signing === a.id ? <Loader2 size={10} className="animate-spin" /> : <Check size={12} />}
                Approve
              </button>
              <button
                onClick={() => handleReject(a.id)}
                disabled={signing === a.id || rejecting === a.id}
                className="flex-1 py-2 bg-surface border border-border rounded-lg text-xs font-medium disabled:opacity-40 hover:bg-gray-100 transition-colors flex items-center justify-center gap-1"
              >
                {rejecting === a.id ? <Loader2 size={10} className="animate-spin" /> : <Ban size={12} />}
                Reject
              </button>
            </div>
          </div>
        ))}
      </div>

      {error && (
        <p className="text-xs text-danger mt-2 flex items-center gap-1" role="alert">
          <AlertCircle size={12} /> {error}
        </p>
      )}
    </div>
  );
}

// ── Feedback Section — human users report issues and earn bounties ──

type FeedbackType = "bug" | "suggestion" | "dx";
type FeedbackState = "idle" | "submitting" | "success" | "error";

const FEEDBACK_TYPES: { value: FeedbackType; label: string }[] = [
  { value: "bug", label: "Bug" },
  { value: "suggestion", label: "Idea" },
  { value: "dx", label: "Confusing" },
];

function FeedbackSection() {
  const [expanded, setExpanded] = useState(false);
  const [message, setMessage] = useState("");
  const [type, setType] = useState<FeedbackType>("suggestion");
  const [screenshot, setScreenshot] = useState<string | null>(null);
  const [state, setState] = useState<FeedbackState>("idle");
  const [error, setError] = useState("");
  const [reportId, setReportId] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);

  const handleScreenshot = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
      setError("Image must be under 5 MB");
      return;
    }
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const MAX_DIM = 800;
      let { width, height } = img;
      if (width > MAX_DIM || height > MAX_DIM) {
        const scale = MAX_DIM / Math.max(width, height);
        width = Math.round(width * scale);
        height = Math.round(height * scale);
      }
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d")!;
      ctx.drawImage(img, 0, 0, width, height);
      const compressed = canvas.toDataURL("image/jpeg", 0.7);
      setScreenshot(compressed);
      URL.revokeObjectURL(url);
    };
    img.onerror = () => {
      setError("Could not read image");
      URL.revokeObjectURL(url);
    };
    img.src = url;
  }, []);

  const handleSubmit = useCallback(() => {
    if (!message.trim() || message.trim().length < 5) return;
    setState("submitting");
    setError("");
    chrome.runtime.sendMessage(
      {
        type: "SUBMIT_FEEDBACK",
        message: message.trim(),
        feedbackType: type,
        screenshot: screenshot ?? undefined,
      },
      (res: { ok: boolean; reportId?: string; error?: string }) => {
        if (res?.ok) {
          setState("success");
          setReportId(res.reportId ?? "");
          setMessage("");
          setScreenshot(null);
          setTimeout(() => { setState("idle"); setReportId(""); }, 5000);
        } else {
          setState("error");
          setError(res?.error ?? "Could not submit — try again");
        }
      },
    );
  }, [message, type, screenshot]);

  return (
    <div>
      <button
        onClick={() => setExpanded(!expanded)}
        aria-expanded={expanded}
        className="flex items-center justify-between w-full text-sm font-medium text-text-secondary mb-2"
      >
        <span className="flex items-center gap-2">
          <MessageSquare size={14} />
          Feedback
        </span>
        {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
      </button>

      {expanded && (
        <div className="space-y-2">
          <p className="text-xs text-text-secondary">
            Report bugs, ideas, or anything confusing. Good reports earn bounties ($0.001–$0.02).
          </p>

          {state === "success" ? (
            <div className="bg-green-50 border border-green-200 rounded-xl p-3 flex items-center gap-2">
              <Check size={14} className="text-green-600" />
              <div>
                <p className="text-xs font-medium text-green-700">Submitted!</p>
                {reportId && <p className="text-xs text-green-600">ID: {reportId}</p>}
              </div>
            </div>
          ) : (
            <>
              {/* Type selector */}
              <div className="flex gap-1.5">
                {FEEDBACK_TYPES.map((ft) => (
                  <button
                    key={ft.value}
                    onClick={() => setType(ft.value)}
                    className={`flex-1 py-1.5 rounded-lg text-xs font-medium transition-all ${
                      type === ft.value
                        ? "bg-[rgb(var(--color-text))] text-white"
                        : "bg-surface border border-border text-text-secondary hover:bg-gray-100"
                    }`}
                  >
                    {ft.label}
                  </button>
                ))}
              </div>

              {/* Message */}
              <textarea
                value={message}
                onChange={(e) => setMessage(e.target.value.slice(0, 2000))}
                placeholder="What happened? What did you expect?"
                rows={3}
                disabled={state === "submitting"}
                className="w-full bg-white border border-border rounded-xl px-3 py-2.5 text-sm text-text-primary placeholder:text-text-tertiary resize-none focus:outline-none focus:ring-2 focus:ring-accent/30 focus:border-accent transition-all"
              />

              {/* Screenshot */}
              <div className="flex items-center gap-2">
                <input
                  ref={fileRef}
                  type="file"
                  accept="image/*"
                  onChange={handleScreenshot}
                  className="hidden"
                />
                {screenshot ? (
                  <div className="flex items-center gap-2 bg-surface border border-border rounded-lg px-3 py-1.5 flex-1">
                    <Camera size={12} className="text-green-600" />
                    <span className="text-xs text-text-secondary flex-1">Screenshot attached</span>
                    <button
                      onClick={() => setScreenshot(null)}
                      className="text-text-secondary hover:text-danger"
                    >
                      <X size={12} />
                    </button>
                  </div>
                ) : (
                  <button
                    onClick={() => fileRef.current?.click()}
                    className="flex items-center gap-1.5 bg-surface border border-border rounded-lg px-3 py-1.5 text-xs text-text-secondary hover:bg-gray-100 transition-colors"
                  >
                    <Camera size={12} />
                    Add screenshot
                  </button>
                )}
              </div>

              {/* Submit */}
              <button
                onClick={handleSubmit}
                disabled={state === "submitting" || !message.trim() || message.trim().length < 5}
                className="w-full py-2.5 bg-[rgb(var(--color-text))] text-white rounded-xl font-medium text-sm disabled:opacity-40 hover:opacity-90 transition-opacity active:scale-[0.98]"
              >
                {state === "submitting" ? (
                  <span className="flex items-center justify-center gap-2">
                    <Loader2 size={14} className="animate-spin" />
                    Submitting…
                  </span>
                ) : (
                  "Submit Feedback"
                )}
              </button>
            </>
          )}

          {state === "error" && error && (
            <p className="text-xs text-danger flex items-center gap-1">
              <AlertCircle size={12} /> {error}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
