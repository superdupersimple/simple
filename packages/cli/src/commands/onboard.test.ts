/**
 * Tests for `onboard`'s sub-step mode (#84).
 *
 * `simple test --json` calls onboard() as step 1. In --json mode onboard's
 * succeed() does process.exit(0), which killed the whole test after onboard so
 * steps 2–8 never ran. onboard(args, { exit:false }) must run silently and
 * WITHOUT exiting; the default (exit:true) must still finalize via succeed().
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { friendlyFundReason } from "./onboard.js";

/** Replace the global fetch with one that returns `body` as a JSON response. */
function mockFund(body: Record<string, unknown>, status = 200) {
  globalThis.fetch = vi.fn(() =>
    Promise.resolve(new Response(JSON.stringify(body), { status })),
  ) as unknown as typeof fetch;
}

const FAKE_CREDS = {
  eoa: "0x1111111111111111111111111111111111111111",
  privateKey: "0xkey",
  smartAccount: "0x2222222222222222222222222222222222222222",
};

// Deterministic PQ wallet so the default (mainnet = post-quantum) onboard path
// never touches a live RPC in unit tests.
const FAKE_PQ_SA = "0x3333333333333333333333333333333333333333";
const FAKE_AUTH_EOA = "0x4444444444444444444444444444444444444444";

const succeed = vi.fn();
let walletExistsReturn: { eoa: string; smartAccount: string } | null = null;

vi.mock("../store.js", () => ({
  resolveStore: () => "/tmp/onboard-test",
  walletExists: () => walletExistsReturn,
  saveCredentials: () => ({ keychain: false }),
  isFileOnly: () => false,
  storageMode: () => "file",
}));

vi.mock("../pq-store.js", () => ({
  pqWalletExists: () => null,
  savePqWallet: () => {},
}));

// Mock only the heavy/network PQ helpers; keep network.js (isPostQuantum, etc.) real.
vi.mock("../pq/index.js", () => ({
  deriveRadiusWallet: async () => ({
    model: "mldsa87",
    smartAccount: FAKE_PQ_SA,
    auth: { address: FAKE_AUTH_EOA, privateKey: "0xauth" },
    pq: { publicKeyHex: "0xpub", secretKeyHex: "0xsec" },
  }),
  createPqWallet: async () => ({ smartAccount: FAKE_PQ_SA, publicKeyHex: "0xpub", secretKeyHex: "0xsec" }),
  fundPqAccount: async () => ({}),
  fundPqNative: async () => ({}),
  TESTNET_DOGFOOD_KEY: "0x0000000000000000000000000000000000000000000000000000000000000001",
  RADIUS_MAINNET: {},
  RADIUS_TESTNET: {},
}));

vi.mock("@s-i-m-p-l-e/agent", () => ({
  LIGHTHOUSE_URL: "https://api.test",
  generateWallet: async () => FAKE_CREDS,
}));

vi.mock("../output.js", () => ({
  succeed: (...args: unknown[]) => succeed(...args),
  fail: (_json: boolean, m: string) => { throw new Error(`FAIL: ${m}`); },
}));

let onboard: (args: string[], opts?: { exit?: boolean }) => Promise<void>;
let logSpy: ReturnType<typeof vi.spyOn>;
let exitSpy: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  vi.clearAllMocks();
  walletExistsReturn = null;
  // Faucet funding call for the fresh-wallet path.
  globalThis.fetch = vi.fn(() =>
    Promise.resolve(new Response(JSON.stringify({ ok: true, funded: "$0.01" }), { status: 200 })),
  ) as unknown as typeof fetch;
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  // If onboard ever calls process.exit, fail loudly instead of killing the test runner.
  exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`process.exit(${code}) called`);
  }) as never);
  ({ onboard } = await import("./onboard.js"));
});

afterEach(() => {
  logSpy.mockRestore();
  exitSpy.mockRestore();
});

describe("onboard sub-step mode (#84)", () => {
  it("fresh wallet + --json + exit:false → silent, no succeed(), no process.exit", async () => {
    await expect(onboard(["--json"], { exit: false })).resolves.toBeUndefined();
    expect(succeed).not.toHaveBeenCalled(); // would have printed + exited
    expect(exitSpy).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalled(); // no stdout pollution of the caller's JSON
  });

  it("fresh wallet + --json (default) → finalizes via succeed(postQuantum SA)", async () => {
    await onboard(["--json"]); // default exit:true — mainnet is post-quantum
    expect(succeed).toHaveBeenCalledTimes(1);
    const [json, data] = succeed.mock.calls[0] as [boolean, Record<string, unknown>];
    expect(json).toBe(true);
    expect(data).toMatchObject({ postQuantum: true, smartAccount: FAKE_PQ_SA });
  });

  it("existing wallet + --json + exit:false → silent, no succeed()", async () => {
    walletExistsReturn = { eoa: FAKE_CREDS.eoa, smartAccount: FAKE_CREDS.smartAccount };
    await expect(onboard(["--json"], { exit: false })).resolves.toBeUndefined();
    expect(succeed).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalled();
  });
});

describe("onboard funding verdict (#104)", () => {
  it("ok:true with a funded amount → records funded, prints the amount", async () => {
    mockFund({ ok: true, funded: "$0.01" });
    await onboard(["--json"]);
    const [, data] = succeed.mock.calls[0] as [boolean, Record<string, unknown>];
    expect(data).toMatchObject({ funded: "$0.01" });
    expect(data.fundError).toBeUndefined();
  });

  it("ok:true but NO funded field → never claims funded, surfaces the reason", async () => {
    // Registration succeeded but no drip landed. Must NOT say "funded".
    mockFund({ ok: true, reason: "rate_limited" });
    await onboard(["--json"]);
    const [, data] = succeed.mock.calls[0] as [boolean, Record<string, unknown>];
    expect(data.funded).toBeUndefined();
    expect(data.fundError).toBe("rate_limited");
  });

  it("ok:false reason=rate_limited → wallet created, NOT funded, friendly message", async () => {
    mockFund({ ok: false, reason: "rate_limited" }, 429);
    await onboard([]); // human output
    const [, data] = succeed.mock.calls[0] as [boolean, Record<string, unknown>];
    expect(data.funded).toBeUndefined();
    expect(data.fundError).toBe("rate_limited");
    const out = logSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(out).toMatch(/NOT funded/i);
    expect(out).toMatch(/faucet limit reached/i);
    expect(out).not.toMatch(/✅ Registered and funded/);
  });

  it("ok:false reason=depleted → surfaces the depleted reason", async () => {
    mockFund({ ok: false, reason: "depleted" }, 503);
    await onboard([]);
    const out = logSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(out).toMatch(/faucet pool is empty/i);
  });

  it("already_funded → informational, no fundError", async () => {
    mockFund({ ok: false, reason: "already_funded" }, 409);
    await onboard(["--json"]);
    const [, data] = succeed.mock.calls[0] as [boolean, Record<string, unknown>];
    expect(data.funded).toBe("already_funded");
    expect(data.fundError).toBeUndefined();
  });
});

describe("friendlyFundReason (#104)", () => {
  it("maps known reason codes to human text", () => {
    expect(friendlyFundReason("rate_limited")).toMatch(/faucet limit reached/i);
    expect(friendlyFundReason("daily_limit_reached")).toMatch(/daily limit/i);
    expect(friendlyFundReason("depleted")).toMatch(/empty/i);
  });
  it("passes through unknown reasons unchanged", () => {
    expect(friendlyFundReason("some_new_code")).toBe("some_new_code");
  });
});
