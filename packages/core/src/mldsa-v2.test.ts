import { describe, it, expect } from "vitest";
import { ml_dsa44, ml_dsa65, ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { concatHex, encodeAbiParameters, hashTypedData, hexToBytes, keccak256, toHex, type Hex } from "viem";
import {
  MLDSA_SETS,
  generateMlDsaKeypair,
  encodeV2CreateAccountCalldata,
  encodeInitMLDSACalldata,
  signV2UserOpHash,
  erc1271Message,
  signV2Erc1271,
  verifyV2Erc1271,
  createPqTypedDataSigner,
  type MlDsaSet,
} from "./mldsa-v2";

const IMPLS = { "44": ml_dsa44, "65": ml_dsa65, "87": ml_dsa87 } as const;
const SETS: MlDsaSet[] = ["44", "65", "87"];
const ACCOUNT = "0x8e1F6f6D83013d1d9c79f2673E398D6BFBE2b537" as const;
const OTHER = "0x000000000000000000000000000000000000dEaD" as const;
const HASH = keccak256(toHex("userOp")) as Hex;
const seed = (n: number) => new Uint8Array(32).fill(n);

describe("MLDSA_SETS", () => {
  it.each(SETS)("ML-DSA-%s key and signature sizes match FIPS-204 and the Radius docs", (set) => {
    const kp = generateMlDsaKeypair(set, seed(1));
    expect(kp.publicKey.length).toBe(MLDSA_SETS[set].publicKeyBytes);
    expect(hexToBytes(signV2UserOpHash(set, kp.secretKey, HASH)).length).toBe(MLDSA_SETS[set].signatureBytes);
  });
  it("keygen is deterministic from a seed (recovery-phrase backups keep working)", () => {
    expect(generateMlDsaKeypair("44", seed(9)).publicKey).toEqual(generateMlDsaKeypair("44", seed(9)).publicKey);
  });
});

describe("v2 UserOp signature", () => {
  it.each(SETS)("ML-DSA-%s: signature only (no public key) and verifies over the userOpHash", (set) => {
    const kp = generateMlDsaKeypair(set, seed(2));
    const sig = hexToBytes(signV2UserOpHash(set, kp.secretKey, HASH));
    expect(sig.length).toBe(MLDSA_SETS[set].signatureBytes); // v1 was pk ‖ sig
    expect(IMPLS[set].verify(kp.publicKey, hexToBytes(HASH), sig)).toBe(true);
  });
  it("rejects a non-32-byte hash", () => {
    expect(() => signV2UserOpHash("44", generateMlDsaKeypair("44", seed(3)).secretKey, "0x1234")).toThrow(/32 bytes/);
  });
});

describe("ERC-1271 binding", () => {
  it("message is hash ‖ account ‖ uint256(chainId) — 84 bytes, matching MLDSAAccountV2", () => {
    const m = erc1271Message(HASH, ACCOUNT, 72344);
    const expected = concatHex([HASH, ACCOUNT, encodeAbiParameters([{ type: "uint256" }], [72344n])]);
    expect(toHex(m)).toBe(expected.toLowerCase());
    expect(m.length).toBe(84);
  });
  it.each(SETS)("ML-DSA-%s: verifies only for the bound account and chain", (set) => {
    const kp = generateMlDsaKeypair(set, seed(4));
    const sig = signV2Erc1271(set, kp.secretKey, HASH, ACCOUNT, 72344);
    expect(verifyV2Erc1271(set, kp.publicKey, HASH, ACCOUNT, 72344, sig)).toBe(true);
    expect(verifyV2Erc1271(set, kp.publicKey, HASH, OTHER, 72344, sig)).toBe(false); // another SA sharing the key
    expect(verifyV2Erc1271(set, kp.publicKey, HASH, ACCOUNT, 723487, sig)).toBe(false); // testnet sig on mainnet
    expect(verifyV2Erc1271(set, kp.publicKey, keccak256(toHex("x")), ACCOUNT, 72344, sig)).toBe(false);
  });
  it("rejects a signature of the wrong size for the set", () => {
    const kp = generateMlDsaKeypair("44", seed(5));
    const sig87 = signV2Erc1271("87", generateMlDsaKeypair("87", seed(5)).secretKey, HASH, ACCOUNT, 1);
    expect(verifyV2Erc1271("44", kp.publicKey, HASH, ACCOUNT, 1, sig87)).toBe(false);
  });
});

describe("createPqTypedDataSigner (x402 / EIP-3009 without an ECDSA courier)", () => {
  const td = {
    domain: { name: "Stable Coin", version: "1", chainId: 72344, verifyingContract: "0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb" },
    types: {
      TransferWithAuthorization: [
        { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
      ],
    },
    primaryType: "TransferWithAuthorization",
    message: { from: ACCOUNT, to: OTHER, value: 1000n, validAfter: 0n, validBefore: 2n ** 40n, nonce: keccak256(toHex("n")) },
  } as const;

  it("address is the smart account and the signature is ERC-1271-valid over the EIP-712 digest", async () => {
    const kp = generateMlDsaKeypair("44", seed(6));
    const signer = createPqTypedDataSigner({ set: "44", secretKey: kp.secretKey, account: ACCOUNT, chainId: 72344 });
    expect(signer.address).toBe(ACCOUNT);
    const sig = await signer.signTypedData(td);
    expect(hexToBytes(sig).length).toBe(2420); // not 65 bytes → x402 facilitators route it to the bytes/ERC-1271 path
    expect(verifyV2Erc1271("44", kp.publicKey, hashTypedData(td), ACCOUNT, 72344, sig)).toBe(true);
  });
});

describe("calldata", () => {
  it("createAccount(bytes,uint256) and initMLDSA(bytes) selectors", () => {
    const pk = generateMlDsaKeypair("44", seed(7)).publicKey;
    expect(encodeV2CreateAccountCalldata(pk, 3n).slice(0, 10)).toBe(keccak256(toHex("createAccount(bytes,uint256)")).slice(0, 10));
    expect(encodeInitMLDSACalldata(pk).slice(0, 10)).toBe(keccak256(toHex("initMLDSA(bytes)")).slice(0, 10));
  });
});
