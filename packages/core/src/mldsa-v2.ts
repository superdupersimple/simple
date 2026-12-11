/**
 * Client helpers for MLDSAAccountV2 (contracts/testnet/MLDSAAccountV2.sol).
 *
 * Differences from the v1 helpers in mldsa.ts:
 *  - any ML-DSA parameter set (44 / 65 / 87) — Radius exposes all three precompiles (findings F8);
 *  - the UserOp `signature` is the ML-DSA signature ONLY (the account stores its public key as code), which
 *    is what makes v2 cheaper on Radius, where cost tracks calldata bytes (F10, F13);
 *  - ERC-1271 signing: the ML-DSA message is `hash ‖ account ‖ chainId`, so the SA can sign EIP-3009
 *    `transferWithAuthorization` (x402) itself — no ECDSA courier holding funds outside the PQ guarantee.
 */
import { ml_dsa44, ml_dsa65, ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import {
  bytesToHex,
  encodeFunctionData,
  getAddress,
  hashTypedData,
  hexToBytes,
  numberToBytes,
  type Address,
  type Hex,
  type TypedDataDefinition,
} from "viem";

export type MlDsaSet = "44" | "65" | "87";

const IMPLS = { "44": ml_dsa44, "65": ml_dsa65, "87": ml_dsa87 } as const;

/** Radius ML-DSA precompiles (same address on testnet 72344 and mainnet 723487). */
export const MLDSA_SETS: Record<MlDsaSet, { precompile: Address; publicKeyBytes: number; signatureBytes: number }> = {
  "44": { precompile: "0xD848510e37b683F272c9F78d059f04247b5aC376", publicKeyBytes: 1312, signatureBytes: 2420 },
  "65": { precompile: "0x955A26C0040dCE3bab432D7BA987aEE9db98a4DA", publicKeyBytes: 1952, signatureBytes: 3309 },
  "87": { precompile: "0xeC97cF6eE789a751B948eB92758a7cbA929E8F22", publicKeyBytes: 2592, signatureBytes: 4627 },
};

export const mldsaV2FactoryAbi = [
  {
    type: "function", name: "createAccount", stateMutability: "nonpayable",
    inputs: [{ name: "publicKey", type: "bytes" }, { name: "salt", type: "uint256" }],
    outputs: [{ name: "account", type: "address" }],
  },
  {
    type: "function", name: "getAddress", stateMutability: "view",
    inputs: [{ name: "publicKey", type: "bytes" }, { name: "salt", type: "uint256" }],
    outputs: [{ name: "", type: "address" }],
  },
  { type: "function", name: "implementation", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "address" }] },
] as const;

export const mldsaV2AccountAbi = [
  { type: "function", name: "initMLDSA", stateMutability: "nonpayable", inputs: [{ name: "publicKey", type: "bytes" }], outputs: [] },
  { type: "function", name: "keyPointer", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "address" }] },
  {
    type: "function", name: "isValidSignature", stateMutability: "view",
    inputs: [{ name: "hash", type: "bytes32" }, { name: "signature", type: "bytes" }],
    outputs: [{ name: "", type: "bytes4" }],
  },
  {
    type: "function", name: "execute", stateMutability: "nonpayable",
    inputs: [{ name: "dest", type: "address" }, { name: "value", type: "uint256" }, { name: "data", type: "bytes" }],
    outputs: [],
  },
  {
    type: "function", name: "executeBatch", stateMutability: "nonpayable",
    inputs: [{ name: "dest", type: "address[]" }, { name: "value", type: "uint256[]" }, { name: "func", type: "bytes[]" }],
    outputs: [],
  },
  {
    type: "function", name: "upgradeToAndCall", stateMutability: "payable",
    inputs: [{ name: "newImplementation", type: "address" }, { name: "data", type: "bytes" }],
    outputs: [],
  },
] as const;

export const ERC1271_MAGIC = "0x1626ba7e" as const;

const asBytes = (v: Hex | Uint8Array) => (typeof v === "string" ? hexToBytes(v) : v);

