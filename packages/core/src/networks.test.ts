import { describe, it, expect } from "vitest";
import {
  RADIUS_MAINNET,
  RADIUS_TESTNET,
  NETWORKS,
  normalizeNetworkName,
  resolveNetwork,
  activeNetwork,
  servicesFor,
  isRealMoney,
  isPostQuantum,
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
    for (const t of ["testnet", "test", "TESTNET", " Test ", "radius-test", "pq"]) {
      expect(resolveNetwork(t).name).toBe("testnet");
    }
  });

  it("resolves mainnet aliases", () => {
    for (const t of ["mainnet", "main", "prod", "radius", "MAINNET"]) {
      expect(resolveNetwork(t).name).toBe("mainnet");
    }
  });

  it("normalizeNetworkName returns undefined for empty, mainnet for unknown", () => {
    expect(normalizeNetworkName(undefined)).toBeUndefined();
    expect(normalizeNetworkName("")).toBeUndefined();
    expect(normalizeNetworkName("   ")).toBeUndefined();
    expect(normalizeNetworkName("whatever")).toBe("mainnet");
    expect(normalizeNetworkName("testnet")).toBe("testnet");
  });
});

describe("networks: activeNetwork env", () => {
  it("defaults to mainnet with no env", () => {
    expect(activeNetwork({}).name).toBe("mainnet");
  });
  it("selects testnet only via explicit SIMPLE_NETWORK=testnet", () => {
    expect(activeNetwork({ SIMPLE_NETWORK: "testnet" }).name).toBe("testnet");
    expect(activeNetwork({ SIMPLE_NETWORK: "mainnet" }).name).toBe("mainnet");
    expect(activeNetwork({ SIMPLE_NETWORK: "nonsense" }).name).toBe("mainnet");
  });
});

describe("networks: profiles are distinct and correct", () => {
  it("mainnet targets Base 8453 (SBC 18-dec) + production URLs", () => {
    expect(RADIUS_MAINNET.chainId).toBe(8453);
    expect(RADIUS_MAINNET.rpc).toBe("https://mainnet.base.org");
    expect(RADIUS_MAINNET.sbc).toBe("0xfdcC3dd6671eaB0709A4C0f3F53De9a333d80798");
    expect(RADIUS_MAINNET.sbcDecimals).toBe(18);
    expect(RADIUS_MAINNET.entryPoint).toBe("0x0000000071727De22E5E9d8BAf0edAc6f37da032");
    expect(RADIUS_MAINNET.factory).toBe("0x91E60e0613810449d098b0b5Ec8b51A0FE8c8985");
    expect(RADIUS_MAINNET.services.lighthouse).toBe("https://api.superdupersimple.com");
    expect(RADIUS_MAINNET.services.relay).toBe("https://relay.superdupersimple.com/rpc/base");
    // Base has no post-quantum precompile — ECDSA only.
    expect(RADIUS_MAINNET.accountModel).toBe("ecdsa-simple");
    expect(RADIUS_MAINNET.mldsaFactory).toBeUndefined();
    expect(RADIUS_MAINNET.mldsaPrecompile).toBeUndefined();
    expect(RADIUS_MAINNET.legacyGas).toBe(false);
    expect(RADIUS_MAINNET.realMoney).toBe(true);
  });

  it("testnet targets Base Sepolia 84532 (SBC 6-dec)", () => {
    expect(RADIUS_TESTNET.chainId).toBe(84532);
    expect(RADIUS_TESTNET.rpc).toBe("https://sepolia.base.org");
    expect(RADIUS_TESTNET.sbc).toBe("0xf9FB20B8E097904f0aB7d12e9DbeE88f2dcd0F16");
    expect(RADIUS_TESTNET.sbcDecimals).toBe(6);
    expect(RADIUS_TESTNET.entryPoint).toBe("0x0000000071727De22E5E9d8BAf0edAc6f37da032");
    expect(RADIUS_TESTNET.accountModel).toBe("ecdsa-simple");
    expect(RADIUS_TESTNET.mldsaPrecompile).toBeUndefined();
    expect(RADIUS_TESTNET.realMoney).toBe(false);
  });

  it("no mainnet service URL leaks into the testnet profile", () => {
    const t = RADIUS_TESTNET.services;
    for (const [key, url] of Object.entries(t)) {
      // site is intentionally shared (marketing).
      if (key === "site") continue;
      // Brale hosts swap testnet on workers.dev, not *-test.superdupersimple.com.
      if (key === "swap") {
        expect(url).toContain("testnet");
        expect(url).not.toBe(RADIUS_MAINNET.services.swap);
        continue;
      }
      expect(url).not.toContain("://api.superdupersimple.com");
      expect(url).toMatch(/-test\.superdupersimple\.com/);
    }
    expect(RADIUS_MAINNET.services.lighthouse).not.toContain("-test");
    expect(RADIUS_MAINNET.services.swap).toBe("https://swap.stablecoin.xyz");
    expect(RADIUS_TESTNET.services.settle).toContain("settle-test");
    // Every relay routes to the Base RPC path (never /rpc/radius).
    expect(RADIUS_MAINNET.services.relay).toContain("/rpc/base");
    expect(RADIUS_TESTNET.services.relay).toContain("/rpc/base");
    expect(RADIUS_MAINNET.services.relay).not.toContain("/rpc/radius");
  });

  it("home-chain tokens: Base Sepolia (6-dec) vs Base mainnet (18-dec) SBC", () => {
    const b = RADIUS_TESTNET.baseSettle;
    expect(b.chainId).toBe(84532);
    expect(b.gasless).toBe(false);
    expect(b.tokens.find((t) => t.symbol === "USDC")?.address.toLowerCase()).toBe(
      "0x036cbd53842c5426634e7929541ec2318f3dcf7e",
    );
    expect(b.tokens.find((t) => t.symbol === "SBC")?.decimals).toBe(6);
    expect(RADIUS_MAINNET.baseSettle.chainId).toBe(8453);
    expect(RADIUS_MAINNET.baseSettle.gasless).toBe(true);
    expect(RADIUS_MAINNET.baseSettle.tokens.find((t) => t.symbol === "SBC")?.decimals).toBe(18);
  });

  it("NETWORKS map is keyed by canonical names", () => {
    expect(NETWORKS.mainnet).toBe(RADIUS_MAINNET);
    expect(NETWORKS.testnet).toBe(RADIUS_TESTNET);
  });
});

