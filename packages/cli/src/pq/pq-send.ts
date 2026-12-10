/**
 * Sponsored (GASLESS) post-quantum send on Radius mainnet.
 *
 * This is the proven mainnet PQ path (docs/radius-mldsa87-findings.md F7): the
 * EXISTING SBC paymaster + relay bundler sponsor a UserOperation from an
 * ML-DSA-87 smart account — no paymaster/relay redeploy, no native RUSD in the
 * PQ SA. The PQ account is the sole FUND signer (ML-DSA); an invisible ECDSA
 * "auth key" (derived from the same mnemonic) only SIGNS the relay request so
 * the relay can rate-limit by EOA. The auth key never controls funds.
 *
 * Shape of a send:
 *   1. build UserOp (initCode on first use) calling `execute`/`executeBatch`
 *   2. ask the relay paymaster for `pm_getPaymasterData` (signed request)
 *   3. ML-DSA-sign the userOpHash, place `publicKey||sig` on `signature`
 *   4. submit `eth_sendUserOperation` via the relay bundler (gasless)
 *   5. poll `eth_getUserOperationReceipt`
 *
 * The ~7 KB ML-DSA signature + the precompile staticcall during validation are
 * accepted by the Radius bundler; client gas ceilings must be raised to cover
 * the first-deploy verification (~1.6M) — see PQ_GAS_CEILINGS.
 */
import {
  createPublicClient,
  defineChain,
  encodeFunctionData,
  getAddress,
  http,
  toHex,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createPaymasterClient, getUserOperationHash } from "viem/account-abstraction";
import { type RadiusNetwork } from "./networks.js";
import { signUserOpHash, mldsaHexUtils, type MlDsaKeypair } from "./mldsa.js";
import { encodeCreateAccountCalldata, mldsaFactoryAbi } from "./mldsa-account.js";

/**
 * Gas ceilings for sponsored PQ UserOps. The ~7 KB ML-DSA signature + the
 * precompile staticcall make validation far heavier than ECDSA. First deploy
 * (initCode + createAccount ~633k + validate) needs ~1.6M verification;
 * subsequent sends only validate (~400k). preVerificationGas carries the big
 * signature in calldata (~300k).
 */
export const PQ_GAS_CEILINGS = {
  firstDeploy: {
    callGasLimit: 250_000n,
    verificationGasLimit: 1_600_000n,
    preVerificationGas: 300_000n,
  },
  subsequent: {
    callGasLimit: 250_000n,
    verificationGasLimit: 400_000n,
    preVerificationGas: 300_000n,
  },
} as const;

/**
 * Call-gas budget PER call in an `executeBatch`. Measured: a cold SBC transfer
 * (fresh recipient SSTORE, compliance logic) uses ~90–98k; 120k gives margin.
 * For a batch of N calls, callGasLimit = PQ_PER_CALL_GAS × N (uniform per call)
 * — a shared base starves the trailing calls and they OOG/revert (#200). Keep
 * batch size modest so total gas (call + ~400k verification + 300k preVerif)
 * stays under the bundler's ceiling (~1.6M observed).
 */
export const PQ_PER_CALL_GAS = 120_000n;

const executeAbi = [
  {
    type: "function",
    name: "execute",
    stateMutability: "nonpayable",
    inputs: [
      { name: "dest", type: "address" },
      { name: "value", type: "uint256" },
      { name: "func", type: "bytes" },
    ],
    outputs: [],
  },
] as const;

const executeBatchAbi = [
  {
    type: "function",
    name: "executeBatch",
    stateMutability: "nonpayable",
    inputs: [
      { name: "dest", type: "address[]" },
      { name: "value", type: "uint256[]" },
      { name: "func", type: "bytes[]" },
    ],
    outputs: [],
  },
] as const;

const getNonceAbi = [
  {
    type: "function",
    name: "getNonce",
    stateMutability: "view",
    inputs: [
      { name: "sender", type: "address" },
      { name: "key", type: "uint192" },
    ],
    outputs: [{ type: "uint256" }],
  },
] as const;

/** A single call the PQ account should make via `execute`/`executeBatch`. */
export interface PqCall {
  to: Address;
  value?: bigint;
  data?: Hex;
}

/** The PQ keypair + resolved smart-account address (the only shown address). */
export interface PqSigner {
  smartAccount: Address;
  publicKey: Uint8Array;
  secretKey: Uint8Array;
}

