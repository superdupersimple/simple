/**
 * MLDSAAccount — the ERC-4337 post-quantum smart account used on Radius testnet.
 *
 * The account binds the keccak256 of an ML-DSA-87 public key at deploy time.
 * `validateUserOp` reconstructs `publicKey || signature || userOpHash` and calls
 * the Radius ML-DSA-87 precompile; it accepts iff the precompile returns `…01`
 * AND `keccak256(publicKey)` equals the bound hash. There is no ECDSA owner.
 *
 * This module is the client side: derive the account address (on-chain, the
 * authoritative source) and build the `initCode` that deploys it on first use.
 *
 * NOTE (same caveat as the mainnet ECDSA factory): do NOT rely on a local
 * CREATE2 prediction — always query the factory's `getAddress()` on-chain. The
 * deployed factory is the single source of truth for the account address.
 */
import {
  createPublicClient,
  http,
  encodeFunctionData,
  concatHex,
  type Hex,
  type Address,
} from "viem";
import { mlDsaPublicKeyHash, mldsaHexUtils } from "./mldsa.js";

/** Minimal ABI for the ML-DSA account factory on Radius testnet. */
export const mldsaFactoryAbi = [
  {
    type: "function",
    name: "createAccount",
    stateMutability: "nonpayable",
    inputs: [
      { name: "publicKey", type: "bytes" },
      { name: "salt", type: "uint256" },
    ],
    outputs: [{ name: "account", type: "address" }],
  },
  {
    type: "function",
    name: "getAddress",
    stateMutability: "view",
    inputs: [
      { name: "publicKey", type: "bytes" },
      { name: "salt", type: "uint256" },
    ],
    outputs: [{ name: "", type: "address" }],
  },
] as const;

/** Factory calldata that deploys the account for a given ML-DSA-87 public key. */
export function encodeCreateAccountCalldata(publicKey: Uint8Array, salt = 0n): Hex {
  return encodeFunctionData({
    abi: mldsaFactoryAbi,
    functionName: "createAccount",
    args: [mldsaHexUtils.toHex(publicKey), salt],
  });
}

/**
 * The ERC-4337 `initCode` (factory address || createAccount calldata) placed on
 * the first UserOperation to counterfactually deploy the account.
 */
export function buildMldsaInitCode(factory: Address, publicKey: Uint8Array, salt = 0n): Hex {
  return concatHex([factory, encodeCreateAccountCalldata(publicKey, salt)]);
}

/**
 * Authoritative account address: query the deployed factory's `getAddress()`.
 * This is what lighthouse/CLI must use to show the user's single PQ address.
 */
export async function getMldsaAccountAddress(opts: {
  rpc: string;
  factory: Address;
  publicKey: Uint8Array;
  salt?: bigint;
}): Promise<Address> {
  const client = createPublicClient({ transport: http(opts.rpc) });
  const addr = (await client.readContract({
    address: opts.factory,
    abi: mldsaFactoryAbi,
    functionName: "getAddress",
    args: [mldsaHexUtils.toHex(opts.publicKey), opts.salt ?? 0n],
  })) as Address;
  return addr;
}

/** The 32-byte public-key commitment the account binds (keccak256 of pubkey). */
export function mldsaAccountCommitment(publicKey: Uint8Array): Hex {
  return mlDsaPublicKeyHash(publicKey);
}
