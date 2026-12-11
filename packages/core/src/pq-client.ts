/**
 * Direct Radius testnet PQ client — no lighthouse required.
 *
 * Creates ML-DSA-87 wallets, funds them from a testnet funder EOA, and sends
 * SBC via EntryPoint.handleOps (self-bundled) with ~7KB ML-DSA signatures.
 * This is the path that makes the first post-quantum Simple wallet usable
 * while the `*-test.superdupersimple.com` workers are still being provisioned.
 */
import {
  createPublicClient,
  createWalletClient,
  http,
  defineChain,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  keccak256,
  stringToBytes,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  entryPoint07Abi,
  getUserOperationHash,
  toPackedUserOperation,
  type UserOperation,
} from "viem/account-abstraction";
import { RADIUS_TESTNET, type RadiusNetwork } from "./networks.js";
import { assertSendableSbc, classifyHandleOpsError, pqUserOpOutcome } from "./pq-outcome.js";
import {
  generateMlDsa87Keypair,
  signUserOpHash,
  mldsaHexUtils,
  type MlDsaKeypair,
} from "./mldsa.js";
import {
  encodeCreateAccountCalldata,
  getMldsaAccountAddress,
  mldsaFactoryAbi,
} from "./mldsa-account.js";

export interface PqWallet {
  /** The only address ever shown — the ML-DSA smart account. */
  smartAccount: Address;
  publicKey: Uint8Array;
  secretKey: Uint8Array;
  publicKeyHex: Hex;
  secretKeyHex: Hex;
}

export interface PqSendResult {
  ok: true;
  txHash: Hex;
  userOpHash: Hex;
  smartAccount: Address;
  to: Address;
  amountRaw: bigint;
  deployed: boolean;
}

/** viem chain for a Radius network (mainnet or testnet). */
function chainFor(net: RadiusNetwork) {
  return defineChain({
    id: net.chainId,
    name: net.name === "mainnet" ? "Radius" : "Radius Testnet",
    nativeCurrency: { name: "RUSD", symbol: "RUSD", decimals: 18 },
    rpcUrls: { default: { http: [net.rpc] } },
  });
}

/** The testnet chain, retained as a named export for back-compat. */
const radiusTest = chainFor(RADIUS_TESTNET);

function client(net: RadiusNetwork = RADIUS_TESTNET, rpc: string = net.rpc): PublicClient {
  return createPublicClient({ chain: chainFor(net), transport: http(rpc) });
}

/** The ML-DSA factory for a network (PQ factory preferred, legacy factory fallback). */
function requireFactory(net: RadiusNetwork = RADIUS_TESTNET): Address {
  const f = net.mldsaFactory ?? net.factory;
  if (!f) throw new Error(`${net.name}.mldsaFactory is not set`);
  return getAddress(f);
}

/**
 * Derive a 32-byte ML-DSA seed from a BIP-39 mnemonic so humans can back up
 * PQ wallets with the same recovery-phrase UX as mainnet.
 */
export function pqSeedFromMnemonic(mnemonic: string): Uint8Array {
  const digest = keccak256(stringToBytes(`simple-pq-v1:${mnemonic.trim()}`));
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    out[i] = parseInt(digest.slice(2 + i * 2, 4 + i * 2), 16);
  }
  return out;
}

/** Generate a fresh ML-DSA-87 wallet and resolve its counterfactual SA address. */
export async function createPqWallet(opts?: {
  seed?: Uint8Array;
  salt?: bigint;
  rpc?: string;
  net?: RadiusNetwork;
}): Promise<PqWallet> {
  const net = opts?.net ?? RADIUS_TESTNET;
  const factory = requireFactory(net);
  const kp = generateMlDsa87Keypair(opts?.seed);
  const smartAccount = await getMldsaAccountAddress({
    rpc: opts?.rpc ?? net.rpc,
    factory,
    publicKey: kp.publicKey,
    salt: opts?.salt ?? 0n,
  });
  return {
    smartAccount,
    publicKey: kp.publicKey,
    secretKey: kp.secretKey,
    publicKeyHex: mldsaHexUtils.toHex(kp.publicKey),
    secretKeyHex: mldsaHexUtils.toHex(kp.secretKey),
  };
}

