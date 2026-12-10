/**
 * Auto-settle: swap any non-SBC-on-Radius deposits into SBC on Radius
 * via Brale's swap API (mainnet: swap.stablecoin.xyz, testnet: Brale
 * better-intents-ui-testnet on Base Sepolia ↔ Radius 72344).
 *
 * Flow for each unsettled deposit (e.g. USDC on Base):
 *   1. POST /api/xchain/evm-origin/open/build  → get escrow order
 *   2. Approve escrow to spend the input token on Base
 *   3. Call escrow.open(order, "0x", fillerData) on Base
 *   4. Solver delivers SBC on Radius (~5s p50)
 *
 * The wallet only needs the EVM private key; gas on Base is paid by the
 * paymaster on mainnet (testnet reports gasless:false).
 */
import {
  createPublicClient,
  encodeFunctionData,
  http,
  custom,
  erc20Abi,
  type Hex,
  parseAbi,
  defineChain,
} from "viem";
import { getRadiusAccount } from "./accounts";
import { privateKeyToAccount } from "viem/accounts";
import { createBundlerClient, createPaymasterClient } from "viem/account-abstraction";
import { toSimpleSmartAccount } from "permissionless/accounts";
import { CHAINS } from "./chains";
import {
  activeNetwork,
  baseSettleFor,
  resolveNetwork,
  swapApiFor,
  type RadiusNetwork,
  type RadiusNetworkName,
} from "./networks";

/** ABI for the escrow's `open` function */
const escrowAbi = parseAbi([
  "function open((address settlementContract, address swapper, uint256 nonce, uint256 originChainId, uint256 initiateDeadline, uint256 fillDeadline, bytes32 orderDataType, bytes orderData) order, bytes signature, bytes fillerData) external",
]);

/**
 * A viem transport that signs every relay JSON-RPC request with the ECDSA auth
 * key, matching the relay's `verifySignedRequest` (EIP-191 over
 * `simple:<ts>:<pathname>:<sha256(body)>`). The relay rejects unsigned RPC with
 * 401, so the bundler/paymaster clients MUST use this — a plain `http()`
 * transport silently breaks settle with "pm_getPaymasterStubData → 401". (#205)
 */
function signedRelayTransport(relayUrl: string, authPrivateKey: Hex) {
  const account = privateKeyToAccount(authPrivateKey);
  const pathname = new URL(relayUrl).pathname;
  let nextId = 0;
  return custom({
    async request({ method, params }: { method: string; params?: unknown[] }) {
      const body = JSON.stringify({ jsonrpc: "2.0", id: ++nextId, method, params: params ?? [] });
      const timestamp = Date.now().toString();
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
      const bodyHash = Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
      const signature = await account.signMessage({
        message: `simple:${timestamp}:${pathname}:${bodyHash}`,
      });
      const res = await fetch(relayUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Simple-Address": account.address,
          "X-Simple-Timestamp": timestamp,
          "X-Simple-Signature": signature,
        },
        body,
      });
      const json = (await res.json().catch(() => ({
        error: { code: -32000, message: `relay ${res.status}` },
      }))) as { result?: unknown; error?: { code?: number; message?: string } };
      if (json.error) {
        const err = new Error(json.error.message || `relay error ${res.status}`) as Error & { code?: number };
        err.code = json.error.code;
        throw err;
      }
      return json.result;
    },
  });
}

export interface SettleResult {
  ok: boolean;
  txHash?: string;
  orderId?: string;
  error?: string;
}

export interface SettleStatus {
  status: "pending" | "settling" | "done" | "error";
  orderId?: string;
  message?: string;
}

export type SettleNetworkOpt = RadiusNetwork | RadiusNetworkName | undefined;

function netFrom(opt?: SettleNetworkOpt): RadiusNetwork {
  if (opt && typeof opt === "object") return opt;
  if (typeof opt === "string") return resolveNetwork(opt);
  return activeNetwork();
}

function baseChainFor(net: RadiusNetwork) {
  const b = net.baseSettle;
  return defineChain({
    id: b.chainId,
    name: b.name,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [...b.rpcs] } },
    blockExplorers: { default: { name: b.name, url: b.explorer } },
  });
}

