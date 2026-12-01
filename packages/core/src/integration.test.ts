/**
 * Integration tests: hit real Radius mainnet RPC.
 * These test the actual chain interaction — no mocks.
 * They require network access but no secrets.
 */
import { describe, it, expect } from "vitest";
import { getAddress } from "viem";
import { getDisplayBalance, getSbcBalance } from "./balance";
import { deriveKeys, createMnemonic, zeroKeys } from "./vault";
import { deriveAddresses } from "./accounts";

const TEST_ACCOUNT = getAddress("0xB455027b2a2bB7cFc15C1Ab44E5e0FEC45b175D7");

// Live tests hit real Radius mainnet RPC. Opt-in via RUN_LIVE_TESTS=1 so an
// external RPC outage never reddens CI on `main`; the scheduled "Live chain
// tests" workflow runs them against prod and files an issue on failure.
const LIVE = !!process.env.RUN_LIVE_TESTS;

describe.skipIf(!LIVE)("balance (mainnet)", () => {
  it("reads SBC balance for a known account", async () => {
    const raw = await getSbcBalance(TEST_ACCOUNT);
    expect(typeof raw).toBe("bigint");
    expect(raw).toBeGreaterThanOrEqual(0n);
  });

  it("formats balance as USD string", async () => {
    const display = await getDisplayBalance(TEST_ACCOUNT);
    expect(display).toMatch(/^\d+\.\d{2}$/);
  });
});

describe.skipIf(!LIVE)("address derivation (mainnet)", () => {
  it("derives Radius, Base, and EOA addresses from a fresh mnemonic", async () => {
    const mnemonic = createMnemonic();
    const keys = deriveKeys(mnemonic);
    const addrs = await deriveAddresses(keys.evmPrivateKeyHex);

    expect(addrs.radius).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(addrs.base).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(addrs.eoa).toMatch(/^0x[0-9a-fA-F]{40}$/);

    expect(addrs.radius).not.toBe(addrs.eoa);
    expect(addrs.base).not.toBe(addrs.eoa);
    expect(addrs.radius).not.toBe(addrs.base);

    zeroKeys(keys);
  }, 15_000);
});