export interface PqSponsoredResult {
  ok: boolean;
  userOpHash: Hex;
  txHash: Hex | null;
  sender: Address;
  deployed: boolean;
  success: boolean | null;
}

function chainFor(net: RadiusNetwork) {
  return defineChain({
    id: net.chainId,
    name: net.name === "mainnet" ? "Radius" : "Radius Testnet",
    nativeCurrency: { name: "RUSD", symbol: "RUSD", decimals: 18 },
    rpcUrls: { default: { http: [net.rpc] } },
  });
}

/**
 * A signed JSON-RPC caller for the relay. Signs every request with the
 * invisible ECDSA auth key (EIP-191 over `simple:ts:path:sha256(body)`), which
 * is how the relay authenticates + rate-limits the caller. Mirrors the relay's
 * `verifySignedRequest`.
 */
export function createSignedRelayRpc(authKey: Hex, relayUrl: string) {
  const account = privateKeyToAccount(authKey);
  const pathname = new URL(relayUrl).pathname;
  return async (method: string, params: unknown[]): Promise<any> => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
    const timestamp = Date.now().toString();
    const enc = new TextEncoder().encode(body);
    const digest = await crypto.subtle.digest("SHA-256", enc);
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
    return res.json().catch(() => ({ error: { message: `relay ${res.status}` } }));
  };
}

/** Encode the account callData for one or more calls (`execute`/`executeBatch`). */
function encodeAccountCalldata(calls: PqCall[]): Hex {
  if (calls.length === 1) {
    const c = calls[0];
    return encodeFunctionData({
      abi: executeAbi,
      functionName: "execute",
      args: [c.to, c.value ?? 0n, (c.data ?? "0x") as Hex],
    });
  }
  return encodeFunctionData({
    abi: executeBatchAbi,
    functionName: "executeBatch",
    args: [
      calls.map((c) => c.to),
      calls.map((c) => c.value ?? 0n),
      calls.map((c) => (c.data ?? "0x") as Hex),
    ],
  });
}

/**
 * Send a sponsored (gasless) PQ UserOperation on a Radius network.
 *
 * @param opts.net      the Radius network (uses net.relay / net.entryPoint / net.mldsaFactory)
 * @param opts.signer   the ML-DSA keypair + resolved SA address (sole fund signer)
 * @param opts.authKey  invisible ECDSA key that signs the relay request (rate-limit identity)
 * @param opts.calls    one or more calls to execute from the SA
 * @param opts.salt     CREATE2 salt (default 0)
 */
