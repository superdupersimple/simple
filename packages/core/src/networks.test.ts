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
  it("mainnet keeps production chain + URLs (no drift)", () => {
    expect(RADIUS_MAINNET.chainId).toBe(723487);
    expect(RADIUS_MAINNET.rpc).toBe("https://rpc.radiustech.xyz");
    expect(RADIUS_MAINNET.entryPoint).toBe("0xfA15FF1e8e3a66737fb161e4f9Fa8935daD7B04F");
    // Legacy ECDSA factory stays pinned so existing ECDSA wallets keep resolving.
    expect(RADIUS_MAINNET.factory).toBe("0x7d8fB3E53d345601a02C3214e314f28668510b03");
    expect(RADIUS_MAINNET.services.lighthouse).toBe("https://api.superdupersimple.com");
    // PQ is now the default model for NEW mainnet wallets (F6/F7 proof, 2026-12-10).
    expect(RADIUS_MAINNET.accountModel).toBe("mldsa87");
    expect(RADIUS_MAINNET.mldsaFactory).toBe("0x6bD3AD141d21A51Cc5262dF225F084f36EE45CB8");
    expect(RADIUS_MAINNET.realMoney).toBe(true);
    // Precompile is live on mainnet at the same address as testnet (F4, 2026-12-10).
    expect(RADIUS_MAINNET.mldsaPrecompile).toBe(RADIUS_TESTNET.mldsaPrecompile);
  });

  it("testnet targets Radius 72344 + ML-DSA precompile", () => {
    expect(RADIUS_TESTNET.chainId).toBe(72344);
    expect(RADIUS_TESTNET.rpc).toBe("https://rpc.testnet.radiustech.xyz");
    expect(RADIUS_TESTNET.mldsaPrecompile).toBe("0xeC97cF6eE789a751B948eB92758a7cbA929E8F22");
    expect(RADIUS_TESTNET.entryPoint).toBe("0x0000000071727De22E5E9d8BAf0edAc6f37da032");
    expect(RADIUS_TESTNET.accountModel).toBe("mldsa87");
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
  });

  it("testnet Base settle targets Sepolia + Brale swap testnet (72344)", () => {
    const b = RADIUS_TESTNET.baseSettle;
    expect(b.chainId).toBe(84532);
    expect(b.gasless).toBe(false);
    expect(b.tokens.find((t) => t.symbol === "USDC")?.address.toLowerCase()).toBe(
      "0x036cbd53842c5426634e7929541ec2318f3dcf7e",
    );
    // Sepolia SBC is 6 decimals (mainnet Base SBC is 18).
    expect(b.tokens.find((t) => t.symbol === "SBC")?.decimals).toBe(6);
    expect(RADIUS_MAINNET.baseSettle.chainId).toBe(8453);
    expect(RADIUS_MAINNET.baseSettle.gasless).toBe(true);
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

  it("isRealMoney / isPostQuantum", () => {
    expect(isRealMoney(RADIUS_MAINNET)).toBe(true);
    expect(isRealMoney(RADIUS_TESTNET)).toBe(false);
    expect(isPostQuantum(RADIUS_TESTNET)).toBe(true);
    // Mainnet default model is now PQ (invisible to end users).
    expect(isPostQuantum(RADIUS_MAINNET)).toBe(true);
  });

  it("labels and badges call out post-quantum on testnet", () => {
    expect(networkLabel(RADIUS_TESTNET)).toContain("post-quantum");
    expect(networkLabel(RADIUS_TESTNET)).toContain("ML-DSA-87");
    expect(networkBadge(RADIUS_TESTNET)).toBe("[testnet · post-quantum]");
    expect(networkLabel(RADIUS_MAINNET)).toContain("real money");
    expect(networkBadge(RADIUS_MAINNET)).toBe("[mainnet]");
  });

  it("mldsaFactoryFor returns the PQ factory for PQ-default networks", () => {
    expect(mldsaFactoryFor(RADIUS_MAINNET)).toBe("0x6bD3AD141d21A51Cc5262dF225F084f36EE45CB8");
    expect(mldsaFactoryFor(RADIUS_TESTNET)).toBe(RADIUS_TESTNET.mldsaFactory);
  });

  it("explorer links use the right host per network", () => {
    expect(explorerAddressLink(RADIUS_MAINNET, "0xabc")).toBe(
      "https://network.radiustech.xyz/address/0xabc",
    );
    expect(explorerTxLink(RADIUS_TESTNET, "0xdef")).toBe(
      "https://testnet.radiustech.xyz/tx/0xdef",
    );
  });
});
