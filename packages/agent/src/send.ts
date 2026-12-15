/**
 * Send SBC — single and batch transfers.
 *
 * Uses viem + permissionless internally. Callers just provide
 * credentials and destination(s).
 *
 * sendBatch builds ONE executeBatch UserOp with all transfers,
 * rather than one UserOp per recipient.
 */
import {
  createPublicClient,
  defineChain,
  encodeFunctionData,
  erc20Abi,
  http,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { toSimpleSmartAccount } from "permissionless/accounts";
import {
  createBundlerClient,
  createPaymasterClient,
} from "viem/account-abstraction";
import { createSignedFetch } from "./relay.js";
import { waitForReceipt } from "./receipts.js";
import { GAS_CEILINGS, SBC, ENTRY_POINT } from "./constants.js";
import { formatRawUsd, microToRaw } from "./networks.js";
import type { AgentCredentials, SendResult, BatchSendResult } from "./types.js";

/**
 * Derive a deterministic 192-bit EntryPoint nonce *key* from an idempotency key.
 *
 * ERC-4337 v0.7 nonces are 2D: (key: uint192, seq: uint64). By deriving the key
 * from a per-send idempotency token and always using seq 0, two submissions of
 * the SAME logical send (e.g. the CLI's direct relay path and its lighthouse
 * fallback) target the SAME nonce. The EntryPoint then guarantees at-most-once:
 * whichever lands first consumes (key, 0); the other is rejected at validation
 * (AA25) before any funds move. This makes a retry/fallback impossible to
 * double-spend without any extra state store. (#105)
 *
 * MUST stay byte-for-byte identical to the lighthouse implementation in
 * workers/lighthouse/src/index.ts (deriveNonceKeyFromIdempotency).
 */
export async function deriveNonceKey(idempotencyKey: string): Promise<bigint> {
  const data = new TextEncoder().encode(idempotencyKey);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  const first24 = digest.slice(0, 24); // 192 bits
  return BigInt("0x" + [...first24].map((b) => b.toString(16).padStart(2, "0")).join(""));
}

/**
 * Build a bundler client for the given credentials.
 * Shared by sendSbc() and sendBatch().
 */
async function makeBundler(creds: AgentCredentials) {
  const chain = defineChain({
    id: creds.chain.id,
    name: creds.chain.id === 84532 ? "Base Sepolia" : "Base",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [creds.chain.rpc] } },
  });

  const owner = privateKeyToAccount(creds.privateKey);
  const client = createPublicClient({ chain, transport: http(creds.chain.rpc) });

  const account = await toSimpleSmartAccount({
    client,
    owner,
    entryPoint: { address: ENTRY_POINT, version: "0.7" },
    factoryAddress: creds.factory,
    address: creds.smartAccount,
  });

  const signedFetch = createSignedFetch(creds.relay, creds.privateKey, creds.eoa);
  const relayTransport = http(creds.relay, { fetchFn: signedFetch });
  const gasPrice = await client.getGasPrice();

  const bundler = createBundlerClient({
    account,
    client,
    transport: relayTransport,
    paymaster: createPaymasterClient({ transport: relayTransport }),
    userOperation: {
      estimateFeesPerGas: async () => ({
        maxFeePerGas: gasPrice,
        maxPriorityFeePerGas: gasPrice,
      }),
    },
  });

  return { bundler, signedFetch };
}

/**
 * Send SBC to a single recipient.
 *
 * @param creds - Agent wallet credentials
 * @param to - Recipient SA address (hex)
 * @param amount - Amount in micro-units (bigint, 6 decimals). Lifted to
 *   on-chain raw units for the active chain (×10^12 on Base mainnet 18dp).
 * @param awaitReceipt - Whether to poll for confirmation (default true)
 */
