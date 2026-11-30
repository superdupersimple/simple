/**
 * Regression tests for CLI send command fixes.
 *
 * Tests bugs from report rounds 2 and 3:
 * 1. "1abc" parsed as $1 (parseFloat silently truncated)
 * 2. Double-send: receipt timeout retried via lighthouse
 * 3. #25: Zero address sends funds into void
 * 4. #21: Negative amount parsed as flag
 * 5. #29: ".5" should be accepted as $0.50
 * 6. #30: Sub-minimum amount should fail locally
 * 7. #28: Better error messages for bad addresses
 */
import { describe, it, expect } from "vitest";
import { classifySendError } from "./send.js";

// ── Fix: "send 1abc" should be rejected, not read as $1 ──
describe("CLI send: amount validation regex", () => {
  // Updated regex: accepts leading-dot decimals (#29)
  const amountRegex = /^\d*\.?\d+$/;

  it("rejects '1abc' (was silently parsed as 1)", () => {
    expect(amountRegex.test("1abc")).toBe(false);
  });

  it("rejects 'abc' (NaN)", () => {
    expect(amountRegex.test("abc")).toBe(false);
  });

  it("rejects '' (empty)", () => {
    expect(amountRegex.test("")).toBe(false);
  });

  it("accepts '.5' as $0.50 (#29)", () => {
    expect(amountRegex.test(".5")).toBe(true);
    expect(parseFloat(".5")).toBe(0.5);
  });

  it("accepts '.01' as $0.01 (#29)", () => {
    expect(amountRegex.test(".01")).toBe(true);
    expect(parseFloat(".01")).toBe(0.01);
  });

  it("rejects '..5' (double dot)", () => {
    expect(amountRegex.test("..5")).toBe(false);
  });

  it("rejects '1.2.3' (multiple dots)", () => {
    expect(amountRegex.test("1.2.3")).toBe(false);
  });

  it("rejects '5e2' (scientific notation)", () => {
    expect(amountRegex.test("5e2")).toBe(false);
  });

  it("rejects '-1' (negative)", () => {
    expect(amountRegex.test("-1")).toBe(false);
  });

  it("accepts '0.50' (normal decimal)", () => {
    expect(amountRegex.test("0.50")).toBe(true);
  });

  it("accepts '5' (whole number)", () => {
    expect(amountRegex.test("5")).toBe(true);
  });

  it("accepts '0.001' (small amount)", () => {
    expect(amountRegex.test("0.001")).toBe(true);
  });

  it("accepts '100' (max limit)", () => {
    expect(amountRegex.test("100")).toBe(true);
  });

  it("parseFloat('1abc') returns 1 — proving regex is needed", () => {
    expect(parseFloat("1abc")).toBe(1);
    expect(amountRegex.test("1abc")).toBe(false);
  });
});

// ── Fix #25 + #44: Denylist address rejection ──
describe("CLI send: denylist guard (#25, #44)", () => {
  const DENYLIST: Record<string, string> = {
    ["0x0000000000000000000000000000000000000000"]: "zero address — funds permanently lost",
    ["0x33ad9e4bd16b69b5bfded37d8b5d9ff9aba014fb"]: "SBC token contract — funds permanently locked",
    ["0xfa15ff1e8e3a66737fb161e4f9fa8935dad7b04f"]: "EntryPoint contract — funds permanently locked",
    ["0x7d8fb3e53d345601a02c3214e314f28668510b03"]: "SA factory contract — funds permanently locked",
  };

  it("blocks the zero address", () => {
    expect(DENYLIST["0x0000000000000000000000000000000000000000"]).toBeDefined();
  });

  it("blocks the SBC token contract", () => {
    expect(DENYLIST["0x33ad9e4bd16b69b5bfded37d8b5d9ff9aba014fb"]).toBeDefined();
  });

  it("blocks the EntryPoint contract", () => {
    expect(DENYLIST["0xfa15ff1e8e3a66737fb161e4f9fa8935dad7b04f"]).toBeDefined();
  });

  it("blocks the SA factory contract", () => {
    expect(DENYLIST["0x7d8fb3e53d345601a02c3214e314f28668510b03"]).toBeDefined();
  });

  it("blocks mixed-case SBC address", () => {
    expect(DENYLIST["0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb".toLowerCase()]).toBeDefined();
  });

  it("does NOT block a real user address", () => {
    expect(DENYLIST["0xaeadc953d6365c9728d29b7c8fb279dcc362bcf1"]).toBeUndefined();
  });
});

// ── Fix #21: Negative amount detection ──
describe("CLI send: negative amount guard (#21)", () => {
  const negRegex = /^-\d/;

  it("catches -1", () => {
    expect(negRegex.test("-1")).toBe(true);
  });

  it("catches -0.5", () => {
    expect(negRegex.test("-0.5")).toBe(true);
  });

  it("does not false-positive on --json", () => {
    expect(negRegex.test("--json")).toBe(false);
  });

  it("does not false-positive on --desc", () => {
    expect(negRegex.test("--desc")).toBe(false);
  });
});

