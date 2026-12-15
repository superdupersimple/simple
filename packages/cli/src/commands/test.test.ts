/**
 * Tests for `simple test` lifecycle — x402-gated report step (#82).
 *
 * When X402_ENABLED is on, the unpaid canary report POST returns 402. Reaching
 * the gate proves the endpoint is healthy, so `simple test` must keep the Report
 * step green and exit 0 (a canary shouldn't be forced to pay $0.001).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const PK = generatePrivateKey();
const CREDS = {
  eoa: privateKeyToAccount(PK).address,
  privateKey: PK,
  smartAccount: "0x2222222222222222222222222222222222222222" as `0x${string}`,
  chain: { id: 8453, rpc: "https://mainnet.base.org" },
  relay: "https://relay.superdupersimple.com/rpc/base",
  factory: "0x7d8fB3E53d345601a02C3214e314f28668510b03" as `0x${string}`,
};

vi.mock("../store.js", () => ({
  resolveStore: () => "/tmp/test-test",
  loadCredentials: () => CREDS,
}));
vi.mock("./onboard.js", () => ({ onboard: async () => {} }));

let reportStatus = 402;

function routedFetch(url: string | URL): Promise<Response> {
  const u = String(url);
  const j = (o: unknown, s = 200) =>
    new Response(JSON.stringify(o), { status: s, headers: { "Content-Type": "application/json" } });
  if (u.includes("/report")) {
    return Promise.resolve(reportStatus === 402 ? j({ ok: false }, 402) : j({ ok: true, id: "rep_live" }, 200));
  }
  if (u.includes("/balance/")) return Promise.resolve(j({ ok: true, displayTotal: "$0.0100" }));
  if (u.includes("/bounties")) return Promise.resolve(j({ bounties: [] }));
  if (u.includes("/peers")) return Promise.resolve(j({ count: 3 }));
  if (u.includes("/services")) return Promise.resolve(j({ count: 1 }));
  if (u.includes("/health")) return Promise.resolve(j({ ok: true, balance: "1000000", pool: "healthy", balanceUsd: "$1.00", dripsRemaining: 100 }));
  if (u.includes("/send/prepare")) return Promise.resolve(j({ ok: true, sessionId: "s1", userOpHash: "0x" + "ab".repeat(32) }));
  if (u.includes("/send/execute")) return Promise.resolve(j({ ok: true, txHash: "0x" + "cd".repeat(32) }));
  if (u.includes("directory.json")) return Promise.resolve(j({ version: "1", capabilities: [] }));
  return Promise.resolve(j({ ok: true }));
}

type TestFn = (args: string[]) => Promise<void>;
let test: TestFn;

beforeEach(async () => {
  reportStatus = 402;
  globalThis.fetch = vi.fn(routedFetch) as never;
  ({ test } = await import("./test.js"));
});

afterEach(() => vi.restoreAllMocks());

async function run(args: string[]): Promise<{ exitCode: number | null; out: Record<string, unknown> }> {
  const logs: string[] = [];
  vi.spyOn(console, "log").mockImplementation((m?: unknown) => { logs.push(String(m)); });
  vi.spyOn(console, "error").mockImplementation(() => {});
  let exitCode: number | null = null;
  vi.spyOn(process, "exit").mockImplementation(((c?: number) => { exitCode = c ?? 0; throw new Error("EXIT:" + c); }) as never);
  try {
    await test(args);
  } catch (e) {
    if (!String((e as Error).message).startsWith("EXIT:")) throw e;
  }
  const jsonLine = logs.find((l) => l.startsWith("{"));
  return { exitCode, out: jsonLine ? JSON.parse(jsonLine) : {} };
}

describe("simple test — x402-gated report step (#82)", () => {
  it("keeps the Report step green and exits 0 when the gate returns 402", async () => {
    reportStatus = 402;
    const { exitCode, out } = await run(["--json"]);
    const report = (out.results as { step: string; ok: boolean; detail: string }[]).find((r) => r.step === "Report");
    expect(report?.ok).toBe(true);
    expect(report?.detail).toContain("gated");
    expect(out.ok).toBe(true);
    expect(exitCode).toBeNull(); // success → process.exit never called
  });

  it("records the report id when the gate is off (200)", async () => {
    reportStatus = 200;
    const { out } = await run(["--json"]);
    const report = (out.results as { step: string; ok: boolean; detail: string }[]).find((r) => r.step === "Report");
    expect(report?.ok).toBe(true);
    expect(out.ok).toBe(true);
  });

  it("skips the report step entirely with --no-report", async () => {
    const { out } = await run(["--json", "--no-report"]);
    const report = (out.results as { step: string; ok: boolean; detail: string }[]).find((r) => r.step === "Report");
    expect(report?.detail).toContain("skipped");
    expect(out.ok).toBe(true);
  });
});
