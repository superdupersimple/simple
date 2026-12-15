/**
 * Tests for the extracted budget handler logic.
 *
 * These handlers orchestrate: vault decryption → SBC transfer → lighthouse escrow API.
 * All external dependencies (storage, fetch, sendSbc) are injected and mocked.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  handleFundAgentBudget,
  handleGetAgentBudget,
  handleCloseAgentBudget,
  type BudgetDeps,
} from "./budget-handlers";

const SPONSOR = "0xAbCdEf0123456789AbCdEf0123456789AbCdEf01";

function mockDeps(overrides: Partial<BudgetDeps> = {}): BudgetDeps {
  return {
    getAesKey: vi.fn().mockResolvedValue("mock-aes-key"),
    getVault: vi.fn().mockResolvedValue({ ct: "encrypted", iv: "iv", salt: "salt" }),
    getAddresses: vi.fn().mockResolvedValue({ eoa: "0xeoa", radius: SPONSOR }),
    getAgentSponsor: vi.fn().mockResolvedValue(null),
    setAgentSponsor: vi.fn().mockResolvedValue(undefined),
    removeAgentSponsor: vi.fn().mockResolvedValue(undefined),
    setClaimId: vi.fn().mockResolvedValue(undefined),
    getClaimId: vi.fn().mockResolvedValue("testClaim"),
    decryptVault: vi.fn().mockResolvedValue("test mnemonic words here"),
    deriveKeys: vi.fn().mockReturnValue({
      evmPrivateKey: new Uint8Array(32),
      evmPrivateKeyHex: "0x0000000000000000000000000000000000000000000000000000000000000001",
      radiusAddress: SPONSOR,
    }),
    zeroKeys: vi.fn(),
    sendSbc: vi.fn().mockResolvedValue("0xtxhash"),
    signMessage: vi.fn().mockResolvedValue("0xmocksignature"),
    fetch: vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 })),
    lighthouseUrl: "https://test-lighthouse.example.com",
    relayUrl: "https://test-relay.example.com/rpc/base",
    ...overrides,
  };
}

// ── handleFundAgentBudget ──

/** Helper: create a mock fetch that serves nonce first, then escrow POST */
function mockFundFetch(escrowResponse?: Response) {
  const nonceResponse = new Response(JSON.stringify({ ok: true, nonce: "test-nonce-uuid" }), { status: 200 });
  const escrow = escrowResponse ?? new Response(JSON.stringify({ ok: true, budget: "5000000", displayBudget: "$5.00", claimId: "xK7m" }), { status: 200 });
  let callCount = 0;
  return vi.fn().mockImplementation((url: string) => {
    callCount++;
    if (typeof url === "string" && url.includes("/escrow/nonce")) return Promise.resolve(nonceResponse);
    return Promise.resolve(escrow);
  });
}