/**
 * Check if there are unsettled deposits on Base that should be swept to Radius.
 * Returns the total unsettled amount in 6-decimal USD terms.
 */
export async function getUnsettledBalance(
  baseAddress: Hex,
  network?: SettleNetworkOpt,
): Promise<{
  tokens: { symbol: string; address: Hex; balance: bigint; usdAmount: string }[];
  totalUsd: string;
}> {
  const net = netFrom(network);
  const profile = baseSettleFor(net);
  const client = createPublicClient({
    chain: baseChainFor(net),
    transport: http(profile.rpcs[0]),
  });

  const results = await Promise.all(
    profile.tokens.map(async (token) => {
      const balance = await client.readContract({
        address: token.address,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [baseAddress],
      });
      return { ...token, balance };
    }),
  );

  const tokens = results
    .filter((t) => t.balance > 0n)
    .map((t) => {
      // Normalize to 6-decimal USD for display
      const normalized =
        t.decimals === 6 ? t.balance : t.balance / 10n ** BigInt(t.decimals - 6);
      const usd = Number(normalized) / 1e6;
      return {
        symbol: t.symbol,
        address: t.address as Hex,
        balance: t.balance,
        usdAmount: usd.toFixed(2),
      };
    });

  const totalNormalized = tokens.reduce((sum, t) => {
    const meta = profile.tokens.find((x) => x.symbol === t.symbol);
    const decimals = meta?.decimals ?? 6;
    const norm = decimals === 6 ? t.balance : t.balance / 10n ** BigInt(decimals - 6);
    return sum + norm;
  }, 0n);

  return {
    tokens,
    totalUsd: (Number(totalNormalized) / 1e6).toFixed(2),
  };
}

