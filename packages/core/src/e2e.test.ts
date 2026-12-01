/**
 * End-to-end wallet lifecycle test on real mainnet RPCs.
 *
 * Simulates what the background service worker does:
 *   1. Create a mnemonic
 *   2. Encrypt it with a password (vault)
 *   3. Derive keys
 *   4. Derive chain addresses (Radius + Base — real RPC calls)
 *   5. Read balance from Radius mainnet
 *   6. Lock the vault (discard AES key)
 *   7. Unlock with password (re-derive AES key)
 *   8. Fast-unlock with cached AES key
 *   9. Verify keys are identical across all paths
 *
 * Does NOT send a real transaction (that costs money).
 */
import { describe, it, expect } from "vitest";
import { getAddress } from "viem";
import {
  createMnemonic,
  deriveKeys,
  zeroKeys,
  encryptVault,
  decryptVault,
  decryptVaultWithKey,
} from "./vault";
import { deriveAddresses } from "./accounts";
import { getDisplayBalance, getSbcBalance } from "./balance";

// Live tests hit real Radius mainnet RPC. They are opt-in so an external RPC
// outage never reddens CI on `main`. Run them with RUN_LIVE_TESTS=1 (see the
// scheduled "Live chain tests" workflow). Offline assertions below still run.
const LIVE = !!process.env.RUN_LIVE_TESTS;

describe("full wallet lifecycle (mainnet)", () => {
  it.skipIf(!LIVE)("create → encrypt → derive addresses → read balance → lock → unlock → verify", async () => {
    const mnemonic = createMnemonic();

    const keys = deriveKeys(mnemonic);
    expect(keys.evmPrivateKey).toBeInstanceOf(Uint8Array);
    expect(keys.evmPrivateKey).toHaveLength(32);
    expect(keys.evmPrivateKeyHex).toMatch(/^0x[0-9a-f]{64}$/);

    const password = "test-e2e-password-2026";
    const { vault, aesKeyExported } = await encryptVault(mnemonic, password);
    expect(vault.ct).toBeTruthy();
    expect(vault.iterations).toBe(600_000);

    const addresses = await deriveAddresses(keys.evmPrivateKeyHex);
    expect(addresses.radius).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(addresses.base).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(addresses.eoa).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(addresses.radius).not.toBe(addresses.base);
    expect(addresses.radius).not.toBe(addresses.eoa);
    expect(addresses.base).not.toBe(addresses.eoa);

    const balance = await getDisplayBalance(addresses.radius);
    expect(balance).toMatch(/^\d+\.\d{2}$/);

    const testAccount = getAddress("0xB455027b2a2bB7cFc15C1Ab44E5e0FEC45b175D7");
    const testBalance = await getSbcBalance(testAccount);
    expect(testBalance).toBeGreaterThanOrEqual(0n);

    // Lock — simulate discarding the AES key
    zeroKeys(keys);
    expect(keys.evmPrivateKey.every((b) => b === 0)).toBe(true);

    // Unlock with password
    const unlocked = await decryptVault(vault, password);
    expect(unlocked.mnemonic).toBe(mnemonic);
    const unlockedKeys = deriveKeys(unlocked.mnemonic);
    expect(unlockedKeys.evmPrivateKeyHex).toBe(deriveKeys(mnemonic).evmPrivateKeyHex);

    // Fast unlock with cached AES key
    const fastMnemonic = await decryptVaultWithKey(vault, aesKeyExported);
    expect(fastMnemonic).toBe(mnemonic);
    const fastKeys = deriveKeys(fastMnemonic);
    expect(fastKeys.evmPrivateKeyHex).toBe(unlockedKeys.evmPrivateKeyHex);

    // Verify addresses are deterministic
    const addrs2 = await deriveAddresses(unlockedKeys.evmPrivateKeyHex);
    expect(addrs2.radius).toBe(addresses.radius);
    expect(addrs2.base).toBe(addresses.base);
    expect(addrs2.eoa).toBe(addresses.eoa);

    zeroKeys(unlockedKeys);
    zeroKeys(fastKeys);
  }, 30_000);

  it("wrong password cannot unlock", async () => {
    const mnemonic = createMnemonic();
    const { vault } = await encryptVault(mnemonic, "correct-password");
    await expect(decryptVault(vault, "wrong-password")).rejects.toThrow();
  });
});
