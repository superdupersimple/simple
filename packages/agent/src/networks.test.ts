import { describe, it, expect } from "vitest";
import { MAINNET, TESTNET, resolveNetwork, activeNetwork, isPostQuantum, networkBadge } from "./networks";
import { CHAIN_ID, BASE_RPC, RELAY_URL, LIGHTHOUSE_URL, DIRECTORY_URL, SBC, ENTRY_POINT, FACTORY } from "./constants";

describe("agent networks", () => {
  it("fail-closed default to mainnet", () => {
    expect(resolveNetwork(undefined).name).toBe("mainnet");
    expect(resolveNetwork("garbage").name).toBe("mainnet");
    expect(activeNetwork({}).name).toBe("mainnet");
  });

  it("testnet only via explicit token (Base = ECDSA, no PQ)", () => {
    expect(resolveNetwork("testnet").name).toBe("testnet");
    expect(activeNetwork({ SIMPLE_NETWORK: "testnet" }).name).toBe("testnet");
    expect(isPostQuantum(TESTNET)).toBe(false);
    expect(isPostQuantum(MAINNET)).toBe(false);
    expect(networkBadge(TESTNET)).toBe("[testnet]");
  });

  it("legacy constants match the mainnet (Base) profile", () => {
    expect(CHAIN_ID).toBe(8453);
    expect(CHAIN_ID).toBe(MAINNET.chainId);
    expect(BASE_RPC).toBe(MAINNET.rpc);
    expect(RELAY_URL).toBe(MAINNET.relay);
    expect(LIGHTHOUSE_URL).toBe(MAINNET.lighthouse);
    expect(DIRECTORY_URL).toBe(MAINNET.directory);
    expect(SBC).toBe(MAINNET.sbc);
    expect(ENTRY_POINT).toBe(MAINNET.entryPoint);
    expect(FACTORY).toBe(MAINNET.factory);
  });

  it("both networks use the canonical EntryPoint v0.7 on Base", () => {
    expect(TESTNET.entryPoint).toBe("0x0000000071727De22E5E9d8BAf0edAc6f37da032");
    expect(MAINNET.entryPoint).toBe("0x0000000071727De22E5E9d8BAf0edAc6f37da032");
  });
});