/** EIP-2612 permit types */
const PERMIT_TYPES = {
  Permit: [
    { name: "owner", type: "address" },
    { name: "spender", type: "address" },
    { name: "value", type: "uint256" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
} as const;

const permitAbi = parseAbi([
  "function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s) external",
  "function nonces(address owner) view returns (uint256)",
]);

/**
 * Settle one token from Base to SBC on Radius — gaslessly.
 *
 * The EOA holds stablecoins on Base but has no ETH for gas. We use:
 *   1. EIP-2612 permit: EOA signs off-chain approval for the escrow
 *   2. SimpleAccount UserOp: SA submits permit() + escrow.open() via paymaster
 *
 * The solver fills the order on Radius within ~5s.
 *
 * @param relayUrl - The relay Worker URL for the Base bundler/paymaster
 */
/**
 * Settle one token from Base to SBC on Radius — gaslessly.
 *
 * The EOA holds stablecoins on Base but has no ETH for gas. Flow:
 *   1. Compute the SA address on Base (the SA will be the swapper)
 *   2. Build the cross-chain order with the SA as the user
 *   3. EOA signs a permit granting the SA allowance over the input token
 *   4. SA submits a sponsored UserOp with:
 *      a. token.permit(EOA→SA)        — set allowance from EOA to SA
 *      b. token.transferFrom(EOA→SA)  — move tokens into the SA
 *      c. token.approve(escrow)       — approve escrow to pull from SA
 *      d. escrow.open(order)          — open the cross-chain order (msg.sender == swapper == SA ✓)
 *   5. Solver fills on Radius within ~5s
 */
export async function settleToRadius(
  evmPrivateKey: Hex,
  radiusAddress: Hex,
  tokenSymbol: string,
  amount: number,
  relayUrl?: string,
  network?: SettleNetworkOpt,
): Promise<SettleResult> {
  const net = netFrom(network);
  const profile = baseSettleFor(net);
  const swapApi = swapApiFor(net);
  const chain = baseChainFor(net);

  const account = privateKeyToAccount(evmPrivateKey);
  const eoaAddress = account.address;

  if (!relayUrl) {
    return { ok: false, error: "No relay URL for sponsored settle" };
  }

  const publicClient = createPublicClient({
    chain,
    transport: http(profile.rpcs[0]),
  });

  // 0. Derive the SA address on Base (this is the swapper for the order)
  const saAccount = await toSimpleSmartAccount({
    client: publicClient,
    owner: account,
    entryPoint: { address: profile.entryPoint, version: "0.7" },
  });
  const saAddress = saAccount.address;

  // 1. Build the cross-chain order with the SA as user/swapper
  const buildRes = await fetch(`${swapApi}/api/xchain/evm-origin/open/build`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      user: saAddress,
      src: "base",
      dst: "radius",
      inSym: tokenSymbol,
      outSym: "SBC",
      uiAmount: amount,
      recipient: radiusAddress,
    }),
  });

  if (!buildRes.ok) {
    const err = await buildRes.json().catch(() => ({ error: "build failed" }));
    return { ok: false, error: err.error || `build returned ${buildRes.status}` };
  }

  const build = await buildRes.json();
  if (build.error) return { ok: false, error: build.error };

  const escrowAddress = build.escrow as Hex;
  const inputToken = build.inputToken as Hex;
  const inputAmount = BigInt(build.inputAmount);

  // 2. EOA signs a permit granting the SA allowance
  const nonce = await publicClient.readContract({
    address: inputToken,
    abi: permitAbi,
    functionName: "nonces",
    args: [eoaAddress],
  });

  const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600);

  const tokenMeta = profile.tokens.find(
    (t) => t.address.toLowerCase() === inputToken.toLowerCase(),
  );
  const permitDomain = tokenMeta
    ? { name: tokenMeta.permitName, version: tokenMeta.permitVersion }
    : { name: "USD Coin", version: "2" };

  const permitSig = await account.signTypedData({
    domain: {
      name: permitDomain.name,
      version: permitDomain.version,
      chainId: profile.chainId,
      verifyingContract: inputToken,
    },
    types: PERMIT_TYPES,
    primaryType: "Permit",
    message: {
      owner: eoaAddress,
      spender: saAddress,
      value: inputAmount,
      nonce,
      deadline,
    },
  });

  const pr = `0x${permitSig.slice(2, 66)}` as Hex;
  const ps = `0x${permitSig.slice(66, 130)}` as Hex;
  const pv = parseInt(permitSig.slice(130, 132), 16);

  // 3. Build the batch of calls for the SA UserOp
  const calls: { to: Hex; data: Hex; value: bigint }[] = [];

  // (a) permit: set EOA→SA allowance
  calls.push({
    to: inputToken,
    data: encodeFunctionData({
      abi: permitAbi,
      functionName: "permit",
      args: [eoaAddress, saAddress, inputAmount, deadline, pv, pr, ps],
    }),
    value: 0n,
  });

  // (b) transferFrom: pull tokens from EOA into SA
  calls.push({
    to: inputToken,
    data: encodeFunctionData({
      abi: erc20Abi,
      functionName: "transferFrom",
      args: [eoaAddress, saAddress, inputAmount],
    }),
    value: 0n,
  });

  // (c) approve: let escrow pull tokens from SA
  calls.push({
    to: inputToken,
    data: encodeFunctionData({
      abi: erc20Abi,
      functionName: "approve",
      args: [escrowAddress, inputAmount],
    }),
    value: 0n,
  });

  // (d) escrow.open: open the cross-chain order (msg.sender == SA == swapper)
  const order = {
    settlementContract: build.order.settlementContract as Hex,
    swapper: build.order.swapper as Hex,
    nonce: BigInt(build.order.nonce),
    originChainId: BigInt(build.order.originChainId),
    initiateDeadline: BigInt(build.order.initiateDeadline),
    fillDeadline: BigInt(build.order.fillDeadline),
    orderDataType: build.order.orderDataType as Hex,
    orderData: build.order.orderData as Hex,
  };

  calls.push({
    to: escrowAddress,
    data: encodeFunctionData({
      abi: escrowAbi,
      functionName: "open",
      args: [order, "0x", build.fillerData as Hex],
    }),
    value: 0n,
  });

  // 4. Submit as a sponsored UserOp. Relay RPC must be signed by the EOA auth
  //    key (#205) — the paymaster/bundler calls 401 otherwise.
  try {
    const relayTransport = signedRelayTransport(relayUrl, evmPrivateKey);
    const paymaster = createPaymasterClient({ transport: relayTransport });
    const bundler = createBundlerClient({
      account: saAccount,
      client: publicClient,
      chain,
      transport: relayTransport,
      paymaster,
    });

    console.warn("[Simple] Submitting gasless Base settle UserOp (4 calls)...");
    const userOpHash = await bundler.sendUserOperation({
      calls,
      preVerificationGas: 80_000n,
      verificationGasLimit: 400_000n,
      callGasLimit: 800_000n,
      paymasterVerificationGasLimit: 100_000n,
      paymasterPostOpGasLimit: 50_000n,
    });

    // Poll for receipt
    type Rcpt = { success: boolean; receipt: { transactionHash: Hex } };
    let receipt: Rcpt | null = null;
    for (let i = 0; i < 30 && receipt === null; i++) {
      const r2 = (await bundler
        .request({ method: "eth_getUserOperationReceipt", params: [userOpHash] } as never)
        .catch(() => null)) as Rcpt | null;
      if (r2) receipt = r2;
      else await new Promise((res) => setTimeout(res, 2000));
    }

    if (receipt?.success) {
      console.warn("[Simple] Base settle confirmed:", receipt.receipt.transactionHash);
      return { ok: true, txHash: receipt.receipt.transactionHash, orderId: build.orderId };
    } else if (receipt && !receipt.success) {
      console.warn("[Simple] Base settle reverted:", receipt.receipt.transactionHash);
      return { ok: false, error: `Settle reverted: ${receipt.receipt.transactionHash}`, orderId: build.orderId };
    } else {
      return { ok: true, txHash: userOpHash as Hex, orderId: build.orderId };
    }
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    console.warn("[Simple] Base settle UserOp failed:", msg.slice(0, 200));
    return { ok: false, error: `settle failed: ${msg.slice(0, 100)}` };
  }
}