describe("networks: labels, badges, helpers", () => {
  it("servicesFor returns the net's services", () => {
    expect(servicesFor(RADIUS_MAINNET)).toBe(RADIUS_MAINNET.services);
    expect(servicesFor(RADIUS_TESTNET).lighthouse).toContain("-test");
  });

  it("isRealMoney / isPostQuantum (Base = ECDSA only)", () => {
    expect(isRealMoney(RADIUS_MAINNET)).toBe(true);
    expect(isRealMoney(RADIUS_TESTNET)).toBe(false);
    // Base has no PQ precompile — both networks are ECDSA.
    expect(isPostQuantum(RADIUS_TESTNET)).toBe(false);
    expect(isPostQuantum(RADIUS_MAINNET)).toBe(false);
  });

  it("labels and badges no longer mention post-quantum", () => {
    expect(networkLabel(RADIUS_TESTNET)).not.toContain("post-quantum");
    expect(networkBadge(RADIUS_TESTNET)).toBe("[testnet]");
    expect(networkLabel(RADIUS_MAINNET)).toContain("real money");
    expect(networkBadge(RADIUS_MAINNET)).toBe("[mainnet]");
  });

  it("mldsaFactoryFor returns the ECDSA SimpleAccount factory on Base", () => {
    expect(mldsaFactoryFor(RADIUS_MAINNET)).toBe("0x91E60e0613810449d098b0b5Ec8b51A0FE8c8985");
    expect(mldsaFactoryFor(RADIUS_TESTNET)).toBe(RADIUS_TESTNET.factory);
  });

  it("explorer links use the right Base host per network", () => {
    expect(explorerAddressLink(RADIUS_MAINNET, "0xabc")).toBe(
      "https://basescan.org/address/0xabc",
    );
    expect(explorerTxLink(RADIUS_TESTNET, "0xdef")).toBe(
      "https://sepolia.basescan.org/tx/0xdef",
    );
  });
});