export async function sendSbc(
  creds: AgentCredentials,
  to: Hex,
  amount: bigint,
  awaitReceipt: boolean = true,
  opts: { idempotencyKey?: string } = {},
): Promise<SendResult> {
  const rawAmount = microToRaw(amount, creds.chain.id);
  // Pre-check SA balance to avoid burning paymaster gas on a guaranteed revert
  const chain = defineChain({
    id: creds.chain.id,
    name: creds.chain.id === 84532 ? "Base Sepolia" : "Base",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [creds.chain.rpc] } },
  });
  const preClient = createPublicClient({ chain, transport: http(creds.chain.rpc) });
  const saBalance = await preClient.readContract({
    address: SBC,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: [creds.smartAccount],
  });
  if (saBalance < rawAmount) {
    throw new Error(
      `insufficient_balance: SA has $${formatRawUsd(saBalance, creds.chain.id)}, need $${formatRawUsd(rawAmount, creds.chain.id)}. ` +
      (saBalance === 0n ? "Funds may be on your EOA — run sweep first." : ""),
    );
  }

  const { bundler, signedFetch } = await makeBundler(creds);

  const callData = encodeFunctionData({
    abi: erc20Abi,
    functionName: "transfer",
    args: [to, rawAmount],
  });

  // Try dynamic gas estimation first; fall back to hardcoded ceilings
  // (new accounts fail estimation because the SA isn't deployed yet)
  let gasOverrides: Record<string, bigint> = { ...GAS_CEILINGS };
  try {
    const estimate = await bundler.estimateUserOperationGas({
      calls: [{ to: SBC, data: callData, value: 0n }],
    });
    if (estimate.callGasLimit && estimate.verificationGasLimit) {
      gasOverrides = {
        preVerificationGas: estimate.preVerificationGas ?? GAS_CEILINGS.preVerificationGas,
        verificationGasLimit: estimate.verificationGasLimit,
        callGasLimit: estimate.callGasLimit,
        paymasterVerificationGasLimit: estimate.paymasterVerificationGasLimit ?? GAS_CEILINGS.paymasterVerificationGasLimit,
        paymasterPostOpGasLimit: estimate.paymasterPostOpGasLimit ?? GAS_CEILINGS.paymasterPostOpGasLimit,
      };
    }
  } catch {
    // Estimation failed (new account, paymaster issue) — use hardcoded ceilings
  }

  // EntryPoint v0.7 nonces are 2D: (key: uint192, seq: uint64); each key has its
  // own sequence counter. We use seq 0 and a unique key per send so parallel
  // sends don't block each other.
  //
  // When an idempotencyKey is supplied, derive the key deterministically so the
  // direct path and any fallback (lighthouse) share the SAME nonce — the chain
  // then enforces at-most-once and a retry can't double-spend. (#105)
  // Otherwise fall back to a random key (legacy behavior).
  let nonceKey: bigint;
  if (opts.idempotencyKey) {
    nonceKey = await deriveNonceKey(opts.idempotencyKey);
  } else {
    const nonceKeyBytes = new Uint8Array(24); // uint192 = 24 bytes
    crypto.getRandomValues(nonceKeyBytes);
    nonceKey = BigInt("0x" + [...nonceKeyBytes].map(b => b.toString(16).padStart(2, "0")).join(""));
  }

  const userOpHash = await bundler.sendUserOperation({
    calls: [{ to: SBC, data: callData, value: 0n }],
    nonce: nonceKey << 64n, // shift to key position (upper 192 bits), seq = 0
    ...gasOverrides,
  });

  if (!awaitReceipt) {
    return { userOpHash: userOpHash as Hex, confirmed: false };
  }

  const receipt = await waitForReceipt(signedFetch, creds.relay, userOpHash);
  if (receipt.timedOut) {
    // UserOp was submitted but we couldn't get a receipt in time.
    // The tx is likely still pending — do NOT treat this as a failure
    // and do NOT retry, or funds will be sent twice.
    return {
      userOpHash: userOpHash as Hex,
      confirmed: false,
      pending: true,
    };
  }
  if (!receipt.success) {
    throw new Error(
      `send_reverted: UserOp ${userOpHash} confirmed but reverted on-chain (tx ${receipt.txHash})`,
    );
  }
  return {
    userOpHash: userOpHash as Hex,
    txHash: receipt.txHash,
    confirmed: true,
  };
}

