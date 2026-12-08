import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { sanitizeDetailUrl, formatActivityAmount, type ActivityItem } from "./history";

// Mock viem's createPublicClient so no real RPC calls are made
vi.mock("viem", async (importOriginal) => {
  const actual = await importOriginal<typeof import("viem")>();
  return {
    ...actual,
    createPublicClient: vi.fn(() => ({
      getBlockNumber: vi.fn(async () => 1_000_000n),
      getLogs: vi.fn(async () => []),
      getBlock: vi.fn(async () => ({ timestamp: 1735678957n })),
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

describe("formatActivityAmount", () => {
  it("keeps sub-cents for faucet legs", () => {
    expect(formatActivityAmount(0.007)).toBe("0.007");
    expect(formatActivityAmount(0.003)).toBe("0.003");
  });

  it("uses 2 dp for dollars", () => {
    expect(formatActivityAmount(5)).toBe("5.00");
    expect(formatActivityAmount(1)).toBe("1.00");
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
    const radiusItem = makeItem({ chain: "radius", type: "receive", txHash: "0xrad" });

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
      txHash: "0xesc",
    });
    const normalSend = makeItem({
      type: "send",
      counterparty: USER,
      txHash: "0xnorm",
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

  it("deduplicates by transfer leg", async () => {
    const { getActivity } = await import("./history");
    const item1 = makeItem({ id: "0xsame", txHash: "0xsame", to: "0x52b6ce2a3c8e9ba0080dea0e06c5ef1cfc4e7742" });
    const item2 = makeItem({ id: "0xsame", txHash: "0xsame", amount: "2.00", to: "0x52b6ce2a3c8e9ba0080dea0e06c5ef1cfc4e7742" });

    const result = await getActivity(
      "0x52b6ce2a3c8e9ba0080dea0e06c5ef1cfc4e7742",
      undefined,
      [item1, item2],
    );

    expect(result).toHaveLength(1);
  });

  it("collapses faucet 70/30 into one Funded on holding SA (account of record)", async () => {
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
      source: "onchain",
    });
    const eoaLeg = makeItem({
      id: `${txHash}:${LIGHTHOUSE}:${eoa}:0.003`,
      type: "receive",
      amount: "0.003",
      counterparty: LIGHTHOUSE,
      txHash,
      to: eoa,
      source: "onchain",
    });

    const result = await getActivity(sa as `0x${string}`, undefined, [saLeg, eoaLeg], eoa as `0x${string}`);
    expect(result).toHaveLength(1);
    expect(result[0].label).toBe("Funded");
    expect(result[0].counterparty).toBe("Faucet");
    expect(result[0].amount).toBe("0.01");
    expect(result[0].to).toBe(sa);
  });

  it("Brale amount_raw overwrites corrupt chrome.storage cache (#174)", async () => {
    const { getActivity } = await import("./history");
    const SA = "0x338c08632ce4a56b02ee2437d3be8f15a2162ef1";
    const txHash = "0xfa23651f15753650c5303fbb417ef24615e4976218f57935309eebcd40ce50ac";
    const from = "0xf24cf7a6984429411ac0983beca0e16ea7d5475a";

    const corrupt = makeItem({
      id: txHash,
      type: "receive",
      amount: "920.00",
      counterparty: from,
      txHash,
      to: SA,
      source: "cache",
      timestamp: "2026-12-08T19:36:41.032Z",
    });

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("brale.network")) {
        return new Response(
          JSON.stringify({
            data: {
              transactions: [
                {
                  hash: txHash,
                  transfer_type: "radius",
                  value_type: "SBC",
                  direction: "in",
                  amount: "5",
                  amount_raw: "5000000",
                  decimals: 6,
                  counterparty: from,
                  block_timestamp: "2026-12-08T19:36:41.032Z",
                  detail_url: `/tx/radius/sbc/${txHash}`,
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      // lighthouse
      return new Response(JSON.stringify({ ok: true, transactions: [] }), { status: 200 });
    }) as typeof fetch;

    const result = await getActivity(SA as `0x${string}`, undefined, [corrupt]);
    const recv = result.find((r) => r.txHash === txHash);
    expect(recv).toBeDefined();
    expect(recv!.amount).toBe("5.00");
    expect(recv!.amount).not.toBe("920.00");
  });

  it("hides placeholder counterparty SA from buggy lighthouse rows", async () => {
    const { getActivity } = await import("./history");
    const bad = makeItem({
      type: "send",
      counterparty: "SA",
      txHash: "0xbadsa",
      amount: "1.00",
    });
    const result = await getActivity(
      "0x52b6ce2a3c8e9ba0080dea0e06c5ef1cfc4e7742",
      undefined,
      [bad],
    );
    expect(result).toHaveLength(0);
  });
});
