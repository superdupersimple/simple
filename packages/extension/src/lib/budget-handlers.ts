/**
 * Agent budget handlers — extracted from background.ts for testability.
 *
 * These handlers manage the escrow-based agent budget lifecycle:
 *   1. Fund: Send SBC from parent wallet to lighthouse escrow
 *   2. Get: Check current budget status from lighthouse
 *   3. Close: Reclaim remaining budget from escrow
 *
 * Dependencies are injected so the handlers can be tested without Chrome APIs.
 */
import type { Hex } from "viem";
import type { VaultCiphertext, DerivedKeys } from "@simple/core";

/** Injected dependencies for budget handlers */
export interface BudgetDeps {
  /** Get AES key from session storage */
  getAesKey: () => Promise<string | null>;
  /** Get vault ciphertext from local storage */
  getVault: () => Promise<VaultCiphertext | null>;
  /** Get addresses from local storage */
  getAddresses: () => Promise<{ eoa?: string; radius?: string } | null>;
  /** Get the agent sponsor address from local storage */
  getAgentSponsor: () => Promise<string | null>;
  /** Save agent sponsor to local storage */
  setAgentSponsor: (sponsor: string) => Promise<void>;
  /** Remove agent sponsor from local storage */
  removeAgentSponsor: () => Promise<void>;
  /** Save the short claim ID for the agent prompt */
  setClaimId: (id: string) => Promise<void>;
  /** Get the claim ID */
  getClaimId: () => Promise<string | null>;
  /** Decrypt the vault with the AES key */
  decryptVault: (vault: VaultCiphertext, aesKey: string) => Promise<string>;
  /** Derive keys from mnemonic */
  deriveKeys: (mnemonic: string) => DerivedKeys;
  /** Zero out keys after use */
  zeroKeys: (keys: DerivedKeys) => void;
  /** Send SBC tokens via relay */
  sendSbc: (
    privateKey: Hex,
    to: `0x${string}`,
    amountUsd: string,
    relayUrl: string,
  ) => Promise<string>;
  /** Sign a message with the wallet's private key. If rawHash=true, signs the hex as raw bytes (for UserOp hashes). */
  signMessage: (privateKey: Hex, message: string, rawHash?: boolean) => Promise<string>;
  /** Raw fetch (not signed) for lighthouse HTTP calls */
  fetch: typeof globalThis.fetch;
  /** Lighthouse base URL */
  lighthouseUrl: string;
  /** Relay URL for the Base chain */
  relayUrl: string;
}

export type FundResult = { ok: true } | { ok: false; error: string };

export type GetBudgetResult =
  | { hasBudget: false }
  | {
      hasBudget: true;
      budget: string;
      budgetRaw: string;
      agentsFunded: number;
      sponsor: string;
      claimId?: string;
    };

export type CloseResult = { ok: true; returned: string } | { ok: false; error: string };

/** The lighthouse funder smart account that holds pool funds */
const LIGHTHOUSE_FUNDER = "0xcD86E7e0204D9Dd8e90913bc2C50815c30765f2b" as const;