describe("handleFundAgentBudget", () => {
  it("sends SBC and registers escrow on success", async () => {
    const deps = mockDeps({
      fetch: mockFundFetch(),
    });

    const result = await handleFundAgentBudget("5", deps);

    expect(result).toEqual({ ok: true });
    expect(deps.sendSbc).toHaveBeenCalledWith(
      "0x0000000000000000000000000000000000000000000000000000000000000001",
      "0xcD86E7e0204D9Dd8e90913bc2C50815c30765f2b",
      "5",
      "https://test-relay.example.com/rpc/base",
    );
    expect(deps.signMessage).toHaveBeenCalled();
    // The escrow POST is the second fetch call (after nonce)
    const fetchCalls = (deps.fetch as ReturnType<typeof vi.fn>).mock.calls;
    const escrowCall = fetchCalls.find((c: unknown[]) => typeof c[0] === "string" && (c[0] as string).includes("/escrow") && !(c[0] as string).includes("/nonce"));
    expect(escrowCall).toBeDefined();
    const sentBody = JSON.parse(escrowCall![1].body as string);
    expect(sentBody.sponsor).toBe(SPONSOR);
    expect(sentBody.amount).toBe("5000000");
    expect(sentBody.signature).toBe("0xmocksignature");
    expect(sentBody.txHash).toBe("0xtxhash");
    expect(sentBody.nonce).toBe("test-nonce-uuid");
    expect(deps.setAgentSponsor).toHaveBeenCalledWith(SPONSOR);
  });

  it("fails when wallet is locked (no AES key)", async () => {
    const deps = mockDeps({ getAesKey: vi.fn().mockResolvedValue(null) });

    const result = await handleFundAgentBudget("5", deps);

    expect(result).toEqual({ ok: false, error: "Wallet is locked" });
    expect(deps.sendSbc).not.toHaveBeenCalled();
  });

  it("fails with invalid amount", async () => {
    const deps = mockDeps();

    expect(await handleFundAgentBudget("0", deps)).toEqual({ ok: false, error: "Invalid amount" });
    expect(await handleFundAgentBudget("-5", deps)).toEqual({ ok: false, error: "Invalid amount" });
    expect(await handleFundAgentBudget("abc", deps)).toEqual({ ok: false, error: "Invalid amount" });
    expect(deps.sendSbc).not.toHaveBeenCalled();
  });

  it("fails when no wallet exists", async () => {
    const deps = mockDeps({ getVault: vi.fn().mockResolvedValue(null) });

    const result = await handleFundAgentBudget("5", deps);

    expect(result).toEqual({ ok: false, error: "No wallet found" });
  });

  it("fails when no Radius address exists", async () => {
    const deps = mockDeps({
      getAddresses: vi.fn().mockResolvedValue({ eoa: "0xeoa" }),
    });

    const result = await handleFundAgentBudget("5", deps);

    expect(result).toEqual({ ok: false, error: "No wallet found" });
  });

  it("zeros keys even when sendSbc fails", async () => {
    const deps = mockDeps({
      sendSbc: vi.fn().mockRejectedValue(new Error("tx failed")),
    });

    await expect(handleFundAgentBudget("5", deps)).rejects.toThrow("tx failed");
    expect(deps.zeroKeys).toHaveBeenCalled();
  });

  it("reports escrow registration failure after SBC sent", async () => {
    const deps = mockDeps({
      fetch: mockFundFetch(new Response("error", { status: 500 })),
    });

    const result = await handleFundAgentBudget("5", deps);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/escrow registration failed/i);
      expect(result.error).toContain("500");
    }
    expect(deps.sendSbc).toHaveBeenCalled();
    // Should auto-report the failure: nonce + escrow + report = 3 calls
    expect(deps.fetch).toHaveBeenCalledTimes(3);
  });

  it("converts amount to 6-decimal SBC units correctly", async () => {
    const deps = mockDeps({
      fetch: mockFundFetch(
        new Response(JSON.stringify({ ok: true }), { status: 200 }),
      ),
    });

    await handleFundAgentBudget("1.50", deps);

    const fetchCalls = (deps.fetch as ReturnType<typeof vi.fn>).mock.calls;
    const escrowCall = fetchCalls.find((c: unknown[]) => typeof c[0] === "string" && (c[0] as string).includes("/escrow") && !(c[0] as string).includes("/nonce"));
    expect(escrowCall).toBeDefined();
    const body = JSON.parse(escrowCall![1].body as string);
    expect(body.amount).toBe("1500000");
    expect(body.sponsor).toBe(SPONSOR);
    expect(body.signature).toBe("0xmocksignature");
  });

  it("fails when nonce fetch fails", async () => {
    const deps = mockDeps({
      fetch: vi.fn().mockResolvedValue(new Response("error", { status: 500 })),
    });

    const result = await handleFundAgentBudget("5", deps);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/nonce/i);
    }
    expect(deps.sendSbc).not.toHaveBeenCalled();
  });
});

// ── handleGetAgentBudget ──