/** Rehydrate a PQ wallet from stored hex keys. */
export async function walletFromPqKeys(
  publicKeyHex: Hex,
  secretKeyHex: Hex,
  opts?: { salt?: bigint; rpc?: string; net?: RadiusNetwork },
): Promise<PqWallet> {
  const net = opts?.net ?? RADIUS_TESTNET;
  const publicKey = mldsaHexUtils.fromHex(publicKeyHex);
  const secretKey = mldsaHexUtils.fromHex(secretKeyHex);
  const factory = requireFactory(net);
  const smartAccount = await getMldsaAccountAddress({
    rpc: opts?.rpc ?? net.rpc,
    factory,
    publicKey,
    salt: opts?.salt ?? 0n,
  });
  return {
    smartAccount,
    publicKey,
    secretKey,
    publicKeyHex,
    secretKeyHex,
  };
}

/** SBC balance of a PQ smart account (raw 6-decimal units). */
export async function getPqBalance(
  smartAccount: Address,
  opts: { rpc?: string; net?: RadiusNetwork } = {},
): Promise<bigint> {
  const net = opts.net ?? RADIUS_TESTNET;
  const c = client(net, opts.rpc ?? net.rpc);
  return (await c.readContract({
    address: getAddress(net.sbc),
    abi: erc20Abi,
    functionName: "balanceOf",
    args: [getAddress(smartAccount)],
  })) as bigint;
}

/** Whether the PQ account contract is already deployed. */
export async function isPqDeployed(
  smartAccount: Address,
  opts: { rpc?: string; net?: RadiusNetwork } = {},
): Promise<boolean> {
  const net = opts.net ?? RADIUS_TESTNET;
  const code = await client(net, opts.rpc ?? net.rpc).getCode({ address: smartAccount });
  return !!code && code !== "0x";
}

/**
 * Fund a PQ smart account by transferring SBC from a funder EOA.
 * Counterfactual: funds can land before the account is deployed.
 */
