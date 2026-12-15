/**
 * Send: build a sponsored SBC transfer UserOp on the home chain (Base).
 *
 * - SimpleAccount on Base (canonical EntryPoint v0.7)
 * - EIP-1559 gas (sponsored by the Base AA paymaster via the relay)
 * - Dynamic gas estimation with hardcoded ceilings as fallback
 *
 * SBC amounts use the home chain's token decimals (18 on Base mainnet), never
 * a hardcoded value.
 */
import {
  createPublicClient,
  encodeFunctionData,
  erc20Abi,
  http,
  parseUnits,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  createBundlerClient,
  createPaymasterClient,
} from "viem/account-abstraction";
import { HOME_CHAIN } from "./chains";
import { getHomeAccount } from "./accounts";

/** Base mainnet RPC for the home SimpleAccount client. */
const BASE_RPC = "https://mainnet.base.org";

/**
 * Normalize a relay URL to the home-chain (Base) RPC path. Callers historically
 * passed `.../rpc/radius`; the home chain is Base now, so route to `/rpc/base`.
 */
function homeRelayUrl(relayUrl: string): string {
  return relayUrl.replace(/\/rpc\/radius$/, "/rpc/base");
}

/**
 * Create a fetch wrapper that signs relay requests.
 * Must match the relay's buildSignatureMessage format.
 */
function createSignedRelayFetch(relayUrl: string, privateKey: Hex): typeof fetch {
  const account = privateKeyToAccount(privateKey);
  const eoaAddress = account.address;

  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as Request).url;

    if (!url.startsWith(relayUrl)) return fetch(input, init);

    const timestamp = Date.now().toString();
    const pathname = new URL(url).pathname;
    const bodyStr = typeof init?.body === "string" ? init.body : null;

    let bodyHash = "empty";
    if (bodyStr) {
      const encoded = new TextEncoder().encode(bodyStr);
      const hashBuffer = await crypto.subtle.digest("SHA-256", encoded);
      bodyHash = Array.from(new Uint8Array(hashBuffer))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
    }

    const message = `simple:${timestamp}:${pathname}:${bodyHash}`;
    const signature = await account.signMessage({ message });

    const headers = new Headers(init?.headers);
    headers.set("X-Simple-Address", eoaAddress);
    headers.set("X-Simple-Timestamp", timestamp);
    headers.set("X-Simple-Signature", signature);

    return fetch(input, { ...init, headers });
  };
}

// Hardcoded gas ceilings — these are the max we ever submit
const GAS_CEILINGS = {
  preVerificationGas: 25_000n,
  verificationGasLimit: 240_000n,
  callGasLimit: 150_000n,
  paymasterVerificationGasLimit: 60_000n,
  paymasterPostOpGasLimit: 30_000n,
} as const;

// Higher ceilings for arbitrary dApp calls (eth_sendTransaction) — a contract
// interaction can need far more call gas than a plain SBC transfer. We still
// clamp dynamic estimates to these so a bad estimate can't drain the paymaster.
const GENERIC_GAS_CEILINGS = {
  preVerificationGas: 80_000n,
  verificationGasLimit: 600_000n,
  callGasLimit: 3_000_000n,
  paymasterVerificationGasLimit: 100_000n,
  paymasterPostOpGasLimit: 60_000n,
} as const;

/** Clamp an estimated value to the ceiling. */
function clampGas(estimated: bigint, ceiling: bigint): bigint {
  return estimated > 0n && estimated < ceiling ? estimated : ceiling;
}

/**
 * Build the home (Base) SimpleAccount + sponsored bundler client used by every
 * send path (SBC transfer, arbitrary dApp call). EIP-1559 gas, Base AA paymaster.
 */