describe("handleGetAgentBudget", () => {
  it("returns budget info when escrow exists", async () => {
    const deps = mockDeps({
      getAgentSponsor: vi.fn().mockResolvedValue(SPONSOR),
      fetch: vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            ok: true,
            budget: "3500000",
            displayBudget: "$3.50",
            agentsFunded: 2,
          }),
          { status: 200 },
        ),
      ),
    });

    const result = await handleGetAgentBudget(deps);

    expect(result).toEqual({
      hasBudget: true,
      budget: "3.50",
      budgetRaw: "3500000",
      agentsFunded: 2,
      sponsor: SPONSOR,
      claimId: "testClaim",
    });
  });

  it("falls back to addresses.radius when no agentSponsor stored", async () => {
    const deps = mockDeps({
      getAgentSponsor: vi.fn().mockResolvedValue(null),
      getAddresses: vi.fn().mockResolvedValue({ radius: SPONSOR }),
      fetch: vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({ ok: true, budget: "1000000", displayBudget: "$1.00", agentsFunded: 0 }),
          { status: 200 },
        ),
      ),
    });

    const result = await handleGetAgentBudget(deps);

    expect(result).toEqual(
      expect.objectContaining({ hasBudget: true, sponsor: SPONSOR }),
    );
    expect(deps.fetch).toHaveBeenCalledWith(
      `https://test-lighthouse.example.com/escrow/${SPONSOR}`,
    );
  });

  it("returns hasBudget:false when no sponsor or address exists", async () => {
    const deps = mockDeps({
      getAgentSponsor: vi.fn().mockResolvedValue(null),
      getAddresses: vi.fn().mockResolvedValue(null),
    });

    const result = await handleGetAgentBudget(deps);

    expect(result).toEqual({ hasBudget: false });
    expect(deps.fetch).not.toHaveBeenCalled();
  });

  it("returns hasBudget:false when lighthouse returns non-ok", async () => {
    const deps = mockDeps({
      getAgentSponsor: vi.fn().mockResolvedValue(SPONSOR),
      fetch: vi.fn().mockResolvedValue(new Response("not found", { status: 404 })),
    });

    const result = await handleGetAgentBudget(deps);

    expect(result).toEqual({ hasBudget: false });
  });

  it("returns hasBudget:false when budget is zero", async () => {
    const deps = mockDeps({
      getAgentSponsor: vi.fn().mockResolvedValue(SPONSOR),
      fetch: vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({ ok: true, budget: "0", displayBudget: "$0.00", agentsFunded: 0 }),
          { status: 200 },
        ),
      ),
    });

    const result = await handleGetAgentBudget(deps);

    expect(result).toEqual({ hasBudget: false });
  });

  it("returns hasBudget:false when fetch throws (network error)", async () => {
    const deps = mockDeps({
      getAgentSponsor: vi.fn().mockResolvedValue(SPONSOR),
      fetch: vi.fn().mockRejectedValue(new Error("network error")),
    });

    const result = await handleGetAgentBudget(deps);

    expect(result).toEqual({ hasBudget: false });
  });

  it("strips $ prefix from displayBudget", async () => {
    const deps = mockDeps({
      getAgentSponsor: vi.fn().mockResolvedValue(SPONSOR),
      fetch: vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            ok: true,
            budget: "10000000",
            displayBudget: "$10.00",
            agentsFunded: 5,
          }),
          { status: 200 },
        ),
      ),
    });

    const result = await handleGetAgentBudget(deps);

    expect(result).toEqual(
      expect.objectContaining({ budget: "10.00" }),
    );
  });
});

// ── handleCloseAgentBudget ──

describe("handleCloseAgentBudget", () => {
  it("closes escrow and returns reclaimed amount", async () => {
    const deps = mockDeps({
      getAgentSponsor: vi.fn().mockResolvedValue(SPONSOR),
      fetch: vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({ ok: true, returned: "4500000", displayReturned: "$4.50" }),
          { status: 200 },
        ),
      ),
    });

    const result = await handleCloseAgentBudget(deps);

    expect(result).toEqual({ ok: true, returned: "$4.50" });
    expect(deps.removeAgentSponsor).toHaveBeenCalled();
    expect(deps.fetch).toHaveBeenCalledWith(
      "https://test-lighthouse.example.com/escrow/close",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ sponsor: SPONSOR, signature: "0xmocksignature" }),
      }),
    );
  });

  it("computes display amount when displayReturned is missing", async () => {
    const deps = mockDeps({
      getAgentSponsor: vi.fn().mockResolvedValue(SPONSOR),
      fetch: vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ ok: true, returned: "2750000" }), { status: 200 }),
      ),
    });

    const result = await handleCloseAgentBudget(deps);

    expect(result).toEqual({ ok: true, returned: "$2.75" });
  });

  it("falls back to addresses.radius when no agentSponsor", async () => {
    const deps = mockDeps({
      getAgentSponsor: vi.fn().mockResolvedValue(null),
      getAddresses: vi.fn().mockResolvedValue({ radius: SPONSOR }),
      fetch: vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({ ok: true, returned: "0", displayReturned: "$0.00" }),
          { status: 200 },
        ),
      ),
    });

    const result = await handleCloseAgentBudget(deps);

    expect(result).toEqual({ ok: true, returned: "$0.00" });
    expect(deps.removeAgentSponsor).toHaveBeenCalled();
  });

  it("fails when no sponsor address is available", async () => {
    const deps = mockDeps({
      getAgentSponsor: vi.fn().mockResolvedValue(null),
      getAddresses: vi.fn().mockResolvedValue(null),
    });

    const result = await handleCloseAgentBudget(deps);

    expect(result).toEqual({ ok: false, error: "No budget found" });
    expect(deps.fetch).not.toHaveBeenCalled();
  });

  it("fails when lighthouse returns error", async () => {
    const deps = mockDeps({
      getAgentSponsor: vi.fn().mockResolvedValue(SPONSOR),
      fetch: vi.fn().mockResolvedValue(new Response("error", { status: 500 })),
    });

    const result = await handleCloseAgentBudget(deps);

    expect(result).toEqual({ ok: false, error: "Could not close escrow" });
    expect(deps.removeAgentSponsor).not.toHaveBeenCalled();
  });
});