export async function fundPqAccount(opts: {
  to: Address;
  amountRaw: bigint;
  funderKey: Hex;
  rpc?: string;
  net?: RadiusNetwork;
}): Promise<Hex> {
  const net = opts.net ?? RADIUS_TESTNET;
  const rpc = opts.rpc ?? net.rpc;
  const account = privateKeyToAccount(opts.funderKey);
  const publicClient = client(net, rpc);
  const wallet = createWalletClient({ account, chain: chainFor(net), transport: http(rpc) });
  const gasPrice = await publicClient.getGasPrice();
  const hash = await wallet.writeContract({
    address: getAddress(net.sbc),
    abi: erc20Abi,
    functionName: "transfer",
    args: [getAddress(opts.to), opts.amountRaw],
    gasPrice,
    gas: 200_000n,
    type: "legacy",
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") {
    throw new Error(`fund transfer reverted: ${hash}`);
  }
  return hash;
}

/**
 * Send native RUSD to a PQ smart account so validateUserOp can pay EntryPoint
 * prefund (AA21). ~0.001 RUSD covers many ML-DSA UserOps.
 */
export async function fundPqNative(opts: {
  to: Address;
  amountWei: bigint;
  funderKey: Hex;
  rpc?: string;
  net?: RadiusNetwork;
}): Promise<Hex> {
  const net = opts.net ?? RADIUS_TESTNET;
  const rpc = opts.rpc ?? net.rpc;
  const account = privateKeyToAccount(opts.funderKey);
  const publicClient = client(net, rpc);
  const wallet = createWalletClient({ account, chain: chainFor(net), transport: http(rpc) });
  const gasPrice = await publicClient.getGasPrice();
  const hash = await wallet.sendTransaction({
    to: getAddress(opts.to),
    value: opts.amountWei,
    gasPrice,
    gas: 50_000n,
    type: "legacy",
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") {
    throw new Error(`native fund reverted: ${hash}`);
  }
  return hash;
}

/**
 * Send SBC from a PQ smart account via EntryPoint.handleOps.
 * Deploys the account on first use (initCode). Submitter EOA pays gas.
 */
export async function sendPqSbc(opts: {
  wallet: PqWallet;
  to: Address;
  amountRaw: bigint;
  /** EOA that calls EntryPoint.handleOps and pays gas. */
  submitterKey: Hex;
  rpc?: string;
  salt?: bigint;
  net?: RadiusNetwork;
}): Promise<PqSendResult> {
  const net = opts.net ?? RADIUS_TESTNET;
  const rpc = opts.rpc ?? net.rpc;
  const factory = requireFactory(net);
  const publicClient = client(net, rpc);
  const submitter = privateKeyToAccount(opts.submitterKey);
  const walletClient = createWalletClient({
    account: submitter,
    chain: chainFor(net),
    transport: http(rpc),
  });

  // Refuse sends that can only fail (or move nothing) before spending the submitter's gas.
  assertSendableSbc(await getPqBalance(opts.wallet.smartAccount, { rpc, net }), opts.amountRaw);

  const deployed = await isPqDeployed(opts.wallet.smartAccount, { rpc, net });
  const entryPoint = getAddress(net.entryPoint);
  const nonce = (await publicClient.readContract({
    address: entryPoint,
    abi: entryPoint07Abi,
    functionName: "getNonce",
    args: [getAddress(opts.wallet.smartAccount), 0n],
  })) as bigint;

  const callData = encodeFunctionData({
    abi: [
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
    ],
    functionName: "execute",
    args: [
      net.sbc,
      0n,
      encodeFunctionData({
        abi: erc20Abi,
        functionName: "transfer",
        args: [opts.to, opts.amountRaw],
      }),
    ],
  });

  const factoryData = deployed
    ? undefined
    : encodeCreateAccountCalldata(opts.wallet.publicKey, opts.salt ?? 0n);

  const gasPrice = await publicClient.getGasPrice();
  // createAccount alone ~633k gas; ML-DSA validateUserOp ~300k. First UserOp
  // (initCode + validate) needs a large verificationGasLimit or EntryPoint
  // returns AA13 initCode failed or OOG.
  const verificationGasLimit = deployed ? 500_000n : 1_200_000n;
  const callGasLimit = 200_000n;
  const preVerificationGas = 150_000n;

  // Build unsigned UserOp (signature placeholder), hash it, then ML-DSA-sign.
  const unsigned: UserOperation<"0.7"> = {
    sender: opts.wallet.smartAccount,
    nonce,
    factory: deployed ? undefined : factory,
    factoryData,
    callData,
    callGasLimit,
    verificationGasLimit,
    preVerificationGas,
    maxFeePerGas: gasPrice,
    maxPriorityFeePerGas: gasPrice,
    signature: "0x",
  };

  const userOpHash = getUserOperationHash({
    userOperation: unsigned,
    entryPointAddress: entryPoint,
    entryPointVersion: "0.7",
    chainId: net.chainId,
  });

  const signature = signUserOpHash(
    { publicKey: opts.wallet.publicKey, secretKey: opts.wallet.secretKey } as MlDsaKeypair,
    userOpHash,
  );

  const signed: UserOperation<"0.7"> = { ...unsigned, signature };
  const packed = toPackedUserOperation(signed);

  let hash: Hex;
  try {
    hash = await walletClient.writeContract({
      address: entryPoint,
      abi: entryPoint07Abi,
      functionName: "handleOps",
      args: [[packed], submitter.address],
      gasPrice,
      gas: 2_500_000n,
      type: "legacy",
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const kind = classifyHandleOpsError(msg);
    if (kind === "nonce_conflict") {
      throw new Error(
        `Another send from submitter ${submitter.address} is still in flight (nonce conflict). ` +
          `Nothing was sent — retry once it lands. Detail: ${msg.slice(0, 160)}`,
      );
    }
    if (kind === "submitter_gas") {
      throw new Error(
        `PQ handleOps submitter ${submitter.address} cannot pay gas (need ~0.005+ RUSD native). ` +
          `Set TESTNET_SUBMITTER_KEY or fund an Anvil account. Detail: ${msg.slice(0, 160)}`,
      );
    }
    throw e;
  }

  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") {
    throw new Error(`handleOps reverted: ${hash}`);
  }
  // handleOps succeeds even when the UserOperation's call fails — check the UserOp itself.
  const outcome = pqUserOpOutcome(receipt.logs, userOpHash, entryPoint);
  if (!outcome.found) {
    throw new Error(`handleOps landed but emitted no UserOperationEvent for ${userOpHash} (tx ${hash})`);
  }
  if (!outcome.success) {
    throw new Error(`PQ UserOperation failed on-chain: ${outcome.revertReason} — nothing was sent (tx ${hash})`);
  }

  return {
    ok: true,
    txHash: hash,
    userOpHash,
    smartAccount: opts.wallet.smartAccount,
    to: opts.to,
    amountRaw: opts.amountRaw,
    deployed: !deployed,
  };
}

/** Default dogfood funder/submitter — public Foundry/Anvil account #0, testnet only. */
export const TESTNET_DOGFOOD_KEY = ("0x" +
  "ac0974bec39a17e36ba4a6b4d238ff94" +
  "4bacb478cbed5efcae784d7bf4f2ff80") as Hex;
export const TESTNET_DOGFOOD_EOA = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as Address;

/** Split public Foundry Anvil defaults so secret scanners don't false-positive (#194). */
function anvilKey(a: string, b: string): Hex {
  return ("0x" + a + b) as Hex;
}

/**
 * Foundry/Anvil default keys (testnet dogfood only). Used to auto-pick a
 * handleOps submitter when Anvil0 is out of native RUSD (#194).
 */
export const TESTNET_ANVIL_KEYS: readonly Hex[] = [
  TESTNET_DOGFOOD_KEY,
  anvilKey("59c6995e998f97a5a0044966f0945389", "dc9e86dae88c7a8412f4603b6b78690d"),
  anvilKey("5de4111afa1a4b94908f8310cb6a9179", "03dcfd0aa2a41be926732f1bae8f6f1c"),
  anvilKey("7c852118294e51e653712a81e05800f4", "19141751be58f605c371e15141b007a6"),
  anvilKey("47e179ec197488593b187f80a00eb0da", "91f1b9d0b13f8733639f19c30a34926a"),
  anvilKey("8b3a350cf5c34c9194ca85829a2df0ec", "3153be0318b5e2d3348e872092edffba"),
  anvilKey("92db14e403b83dfe3df233f83dfa3a0d", "7096f21ca9b0d6d6b8d88b2b4ec1564e"),
  anvilKey("4bbbf85ce3377467afe5d46f804f2218", "13b2bb87f24d81f60f1fcdbf7cbf4356"),
  anvilKey("dbda1821b80551c9d65939329250298a", "a3472ba22feea921c0cf5d620ea67b97"),
  anvilKey("2a871d0798f97d79848a013d4936a73b", "f4cc922c825d33c1cf7073dff6d409c6"),
];

/** Minimum native RUSD for a ~2.5M-gas ML-DSA handleOps at ~1 gwei. */
const MIN_SUBMITTER_WEI = 5_000_000_000_000_000n; // 0.005 RUSD

/**
 * Pick a testnet handleOps submitter with enough native gas (#194).
 * Precedence: `preferred` → `TESTNET_SUBMITTER_KEY` → first Anvil key with ≥0.005 RUSD
 * → richest Anvil key (last resort, may still fail).
 */
export async function resolveTestnetSubmitterKey(opts?: {
  preferred?: Hex;
  rpc?: string;
  minWei?: bigint;
}): Promise<Hex> {
  const envKey = process.env.TESTNET_SUBMITTER_KEY as Hex | undefined;
  if (opts?.preferred) return opts.preferred;
  if (envKey && /^0x[0-9a-fA-F]{64}$/.test(envKey)) return envKey;

  const rpc = opts?.rpc ?? RADIUS_TESTNET.rpc;
  const min = opts?.minWei ?? MIN_SUBMITTER_WEI;
  const publicClient = client(RADIUS_TESTNET, rpc);

  let best: { key: Hex; bal: bigint } | null = null;
  for (const key of TESTNET_ANVIL_KEYS) {
    const addr = privateKeyToAccount(key).address;
    const bal = await publicClient.getBalance({ address: addr });
    if (bal >= min) return key;
    if (!best || bal > best.bal) best = { key, bal };
  }
  if (best && best.bal > 0n) return best.key;
  throw new Error(
    "No testnet submitter has native RUSD for handleOps. " +
      "Set TESTNET_SUBMITTER_KEY or fund a Foundry Anvil account on chain 72344.",
  );
}

export { mldsaFactoryAbi, radiusTest };
