import { describe, it, expect } from "vitest";
import { mcpNetworkInfo } from "./types";

describe("mcp network stamp", () => {
  it("defaults to mainnet (Base · real money)", () => {
    const n = mcpNetworkInfo({} as never);
    expect(n.network).toBe("mainnet");
    expect(n.realMoney).toBe(true);
    expect(n.postQuantum).toBe(false);
    expect(n.chainId).toBe(8453);
    expect(n.networkLabel).toContain("Base");
  });

  it("unknown NETWORK stays mainnet", () => {
    expect(mcpNetworkInfo({ NETWORK: "nope" } as never).network).toBe("mainnet");
  });

  it("NETWORK=testnet → Base Sepolia stamp", () => {
    const n = mcpNetworkInfo({ NETWORK: "testnet" } as never);
    expect(n.network).toBe("testnet");
    expect(n.realMoney).toBe(false);
    expect(n.postQuantum).toBe(false);
    expect(n.chainId).toBe(84532);
    expect(n.networkLabel).toContain("Base Sepolia");
  });
});