/**
 * EIP-3009 TransferWithAuthorization — gasless consolidation of SBC from EOA → SA.
 *
 * The SBC token (0x33ad9e4...) is a UUPS proxy. Its implementation supports:
 * - EIP-2612 permit (d505accf)
 * - EIP-3009 transferWithAuthorization (e3ee160e)
 * - EIP-712 domain: { name: "Stable Coin", version: "1", chainId: 723487, verifyingContract: proxy }
 *
 * Flow:
 *   1. EOA signs an EIP-712 TransferWithAuthorization message (off-chain, no gas)
 *   2. SA submits a sponsored UserOp calling transferWithAuthorization on SBC
 *   3. Paymaster pays gas — EOA never sends a tx, Turnstile never fires
 */

const transferWithAuthorizationAbi = parseAbi([
  "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s) external",
]);

/** EIP-712 domain for the SBC token on Radius */
const SBC_EIP712_DOMAIN = {
  name: "Stable Coin",
  version: "1",
  chainId: 723487,
  verifyingContract: CHAINS.radius.sbc.address as Hex,
} as const;

/** EIP-3009 TransferWithAuthorization typed data */
const TRANSFER_WITH_AUTHORIZATION_TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

/**
 * Consolidate SBC from the EOA on Radius to the SimpleAccount — gaslessly.
 *
 * SAFETY: The EOA never sends a raw transaction on Radius. The EOA signs an
 * off-chain EIP-712 authorization, and the SA submits it via a sponsored UserOp.
 * This avoids the Turnstile entirely (no rUSD gas needed from the EOA).
 *
 * @param relayUrl - The relay Worker URL for the bundler/paymaster
 */
