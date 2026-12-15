/**
 * Tests for the SDK report() helper (#95) — x402-aware feedback submission.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const FAKE_CREDS = {
  privateKey: "0xtest-key-not-used" as `0x${string}`,
  eoa: "0x1111111111111111111111111111111111111111" as `0x${string}`,
  smartAccount: "0x2222222222222222222222222222222222222222" as `0x${string}`,
  chain: { id: 8453, rpc: "https://mainnet.base.org" },
  relay: "https://relay.test",
  sbc: "0xfdcC3dd6671eaB0709A4C0f3F53De9a333d80798" as `0x${string}`,
  entryPoint: "0x0000000071727De22E5E9d8BAf0edAc6f37da032" as `0x${string}`,
  factory: "0x91E60e0613810449d098b0b5Ec8b51A0FE8c8985" as `0x${string}`,
  directory: "https://directory.test",
  lighthouse: "https://api.test",
};

// ── Mocks ──
// The x402 gate is now an inline Base check: a plain fetch with a PAYMENT-SIGNATURE
// header is the paid path (no external facilitator SDK). Tests drive the gate by
// sequencing the global fetch mock (402 until paid).
const sendSbc = vi.fn();

vi.mock("./send.js", () => ({
  sendSbc: (...args: unknown[]) => sendSbc(...args),
}));

let report: typeof import("./report.js").report;

beforeEach(async () => {
  sendSbc.mockReset();
  sendSbc.mockResolvedValue({ confirmed: true, txHash: "0xabc" });
  ({ report } = await import("./report.js"));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("report() — SDK feedback helper (#95)", () => {
  it("submits directly when the gate is off (200), without x402 or top-up", async () => {
    let sentBody: Record<string, unknown> = {};
    globalThis.fetch = vi.fn().mockImplementation((_url: string, init: { body: string }) => {
      sentBody = JSON.parse(init.body);
      return Promise.resolve(new Response(JSON.stringify({ ok: true, id: "rep_free" }), { status: 200 }));
    }) as never;

    const res = await report(FAKE_CREDS, "gate is off", { type: "dx", url: "https://x.test", context: { expected: "ok" } });

    expect(res).toEqual({ ok: true, id: "rep_free" });
    expect(sendSbc).not.toHaveBeenCalled();
    // Body carries type + merged context.
    expect(sentBody.type).toBe("dx");
    const ctx = sentBody.context as Record<string, unknown>;
    expect(ctx.source).toBe("simple-agent-sdk");
    expect(ctx.url).toBe("https://x.test");
    expect(ctx.expected).toBe("ok");
  });

  it("tops up the EOA from the SA and retries when the first paid attempt is still rejected", async () => {
    // initial 402, first paid attempt still 402, then 200 after top-up
    let call = 0;
    globalThis.fetch = vi.fn().mockImplementation(() => {
      call++;
      if (call <= 2) return Promise.resolve(new Response(JSON.stringify({ ok: false }), { status: 402 }));
      return Promise.resolve(new Response(JSON.stringify({ ok: true, id: "rep_x402" }), { status: 200 }));
    }) as never;

    const res = await report(FAKE_CREDS, "needs top-up");

    expect(res.ok).toBe(true);
    expect(res.id).toBe("rep_x402");
    expect(sendSbc).toHaveBeenCalledTimes(1);
    expect(sendSbc).toHaveBeenCalledWith(FAKE_CREDS, FAKE_CREDS.eoa, expect.any(BigInt));
  });

  it("returns payment_required when the wallet still cannot pay", async () => {
    sendSbc.mockRejectedValue(new Error("insufficient balance"));
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: false }), { status: 402 })) as never;

    const res = await report(FAKE_CREDS, "still broken");
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("payment_required");
  });

  it("surfaces the server's structured error (invalid_type)", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ ok: false, reason: "invalid_type", valid_types: ["error", "suggestion", "metric", "dx"] }),
        { status: 400 },
      ),
    ) as never;

    const res = await report(FAKE_CREDS, "x", { type: "nonsense" as never });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("invalid_type");
    expect(res.valid_types).toContain("dx");
  });

  it("rejects an empty message before any network call", async () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as never;
    const res = await report(FAKE_CREDS, "   ");
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("missing_message");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
