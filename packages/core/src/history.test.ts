import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { sanitizeDetailUrl, type ActivityItem } from "./history";

// Mock viem's createPublicClient so no real RPC calls are made
vi.mock("viem", async (importOriginal) => {
  const actual = await importOriginal<typeof import("viem")>();
  return {
    ...actual,
    createPublicClient: vi.fn(() => ({
      getBlockNumber: vi.fn(async () => 1_000_000n),
      getLogs: vi.fn(async () => []),
    })),
  };
});

// Mock global fetch to prevent real Brale API calls
const originalFetch = globalThis.fetch;
beforeEach(() => {
  globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ data: { transactions: [] } }), { status: 200 }));
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("sanitizeDetailUrl", () => {
  it("allows valid brale.network URLs", () => {
    expect(sanitizeDetailUrl("https://brale.network/tx/radius/sbc/0xabc")).toBe(
      "https://brale.network/tx/radius/sbc/0xabc",
    );
  });

  it("allows brale.network root", () => {
    expect(sanitizeDetailUrl("https://brale.network/")).toBe("https://brale.network/");
  });

  it("rejects non-brale URLs", () => {
    expect(sanitizeDetailUrl("https://evil.com/hack")).toBe("");
  });

  it("rejects http (non-https)", () => {
    expect(sanitizeDetailUrl("http://brale.network/tx/abc")).toBe("");
  });

  it("rejects javascript: protocol", () => {
    expect(sanitizeDetailUrl("javascript:alert(1)")).toBe("");
  });

  it("rejects data: URIs", () => {
    expect(sanitizeDetailUrl("data:text/html,<h1>hi</h1>")).toBe("");
  });

  it("rejects brale.network subdomain spoofing", () => {
    expect(sanitizeDetailUrl("https://evil.brale.network/hack")).toBe("");
  });

  it("rejects empty string", () => {
    expect(sanitizeDetailUrl("")).toBe("");
  });

  it("rejects malformed URLs", () => {
    expect(sanitizeDetailUrl("not a url")).toBe("");
  });
});

describe("getActivity filtering", () => {
  const SOLVER = "0x75770a6c6746d8b5b1c82c149b61b5bbc3dedde5";
  const ESCROW_BASE = "0x4f0c8045479dd9163977f3511c11a13d0dd666da";
  const ESCROW_RADIUS = "0xd6b99696c2a1363b30b47b850027d38fe177fc55";
  const USER = "0x1234567890123456789012345678901234567890";

  function makeItem(overrides: Partial<ActivityItem>): ActivityItem {
    return {
      id: `0x${Math.random().toString(16).slice(2)}`,
      type: "receive",
      amount: "1.00",
      chain: "radius",
      counterparty: USER,
      txHash: "0xabc",
      timestamp: new Date().toISOString(),
      detailUrl: "https://brale.network/tx/test",
      asset: "SBC",
      ...overrides,
    };
  }

  it("hides all Base activity", async () => {
    const { getActivity } = await import("./history");
    const baseItem = makeItem({ chain: "base", type: "receive" });
    const radiusItem = makeItem({ chain: "radius", type: "receive" });

    const result = await getActivity(
      "0x52b6ce2a3c8e9ba0080dea0e06c5ef1cfc4e7742",
      undefined,
      [baseItem, radiusItem],
    );

    expect(result).toHaveLength(1);
    expect(result[0].chain).toBe("radius");
  });

  it("hides sends to infrastructure addresses", async () => {
    const { getActivity } = await import("./history");
    const escrowSend = makeItem({
      type: "send",
      counterparty: ESCROW_BASE,
    });
    const normalSend = makeItem({
      type: "send",
      counterparty: USER,
    });

    const result = await getActivity(
      "0x52b6ce2a3c8e9ba0080dea0e06c5ef1cfc4e7742",
      undefined,
      [escrowSend, normalSend],
    );

    expect(result).toHaveLength(1);
    expect(result[0].counterparty).toBe(USER);
  });

  it("relabels solver fills as Deposit", async () => {
    const { getActivity } = await import("./history");
    const solverFill = makeItem({
      type: "receive",
      counterparty: SOLVER,
    });

    const result = await getActivity(
      "0x52b6ce2a3c8e9ba0080dea0e06c5ef1cfc4e7742",
      undefined,
      [solverFill],
    );

    expect(result).toHaveLength(1);
    expect(result[0].counterparty).toBe("Deposit");
  });

  it("preserves receives from infrastructure (not hidden)", async () => {
    const { getActivity } = await import("./history");
    const escrowReceive = makeItem({
      type: "receive",
      counterparty: ESCROW_RADIUS,
    });

    const result = await getActivity(
      "0x52b6ce2a3c8e9ba0080dea0e06c5ef1cfc4e7742",
      undefined,
      [escrowReceive],
    );

    // Receives from infra are NOT hidden (only sends are hidden)
    expect(result).toHaveLength(1);
  });

  it("sorts by timestamp descending", async () => {
    const { getActivity } = await import("./history");
    const older = makeItem({
      id: "0xold",
      txHash: "0xold_tx",
      timestamp: "2026-01-01T00:00:00Z",
    });
    const newer = makeItem({
      id: "0xnew",
      txHash: "0xnew_tx",
      timestamp: "2026-11-25T00:00:00Z",
    });

    const result = await getActivity(
      "0x52b6ce2a3c8e9ba0080dea0e06c5ef1cfc4e7742",
      undefined,
      [older, newer],
    );

    expect(result[0].id).toBe("0xnew");
    expect(result[1].id).toBe("0xold");
  });

  it("deduplicates by tx hash", async () => {
    const { getActivity } = await import("./history");
    const item1 = makeItem({ id: "0xsame" });
    const item2 = makeItem({ id: "0xsame", amount: "2.00" });

    const result = await getActivity(
      "0x52b6ce2a3c8e9ba0080dea0e06c5ef1cfc4e7742",
      undefined,
      [item1, item2],
    );

    expect(result).toHaveLength(1);
  });

  it("does not collapse faucet 70/30 legs with same txHash (#176)", async () => {
    const { getActivity } = await import("./history");
    const LIGHTHOUSE = "0x63f7a6d3ae4f9fe7769e8b306ee7b795a815d3c1";
    const eoa = "0x1234567890123456789012345678901234567890";
    const sa = "0x52b6ce2a3c8e9ba0080dea0e06c5ef1cfc4e7742";
    const txHash = "0xa376926ec0f369579ec72517ed0b546da457355e81974b25e0d3a574f7a96d7d";

    const saLeg = makeItem({
      id: `${txHash}:${LIGHTHOUSE}:${sa}:0.007`,
      type: "receive",
      amount: "0.007",
      counterparty: LIGHTHOUSE,
      txHash,
      to: sa,
    });
    const eoaLeg = makeItem({
      id: `${txHash}:${LIGHTHOUSE}:${eoa}:0.003`,
      type: "receive",
      amount: "0.003",
      counterparty: LIGHTHOUSE,
      txHash,
      to: eoa,
    });

    const result = await getActivity(sa as `0x${string}`, undefined, [saLeg, eoaLeg], eoa as `0x${string}`);
    expect(result).toHaveLength(2);
    const amounts = result.map((r) => r.amount).sort();
    expect(amounts).toEqual(["0.003", "0.007"]);
    expect(result.every((r) => r.label === "Funded")).toBe(true);
  });
});
