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
import { RADIUS_TESTNET } from "./networks.js";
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

const radiusTest = defineChain({
  id: RADIUS_TESTNET.chainId,
  name: "Radius Testnet",
  nativeCurrency: { name: "RUSD", symbol: "RUSD", decimals: 18 },
  rpcUrls: { default: { http: [RADIUS_TESTNET.rpc] } },
});

function client(rpc = RADIUS_TESTNET.rpc): PublicClient {
  return createPublicClient({ chain: radiusTest, transport: http(rpc) });
}

function requireFactory(): Address {
  if (!RADIUS_TESTNET.factory) throw new Error("RADIUS_TESTNET.factory is not set");
  return getAddress(RADIUS_TESTNET.factory);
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
}): Promise<PqWallet> {
  const factory = requireFactory();
  const kp = generateMlDsa87Keypair(opts?.seed);
  const smartAccount = await getMldsaAccountAddress({
    rpc: opts?.rpc ?? RADIUS_TESTNET.rpc,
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
  opts?: { salt?: bigint; rpc?: string },
): Promise<PqWallet> {
  const publicKey = mldsaHexUtils.fromHex(publicKeyHex);
  const secretKey = mldsaHexUtils.fromHex(secretKeyHex);
  const factory = requireFactory();
  const smartAccount = await getMldsaAccountAddress({
    rpc: opts?.rpc ?? RADIUS_TESTNET.rpc,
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
export async function getPqBalance(smartAccount: Address, rpc = RADIUS_TESTNET.rpc): Promise<bigint> {
  const c = client(rpc);
  return (await c.readContract({
    address: getAddress(RADIUS_TESTNET.sbc),
    abi: erc20Abi,
    functionName: "balanceOf",
    args: [getAddress(smartAccount)],
  })) as bigint;
}

/** Whether the PQ account contract is already deployed. */
export async function isPqDeployed(smartAccount: Address, rpc = RADIUS_TESTNET.rpc): Promise<boolean> {
  const code = await client(rpc).getCode({ address: smartAccount });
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
}): Promise<Hex> {
  const rpc = opts.rpc ?? RADIUS_TESTNET.rpc;
  const account = privateKeyToAccount(opts.funderKey);
  const publicClient = client(rpc);
  const wallet = createWalletClient({ account, chain: radiusTest, transport: http(rpc) });
  const gasPrice = await publicClient.getGasPrice();
  const hash = await wallet.writeContract({
    address: getAddress(RADIUS_TESTNET.sbc),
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
}): Promise<Hex> {
  const rpc = opts.rpc ?? RADIUS_TESTNET.rpc;
  const account = privateKeyToAccount(opts.funderKey);
  const publicClient = client(rpc);
  const wallet = createWalletClient({ account, chain: radiusTest, transport: http(rpc) });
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
}): Promise<PqSendResult> {
  const rpc = opts.rpc ?? RADIUS_TESTNET.rpc;
  const factory = requireFactory();
  const publicClient = client(rpc);
  const submitter = privateKeyToAccount(opts.submitterKey);
  const walletClient = createWalletClient({
    account: submitter,
    chain: radiusTest,
    transport: http(rpc),
  });

  const deployed = await isPqDeployed(opts.wallet.smartAccount, rpc);
  const entryPoint = getAddress(RADIUS_TESTNET.entryPoint);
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
      RADIUS_TESTNET.sbc,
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
    chainId: RADIUS_TESTNET.chainId,
  });

  const signature = signUserOpHash(
    { publicKey: opts.wallet.publicKey, secretKey: opts.wallet.secretKey } as MlDsaKeypair,
    userOpHash,
  );

  const signed: UserOperation<"0.7"> = { ...unsigned, signature };
  const packed = toPackedUserOperation(signed);

  const hash = await walletClient.writeContract({
    address: entryPoint,
    abi: entryPoint07Abi,
    functionName: "handleOps",
    args: [[packed], submitter.address],
    gasPrice,
    gas: 2_500_000n,
    type: "legacy",
  });

  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") {
    throw new Error(`handleOps reverted: ${hash}`);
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

export { mldsaFactoryAbi, radiusTest };