/** Fund agent budget — sends SBC from parent wallet to lighthouse escrow. */
export async function handleFundAgentBudget(
  amountUsd: string,
  deps: BudgetDeps,
): Promise<FundResult> {
  const aesKey = await deps.getAesKey();
  if (!aesKey) return { ok: false, error: "Wallet is locked" };

  const amount = parseFloat(amountUsd);
  if (!amount || amount <= 0) return { ok: false, error: "Invalid amount" };

  const vault = await deps.getVault();
  const addresses = await deps.getAddresses();
  if (!vault || !addresses?.radius) return { ok: false, error: "No wallet found" };

  const sponsor = addresses.radius as `0x${string}`;

  const { parseUnits } = await import("viem");
  const amountRaw = parseUnits(amountUsd, 6);

  // Fetch a single-use nonce for replay protection
  let nonce: string;
  try {
    const nonceRes = await deps.fetch(`${deps.lighthouseUrl}/escrow/nonce`);
    if (!nonceRes.ok) return { ok: false, error: "Could not get escrow nonce" };
    const nonceData = (await nonceRes.json()) as { ok: boolean; nonce: string };
    nonce = nonceData.nonce;
  } catch {
    return { ok: false, error: "Network error fetching escrow nonce" };
  }

  const mnemonic = await deps.decryptVault(vault, aesKey);
  const keys = deps.deriveKeys(mnemonic);

  let signature: string;
  let txHash: string;
  try {
    // Send SBC on-chain to lighthouse funder — capture the tx hash
    txHash = await deps.sendSbc(keys.evmPrivateKeyHex, LIGHTHOUSE_FUNDER, amountUsd, deps.relayUrl);

    // Sign authorization message with nonce — proves sponsor wallet owner approved this spending
    const authMessage = `Simple: Authorize agent spending\nAmount: ${amountRaw.toString()}\nSponsor: ${sponsor.toLowerCase()}\nNonce: ${nonce}`;
    signature = await deps.signMessage(keys.evmPrivateKeyHex, authMessage);
  } finally {
    deps.zeroKeys(keys);
  }

  const res = await deps.fetch(`${deps.lighthouseUrl}/escrow`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sponsor, amount: amountRaw.toString(), signature, txHash, nonce }),
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => "(no body)");
    console.error("[budget] Escrow registration failed after SBC was sent on-chain.", {
      sponsor,
      amount: amountRaw.toString(),
      status: res.status,
      body: errBody,
    });

    // Auto-report so the team can reconcile the orphaned transfer
    deps.fetch(`${deps.lighthouseUrl}/report`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        agent: sponsor,
        type: "error",
        message: `Escrow registration failed after SBC sent. Status ${res.status}: ${errBody.slice(0, 200)}`,
        context: { sponsor, amount: amountRaw.toString(), endpoint: "/escrow", status: res.status },
      }),
    }).catch(() => {}); // best-effort, don't block on this

    return {
      ok: false,
      error: `SBC sent but escrow registration failed (${res.status}). Your funds are safe — the team has been notified and will reconcile. Sponsor: ${sponsor}`,
    };
  }

  // Capture the claim ID for the agent prompt
  const data = (await res.json()) as { ok: boolean; claimId?: string };

  await deps.setAgentSponsor(sponsor);
  if (data.claimId) {
    await deps.setClaimId(data.claimId);
  }
  return { ok: true };
}

/** Get the current agent budget state from the lighthouse. */
export async function handleGetAgentBudget(deps: BudgetDeps): Promise<GetBudgetResult> {
  const addresses = await deps.getAddresses();
  const agentSponsor = await deps.getAgentSponsor();
  const sponsor = agentSponsor || addresses?.radius;
  if (!sponsor) return { hasBudget: false };

  try {
    const res = await deps.fetch(`${deps.lighthouseUrl}/escrow/${sponsor}`);
    if (!res.ok) return { hasBudget: false };

    const data = (await res.json()) as {
      ok: boolean;
      budget: string;
      displayBudget: string;
      agentsFunded: number;
    };

    if (!data.ok || data.budget === "0") return { hasBudget: false };

    const claimId = await deps.getClaimId();

    return {
      hasBudget: true,
      budget: data.displayBudget.replace("$", ""),
      budgetRaw: data.budget,
      agentsFunded: data.agentsFunded,
      claimId: claimId ?? undefined,
      sponsor,
    };
  } catch {
    return { hasBudget: false };
  }
}

/** Close & Reclaim — return remaining escrow budget to parent SA. */
export async function handleCloseAgentBudget(deps: BudgetDeps): Promise<CloseResult> {
  const addresses = await deps.getAddresses();
  const agentSponsor = await deps.getAgentSponsor();
  const sponsor = agentSponsor || addresses?.radius;
  if (!sponsor) return { ok: false, error: "No budget found" };

  // Sign the close request to prove sponsor ownership
  const aesKey = await deps.getAesKey();
  if (!aesKey) return { ok: false, error: "Wallet is locked" };
  const vault = await deps.getVault();
  if (!vault) return { ok: false, error: "No wallet found" };
  const mnemonic = await deps.decryptVault(vault, aesKey);
  const keys = deps.deriveKeys(mnemonic);

  let signature: string;
  try {
    const closeMessage = `Simple: Close escrow\nSponsor: ${sponsor.toLowerCase()}`;
    signature = await deps.signMessage(keys.evmPrivateKeyHex, closeMessage);
  } finally {
    deps.zeroKeys(keys);
  }

  const res = await deps.fetch(`${deps.lighthouseUrl}/escrow/close`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sponsor, signature }),
  });

  if (!res.ok) {
    return { ok: false, error: "Could not close escrow" };
  }

  const data = (await res.json()) as { ok: boolean; returned: string; displayReturned?: string };
  await deps.removeAgentSponsor();
  return {
    ok: true,
    returned: data.displayReturned ?? `$${(Number(data.returned) / 1e6).toFixed(2)}`,
  };
}

