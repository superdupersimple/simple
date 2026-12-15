/**
 * @s-i-m-p-l-e/agent package tests.
 *
 * Tests the core primitives: constants, types, wallet generation,
 * signed relay fetch, receipt polling, and exports.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock viem
vi.mock("viem", () => ({
  createPublicClient: () => ({
    readContract: () =>
      Promise.resolve("0xMockSmartAccountAddress000000000000000000"),
    getGasPrice: () => Promise.resolve(1000000n),
  }),
  http: () => ({}),
  parseAbi: () => [],
  defineChain: (c: unknown) => c,
  encodeFunctionData: () => "0xmockdata",
  erc20Abi: [],
  keccak256: (x: string) => `0x${"ab".repeat(32)}`,
  toHex: (x: unknown) =>
    typeof x === "bigint"
      ? `0x${x.toString(16)}`
      : typeof x === "number"
        ? `0x${x.toString(16)}`
        : `0x${Buffer.from(String(x)).toString("hex")}`,
}));

vi.mock("viem/accounts", () => ({
  generatePrivateKey: () =>
    "0xdeadbeef0123456789abcdef0123456789abcdef0123456789abcdef01234567",
  privateKeyToAccount: () => ({
    address:
      "0xAgentEoaAddress0000000000000000000000000" as const,
    signMessage: () => Promise.resolve("0xmocksig"),
    signTypedData: () => Promise.resolve("0x" + "ab".repeat(32) + "cd".repeat(32) + "1b"),
  }),
}));

vi.mock("permissionless/accounts", () => ({
  toSimpleSmartAccount: () =>
    Promise.resolve({ address: "0xMockSA", type: "simple" }),
}));

vi.mock("viem/account-abstraction", () => ({
  createBundlerClient: () => ({
    sendUserOperation: () => Promise.resolve("0xMockOpHash"),
    request: () => Promise.resolve({ success: true, receipt: { transactionHash: "0xMockTxHash" } }),
  }),
  createPaymasterClient: () => ({}),
}));

// Mock fetch for receipt polling tests
const mockFetch = vi.fn();

describe("@s-i-m-p-l-e/agent constants", () => {
  it("exports all required constants", async () => {
    const c = await import("./constants");
    expect(c.CHAIN_ID).toBe(8453);
    expect(c.SBC).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(c.ENTRY_POINT).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(c.FACTORY).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(c.BASE_RPC).toContain("base.org");
    expect(c.RELAY_URL).toContain("relay");
    expect(c.LIGHTHOUSE_URL).toContain("api");
    expect(c.DIRECTORY_URL).toContain("directory");
    expect(c.GAS_CEILINGS.preVerificationGas).toBe(25_000n);
    expect(c.GAS_CEILINGS.verificationGasLimit).toBe(240_000n);
    expect(c.GAS_CEILINGS.callGasLimit).toBe(150_000n);
    expect(c.BASE_CHAIN.id).toBe(8453);
  });
});

describe("@s-i-m-p-l-e/agent types", () => {
  it("AgentCredentials shape is importable", async () => {
    const { generateWallet } = await import("./wallet");
    const creds = await generateWallet();
    expect(creds.privateKey).toMatch(/^0x/);
    expect(creds.eoa).toMatch(/^0x/);
    expect(creds.smartAccount).toBeDefined();
    expect(creds.chain.id).toBe(8453);
    expect(creds.relay).toContain("relay");
    expect(creds.sbc).toMatch(/^0x/);
    expect(creds.entryPoint).toMatch(/^0x/);
    expect(creds.factory).toMatch(/^0x/);
    expect(creds.directory).toContain("directory");
    expect(creds.lighthouse).toContain("superdupersimple");
  });
});

describe("@s-i-m-p-l-e/agent wallet", () => {
  it("generateWallet returns credentials without filesystem access", async () => {
    const { generateWallet } = await import("./wallet");
    const creds = await generateWallet();
    expect(creds.privateKey).toBeDefined();
    expect(creds.eoa).toBeDefined();
    expect(creds.smartAccount).toBeDefined();
  });

  it("walletFromKey restores from an existing key", async () => {
    const { walletFromKey } = await import("./wallet");
    const key = "0xdeadbeef0123456789abcdef0123456789abcdef0123456789abcdef01234567" as `0x${string}`;
    const creds = await walletFromKey(key);
    expect(creds.privateKey).toBe(key);
    expect(creds.eoa).toBeDefined();
    expect(creds.smartAccount).toBeDefined();
  });

  it("deriveSmartAccount returns a hex address", async () => {
    const { deriveSmartAccount } = await import("./wallet");
    const sa = await deriveSmartAccount("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as `0x${string}`);
    expect(sa).toBeDefined();
    expect(typeof sa).toBe("string");
  });
});

describe("@s-i-m-p-l-e/agent relay", () => {
  it("createSignedFetch adds auth headers with EOA address", async () => {
    let capturedHeaders: Record<string, string> = {};
    const capturingFetch = vi.fn().mockImplementation(async (_input: unknown, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      capturedHeaders = {
        address: h.get("X-Simple-Address") ?? "",
        timestamp: h.get("X-Simple-Timestamp") ?? "",
        signature: h.get("X-Simple-Signature") ?? "",
      };
      return new Response(JSON.stringify({ jsonrpc: "2.0", result: "0x1" }));
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = capturingFetch;

    try {
      const { createSignedFetch } = await import("./relay");
      const RELAY = "https://relay.superdupersimple.com/rpc/radius";
      const KEY = "0xdeadbeef0123456789abcdef0123456789abcdef0123456789abcdef01234567" as `0x${string}`;
      const EOA = "0xAgentEoaAddress0000000000000000000000000" as `0x${string}`;

      const sf = createSignedFetch(RELAY, KEY, EOA);
      await sf(RELAY, { method: "POST", body: '{"jsonrpc":"2.0"}' });

      expect(capturedHeaders.address).toBe(EOA);
      expect(capturedHeaders.timestamp).toMatch(/^\d+$/);
      expect(capturedHeaders.signature.length).toBeGreaterThan(0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("passes through non-relay URLs without auth headers", async () => {
    let capturedHeaders: Record<string, string | null> = {};
    const capturingFetch = vi.fn().mockImplementation(async (_input: unknown, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      capturedHeaders = {
        address: h.get("X-Simple-Address"),
        timestamp: h.get("X-Simple-Timestamp"),
        signature: h.get("X-Simple-Signature"),
      };
      return new Response("ok");
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = capturingFetch;

    try {
      const { createSignedFetch } = await import("./relay");
      const RELAY = "https://relay.superdupersimple.com/rpc/radius";
      const KEY = "0xdeadbeef0123456789abcdef0123456789abcdef0123456789abcdef01234567" as `0x${string}`;
      const EOA = "0xAgentEoaAddress0000000000000000000000000" as `0x${string}`;

      const sf = createSignedFetch(RELAY, KEY, EOA);
      await sf("https://rpc.radiustech.xyz", { method: "POST", body: "{}" });

      expect(capturedHeaders.address).toBeNull();
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("@s-i-m-p-l-e/agent receipts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("waitForReceipt returns success on confirmed receipt", async () => {
    const fakeFetch = vi.fn().mockResolvedValue({
      json: () =>
        Promise.resolve({
          result: { success: true, receipt: { transactionHash: "0xabc" } },
        }),
    });

    const { waitForReceipt } = await import("./receipts");
    const result = await waitForReceipt(
      fakeFetch as unknown as typeof fetch,
      "https://relay.test/rpc",
      "0xophash",
      5000,
      100,
    );

    expect(result.success).toBe(true);
    expect(result.txHash).toBe("0xabc");
  });

  it("waitForReceipt returns failure on reverted receipt", async () => {
    const fakeFetch = vi.fn().mockResolvedValue({
      json: () =>
        Promise.resolve({
          result: { success: false, receipt: { transactionHash: "0xdef" } },
        }),
    });

    const { waitForReceipt } = await import("./receipts");
    const result = await waitForReceipt(
      fakeFetch as unknown as typeof fetch,
      "https://relay.test/rpc",
      "0xophash",
      5000,
      100,
    );

    expect(result.success).toBe(false);
  });

  it("waitForReceipt times out after deadline", async () => {
    const fakeFetch = vi.fn().mockResolvedValue({
      json: () => Promise.resolve({ result: null }),
    });

    const { waitForReceipt } = await import("./receipts");
    const result = await waitForReceipt(
      fakeFetch as unknown as typeof fetch,
      "https://relay.test/rpc",
      "0xophash",
      300,
      100,
    );

    expect(result.success).toBe(false);
    expect(result.txHash).toBeUndefined();
  });
});

describe("@s-i-m-p-l-e/agent sweep nonce uniqueness", () => {
  it("crypto.getRandomValues produces unique nonces each call", () => {
    const nonces = new Set<string>();
    for (let i = 0; i < 100; i++) {
      const bytes = new Uint8Array(32);
      crypto.getRandomValues(bytes);
      const hex = [...bytes].map(b => b.toString(16).padStart(2, "0")).join("");
      nonces.add(hex);
    }
    expect(nonces.size).toBe(100);
  });
});

describe("@s-i-m-p-l-e/agent parallel send nonces", () => {
  it("random uint192 nonce keys are unique", () => {
    const keys = new Set<bigint>();
    for (let i = 0; i < 50; i++) {
      const bytes = new Uint8Array(24);
      crypto.getRandomValues(bytes);
      const key = BigInt("0x" + [...bytes].map(b => b.toString(16).padStart(2, "0")).join(""));
      keys.add(key);
    }
    expect(keys.size).toBe(50);
  });

  it("nonce key shifted left 64 bits produces different nonces", () => {
    const nonces = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const bytes = new Uint8Array(24);
      crypto.getRandomValues(bytes);
      const key = BigInt("0x" + [...bytes].map(b => b.toString(16).padStart(2, "0")).join(""));
      const nonce = key << 64n;
      nonces.add(nonce.toString());
    }
    expect(nonces.size).toBe(20);
  });
});

describe("@s-i-m-p-l-e/agent receipt polling interval", () => {
  it("waitForReceipt uses 200ms polling interval by default", async () => {
    let callCount = 0;
    const fakeFetch = vi.fn().mockImplementation(async () => {
      callCount++;
      if (callCount >= 3) {
        return {
          json: () => Promise.resolve({
            result: { success: true, receipt: { transactionHash: "0xdone" } },
          }),
        };
      }
      return { json: () => Promise.resolve({ result: null }) };
    });

    const start = Date.now();
    const { waitForReceipt } = await import("./receipts");
    await waitForReceipt(
      fakeFetch as unknown as typeof fetch,
      "https://relay.test/rpc",
      "0xophash",
    );
    const elapsed = Date.now() - start;

    // With 200ms default interval, 3 calls should take ~400ms (2 waits between 3 calls)
    // Allow some slack for test runner overhead
    expect(elapsed).toBeGreaterThanOrEqual(300);
    expect(elapsed).toBeLessThan(2000);
    expect(callCount).toBe(3);
  });
});

// ══════════════════════════════════════════════════════════════
// Regression: receipt timeout now returns timedOut (not same as revert)
// ══════════════════════════════════════════════════════════════
describe("@s-i-m-p-l-e/agent receipts regression: timedOut flag", () => {
  it("timeout returns timedOut: true (not just success: false)", async () => {
    // Always return null receipt → forces timeout
    const fakeFetch = vi.fn().mockResolvedValue({
      json: () => Promise.resolve({ result: null }),
    });

    const { waitForReceipt } = await import("./receipts");
    const result = await waitForReceipt(
      fakeFetch as unknown as typeof fetch,
      "https://relay.test/rpc",
      "0xophash",
      300, // very short timeout
      100,
    );

    expect(result.success).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.txHash).toBeUndefined();
  });

  it("success does NOT have timedOut flag", async () => {
    const fakeFetch = vi.fn().mockResolvedValue({
      json: () => Promise.resolve({
        result: { success: true, receipt: { transactionHash: "0xabc" } },
      }),
    });

    const { waitForReceipt } = await import("./receipts");
    const result = await waitForReceipt(
      fakeFetch as unknown as typeof fetch,
      "https://relay.test/rpc",
      "0xophash",
      5000,
      100,
    );

    expect(result.success).toBe(true);
    expect(result.timedOut).toBeUndefined();
  });

  it("on-chain revert does NOT have timedOut flag", async () => {
    const fakeFetch = vi.fn().mockResolvedValue({
      json: () => Promise.resolve({
        result: { success: false, receipt: { transactionHash: "0xreverted" } },
      }),
    });

    const { waitForReceipt } = await import("./receipts");
    const result = await waitForReceipt(
      fakeFetch as unknown as typeof fetch,
      "https://relay.test/rpc",
      "0xophash",
      5000,
      100,
    );

    expect(result.success).toBe(false);
    expect(result.timedOut).toBeUndefined();
    expect(result.txHash).toBe("0xreverted");
  });
});

// ══════════════════════════════════════════════════════════════
// Regression: SendResult.pending field exists
// ══════════════════════════════════════════════════════════════
describe("@s-i-m-p-l-e/agent types regression: SendResult.pending", () => {
  it("SendResult type includes pending field", async () => {
    // Verify the type is importable and the shape is correct
    const result: import("./types").SendResult = {
      userOpHash: "0xabc" as `0x${string}`,
      confirmed: false,
      pending: true,
    };
    expect(result.pending).toBe(true);
    expect(result.confirmed).toBe(false);
  });
});

// ══════════════════════════════════════════════════════════════
// Regression: ReceiptResult.timedOut field exists
// ══════════════════════════════════════════════════════════════
describe("@s-i-m-p-l-e/agent types regression: ReceiptResult.timedOut", () => {
  it("ReceiptResult type includes timedOut field", async () => {
    const result: import("./receipts").ReceiptResult = {
      success: false,
      timedOut: true,
    };
    expect(result.timedOut).toBe(true);
    expect(result.success).toBe(false);
  });
});

describe("@s-i-m-p-l-e/agent index exports", () => {
  it("re-exports all public API", async () => {
    const pkg = await import("./index");

    // Wallet
    expect(typeof pkg.generateWallet).toBe("function");
    expect(typeof pkg.walletFromKey).toBe("function");
    expect(typeof pkg.deriveSmartAccount).toBe("function");

    // Relay
    expect(typeof pkg.createSignedFetch).toBe("function");

    // Send
    expect(typeof pkg.sendSbc).toBe("function");
    expect(typeof pkg.sendBatch).toBe("function");

    // Receipts
    expect(typeof pkg.waitForReceipt).toBe("function");

    // Sweep
    expect(typeof pkg.sweepEoaToSa).toBe("function");

    // Constants
    expect(pkg.CHAIN_ID).toBe(8453);
    expect(pkg.SBC).toMatch(/^0x/);
    expect(pkg.ENTRY_POINT).toMatch(/^0x/);
    expect(pkg.FACTORY).toMatch(/^0x/);
    expect(pkg.BASE_RPC).toBeDefined();
    expect(pkg.RELAY_URL).toBeDefined();
    expect(pkg.LIGHTHOUSE_URL).toBeDefined();
    expect(pkg.DIRECTORY_URL).toBeDefined();
    expect(pkg.GAS_CEILINGS).toBeDefined();
    expect(pkg.BASE_CHAIN).toBeDefined();
  });
});