/** Deterministic keypair for a parameter set (32-byte seed) or a random one. */
export function generateMlDsaKeypair(set: MlDsaSet, seed?: Uint8Array): { publicKey: Uint8Array; secretKey: Uint8Array } {
  if (seed !== undefined && seed.length !== 32) throw new Error(`ML-DSA seed must be 32 bytes, got ${seed.length}`);
  const kp = IMPLS[set].keygen(seed ?? globalThis.crypto.getRandomValues(new Uint8Array(32)));
  return { publicKey: kp.publicKey, secretKey: kp.secretKey };
}

/** `factory.createAccount(publicKey, salt)` calldata (for the first UserOp's initCode / factoryData). */
export function encodeV2CreateAccountCalldata(publicKey: Uint8Array, salt: bigint = 0n): Hex {
  return encodeFunctionData({ abi: mldsaV2FactoryAbi, functionName: "createAccount", args: [bytesToHex(publicKey), salt] });
}

/** `initMLDSA(publicKey)` calldata — used by `upgradeToAndCall` when migrating an existing UUPS account. */
export function encodeInitMLDSACalldata(publicKey: Uint8Array): Hex {
  return encodeFunctionData({ abi: mldsaV2AccountAbi, functionName: "initMLDSA", args: [bytesToHex(publicKey)] });
}

/** The UserOp `signature` for a v2 account: the ML-DSA signature over the 32-byte userOpHash, nothing else. */
export function signV2UserOpHash(set: MlDsaSet, secretKey: Uint8Array, userOpHash: Hex | Uint8Array): Hex {
  const h = asBytes(userOpHash);
  if (h.length !== 32) throw new Error(`userOpHash must be 32 bytes, got ${h.length}`);
  return bytesToHex(IMPLS[set].sign(secretKey, h));
}

/** The 84-byte message MLDSAAccountV2.isValidSignature verifies: hash ‖ account ‖ uint256(chainId). */
export function erc1271Message(hash: Hex | Uint8Array, account: Address, chainId: number | bigint): Uint8Array {
  const h = asBytes(hash);
  if (h.length !== 32) throw new Error(`hash must be 32 bytes, got ${h.length}`);
  const out = new Uint8Array(84);
  out.set(h, 0);
  out.set(hexToBytes(getAddress(account)), 32);
  out.set(numberToBytes(BigInt(chainId), { size: 32 }), 52);
  return out;
}

/** ERC-1271 signature for a v2 account (pass to EIP-3009 `transferWithAuthorization(…, bytes signature)`). */
export function signV2Erc1271(set: MlDsaSet, secretKey: Uint8Array, hash: Hex | Uint8Array, account: Address, chainId: number | bigint): Hex {
  return bytesToHex(IMPLS[set].sign(secretKey, erc1271Message(hash, account, chainId)));
}

/** Local mirror of MLDSAAccountV2.isValidSignature (no RPC). */
export function verifyV2Erc1271(
  set: MlDsaSet, publicKey: Uint8Array, hash: Hex | Uint8Array, account: Address, chainId: number | bigint, signature: Hex | Uint8Array,
): boolean {
  const sig = asBytes(signature);
  if (sig.length !== MLDSA_SETS[set].signatureBytes) return false;
  return IMPLS[set].verify(publicKey, erc1271Message(hash, account, chainId), sig);
}

/**
 * A viem/radius-sdk compatible typed-data signer whose address is the PQ smart account.
 * radius-sdk's `createRadiusFetch` accepts any `{ address, signTypedData }` signer, and `@x402/evm`
 * settles non-65-byte signatures with `transferWithAuthorization(…, bytes)` → ERC-1271 on the SA.
 * NOTE (2026-12-11, findings F15): Radius's *hosted* facilitator does not yet check ERC-1271 — its /verify
 * returns "Invalid signature" for these, although SBC settles the identical signature on-chain. Until it does,
 * self-settle (submit `transferWithAuthorization` yourself) or use an `@x402/evm`-based facilitator.
 */
export function createPqTypedDataSigner(opts: { set: MlDsaSet; secretKey: Uint8Array; account: Address; chainId: number | bigint }) {
  const account = getAddress(opts.account);
  return {
    address: account,
    async signTypedData(td: TypedDataDefinition): Promise<Hex> {
      return signV2Erc1271(opts.set, opts.secretKey, hashTypedData(td), account, opts.chainId);
    },
  };
}