export async function pqSendSponsored(opts: {
  net: RadiusNetwork;
  signer: PqSigner;
  authKey: Hex;
  calls: PqCall[];
  salt?: bigint;
  relayUrl?: string;
  pollAttempts?: number;
}): Promise<PqSponsoredResult> {
  const { net, signer, authKey, calls } = opts;
  if (!calls.length) throw new Error("pqSendSponsored: no calls");
  const factory = net.mldsaFactory ?? net.factory;
  if (!factory) throw new Error(`${net.name}.mldsaFactory is not set`);
  const entryPoint = getAddress(net.entryPoint);
  const relayUrl = opts.relayUrl ?? net.services.relay;
  const salt = opts.salt ?? 0n;

  const pub = createPublicClient({ chain: chainFor(net), transport: http(net.rpc) });
  const relayRpc = createSignedRelayRpc(authKey, relayUrl);

  const sender = getAddress(signer.smartAccount);
  const code = await pub.getCode({ address: sender });
  const alreadyDeployed = !!code && code !== "0x";

  const nonce = (await pub.readContract({
    address: entryPoint,
    abi: getNonceAbi,
    functionName: "getNonce",
    args: [sender, 0n],
  })) as bigint;

  const callData = encodeAccountCalldata(calls);
  const gasPrice = await pub.getGasPrice();
  const gas = alreadyDeployed ? PQ_GAS_CEILINGS.subsequent : PQ_GAS_CEILINGS.firstDeploy;
  // callGasLimit must cover every call in an executeBatch — the base ceiling
  // only budgets a single `execute`. A batch gets a uniform per-call budget so
  // trailing calls don't OOG/revert (success=false). See #200 — this was
  // mis-diagnosed as "executeBatch broken" when the real cause was a fixed 250k
  // callGasLimit used for multi-call funding batches.
  const callGasLimit =
    calls.length <= 1 ? gas.callGasLimit : PQ_PER_CALL_GAS * BigInt(calls.length);

  const factoryData = alreadyDeployed
    ? undefined
    : encodeCreateAccountCalldata(signer.publicKey, salt);

  // Paymaster client that speaks the relay's signed JSON-RPC.
  const paymasterClient = createPaymasterClient({
    transport: http(relayUrl, {
      fetchFn: async (_url, init) => {
        const b = JSON.parse((init?.body as string) ?? "{}");
        const j = await relayRpc(b.method, b.params);
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: b.id,
            ...(j.error ? { error: j.error } : { result: j.result }),
          }),
          { headers: { "Content-Type": "application/json" } },
        );
      },
    }),
  });

  const baseOp = {
    sender,
    nonce,
    ...(alreadyDeployed ? {} : { factory: getAddress(factory), factoryData }),
    callData,
    callGasLimit,
    verificationGasLimit: gas.verificationGasLimit,
    preVerificationGas: gas.preVerificationGas,
    maxFeePerGas: gasPrice,
    maxPriorityFeePerGas: gasPrice,
  };

  const pm = await paymasterClient.getPaymasterData({
    ...baseOp,
    chainId: net.chainId,
    entryPointAddress: entryPoint,
  });

  const kp: MlDsaKeypair = { publicKey: signer.publicKey, secretKey: signer.secretKey };
  const fullOp = {
    ...baseOp,
    paymaster: pm.paymaster,
    paymasterData: pm.paymasterData,
    paymasterVerificationGasLimit: pm.paymasterVerificationGasLimit ?? 100_000n,
    paymasterPostOpGasLimit: pm.paymasterPostOpGasLimit ?? 60_000n,
    signature: signUserOpHash(kp, ("0x" + "00".repeat(32)) as Hex),
  };

  const userOpHash = getUserOperationHash({
    userOperation: fullOp,
    entryPointAddress: entryPoint,
    entryPointVersion: "0.7",
    chainId: net.chainId,
  });
  const signature = signUserOpHash(kp, userOpHash);

  const rpcOp: Record<string, unknown> = {
    sender,
    nonce: toHex(nonce),
    callData,
    callGasLimit: toHex(callGasLimit),
    verificationGasLimit: toHex(gas.verificationGasLimit),
    preVerificationGas: toHex(gas.preVerificationGas),
    maxFeePerGas: toHex(gasPrice),
    maxPriorityFeePerGas: toHex(gasPrice),
    paymaster: pm.paymaster,
    paymasterVerificationGasLimit: toHex(fullOp.paymasterVerificationGasLimit),
    paymasterPostOpGasLimit: toHex(fullOp.paymasterPostOpGasLimit),
    paymasterData: pm.paymasterData,
    signature,
  };
  if (!alreadyDeployed) {
    rpcOp.factory = getAddress(factory);
    rpcOp.factoryData = factoryData;
  }

  const sent = await relayRpc("eth_sendUserOperation", [rpcOp, entryPoint]);
  if (sent.error) {
    throw new Error(`relay rejected PQ UserOp: ${JSON.stringify(sent.error).slice(0, 300)}`);
  }
  const opHash = (sent.result ?? userOpHash) as Hex;

  // Poll the relay for the receipt.
  const attempts = opts.pollAttempts ?? 60;
  let rcpt: any = null;
  for (let i = 0; i < attempts && !rcpt; i++) {
    const r = await relayRpc("eth_getUserOperationReceipt", [opHash]);
    if (r.result) rcpt = r.result;
    else await new Promise((s) => setTimeout(s, 1500));
  }

  // #201: `ok` must reflect on-chain execution, not merely bundler acceptance.
  // A relay *rejection* already throws above. Here we distinguish:
  //   - receipt present + success  → ok:true,  success:true
  //   - receipt present + reverted → ok:false, success:false  (was wrongly ok:true)
  //   - no receipt yet (poll timeout) → ok:true, success:null  (submitted, unconfirmed)
  const executed = rcpt ? rcpt.success !== false : null;
  return {
    ok: executed !== false,
    userOpHash: opHash,
    txHash: (rcpt?.receipt?.transactionHash ?? null) as Hex | null,
    sender,
    deployed: !alreadyDeployed,
    success: executed,
  };
}

/**
 * Generic dApp-call variant used by the extension's web3 provider
 * (`eth_sendTransaction`). Identical to `pqSendSponsored` — kept as a named
 * alias so provider code reads clearly.
 */
export const pqSendUserOp = pqSendSponsored;

export { mldsaFactoryAbi };
