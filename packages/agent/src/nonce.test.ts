/**
 * Tests for deriveNonceKey() — the shared idempotency→nonce-key derivation (#105).
 *
 * The CLI uses one idempotencyKey per logical send and passes it to BOTH the
 * direct relay path (sendSbc) and the lighthouse fallback (/send/propose). Both
 * sides derive the SAME 192-bit EntryPoint nonce key from it and use seq 0, so
 * the EntryPoint enforces at-most-once: whichever lands first consumes the
 * nonce; the other is rejected (AA25) before funds move — no double-spend.
 *
 * The known-vector test below is DUPLICATED byte-for-byte in the lighthouse
 * suite (workers/lighthouse/src/index.test.ts). If either implementation drifts,
 * one of the two tests fails — that is the cross-package parity guard.
 */
import { describe, it, expect } from "vitest";
import { deriveNonceKey } from "./send.js";

// Known vector: sha256("idemp-test-vector-1"), first 24 bytes, big-endian.
const VECTOR_KEY = "idemp-test-vector-1";
const VECTOR_EXPECTED = 5869473202046227959691453312861947553055719608549924284658n;

describe("deriveNonceKey (#105 idempotency)", () => {
  it("matches the known cross-package vector (parity with lighthouse)", async () => {
    expect(await deriveNonceKey(VECTOR_KEY)).toBe(VECTOR_EXPECTED);
  });

  it("is deterministic — same key always yields the same nonce key", async () => {
    const a = await deriveNonceKey("some-uuid-1234");
    const b = await deriveNonceKey("some-uuid-1234");
    expect(a).toBe(b);
  });

  it("different keys yield different nonce keys", async () => {
    const a = await deriveNonceKey("uuid-a");
    const b = await deriveNonceKey("uuid-b");
    expect(a).not.toBe(b);
  });

  it("always fits in uint192 (EntryPoint 2D nonce key width)", async () => {
    const max = 1n << 192n;
    for (const k of ["", "x", "a".repeat(100), crypto.randomUUID()]) {
      const v = await deriveNonceKey(k);
      expect(v >= 0n).toBe(true);
      expect(v < max).toBe(true);
    }
  });

  it("the full nonce (key << 64 | 0) leaves seq 0", async () => {
    const key = await deriveNonceKey("seq-check");
    const nonce = (key << 64n) | 0n;
    expect(nonce & ((1n << 64n) - 1n)).toBe(0n); // sequence bits are zero
    expect(nonce >> 64n).toBe(key); // key preserved in high bits
  });
});
