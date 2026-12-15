import { describe, it, expect } from "vitest";
import {
  MAINNET,
  TESTNET,
  RADIUS_MAINNET,
  RADIUS_TESTNET,
  NETWORKS,
  normalizeNetworkName,
  resolveNetwork,
  activeNetwork,
  servicesFor,
  isRealMoney,
  isPostQuantum,
  factoryFor,
  mldsaFactoryFor,
  networkLabel,
  networkBadge,
  explorerAddressLink,
  explorerTxLink,
} from "./networks";

describe("networks: resolve + default", () => {
  it("defaults to mainnet for undefined/empty/garbage", () => {
    expect(resolveNetwork(undefined).name).toBe("mainnet");
    expect(resolveNetwork(null).name).toBe("mainnet");
    expect(resolveNetwork("").name).toBe("mainnet");
    expect(resolveNetwork("   ").name).toBe("mainnet");
    expect(resolveNetwork("banana").name).toBe("mainnet");
  });

  it("resolves testnet only for explicit testnet tokens", () => {
    for (const t of ["testnet", "test", "TESTNET", " Test ", "base-sepolia", "sepolia"]) {
      expect(resolveNetwork(t).name).toBe("testnet");
    }
  });

  it("resolves mainnet for base / prod aliases", () => {
    for (const t of ["mainnet", "main", "prod", "base", "BASE"]) {
      expect(resolveNetwork(t).name).toBe("mainnet");
    }
  });

  it("normalizeNetworkName returns undefined for empty", () => {
    expect(normalizeNetworkName(undefined)).toBeUndefined();
    expect(normalizeNetworkName(null)).toBeUndefined();
    expect(normalizeNetworkName("")).toBeUndefined();
    expect(normalizeNetworkName("   ")).toBeUndefined();
  });

  it("activeNetwork reads SIMPLE_NETWORK", () => {
    expect(activeNetwork({}).name).toBe("mainnet");
    expect(activeNetwork({ SIMPLE_NETWORK: "testnet" }).name).toBe("testnet");
    expect(activeNetwork({ SIMPLE_NETWORK: "garbage" }).name).toBe("mainnet");
  });
});

describe("networks: Base profiles", () => {
  it("mainnet is Base 8453 ECDSA with 18dp SBC", () => {
    expect(MAINNET.chainId).toBe(8453);
    expect(MAINNET.rpc).toBe("https://mainnet.base.org");
    expect(MAINNET.sbc).toBe("0xfdcC3dd6671eaB0709A4C0f3F53De9a333d80798");
    expect(MAINNET.sbcDecimals).toBe(18);
    expect(MAINNET.entryPoint).toBe("0x0000000071727De22E5E9d8BAf0edAc6f37da032");
    expect(MAINNET.factory).toBe("0x91E60e0613810449d098b0b5Ec8b51A0FE8c8985");
    expect(MAINNET.services.lighthouse).toBe("https://api.superdupersimple.com");
    expect(MAINNET.services.relay).toBe("https://relay.superdupersimple.com/rpc/base");
    expect(MAINNET.accountModel).toBe("ecdsa-simple");
    expect(MAINNET.legacyGas).toBe(false);
    expect(MAINNET.realMoney).toBe(true);
  });

  it("testnet is Base Sepolia 84532 ECDSA with 6dp SBC", () => {
    expect(TESTNET.chainId).toBe(84532);
    expect(TESTNET.rpc).toBe("https://sepolia.base.org");
    expect(TESTNET.sbc).toBe("0xf9FB20B8E097904f0aB7d12e9DbeE88f2dcd0F16");
    expect(TESTNET.sbcDecimals).toBe(6);
    expect(TESTNET.entryPoint).toBe("0x0000000071727De22E5E9d8BAf0edAc6f37da032");
    expect(TESTNET.accountModel).toBe("ecdsa-simple");
    expect(TESTNET.realMoney).toBe(false);
  });

  it("testnet services are *-test hosts", () => {
    const t = TESTNET.services;
    expect(t.lighthouse).toContain("-test");
    expect(t.relay).toContain("-test");
    expect(t.directory).toContain("-test");
    expect(t.mcp).toContain("-test");
    expect(t.auth).toContain("-test");
    expect(t.swap).not.toBe(MAINNET.services.swap);
  });

  it("mainnet hosts stay production; relay is /rpc/base", () => {
    expect(MAINNET.services.lighthouse).not.toContain("-test");
    expect(MAINNET.services.swap).toBe("https://swap.stablecoin.xyz");
    expect(TESTNET.services.settle).toContain("settle-test");
    expect(MAINNET.services.relay).toContain("/rpc/base");
    expect(TESTNET.services.relay).toContain("/rpc/base");
    expect(MAINNET.services.relay).not.toContain("/rpc/radius");
  });

  it("baseSettle profiles match chain", () => {
    const b = TESTNET.baseSettle;
    expect(b.chainId).toBe(84532);
    expect(b.gasless).toBe(false);
    expect(MAINNET.baseSettle.chainId).toBe(8453);
    expect(MAINNET.baseSettle.gasless).toBe(true);
    expect(MAINNET.baseSettle.tokens.find((t) => t.symbol === "SBC")?.decimals).toBe(18);
  });

  it("NETWORKS map and deprecated aliases point at the same objects", () => {
    expect(NETWORKS.mainnet).toBe(MAINNET);
    expect(NETWORKS.testnet).toBe(TESTNET);
    expect(RADIUS_MAINNET).toBe(MAINNET);
    expect(RADIUS_TESTNET).toBe(TESTNET);
  });

  it("servicesFor / money / PQ helpers", () => {
    expect(servicesFor(MAINNET)).toBe(MAINNET.services);
    expect(servicesFor(TESTNET).lighthouse).toContain("-test");
    expect(isRealMoney(MAINNET)).toBe(true);
    expect(isRealMoney(TESTNET)).toBe(false);
    expect(isPostQuantum(TESTNET)).toBe(false);
    expect(isPostQuantum(MAINNET)).toBe(false);
  });

  it("labels and badges", () => {
    expect(networkLabel(TESTNET)).not.toContain("post-quantum");
    expect(networkBadge(TESTNET)).toBe("[testnet]");
    expect(networkLabel(MAINNET)).toContain("real money");
    expect(networkBadge(MAINNET)).toBe("[mainnet]");
  });

  it("factoryFor returns the ECDSA SimpleAccount factory on Base", () => {
    expect(factoryFor(MAINNET)).toBe("0x91E60e0613810449d098b0b5Ec8b51A0FE8c8985");
    expect(mldsaFactoryFor(MAINNET)).toBe("0x91E60e0613810449d098b0b5Ec8b51A0FE8c8985");
    expect(mldsaFactoryFor(TESTNET)).toBe(TESTNET.factory);
  });

  it("explorer links", () => {
    expect(explorerAddressLink(MAINNET, "0xabc")).toBe("https://basescan.org/address/0xabc");
    expect(explorerTxLink(TESTNET, "0xdef")).toBe("https://sepolia.basescan.org/tx/0xdef");
  });
});
