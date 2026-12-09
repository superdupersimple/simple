import { describe, it, expect } from "vitest";
import {
  MLDSA87,
  generateMlDsa87Keypair,
  mlDsa87Sign,
  mlDsa87Verify,
  mlDsaPublicKeyHash,
  encodeMlDsaPrecompileInput,
  encodeUserOpSignature,
  decodeUserOpSignature,
  signUserOpHash,
} from "./mldsa";
import {
  encodeCreateAccountCalldata,
  buildMldsaInitCode,
  mldsaAccountCommitment,
} from "./mldsa-account";

const MSG = new Uint8Array(32).fill(7); // stand-in for a userOpHash

describe("ML-DSA-87 keygen + sign + verify", () => {
  it("produces FIPS-204 key/sig sizes", () => {
    const kp = generateMlDsa87Keypair();
    expect(kp.publicKey.length).toBe(MLDSA87.publicKeyBytes);
    expect(kp.publicKey.length).toBe(2592);
    expect(kp.secretKey.length).toBe(MLDSA87.secretKeyBytes);
    const sig = mlDsa87Sign(kp.secretKey, MSG);
    expect(sig.length).toBe(MLDSA87.signatureBytes);
    expect(sig.length).toBe(4627);
  });

  it("round-trips sign/verify", () => {
    const kp = generateMlDsa87Keypair();
    const sig = mlDsa87Sign(kp.secretKey, MSG);
    expect(mlDsa87Verify(kp.publicKey, MSG, sig)).toBe(true);
    // tamper → reject
    const bad = new Uint8Array(MSG);
    bad[0] ^= 1;
    expect(mlDsa87Verify(kp.publicKey, bad, sig)).toBe(false);
  });

  it("is deterministic from a 32-byte seed", () => {
    const seed = new Uint8Array(32).fill(3);
    const a = generateMlDsa87Keypair(seed);
    const b = generateMlDsa87Keypair(seed);
    expect(a.publicKey).toEqual(b.publicKey);
    expect(a.secretKey).toEqual(b.secretKey);
  });

  it("rejects a bad seed length", () => {
    expect(() => generateMlDsa87Keypair(new Uint8Array(16))).toThrow();
  });
});

describe("ML-DSA-87 encodings", () => {
  it("precompile input = pubkey || sig || message with exact length", () => {
    const kp = generateMlDsa87Keypair();
    const sig = mlDsa87Sign(kp.secretKey, MSG);
    const input = encodeMlDsaPrecompileInput(kp.publicKey, sig, MSG);
    const bytes = (input.length - 2) / 2;
    expect(bytes).toBe(2592 + 4627 + 32);
  });

  it("userOp signature packs to ~7KB and decodes back", () => {
    const kp = generateMlDsa87Keypair();
    const sig = mlDsa87Sign(kp.secretKey, MSG);
    const packed = encodeUserOpSignature(kp.publicKey, sig);
    const packedBytes = (packed.length - 2) / 2;
    expect(packedBytes).toBe(2592 + 4627); // 7219
    const { publicKey, signature } = decodeUserOpSignature(packed);
    expect(publicKey).toEqual(kp.publicKey);
    expect(signature).toEqual(sig);
    // the decoded parts still verify
    expect(mlDsa87Verify(publicKey, MSG, signature)).toBe(true);
  });

  it("public key hash is a stable 32-byte keccak", () => {
    const kp = generateMlDsa87Keypair(new Uint8Array(32).fill(9));
    const h = mlDsaPublicKeyHash(kp.publicKey);
    expect(h).toMatch(/^0x[0-9a-f]{64}$/);
    expect(mldsaAccountCommitment(kp.publicKey)).toBe(h);
  });

  it("rejects malformed inputs", () => {
    expect(() => mlDsaPublicKeyHash(new Uint8Array(10))).toThrow();
    expect(() => decodeUserOpSignature("0x1234")).toThrow();
  });
});

describe("signUserOpHash (self-handleOps seam)", () => {
  it("signs a hex userOpHash and produces a verifiable packed signature", () => {
    const kp = generateMlDsa87Keypair();
    const hash = ("0x" + "ab".repeat(32)) as `0x${string}`;
    const packed = signUserOpHash(kp, hash);
    const { publicKey, signature } = decodeUserOpSignature(packed);
    const msg = new Uint8Array(32).fill(0xab);
    expect(mlDsa87Verify(publicKey, msg, signature)).toBe(true);
  });

  it("accepts raw 32-byte input and rejects wrong lengths", () => {
    const kp = generateMlDsa87Keypair();
    expect(() => signUserOpHash(kp, new Uint8Array(32))).not.toThrow();
    expect(() => signUserOpHash(kp, new Uint8Array(16))).toThrow();
  });
});

describe("MLDSAAccount client helpers", () => {
  it("initCode = factory || createAccount(publicKey, salt)", () => {
    const kp = generateMlDsa87Keypair();
    const factory = "0x00000000000000000000000000000000000000Fa" as const;
    const calldata = encodeCreateAccountCalldata(kp.publicKey, 0n);
    const initCode = buildMldsaInitCode(factory, kp.publicKey, 0n);
    expect(initCode.toLowerCase().startsWith(factory.toLowerCase())).toBe(true);
    expect(initCode.endsWith(calldata.slice(2))).toBe(true);
  });
});