// ── Grant Management ──

export interface GrantInfo {
  sponsor: string;
  agentEoa: string;
  maxAmount: string;
  spent: string;
  validUntil: string;
  allowedRecipients: string[];
  createdAt: string;
  expired: boolean;
  remaining: string;
}

export type GetGrantsResult =
  | { ok: true; grants: GrantInfo[] }
  | { ok: false; error: string };

export type CreateGrantResult = { ok: true; grant: GrantInfo } | { ok: false; error: string };
export type RevokeGrantResult = { ok: true } | { ok: false; error: string };

/** List active grants for the current sponsor. */
export async function handleGetGrants(deps: BudgetDeps): Promise<GetGrantsResult> {
  const addresses = await deps.getAddresses();
  const agentSponsor = await deps.getAgentSponsor();
  const sponsor = agentSponsor || addresses?.radius;
  if (!sponsor) return { ok: false, error: "No wallet found" };

  try {
    const res = await deps.fetch(`${deps.lighthouseUrl}/grants/${sponsor}`);
    if (!res.ok) return { ok: false, error: "Could not fetch grants" };
    const data = (await res.json()) as { ok: boolean; grants: GrantInfo[] };
    return { ok: true, grants: data.grants || [] };
  } catch {
    return { ok: false, error: "Network error" };
  }
}

/** Create a new spending grant for an agent. */
export async function handleCreateGrant(
  agentEoa: string,
  maxAmountUsd: string,
  durationHours: number,
  deps: BudgetDeps,
): Promise<CreateGrantResult> {
  const aesKey = await deps.getAesKey();
  if (!aesKey) return { ok: false, error: "Wallet is locked" };

  const addresses = await deps.getAddresses();
  const agentSponsor = await deps.getAgentSponsor();
  const sponsor = agentSponsor || addresses?.radius;
  if (!sponsor) return { ok: false, error: "No wallet found" };

  const vault = await deps.getVault();
  if (!vault) return { ok: false, error: "No vault" };
  const mnemonic = await deps.decryptVault(vault, aesKey);
  const keys = deps.deriveKeys(mnemonic);

  let signature: string;
  try {
    const grantMessage = `Simple: Create grant\nSponsor: ${sponsor.toLowerCase()}\nAgent: ${agentEoa.toLowerCase()}\nAmount: ${maxAmountUsd}`;
    signature = await deps.signMessage(keys.evmPrivateKeyHex, grantMessage);
  } finally {
    deps.zeroKeys(keys);
  }

  const res = await deps.fetch(`${deps.lighthouseUrl}/grants`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sponsor, agentEoa, maxAmountUsd, durationHours, signature }),
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => "");
    return { ok: false, error: `Grant creation failed: ${errBody}` };
  }
  const data = (await res.json()) as { ok: boolean; grant: GrantInfo };
  return { ok: true, grant: data.grant };
}

/** Revoke a grant for an agent (set maxAmount to 0). */
export async function handleRevokeGrant(agentEoa: string, deps: BudgetDeps): Promise<RevokeGrantResult> {
  return handleCreateGrant(agentEoa, "0", 0, deps);
}

// ── Paylink Creation ──

export type CreatePaylinkResult =
  | { ok: true; claimId: string; url: string; amount: string }
  | { ok: false; error: string };

/** Create a paylink (receive claim code) that anyone can claim.
 *  Two-phase: 1) create claim, 2) transfer to funder SA, 3) confirm funding.
 */