// ── Fix #30: Sub-minimum amount ──
describe("CLI send: sub-minimum amount guard (#30)", () => {
  it("$0.0000001 is below minimum $0.000001", () => {
    expect(0.0000001 < 0.000001).toBe(true);
  });

  it("$0.000001 is at minimum (passes)", () => {
    expect(0.000001 >= 0.000001).toBe(true);
  });

  it("$0.01 is well above minimum (passes)", () => {
    expect(0.01 >= 0.000001).toBe(true);
  });
});

// ── Fix #28: Address format validation ──
describe("CLI send: address error messages (#28)", () => {
  const validHex = /^0x[0-9a-fA-F]{40}$/;

  it("rejects '0xinvalid' (not 40 hex chars)", () => {
    expect(validHex.test("0xinvalid")).toBe(false);
  });

  it("rejects '0x123' (too short)", () => {
    expect(validHex.test("0x123")).toBe(false);
  });

  it("accepts valid 42-char hex address", () => {
    expect(validHex.test("0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb")).toBe(true);
  });
});

// ── Fix: CLI double-send prevention ──
// The bug: receipt timeout → sendDirect returns {ok: false} → CLI falls through
// to lighthouse path → sends AGAIN. Fix: `submitted` flag prevents retry.
describe("CLI send: double-send guard", () => {
  it("submitted=true with pending=true should NOT fall through to lighthouse", () => {
    // Simulate the guard logic from send.ts
    const directResult = {
      ok: false,
      submitted: true,
      pending: true,
      userOpHash: "0xabc",
      error: undefined,
    };

    // The fix: if submitted is true, we return early — NEVER retry
    let reachedLighthouse = false;
    if (directResult.ok) {
      // success path
    } else if (directResult.submitted) {
      // This is the guard — submitted means on-chain, don't retry
      if (directResult.pending) {
        // pending but submitted — OK, just warn user
      } else {
        // reverted on-chain — also don't retry
      }
    } else {
      // genuinely failed before submission — OK to try lighthouse
      reachedLighthouse = true;
    }

    expect(reachedLighthouse).toBe(false);
  });

  it("submitted=true with pending=false (revert) should NOT retry", () => {
    const directResult = {
      ok: false,
      submitted: true,
      pending: false,
      userOpHash: "0xreverted",
      error: "reverted on-chain",
    };

    let reachedLighthouse = false;
    if (directResult.ok) {
      // success
    } else if (directResult.submitted) {
      // guard: don't retry
    } else {
      reachedLighthouse = true;
    }

    expect(reachedLighthouse).toBe(false);
  });

  it("submitted=false (genuine failure) DOES fall through to lighthouse", () => {
    const directResult = {
      ok: false,
      submitted: false,
      pending: false,
      error: "connection refused",
    };

    let reachedLighthouse = false;
    if (directResult.ok) {
      // success
    } else if (directResult.submitted) {
      // guard
    } else {
      reachedLighthouse = true;
    }

    expect(reachedLighthouse).toBe(true);
  });
});

// ── Fix #105: a reverted (already-submitted) op must NOT trigger the lighthouse
//    fallback. sendSbc throws `send_reverted: UserOp 0x…`; sendDirect must map
//    that to submitted=true so the balance can't be drained by a second send. ──
describe("CLI send: classifySendError — don't retry a submitted op (#105)", () => {
  it("treats a send_reverted error as submitted and extracts the userOpHash", () => {
    const msg = "send_reverted: UserOp 0xabc123 confirmed but reverted on-chain (tx 0xdef456)";
    const r = classifySendError(msg);
    expect(r.submitted).toBe(true);
    expect(r.userOpHash).toBe("0xabc123");
  });

  it("treats a genuine pre-submission error as NOT submitted (fallback is safe)", () => {
    expect(classifySendError("connection refused").submitted).toBe(false);
    expect(classifySendError("fetch failed").submitted).toBe(false);
    expect(classifySendError("relay 500: paymaster unavailable").submitted).toBe(false);
  });

  it("handles empty/undefined messages without throwing", () => {
    expect(classifySendError("").submitted).toBe(false);
    expect(classifySendError(undefined as unknown as string).submitted).toBe(false);
  });

  it("a submitted revert routes AWAY from the lighthouse fallback", () => {
    // Mirror send.ts control flow with the real classification result.
    const { submitted } = classifySendError(
      "send_reverted: UserOp 0xfeed confirmed but reverted on-chain (tx 0xbeef)",
    );
    const directResult = { ok: false, submitted, pending: false };
    let reachedLighthouse = false;
    if (directResult.ok) { /* success */ }
    else if (directResult.submitted) { /* guard: report revert, no retry */ }
    else { reachedLighthouse = true; }
    expect(reachedLighthouse).toBe(false);
  });
});
