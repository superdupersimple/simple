/**
 * Store + Keychain integration tests.
 *
 * Tests the full credential lifecycle: save → load → walletExists → storageMode.
 * Tests both keychain and file-only modes.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// We test against real filesystem but mock the keychain
vi.mock("./keychain.js", () => {
  const store = new Map<string, string>();
  let available = true;
  return {
    keychainAvailable: () => available,
    keychainBackend: () => available ? "mock" : "none",
    keychainSave: (account: string, secret: string) => {
      if (!available) return false;
      store.set(account, secret);
      return true;
    },
    keychainLoad: (account: string) => {
      if (!available) return null;
      return store.get(account) ?? null;
    },
    keychainDelete: (account: string) => {
      store.delete(account);
      return true;
    },
    // Test helpers
    _setAvailable: (v: boolean) => { available = v; },
    _reset: () => { store.clear(); available = true; },
    _store: store,
  };
});

// Also need to mock @s-i-m-p-l-e/agent constants for reconstructCredentials
vi.mock("@s-i-m-p-l-e/agent", () => ({
  CHAIN_ID: 8453,
  BASE_RPC: "https://mainnet.base.org",
  RELAY_URL: "https://relay.superdupersimple.com/rpc/base",
  LIGHTHOUSE_URL: "https://api.superdupersimple.com",
  DIRECTORY_URL: "https://directory.superdupersimple.com",
  SBC: "0xfdcC3dd6671eaB0709A4C0f3F53De9a333d80798",
  ENTRY_POINT: "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
  FACTORY: "0x91E60e0613810449d098b0b5Ec8b51A0FE8c8985",
}));

import { saveCredentials, loadCredentials, walletExists, storageMode, resolveStore, isFileOnly } from "./store.js";
import type { AgentCredentials } from "@s-i-m-p-l-e/agent";

const mockKeychain = await import("./keychain.js") as typeof import("./keychain.js") & {
  _setAvailable: (v: boolean) => void;
  _reset: () => void;
  _store: Map<string, string>;
};

function makeCreds(): AgentCredentials {
  return {
    privateKey: "0xdeadbeef0123456789abcdef0123456789abcdef0123456789abcdef01234567" as `0x${string}`,
    eoa: "0xABCD1234ABCD1234ABCD1234ABCD1234ABCD1234" as `0x${string}`,
    smartAccount: "0x5678DEAD5678DEAD5678DEAD5678DEAD5678DEAD" as `0x${string}`,
    chain: { id: 8453, rpc: "https://mainnet.base.org" },
    relay: "https://relay.superdupersimple.com/rpc/base",
    sbc: "0xfdcC3dd6671eaB0709A4C0f3F53De9a333d80798" as `0x${string}`,
    entryPoint: "0x0000000071727De22E5E9d8BAf0edAc6f37da032" as `0x${string}`,
    factory: "0x91E60e0613810449d098b0b5Ec8b51A0FE8c8985" as `0x${string}`,
    directory: "https://directory.superdupersimple.com",
    lighthouse: "https://api.superdupersimple.com",
  };
}

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "simple-test-"));
  mockKeychain._reset();
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("resolveStore", () => {
  it("returns default when no args", () => {
    const store = resolveStore([]);
    expect(store).toContain(".simple");
  });

  it("respects --store flag", () => {
    const store = resolveStore(["--store", "/tmp/my-store"]);
    expect(store).toBe("/tmp/my-store");
  });
});

describe("isFileOnly", () => {
  it("returns false by default", () => {
    expect(isFileOnly([])).toBe(false);
  });

  it("returns true with --store-file", () => {
    expect(isFileOnly(["--store-file"])).toBe(true);
  });
});

describe("saveCredentials + loadCredentials (keychain mode)", () => {
  it("saves private key to keychain, not to wallet.json", () => {
    const creds = makeCreds();
    const { keychain } = saveCredentials(tmpDir, creds);

    expect(keychain).toBe(true);
    expect(existsSync(join(tmpDir, "wallet.json"))).toBe(false);
    expect(existsSync(join(tmpDir, "address.txt"))).toBe(true);
    expect(existsSync(join(tmpDir, "meta.json"))).toBe(true);

    const meta = JSON.parse(readFileSync(join(tmpDir, "meta.json"), "utf-8"));
    expect(meta.keychain).toBe(true);
  });

  it("loads credentials back from keychain + address.txt", () => {
    const creds = makeCreds();
    saveCredentials(tmpDir, creds);

    const loaded = loadCredentials(tmpDir);
    expect(loaded).not.toBeNull();
    expect(loaded!.privateKey).toBe(creds.privateKey);
    expect(loaded!.eoa).toBe(creds.eoa);
    expect(loaded!.smartAccount).toBe(creds.smartAccount);
  });

  it("walletExists works in keychain mode", () => {
    const creds = makeCreds();
    saveCredentials(tmpDir, creds);

    const exists = walletExists(tmpDir);
    expect(exists).not.toBeNull();
    expect(exists!.eoa).toBe(creds.eoa);
    expect(exists!.smartAccount).toBe(creds.smartAccount);
  });

  it("storageMode reports keychain", () => {
    const creds = makeCreds();
    saveCredentials(tmpDir, creds);
    expect(storageMode(tmpDir)).toBe("keychain (mock)");
  });
});

describe("saveCredentials + loadCredentials (file mode)", () => {
  it("saves to wallet.json when forceFile=true", () => {
    const creds = makeCreds();
    const { keychain } = saveCredentials(tmpDir, creds, true);

    expect(keychain).toBe(false);
    expect(existsSync(join(tmpDir, "wallet.json"))).toBe(true);

    const meta = JSON.parse(readFileSync(join(tmpDir, "meta.json"), "utf-8"));
    expect(meta.keychain).toBe(false);
  });

  it("loads credentials from wallet.json", () => {
    const creds = makeCreds();
    saveCredentials(tmpDir, creds, true);

    const loaded = loadCredentials(tmpDir);
    expect(loaded).not.toBeNull();
    expect(loaded!.privateKey).toBe(creds.privateKey);
    expect(loaded!.eoa).toBe(creds.eoa);
  });

  it("storageMode reports file", () => {
    const creds = makeCreds();
    saveCredentials(tmpDir, creds, true);
    expect(storageMode(tmpDir)).toBe("file (wallet.json)");
  });
});

describe("saveCredentials (keychain fallback)", () => {
  it("falls back to file when keychain unavailable", () => {
    mockKeychain._setAvailable(false);

    const creds = makeCreds();
    const { keychain } = saveCredentials(tmpDir, creds);

    expect(keychain).toBe(false);
    expect(existsSync(join(tmpDir, "wallet.json"))).toBe(true);
  });

  it("loads from file after keychain fallback", () => {
    mockKeychain._setAvailable(false);

    const creds = makeCreds();
    saveCredentials(tmpDir, creds);

    const loaded = loadCredentials(tmpDir);
    expect(loaded).not.toBeNull();
    expect(loaded!.privateKey).toBe(creds.privateKey);
  });
});

describe("migration: file → keychain", () => {
  it("removes wallet.json when migrating to keychain", () => {
    // Start with file-based
    const creds = makeCreds();
    saveCredentials(tmpDir, creds, true);
    expect(existsSync(join(tmpDir, "wallet.json"))).toBe(true);

    // Re-save with keychain enabled
    mockKeychain._setAvailable(true);
    saveCredentials(tmpDir, creds);
    expect(existsSync(join(tmpDir, "wallet.json"))).toBe(false);

    // Should still load
    const loaded = loadCredentials(tmpDir);
    expect(loaded).not.toBeNull();
    expect(loaded!.privateKey).toBe(creds.privateKey);
  });
});

describe("loadCredentials edge cases", () => {
  it("returns null for empty store", () => {
    expect(loadCredentials(tmpDir)).toBeNull();
  });

  it("falls back to wallet.json when keychain entry missing", () => {
    const creds = makeCreds();
    // Save to keychain
    saveCredentials(tmpDir, creds);
    // Clear the keychain but keep meta.json saying keychain: true
    mockKeychain._store.clear();

    // Should fall through to wallet.json — but it doesn't exist
    expect(loadCredentials(tmpDir)).toBeNull();
  });
});