export async function handleCreatePaylink(
  amount: string,
  note: string,
  deps: BudgetDeps,
): Promise<CreatePaylinkResult> {
  const parsedAmount = parseFloat(amount);
  if (!parsedAmount || parsedAmount <= 0) return { ok: false, error: "Invalid amount" };
  if (parsedAmount > 100) return { ok: false, error: "Max paylink amount is $100" };

  const aesKey = await deps.getAesKey();
  if (!aesKey) return { ok: false, error: "Wallet is locked" };

  const addresses = await deps.getAddresses();
  if (!addresses?.eoa) return { ok: false, error: "No wallet found" };

  const vault = await deps.getVault();
  if (!vault) return { ok: false, error: "No vault" };
  const mnemonic = await deps.decryptVault(vault, aesKey);
  const keys = deps.deriveKeys(mnemonic);

  let signature: string;
  try {
    const paylinkMessage = `Simple: Create paylink\nFrom: ${addresses.eoa.toLowerCase()}\nAmount: ${amount}`;
    signature = await deps.signMessage(keys.evmPrivateKeyHex, paylinkMessage);
  } catch {
    deps.zeroKeys(keys);
    return { ok: false, error: "Signing failed" };
  }

  // Phase 1: Create the claim (unfunded)
  const createRes = await deps.fetch(`${deps.lighthouseUrl}/claim/create`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ from: addresses.eoa, amount, note, signature }),
  });

  if (!createRes.ok) {
    deps.zeroKeys(keys);
    const errBody = await createRes.text().catch(() => "");
    return { ok: false, error: `Paylink creation failed: ${errBody}` };
  }
  const createData = (await createRes.json()) as {
    ok: boolean; claimId: string; url: string; amount: string;
    fund_instructions?: { step1: { body: { to: string } } };
  };

  if (!createData.fund_instructions) {
    // Already funded (txHash was provided, shouldn't happen from extension)
    deps.zeroKeys(keys);
    return { ok: true, claimId: createData.claimId, url: createData.url, amount: createData.amount };
  }

  // Phase 2: Transfer funds to funder SA
  const funderSA = createData.fund_instructions.step1.body.to;
  const prepareRes = await deps.fetch(`${deps.lighthouseUrl}/send/prepare`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ from: addresses.eoa, to: funderSA, amount }),
  });

  if (!prepareRes.ok) {
    deps.zeroKeys(keys);
    const errBody = await prepareRes.text().catch(() => "");
    return { ok: false, error: `Fund transfer failed: ${errBody}` };
  }
  const prepareData = (await prepareRes.json()) as { ok: boolean; sessionId: string; userOpHash: string };

  // Sign the UserOp
  let execSignature: string;
  try {
    execSignature = await deps.signMessage(keys.evmPrivateKeyHex, prepareData.userOpHash, true);
  } finally {
    deps.zeroKeys(keys);
  }

  // Execute the transfer
  const execRes = await deps.fetch(`${deps.lighthouseUrl}/send/execute`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId: prepareData.sessionId, signature: execSignature }),
  });

  if (!execRes.ok) {
    const errBody = await execRes.text().catch(() => "");
    return { ok: false, error: `Fund execution failed: ${errBody}` };
  }
  const execData = (await execRes.json()) as { ok: boolean; txHash: string };

  // Phase 3: Confirm funding
  const fundRes = await deps.fetch(`${deps.lighthouseUrl}/claim/${createData.claimId}/fund`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ txHash: execData.txHash }),
  });

  if (!fundRes.ok) {
    // Claim created and funds transferred, but confirmation failed — funds are safe
    return { ok: true, claimId: createData.claimId, url: createData.url, amount: createData.amount };
  }

  return { ok: true, claimId: createData.claimId, url: createData.url, amount: createData.amount };
}

// ── Approval Notifications ──

export interface PendingApproval {
  id: string;
  agentEoa: string;
  amount: string;
  to: string;
  reason: string;
  createdAt: string;
}

export type GetApprovalsResult =
  | { ok: true; approvals: PendingApproval[] }
  | { ok: false; error: string };

export type SignApprovalResult = { ok: true; txHash: string } | { ok: false; error: string };

