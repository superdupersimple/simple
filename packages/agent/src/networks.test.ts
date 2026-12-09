import { describe, it, expect } from "vitest";
import { MAINNET, TESTNET, resolveNetwork, activeNetwork, isPostQuantum, networkBadge } from "./networks";
import { CHAIN_ID, RADIUS_RPC, RELAY_URL, LIGHTHOUSE_URL, DIRECTORY_URL, SBC, ENTRY_POINT, FACTORY } from "./constants";

describe("agent networks", () => {
  it("fail-closed default to mainnet", () => {
    expect(resolveNetwork(undefined).name).toBe("mainnet");
    expect(resolveNetwork("garbage").name).toBe("mainnet");
    expect(activeNetwork({}).name).toBe("mainnet");
  });

  it("testnet only via explicit token", () => {
    expect(resolveNetwork("testnet").name).toBe("testnet");
    expect(activeNetwork({ SIMPLE_NETWORK: "testnet" }).name).toBe("testnet");
    expect(isPostQuantum(TESTNET)).toBe(true);
    expect(isPostQuantum(MAINNET)).toBe(false);
    expect(networkBadge(TESTNET)).toContain("post-quantum");
  });

  it("legacy constants exactly match the mainnet profile (no regression)", () => {
    expect(CHAIN_ID).toBe(723487);
    expect(CHAIN_ID).toBe(MAINNET.chainId);
    expect(RADIUS_RPC).toBe(MAINNET.rpc);
    expect(RELAY_URL).toBe(MAINNET.relay);
    expect(LIGHTHOUSE_URL).toBe(MAINNET.lighthouse);
    expect(DIRECTORY_URL).toBe(MAINNET.directory);
    expect(SBC).toBe(MAINNET.sbc);
    expect(ENTRY_POINT).toBe(MAINNET.entryPoint);
    expect(FACTORY).toBe(MAINNET.factory);
  });

  it("testnet entrypoint is canonical v0.7, mainnet is custom", () => {
    expect(TESTNET.entryPoint).toBe("0x0000000071727De22E5E9d8BAf0edAc6f37da032");
    expect(MAINNET.entryPoint).toBe("0xfA15FF1e8e3a66737fb161e4f9Fa8935daD7B04F");
  });
});
