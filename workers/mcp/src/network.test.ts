import { describe, it, expect } from "vitest";
import { mcpNetworkInfo } from "./types";

describe("mcp network stamp", () => {
  it("defaults to mainnet (real money · post-quantum)", () => {
    const n = mcpNetworkInfo({} as never);
    expect(n.network).toBe("mainnet");
    expect(n.realMoney).toBe(true);
    expect(n.postQuantum).toBe(true);
    expect(n.chainId).toBe(723487);
    expect(n.networkLabel).toContain("ML-DSA-87");
  });

  it("unknown NETWORK stays mainnet", () => {
    expect(mcpNetworkInfo({ NETWORK: "nope" } as never).network).toBe("mainnet");
  });

  it("NETWORK=testnet → post-quantum stamp", () => {
    const n = mcpNetworkInfo({ NETWORK: "testnet" } as never);
    expect(n.network).toBe("testnet");
    expect(n.realMoney).toBe(false);
    expect(n.postQuantum).toBe(true);
    expect(n.chainId).toBe(72344);
    expect(n.networkLabel).toContain("ML-DSA-87");
  });
});
