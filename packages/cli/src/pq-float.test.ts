import { describe, it, expect } from "vitest";
import { ensurePqEoaFloat } from "./pq-float.js";
import type { PqStoredWallet } from "./pq-store.js";

describe("ensurePqEoaFloat", () => {
  it("rejects legacy PQ wallets without a mnemonic (no ECDSA courier for x402)", async () => {
    const legacy: PqStoredWallet = {
      smartAccount: "0x0000000000000000000000000000000000000001",
      publicKeyHex: "0x",
      secretKeyHex: "0x",
      network: "mainnet",
      accountModel: "mldsa87",
      createdAt: new Date().toISOString(),
      // no mnemonic
    };
    await expect(ensurePqEoaFloat(legacy, 0.001)).rejects.toThrow(
      /no ECDSA courier key for x402/i,
    );
  });
});
