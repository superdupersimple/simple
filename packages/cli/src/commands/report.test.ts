/**
 * Tests for `simple report` x402 payment flow (#53).
 *
 * x402 pays via EIP-3009 from the EOA, but faucet funds land in the Smart Account.
 * When the EOA is empty, the CLI must top up a small float from the SA (gasless)
 * and retry the payment — so a freshly-onboarded agent can report end-to-end.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const FAKE_CREDS = {
  eoa: "0x1111111111111111111111111111111111111111" as `0x${string}`,
  // Not a real key — the x402 gate is an inline Base check and sendSbc is mocked,
  // so this is never used to sign.
  privateKey: "0xtest-key-not-used" as `0x${string}`,
  smartAccount: "0x2222222222222222222222222222222222222222" as `0x${string}`,
  chain: { id: 8453, rpc: "https://mainnet.base.org" },
  relay: "https://relay.superdupersimple.com/rpc/base",
  factory: "0x91E60e0613810449d098b0b5Ec8b51A0FE8c8985" as `0x${string}`,
};

// ── Mocks ──
// The x402 gate is now an inline Base check: `payReport` is a plain fetch with a
// PAYMENT-SIGNATURE header (no external facilitator SDK). Tests drive the gate by
// sequencing the global fetch mock (402 until the paid attempt is accepted).
const sendSbc = vi.fn();

vi.mock("../store.js", () => ({
  resolveStore: () => "/tmp/report-test",
  loadCredentials: () => FAKE_CREDS,
}));

vi.mock("@s-i-m-p-l-e/agent", () => ({
  LIGHTHOUSE_URL: "https://api.test",
  sendSbc: (...args: unknown[]) => sendSbc(...args),
}));

// Keep output helpers real-ish but non-exiting: fail throws, succeed is a no-op in human mode.
vi.mock("../output.js", () => ({
  fail: (_json: boolean, message: string) => {
    throw new Error(`FAIL: ${message}`);
  },
  succeed: () => {},
}));

let report: (args: string[]) => Promise<void>;

beforeEach(async () => {
  sendSbc.mockReset();
  // Default: top-up succeeds (float lands in the EOA).
  sendSbc.mockResolvedValue({ confirmed: true, txHash: "0xabc" });
  ({ report } = await import("./report.js"));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("simple report — x402 self-healing float (#53)", () => {
  it("tops up the EOA from the SA and retries when the first paid attempt is still rejected", async () => {
    const logs: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((m?: unknown) => { logs.push(String(m)); });

    // call1 initial POST → 402 (gate on); call2 paid POST → still 402 → top up →
    // call3 paid POST → 200.
    let call = 0;
    globalThis.fetch = vi.fn().mockImplementation(() => {
      call++;
      if (call <= 2) return Promise.resolve(new Response(JSON.stringify({ ok: false }), { status: 402 }));
      return Promise.resolve(new Response(JSON.stringify({ ok: true, id: "rep_123" }), { status: 200 }));
    }) as never;

    await report(["Balance shows wrong amount", "--type", "error"]);

    // The SA→EOA top-up must have run exactly once...
    expect(sendSbc).toHaveBeenCalledTimes(1);
    // ...sending the float to the raw EOA (not its SA).
    expect(sendSbc).toHaveBeenCalledWith(FAKE_CREDS, FAKE_CREDS.eoa, expect.any(BigInt));
    expect(logs.join("\n")).toContain("Report submitted");

    logSpy.mockRestore();
  });

  it("does not top up when the first paid attempt succeeds", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    // call1 initial → 402; call2 paid → 200.
    let call = 0;
    globalThis.fetch = vi.fn().mockImplementation(() => {
      call++;
      if (call === 1) return Promise.resolve(new Response(JSON.stringify({ ok: false }), { status: 402 }));
      return Promise.resolve(new Response(JSON.stringify({ ok: true, id: "rep_123" }), { status: 200 }));
    }) as never;

    await report(["Great product"]);

    expect(sendSbc).not.toHaveBeenCalled();
  });

  it("fails with a clear message when the wallet still cannot pay", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    // Top-up fails (SA also empty); every POST returns 402.
    sendSbc.mockRejectedValue(new Error("insufficient balance"));
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: false }), { status: 402 })) as never;

    await expect(report(["still broken"])).rejects.toThrow(/could not pay/i);
  });

  it("submits directly without paying when the gate is off (200)", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, id: "rep_free" }), { status: 200 })) as never;

    await report(["gate is off"]);

    expect(sendSbc).not.toHaveBeenCalled();
  });

  it("surfaces the server's structured error (invalid_type) instead of generic 'Report failed' (#90)", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    // Server rejects an unsupported --type with a structured 400 body.
    // Fresh Response per call — Response bodies are single-use.
    globalThis.fetch = vi.fn().mockImplementation(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            ok: false,
            reason: "invalid_type",
            valid_types: ["error", "suggestion", "metric"],
            hint: '"bug", "feature", "canary", and "test" also accepted',
          }),
          { status: 400 },
        ),
      ),
    ) as never;

    // The error must name the reason AND list the valid types — not just "Report failed".
    await expect(report(["something", "--type", "dx"])).rejects.toThrow(/invalid_type/);
    await expect(report(["something", "--type", "dx"])).rejects.toThrow(/error, suggestion, metric/);
  });

  it("merges --url and --context into the report body context (#93)", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    let sentBody: Record<string, unknown> = {};
    globalThis.fetch = vi.fn().mockImplementation((_url: string, init: { body: string }) => {
      sentBody = JSON.parse(init.body);
      return Promise.resolve(new Response(JSON.stringify({ ok: true, id: "rep_ctx" }), { status: 200 }));
    }) as never;

    await report(["confusing", "--type", "dx", "--url", "https://x.test", "--context", '{"expected":"ok","actual":"400"}']);

    const ctx = sentBody.context as Record<string, unknown>;
    expect(sentBody.type).toBe("dx");
    expect(ctx.source).toBe("simple-cli");
    expect(ctx.url).toBe("https://x.test");
    expect(ctx.expected).toBe("ok");
    expect(ctx.actual).toBe("400");
  });

  it("rejects malformed --context JSON before sending (#93)", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as never;
    await expect(report(["msg", "--context", "not-json"])).rejects.toThrow(/not valid JSON/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
