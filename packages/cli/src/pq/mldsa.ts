/**
 * ML-DSA-87 (FIPS-204) post-quantum signing for Simple on Radius testnet.
 *
 * This is the ONLY account model on Radius testnet (chain 72344). Every
 * user-authorized operation — onboard deploy, send, paylink claim, grant spend,
 * swarm child send — is a UserOperation whose signature is an ML-DSA-87
 * signature validated on-chain by the Radius precompile
 * (`0xeC97cF6eE789a751B948eB92758a7cbA929E8F22`). There is no ECDSA owner.
 *
 * Key / signature sizes (ML-DSA-87):
 *   publicKey  2592 bytes
 *   secretKey  4896 bytes
 *   signature  4627 bytes
 *
 * The precompile is called with `publicKey || signature || message` (empty
 * context, 32-byte message = the userOpHash). Output is 32 bytes ending in
 * `0x…01` on success / `0x…00` on failure; it never reverts.
 *
 * SECURITY: the secret key is sensitive signing material and must be stored
 * exactly like an ECDSA private key (OS keychain / 0600 file). It is NOT the
 * account of record — the account of record is the ML-DSA smart account
 * address. The secret key / public key are never surfaced as the user's
 * address in product UX.
 */
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { keccak256, concatHex, type Hex } from "viem";

export const MLDSA87 = {
  name: "ML-DSA-87",
  publicKeyBytes: 2592,
  secretKeyBytes: 4896,
  signatureBytes: 4627,
} as const;

export interface MlDsaKeypair {
  /** 2592-byte ML-DSA-87 public key. */
  publicKey: Uint8Array;
  /** 4896-byte ML-DSA-87 secret key (sensitive). */
  secretKey: Uint8Array;
}

function toHex(bytes: Uint8Array): Hex {
  let s = "0x";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s as Hex;
}

function fromHex(hex: string): Uint8Array {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (clean.length % 2 !== 0) throw new Error("invalid hex length");
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/**
 * Generate a fresh ML-DSA-87 keypair. Pass a 32-byte seed for deterministic
 * derivation (e.g. from a mnemonic via HKDF); omit for a random key.
 */
export function generateMlDsa87Keypair(seed?: Uint8Array): MlDsaKeypair {
  if (seed !== undefined && seed.length !== 32) {
    throw new Error(`ML-DSA-87 seed must be 32 bytes, got ${seed.length}`);
  }
  const kp = seed ? ml_dsa87.keygen(seed) : ml_dsa87.keygen();
  return { publicKey: kp.publicKey, secretKey: kp.secretKey };
}

/** Sign a raw message (e.g. the 32-byte userOpHash) with an ML-DSA-87 secret key. */
export function mlDsa87Sign(secretKey: Uint8Array, message: Uint8Array): Uint8Array {
  return ml_dsa87.sign(secretKey, message);
}

/** Verify an ML-DSA-87 signature locally (mirrors the Radius precompile). */
export function mlDsa87Verify(
  publicKey: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
): boolean {
  return ml_dsa87.verify(publicKey, message, signature);
}

/**
 * keccak256 of the public key — the stable 32-byte commitment an `MLDSAAccount`
 * binds at deploy time. Used to derive the account's CREATE2 salt and to verify
 * a presented public key matches the account.
 */
export function mlDsaPublicKeyHash(publicKey: Uint8Array): Hex {
  if (publicKey.length !== MLDSA87.publicKeyBytes) {
    throw new Error(`ML-DSA-87 public key must be ${MLDSA87.publicKeyBytes} bytes`);
  }
  return keccak256(toHex(publicKey));
}

/**
 * Build the exact byte string the Radius ML-DSA-87 precompile expects:
 * `publicKey(2592) || signature(4627) || message`. The precompile returns
 * 32 bytes ending in 0x…01 (valid) / 0x…00 (invalid) and never reverts.
 */
export function encodeMlDsaPrecompileInput(
  publicKey: Uint8Array,
  signature: Uint8Array,
  message: Uint8Array,
): Hex {
  if (publicKey.length !== MLDSA87.publicKeyBytes) {
    throw new Error(`public key must be ${MLDSA87.publicKeyBytes} bytes`);
  }
  if (signature.length !== MLDSA87.signatureBytes) {
    throw new Error(`signature must be ${MLDSA87.signatureBytes} bytes`);
  }
  return concatHex([toHex(publicKey), toHex(signature), toHex(message)]);
}

/**
 * The `signature` field placed on a testnet UserOperation. The `MLDSAAccount`
 * reconstructs the precompile input from `publicKey || signature` plus the
 * userOpHash it computes. ~7219 bytes (~7KB) — the reason a public bundler
 * can't yet carry these and the lighthouse self-submits `handleOps`.
 */
export function encodeUserOpSignature(publicKey: Uint8Array, signature: Uint8Array): Hex {
  if (publicKey.length !== MLDSA87.publicKeyBytes) {
    throw new Error(`public key must be ${MLDSA87.publicKeyBytes} bytes`);
  }
  if (signature.length !== MLDSA87.signatureBytes) {
    throw new Error(`signature must be ${MLDSA87.signatureBytes} bytes`);
  }
  return concatHex([toHex(publicKey), toHex(signature)]);
}

/** Decode a UserOperation signature back into its public key + signature parts. */
export function decodeUserOpSignature(sig: Hex): { publicKey: Uint8Array; signature: Uint8Array } {
  const bytes = fromHex(sig);
  const expected = MLDSA87.publicKeyBytes + MLDSA87.signatureBytes;
  if (bytes.length !== expected) {
    throw new Error(`userOp signature must be ${expected} bytes, got ${bytes.length}`);
  }
  return {
    publicKey: bytes.slice(0, MLDSA87.publicKeyBytes),
    signature: bytes.slice(MLDSA87.publicKeyBytes),
  };
}

/**
 * One-call signer for the self-`handleOps` path: given the account's keypair and
 * the 32-byte userOpHash the EntryPoint will check, produce the `signature`
 * field to place on the UserOperation (`publicKey || ML-DSA-87 signature`).
 *
 * `userOpHash` may be a 0x-hex string or raw 32 bytes.
 */
export function signUserOpHash(
  keypair: MlDsaKeypair,
  userOpHash: Hex | Uint8Array,
): Hex {
  const msg = typeof userOpHash === "string" ? fromHex(userOpHash) : userOpHash;
  if (msg.length !== 32) {
    throw new Error(`userOpHash must be 32 bytes, got ${msg.length}`);
  }
  const sig = mlDsa87Sign(keypair.secretKey, msg);
  return encodeUserOpSignature(keypair.publicKey, sig);
}

export const mldsaHexUtils = { toHex, fromHex };
