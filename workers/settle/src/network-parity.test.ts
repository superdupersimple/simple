import { describe, it, expect } from "vitest";
import app from "./index";
import { settleConfigFor, TESTNET_SETTLE, MAINNET_SETTLE } from "./config";

const testnetEnv = { NETWORK: "testnet" } as unknown as Record<string, unknown>;
const mainnetEnv = {} as unknown as Record<string, unknown>;

describe("settle: testnet parity (no mainnet_only)", () => {
  it("health reports Brale swap testnet + Base Sepolia", async () => {
    const res = await app.request("/health", { method: "GET" }, testnetEnv);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      network: string;
      swapApi: string;
      baseChainId: number;
      gasless: boolean;
      radiusChainId: number;
    };
    expect(body.ok).toBe(true);
    expect(body.network).toBe("testnet");
    expect(body.swapApi).toBe(TESTNET_SETTLE.swapApi);
    expect(body.baseChainId).toBe(84532);
    expect(body.radiusChainId).toBe(72344);
    expect(body.gasless).toBe(false);
  });

  it("health on mainnet still points at swap.stablecoin.xyz", async () => {
    const res = await app.request("/health", { method: "GET" }, mainnetEnv);
    const body = (await res.json()) as { network: string; swapApi: string; baseChainId: number };
    expect(body.network).toBe("mainnet");
    expect(body.swapApi).toBe(MAINNET_SETTLE.swapApi);
    expect(body.baseChainId).toBe(8453);
  });

  it("POST /prepare does not return mainnet_only on testnet", async () => {
    const res = await app.request("/prepare", { method: "POST", body: "{}" }, testnetEnv);
    const body = (await res.json()) as { reason?: string };
    expect(body.reason).not.toBe("mainnet_only");
    // Without a from address we get a validation error, not a network gate.
    expect(body.reason).toBe("missing_from");
  });

  it("POST /prepare on testnet requires radiusAddress", async () => {
    const res = await app.request(
      "/prepare",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ from: "0x0000000000000000000000000000000000000001" }),
      },
      testnetEnv,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { reason: string };
    expect(body.reason).toBe("radius_address_required");
  });

  it("GET /check does not return mainnet_only on testnet", async () => {
    const res = await app.request(
      "/check/0x0000000000000000000000000000000000000001",
      { method: "GET" },
      testnetEnv,
    );
    const body = (await res.json()) as { reason?: string; network?: string; chainId?: number };
    expect(body.reason).not.toBe("mainnet_only");
    // Live Sepolia RPC may succeed (ok+tokens) or fail (check_failed) — either is fine.
    if (body.network) {
      expect(body.network).toBe("testnet");
      expect(body.chainId).toBe(84532);
    }
  });
});

describe("settleConfigFor", () => {
  it("selects testnet only when NETWORK=testnet", () => {
    expect(settleConfigFor({ NETWORK: "testnet" }).name).toBe("testnet");
    expect(settleConfigFor({}).name).toBe("mainnet");
    expect(settleConfigFor({ NETWORK: "mainnet" }).name).toBe("mainnet");
  });

  it("testnet tokens are Sepolia addresses", () => {
    const usdc = TESTNET_SETTLE.tokens.find((t) => t.symbol === "USDC")!;
    expect(usdc.address.toLowerCase()).toBe("0x036cbd53842c5426634e7929541ec2318f3dcf7e");
    expect(usdc.permitName).toBe("USDC");
    const sbc = TESTNET_SETTLE.tokens.find((t) => t.symbol === "SBC")!;
    expect(sbc.decimals).toBe(6);
  });
});
