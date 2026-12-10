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
  isPostQuantum,
} from "./network";

describe("cli network: resolution (fail-closed to mainnet)", () => {
  it("defaults to mainnet for empty/unknown", () => {
    expect(resolveNetwork(undefined).name).toBe("mainnet");
    expect(resolveNetwork("").name).toBe("mainnet");
    expect(resolveNetwork("garbage").name).toBe("mainnet");
    expect(normalizeNetworkName(null)).toBe("mainnet");
  });

  it("testnet only for explicit tokens", () => {
    for (const t of ["testnet", "test", "TESTNET", " Test ", "pq", "radius-test"]) {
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
  it("mainnet production values (no drift)", () => {
    expect(MAINNET.chainId).toBe(723487);
    expect(MAINNET.lighthouse).toBe("https://api.superdupersimple.com");
    // Mainnet now defaults NEW wallets to post-quantum ML-DSA-87 (existing
    // ECDSA wallets still work; they carry their own stored model).
    expect(MAINNET.accountModel).toBe("mldsa87");
    expect(isPostQuantum(MAINNET)).toBe(true);
    expect(MAINNET.mldsaFactory).toBe("0x6bD3AD141d21A51Cc5262dF225F084f36EE45CB8");
  });

  it("testnet targets 72344 + ML-DSA + -test hosts", () => {
    expect(TESTNET.chainId).toBe(72344);
    expect(TESTNET.lighthouse).toBe("https://api-test.superdupersimple.com");
    expect(TESTNET.mldsaPrecompile).toBe("0xeC97cF6eE789a751B948eB92758a7cbA929E8F22");
    expect(isPostQuantum(TESTNET)).toBe(true);
  });

  it("badges + labels + netFields call out post-quantum", () => {
    expect(badge(TESTNET)).toBe("[testnet · post-quantum]");
    expect(badge(MAINNET)).toBe("[mainnet]");
    expect(networkLabel(TESTNET)).toContain("ML-DSA-87");
    const f = netFields(TESTNET);
    expect(f.network).toBe("testnet");
    expect(f.realMoney).toBe(false);
    expect(f.postQuantum).toBe(true);
  });
});