async function homeBundler(evmPrivateKey: Hex, relayUrl: string) {
  const account = await getHomeAccount(evmPrivateKey);
  const client = createPublicClient({
    chain: HOME_CHAIN.chain,
    transport: http(BASE_RPC),
  });

  const url = homeRelayUrl(relayUrl);
  const signedFetch = createSignedRelayFetch(url, evmPrivateKey);
  const relayTransport = http(url, { fetchFn: signedFetch });
  const paymaster = createPaymasterClient({ transport: relayTransport });
  const bundler = createBundlerClient({
    account,
    client,
    chain: HOME_CHAIN.chain,
    transport: relayTransport,
    paymaster,
    // Base is EIP-1559; let the bundler/paymaster estimate fees.
  });

  return { account, client, bundler };
}

/** Poll the bundler for a UserOp receipt (up to ~60s). */
async function pollUserOpReceipt(
  bundler: Awaited<ReturnType<typeof homeBundler>>["bundler"],
  userOpHash: Hex,
): Promise<SendResult> {
  type Rcpt = { success: boolean; receipt: { transactionHash: Hex } };
  let receipt: Rcpt | null = null;
  for (let i = 0; i < 60 && receipt === null; i++) {
    const r = (await bundler
      .request({
        method: "eth_getUserOperationReceipt",
        params: [userOpHash],
      } as never)
      .catch(() => null)) as Rcpt | null;
    if (r) receipt = r;
    else await new Promise((res) => setTimeout(res, 1000));
  }

  return {
    userOpHash,
    txHash: receipt?.receipt.transactionHash ?? null,
    success: receipt?.success ?? false,
    pending: receipt === null,
  };
}

export interface SendResult {
  /** UserOp hash from the bundler */
  userOpHash: Hex;
  /** On-chain transaction hash (may be null if receipt times out) */
  txHash: Hex | null;
  /** Whether the UserOp executed successfully on-chain */
  success: boolean;
  /** True when the receipt timed out but the UserOp was submitted */
  pending: boolean;
}

/**
 * Send SBC to a recipient on Base via a sponsored UserOp.
 *
 * @param evmPrivateKey - The owner's private key (from the unlocked vault)
 * @param to - Recipient address
 * @param amountUsd - Dollar amount as a string like "0.01" or "25.00"
 * @param relayUrl - The relay Worker URL that proxies to the AA endpoint
 */
export async function sendSbc(
  evmPrivateKey: Hex,
  to: Hex,
  amountUsd: string,
  relayUrl: string,
): Promise<SendResult> {
  const amount = parseUnits(amountUsd, HOME_CHAIN.sbc.decimals); // SBC on Base = 18 decimals
  if (amount <= 0n) throw new Error("Amount must be positive");

  const { account, bundler } = await homeBundler(evmPrivateKey, relayUrl);

  const callData = encodeFunctionData({
    abi: erc20Abi,
    functionName: "transfer",
    args: [to, amount],
  });

  // Try dynamic gas estimation, fall back to hardcoded ceilings
  let gasLimits: Record<string, bigint> = { ...GAS_CEILINGS };
  try {
    const estimate = await bundler.request({
      method: "eth_estimateUserOperationGas",
      params: [{
        sender: account.address,
        callData: encodeFunctionData({
          abi: erc20Abi,
          functionName: "transfer",
          args: [to, amount],
        }),
        nonce: "0x0",
      }, HOME_CHAIN.entryPoint],
    } as never) as Record<string, string> | null;

    if (estimate) {
      const parse = (v: string | undefined) => v ? BigInt(v) : 0n;
      gasLimits = {
        preVerificationGas: clampGas(parse(estimate.preVerificationGas), GAS_CEILINGS.preVerificationGas),
        verificationGasLimit: clampGas(parse(estimate.verificationGasLimit), GAS_CEILINGS.verificationGasLimit),
        callGasLimit: clampGas(parse(estimate.callGasLimit), GAS_CEILINGS.callGasLimit),
        paymasterVerificationGasLimit: GAS_CEILINGS.paymasterVerificationGasLimit,
        paymasterPostOpGasLimit: GAS_CEILINGS.paymasterPostOpGasLimit,
      };
    }
  } catch {
    // Estimation failed — use hardcoded ceilings
  }

  const userOpHash = await bundler.sendUserOperation({
    calls: [{ to: HOME_CHAIN.sbc.address, data: callData, value: 0n }],
    preVerificationGas: gasLimits.preVerificationGas,
    verificationGasLimit: gasLimits.verificationGasLimit,
    callGasLimit: gasLimits.callGasLimit,
    paymasterVerificationGasLimit: gasLimits.paymasterVerificationGasLimit,
    paymasterPostOpGasLimit: gasLimits.paymasterPostOpGasLimit,
  });

  return pollUserOpReceipt(bundler, userOpHash as Hex);
}

