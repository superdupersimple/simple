/**
 * What actually happened to a self-submitted PQ UserOperation.
 *
 * `EntryPoint.handleOps` succeeds as a transaction even when the UserOperation's
 * call fails (e.g. an SBC transfer larger than the balance): the outcome lives in
 * the `UserOperationEvent.success` flag, with the reason in
 * `UserOperationRevertReason`. Checking only `receipt.status` reports "sent" for
 * transfers that moved nothing (reproduced on Radius testnet: `send 5` from a
 * $0.021 wallet → tx status 1, UserOp success=false, 0 SBC moved).
 */
import {
  decodeAbiParameters,
  getAddress,
  toEventSelector,
  type Address,
  type Hex,
} from "viem";

export const USER_OPERATION_EVENT_TOPIC = toEventSelector(
  "UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)",
);
export const USER_OPERATION_REVERT_REASON_TOPIC = toEventSelector(
  "UserOperationRevertReason(bytes32,address,uint256,bytes)",
);

/** Minimal log shape (viem `Log` is assignable to it). */
export interface OutcomeLog {
  address: Address | string;
  topics: readonly (Hex | null)[] | Hex[];
  data: Hex;
}

export interface PqUserOpOutcome {
  /** A UserOperationEvent for this userOpHash was emitted by the EntryPoint. */
  found: boolean;
  /** The UserOperation's call succeeded (always false when not found). */
  success: boolean;
  actualGasUsed?: bigint;
  /** Decoded revert reason when the call failed (Error(string) text, or raw hex). */
  revertReason?: string;
}

function decodeRevert(data: Hex): string {
  if (!data || data === "0x") return "reverted without a reason (often out of gas)";
  if (data.slice(0, 10).toLowerCase() === "0x08c379a0") {
    try {
      const [msg] = decodeAbiParameters([{ type: "string" }], `0x${data.slice(10)}` as Hex);
      return msg as string;
    } catch {
      /* fall through */
    }
  }
  return `revert data ${data.slice(0, 74)}`;
}

/** Find this UserOperation's outcome in a handleOps receipt's logs. */
export function pqUserOpOutcome(
  logs: readonly OutcomeLog[],
  userOpHash: Hex,
  entryPoint: Address,
): PqUserOpOutcome {
  const ep = getAddress(entryPoint);
  const hash = userOpHash.toLowerCase();
  const fromEp = (l: OutcomeLog) => {
    try {
      return getAddress(l.address as string) === ep;
    } catch {
      return false;
    }
  };
  let outcome: PqUserOpOutcome = { found: false, success: false };
  for (const l of logs) {
    if (!fromEp(l) || (l.topics[1] ?? "").toLowerCase() !== hash) continue;
    const t0 = (l.topics[0] ?? "").toLowerCase();
    if (t0 === USER_OPERATION_EVENT_TOPIC.toLowerCase()) {
      const [, success, , actualGasUsed] = decodeAbiParameters(
        [{ type: "uint256" }, { type: "bool" }, { type: "uint256" }, { type: "uint256" }],
        l.data,
      );
      outcome = { ...outcome, found: true, success: success as boolean, actualGasUsed: actualGasUsed as bigint };
    } else if (t0 === USER_OPERATION_REVERT_REASON_TOPIC.toLowerCase()) {
      const [, reason] = decodeAbiParameters([{ type: "uint256" }, { type: "bytes" }], l.data);
      outcome = { ...outcome, revertReason: decodeRevert(reason as Hex) };
    }
  }
  if (outcome.found && !outcome.success && !outcome.revertReason) {
    outcome.revertReason = "reverted without a reason (often out of gas)";
  }
  return outcome;
}

/** SBC has 6 decimals: refuse amounts that round to zero or exceed the balance. */
export function assertSendableSbc(balanceRaw: bigint, amountRaw: bigint): void {
  if (amountRaw <= 0n) {
    throw new Error("Amount rounds to $0 — SBC has 6 decimals (smallest unit $0.000001).");
  }
  if (balanceRaw < amountRaw) {
    const fmt = (v: bigint) => `$${(Number(v) / 1e6).toFixed(6)}`;
    throw new Error(`Insufficient SBC: the smart account holds ${fmt(balanceRaw)}, sending ${fmt(amountRaw)}.`);
  }
}

export type HandleOpsErrorKind = "nonce_conflict" | "submitter_gas" | "other";

/** Classify a handleOps submission error so the CLI can say what really went wrong. */
export function classifyHandleOpsError(message: string): HandleOpsErrorKind {
  if (/replacement transaction underpriced|nonce too low|nonce has already been used|already known|AA25/i.test(message)) {
    return "nonce_conflict";
  }
  if (/insufficient funds|intrinsic gas|gas floor|out of gas|Exec Failed/i.test(message)) return "submitter_gas";
  return "other";
}