/**
 * Gas per ERC-20 transfer call within an executeBatch.
 * ~120k base + ~110k per call. Capped at a reasonable limit.
 */
function batchGasCeilings(callCount: number) {
  return {
    preVerificationGas: BigInt(25_000 + 5_000 * callCount),
    verificationGasLimit: 240_000n,
    callGasLimit: BigInt(120_000 + 110_000 * callCount),
    paymasterVerificationGasLimit: 60_000n,
    paymasterPostOpGasLimit: 30_000n,
  };
}

/**
 * Send SBC to multiple recipients in ONE executeBatch UserOp.
 *
 * All transfers are bundled into a single UserOp using the SimpleAccount's
 * executeBatch function. This is cheaper and faster than sequential sends.
 *
 * @param creds - Agent wallet credentials
 * @param recipients - Array of {to, amount} pairs
 */
export async function sendBatch(
  creds: AgentCredentials,
  recipients: { to: Hex; amount: bigint }[],
): Promise<BatchSendResult> {
  if (recipients.length === 0) {
    return { results: [], succeeded: 0, failed: 0 };
  }

  // Single recipient — just use sendSbc
  if (recipients.length === 1) {
    try {
      const res = await sendSbc(creds, recipients[0].to, recipients[0].amount);
      return {
        results: [{ to: recipients[0].to, ok: res.confirmed, userOpHash: res.userOpHash, txHash: res.txHash }],
        succeeded: res.confirmed ? 1 : 0,
        failed: res.confirmed ? 0 : 1,
      };
    } catch (e) {
      return {
        results: [{ to: recipients[0].to, ok: false, error: (e as Error).message }],
        succeeded: 0,
        failed: 1,
      };
    }
  }

  // Multiple recipients — build one executeBatch UserOp
  const { bundler, signedFetch } = await makeBundler(creds);

  const calls = recipients.map((r) => ({
    to: SBC as Hex,
    data: encodeFunctionData({
      abi: erc20Abi,
      functionName: "transfer",
      args: [r.to, microToRaw(r.amount, creds.chain.id)],
    }),
    value: 0n,
  }));

  try {
    // Try dynamic gas estimation; fall back to sized ceilings
    let gasOverrides: Record<string, bigint> = { ...batchGasCeilings(recipients.length) };
    try {
      const estimate = await bundler.estimateUserOperationGas({ calls });
      if (estimate.callGasLimit && estimate.verificationGasLimit) {
        gasOverrides = {
          preVerificationGas: estimate.preVerificationGas ?? gasOverrides.preVerificationGas,
          verificationGasLimit: estimate.verificationGasLimit,
          callGasLimit: estimate.callGasLimit,
          paymasterVerificationGasLimit: estimate.paymasterVerificationGasLimit ?? gasOverrides.paymasterVerificationGasLimit,
          paymasterPostOpGasLimit: estimate.paymasterPostOpGasLimit ?? gasOverrides.paymasterPostOpGasLimit,
        };
      }
    } catch { /* use sized ceilings */ }

    const userOpHash = await bundler.sendUserOperation({
      calls,
      ...gasOverrides,
    });

    const receipt = await waitForReceipt(signedFetch, creds.relay, userOpHash);

    // All transfers in one UserOp succeed or fail together
    const results = recipients.map((r) => ({
      to: r.to,
      ok: receipt.success,
      userOpHash: userOpHash as Hex,
      txHash: receipt.txHash,
    }));

    return {
      results,
      succeeded: receipt.success ? recipients.length : 0,
      failed: receipt.success ? 0 : recipients.length,
    };
  } catch (e) {
    // If the batch UserOp fails, all recipients fail
    return {
      results: recipients.map((r) => ({
        to: r.to,
        ok: false,
        error: (e as Error).message,
      })),
      succeeded: 0,
      failed: recipients.length,
    };
  }
}