/** A single call for a sponsored UserOp (e.g. a dApp `eth_sendTransaction`). */
export interface DappCall {
  /** Target contract or recipient. Required — contract creation is unsupported. */
  to: Hex;
  /** ABI-encoded calldata. Defaults to `0x` (plain value transfer). */
  data?: Hex;
  /** Native ETH value in wei. Defaults to 0. */
  value?: bigint;
}

/**
 * Execute one or more arbitrary calls from the Base SimpleAccount as a single
 * sponsored UserOp. This is the gasless equivalent of `eth_sendTransaction`:
 * the call executes from the smart account (the funds account of record),
 * signed by the owner EOA, with gas paid by the paymaster.
 *
 * @param evmPrivateKey - The owner's private key (from the unlocked vault)
 * @param calls - The call(s) to batch into one UserOp
 * @param relayUrl - The relay Worker URL that proxies to the AA endpoint
 */
export async function sendUserOp(
  evmPrivateKey: Hex,
  calls: DappCall[],
  relayUrl: string,
): Promise<SendResult> {
  if (!calls.length) throw new Error("No calls to execute");
  for (const c of calls) {
    if (!c.to || !/^0x[0-9a-fA-F]{40}$/.test(c.to)) {
      throw new Error("Each call needs a valid `to` address (contract creation is not supported)");
    }
  }

  const { bundler } = await homeBundler(evmPrivateKey, relayUrl);
  const normalized = calls.map((c) => ({
    to: c.to,
    data: (c.data ?? "0x") as Hex,
    value: c.value ?? 0n,
  }));

  // Prefer a dynamic estimate (clamped), fall back to generous ceilings.
  let gasLimits: Record<string, bigint> = { ...GENERIC_GAS_CEILINGS };
  try {
    const est = await bundler.estimateUserOperationGas({ calls: normalized });
    gasLimits = {
      preVerificationGas: clampGas(est.preVerificationGas, GENERIC_GAS_CEILINGS.preVerificationGas),
      verificationGasLimit: clampGas(est.verificationGasLimit, GENERIC_GAS_CEILINGS.verificationGasLimit),
      callGasLimit: clampGas(est.callGasLimit, GENERIC_GAS_CEILINGS.callGasLimit),
      paymasterVerificationGasLimit: GENERIC_GAS_CEILINGS.paymasterVerificationGasLimit,
      paymasterPostOpGasLimit: GENERIC_GAS_CEILINGS.paymasterPostOpGasLimit,
    };
  } catch {
    // Estimation failed — use generous ceilings
  }

  const userOpHash = await bundler.sendUserOperation({
    calls: normalized,
    preVerificationGas: gasLimits.preVerificationGas,
    verificationGasLimit: gasLimits.verificationGasLimit,
    callGasLimit: gasLimits.callGasLimit,
    paymasterVerificationGasLimit: gasLimits.paymasterVerificationGasLimit,
    paymasterPostOpGasLimit: gasLimits.paymasterPostOpGasLimit,
  });

  return pollUserOpReceipt(bundler, userOpHash as Hex);
}