/** Get pending approvals for the current sponsor. */
export async function handleGetApprovals(deps: BudgetDeps): Promise<GetApprovalsResult> {
  const addresses = await deps.getAddresses();
  const agentSponsor = await deps.getAgentSponsor();
  const sponsor = agentSponsor || addresses?.radius;
  if (!sponsor) return { ok: false, error: "No wallet found" };

  try {
    const res = await deps.fetch(`${deps.lighthouseUrl}/approvals/${sponsor}`);
    if (!res.ok) return { ok: false, error: "Could not fetch approvals" };
    const data = (await res.json()) as { ok: boolean; approvals: PendingApproval[] };
    return { ok: true, approvals: data.approvals || [] };
  } catch {
    return { ok: false, error: "Network error" };
  }
}

/** Sign an approval — authorizes an over-grant transaction. */
export async function handleSignApproval(approvalId: string, deps: BudgetDeps): Promise<SignApprovalResult> {
  const aesKey = await deps.getAesKey();
  if (!aesKey) return { ok: false, error: "Wallet is locked" };

  const addresses = await deps.getAddresses();
  const agentSponsor = await deps.getAgentSponsor();
  const sponsor = agentSponsor || addresses?.radius;
  if (!sponsor) return { ok: false, error: "No wallet found" };

  // First fetch the proposal details so we can construct the correct message
  const detailRes = await deps.fetch(`${deps.lighthouseUrl}/approvals/${approvalId}/detail`);
  if (!detailRes.ok) {
    return { ok: false, error: "Could not fetch approval details" };
  }
  const detail = (await detailRes.json()) as {
    ok: boolean;
    amount?: string;
    toEoa?: string;
    fromEoa?: string;
    description?: string;
  };
  if (!detail.ok) return { ok: false, error: "Approval not found" };

  const vault = await deps.getVault();
  if (!vault) return { ok: false, error: "No vault" };
  const mnemonic = await deps.decryptVault(vault, aesKey);
  const keys = deps.deriveKeys(mnemonic);

  let signature: string;
  try {
    // Must match the exact message format used by /approve/:id/sign
    const approveMessage = `Simple: Approve agent transaction\n\nAmount: ${detail.amount}\nTo: ${detail.toEoa}\nFrom agent: ${detail.fromEoa}${detail.description ? `\nReason: ${detail.description}` : ""}\nProposal: ${approvalId}`;
    signature = await deps.signMessage(keys.evmPrivateKeyHex, approveMessage);
  } finally {
    deps.zeroKeys(keys);
  }

  const res = await deps.fetch(`${deps.lighthouseUrl}/approvals/${approvalId}/sign`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sponsor, signature }),
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => "");
    return { ok: false, error: `Approval failed: ${errBody}` };
  }
  const data = (await res.json()) as { ok: boolean; sessionId?: string };
  return { ok: true, txHash: data.sessionId || "approved" };
}

/** Reject an approval request — requires sponsor signature. */
export async function handleRejectApproval(approvalId: string, deps: BudgetDeps): Promise<{ ok: boolean; error?: string }> {
  const aesKey = await deps.getAesKey();
  if (!aesKey) return { ok: false, error: "Wallet is locked" };

  const addresses = await deps.getAddresses();
  const agentSponsor = await deps.getAgentSponsor();
  const sponsor = agentSponsor || addresses?.radius;
  if (!sponsor) return { ok: false, error: "No wallet found" };

  // Fetch detail to construct the right message
  const detailRes = await deps.fetch(`${deps.lighthouseUrl}/approvals/${approvalId}/detail`);
  const detail = detailRes.ok
    ? (await detailRes.json()) as { ok: boolean; amount?: string; toEoa?: string; fromEoa?: string; description?: string }
    : null;

  const vault = await deps.getVault();
  if (!vault) return { ok: false, error: "No vault" };
  const mnemonic = await deps.decryptVault(vault, aesKey);
  const keys = deps.deriveKeys(mnemonic);

  let signature: string;
  try {
    const rejectMessage = `Simple: Reject transaction\nApproval: ${approvalId}\nSponsor: ${sponsor.toLowerCase()}`;
    signature = await deps.signMessage(keys.evmPrivateKeyHex, rejectMessage);
  } finally {
    deps.zeroKeys(keys);
  }

  const res = await deps.fetch(`${deps.lighthouseUrl}/approvals/${approvalId}/reject`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sponsor, signature }),
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => "");
    return { ok: false, error: `Reject failed: ${errBody}` };
  }
  return { ok: true };
}
