import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAINNET,
  TESTNET,
  resolveNetwork,
  normalizeNetworkName,
  resolveCliNetwork,
  setNetworkPref,
  badge,
  networkLabel,
  netFields,
} from "./network";

describe("cli network: resolution (fail-closed to mainnet)", () => {
  it("defaults to mainnet for empty/unknown", () => {
    expect(resolveNetwork(undefined).name).toBe("mainnet");
    expect(resolveNetwork("").name).toBe("mainnet");
    expect(resolveNetwork("garbage").name).toBe("mainnet");
    expect(normalizeNetworkName(null)).toBe("mainnet");
  });

  it("testnet only for explicit tokens", () => {
    for (const t of ["testnet", "test", "TESTNET", " Test ", "sepolia", "base-sepolia"]) {
      expect(resolveNetwork(t).name).toBe("testnet");
    }
  });
});

describe("cli network: precedence flag > env > store > mainnet", () => {
  let store: string;
  const prevEnv = process.env.SIMPLE_NETWORK;

  beforeEach(() => {
    store = mkdtempSync(join(tmpdir(), "simple-net-"));
    delete process.env.SIMPLE_NETWORK;
  });
  afterEach(() => {
    rmSync(store, { recursive: true, force: true });
    if (prevEnv === undefined) delete process.env.SIMPLE_NETWORK;
    else process.env.SIMPLE_NETWORK = prevEnv;
  });

  it("--network flag wins over everything", () => {
    process.env.SIMPLE_NETWORK = "mainnet";
    setNetworkPref(store, "mainnet");
    expect(resolveCliNetwork(["--network", "testnet", "--store", store]).name).toBe("testnet");
    expect(resolveCliNetwork([`--network=testnet`, "--store", store]).name).toBe("testnet");
  });

  it("SIMPLE_NETWORK env wins over stored preference", () => {
    setNetworkPref(store, "mainnet");
    process.env.SIMPLE_NETWORK = "testnet";
    expect(resolveCliNetwork(["--store", store]).name).toBe("testnet");
  });

  it("stored network.txt used when no flag/env", () => {
    setNetworkPref(store, "testnet");
    expect(resolveCliNetwork(["--store", store]).name).toBe("testnet");
  });

  it("address.txt network= used as fallback", () => {
    writeFileSync(join(store, "address.txt"), "eoa=0x1\nsmartAccount=0x2\nnetwork=testnet\n");
    expect(resolveCliNetwork(["--store", store]).name).toBe("testnet");
  });

  it("no preference anywhere → mainnet", () => {
    expect(resolveCliNetwork(["--store", store]).name).toBe("mainnet");
  });
});

describe("cli network: profiles + labels", () => {
  it("mainnet targets Base 8453 (ECDSA, no PQ)", () => {
    expect(MAINNET.chainId).toBe(8453);
    expect(MAINNET.lighthouse).toBe("https://api.superdupersimple.com");
    expect(MAINNET.relay).toContain("/rpc/base");
    expect(MAINNET.accountModel).toBe("ecdsa-simple");
    expect(MAINNET.sbc).toBe("0xfdcC3dd6671eaB0709A4C0f3F53De9a333d80798");
  });

  it("testnet targets Base Sepolia 84532 + -test hosts", () => {
    expect(TESTNET.chainId).toBe(84532);
    expect(TESTNET.lighthouse).toBe("https://api-test.superdupersimple.com");
    expect(TESTNET.accountModel).toBe("ecdsa-simple");
  });

  it("badges + labels + netFields no longer mention post-quantum", () => {
    expect(badge(TESTNET)).toBe("[testnet]");
    expect(badge(MAINNET)).toBe("[mainnet]");
    expect(networkLabel(TESTNET)).not.toContain("ML-DSA-87");
    const f = netFields(TESTNET);
    expect(f.network).toBe("testnet");
    expect(f.realMoney).toBe(false);
  });
});