export async function consolidateEoaToSimpleAccount(
  evmPrivateKey: Hex,
  simpleAccountAddress: Hex,
  relayUrl?: string,
): Promise<{ ok: boolean; txHash?: string; amount?: string; error?: string }> {
  const account = privateKeyToAccount(evmPrivateKey);

  const radiusClient = createPublicClient({
    chain: CHAINS.radius.chain,
    transport: http(),
  });

  // Check EOA's SBC balance on Radius
  const sbcBalance = await radiusClient.readContract({
    address: CHAINS.radius.sbc.address,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: [account.address],
  });

  if (sbcBalance === 0n) {
    return { ok: true, amount: "0.00" };
  }

  if (account.address.toLowerCase() === simpleAccountAddress.toLowerCase()) {
    return { ok: true, amount: "0.00" };
  }

  const usd = (Number(sbcBalance) / 1e6).toFixed(2);

  if (!relayUrl) {
    return { ok: false, amount: usd, error: "No relay URL for sponsored consolidation" };
  }

  // 1. Build the EIP-3009 authorization for the EOA to sign
  const nonce = `0x${Array.from(crypto.getRandomValues(new Uint8Array(32)))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")}` as Hex;

  const validAfter = 0n;
  const validBefore = BigInt(Math.floor(Date.now() / 1000) + 3600); // 1 hour

  const message = {
    from: account.address,
    to: simpleAccountAddress,
    value: sbcBalance,
    validAfter,
    validBefore,
    nonce,
  };

  // 2. EOA signs the EIP-712 typed data (off-chain, zero gas)
  const signature = await account.signTypedData({
    domain: SBC_EIP712_DOMAIN,
    types: TRANSFER_WITH_AUTHORIZATION_TYPES,
    primaryType: "TransferWithAuthorization",
    message,
  });

  // Split signature into v, r, s
  const r = `0x${signature.slice(2, 66)}` as Hex;
  const s = `0x${signature.slice(66, 130)}` as Hex;
  const v = parseInt(signature.slice(130, 132), 16);

  // 3. Build the calldata for transferWithAuthorization
  const callData = encodeFunctionData({
    abi: transferWithAuthorizationAbi,
    functionName: "transferWithAuthorization",
    args: [account.address, simpleAccountAddress, sbcBalance, validAfter, validBefore, nonce, v, r, s],
  });

  // 4. Build and submit a sponsored UserOp from the SA
  try {

    const saAccount = await getRadiusAccount(evmPrivateKey);

    const gasPrice = await radiusClient.getGasPrice();
    const relayTransport = signedRelayTransport(relayUrl, evmPrivateKey);
    const paymaster = createPaymasterClient({ transport: relayTransport });
    const bundler = createBundlerClient({
      account: saAccount,
      client: radiusClient,
      chain: CHAINS.radius.chain,
      transport: relayTransport,
      paymaster,
      userOperation: {
        estimateFeesPerGas: async () => ({
          maxFeePerGas: gasPrice,
          maxPriorityFeePerGas: gasPrice,
        }),
      },
    });

    const userOpHash = await bundler.sendUserOperation({
      calls: [{ to: CHAINS.radius.sbc.address, data: callData, value: 0n }],
      preVerificationGas: 25_000n,
      verificationGasLimit: 240_000n,
      callGasLimit: 150_000n,
      paymasterVerificationGasLimit: 60_000n,
      paymasterPostOpGasLimit: 30_000n,
    });

    // Poll for receipt
    type Rcpt = { success: boolean; receipt: { transactionHash: Hex } };
    let receipt: Rcpt | null = null;
    for (let i = 0; i < 30 && receipt === null; i++) {
      const r2 = (await bundler
        .request({ method: "eth_getUserOperationReceipt", params: [userOpHash] } as never)
        .catch(() => null)) as Rcpt | null;
      if (r2) receipt = r2;
      else await new Promise((res) => setTimeout(res, 1000));
    }

    if (receipt?.success) {
      return { ok: true, txHash: receipt.receipt.transactionHash, amount: usd };
    } else if (receipt && !receipt.success) {
      return { ok: false, amount: usd, error: "UserOp reverted on-chain" };
    } else {
      return { ok: true, txHash: userOpHash as Hex, amount: usd };
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.warn("[Simple] Consolidation UserOp failed:", msg.slice(0, 200));
    return { ok: false, amount: usd, error: `UserOp failed: ${msg.slice(0, 100)}` };
  }
}

/**
 * Check the status of a cross-chain settlement order.
 */
export async function checkSettleStatus(
  orderId: string,
  network?: SettleNetworkOpt,
): Promise<SettleStatus> {
  const swapApi = swapApiFor(netFrom(network));
  try {
    const res = await fetch(
      `${swapApi}/api/xchain/status/${orderId}?rail=base-%3Eradius`,
    );
    if (!res.ok) return { status: "pending", orderId };

    const data = await res.json();
    if (data.status === "claimed" || data.status === "done") {
      return { status: "done", orderId, message: "Settled to Radius" };
    }
    if (data.status === "refunded" || data.status === "error") {
      return { status: "error", orderId, message: data.status };
    }
    return { status: "settling", orderId, message: data.status };
  } catch {
    return { status: "pending", orderId };
  }
}
