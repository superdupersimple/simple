import { describe, it, expect } from "vitest";
import { formatUsd } from "./balance";

// SBC on Base (the home chain) is 18 decimals. formatUsd defaults to 18.
const SBC = (n: bigint) => n * 10n ** 18n;

describe("formatUsd (Base SBC, 18 decimals)", () => {
  it("formats zero", () => {
    expect(formatUsd(0n)).toBe("0.00");
  });

  it("formats small amount (0.02 SBC)", () => {
    expect(formatUsd(SBC(1n) / 50n)).toBe("0.02"); // 0.02 * 10^18
  });

  it("formats whole number (1 SBC)", () => {
    expect(formatUsd(SBC(1n))).toBe("1.00");
  });

  it("formats large amount (1234.56 SBC)", () => {
    expect(formatUsd(123456n * 10n ** 16n)).toBe("1234.56");
  });

  it("truncates to 2 decimal places", () => {
    // 0.123456 SBC → should show 0.12
    expect(formatUsd(123456n * 10n ** 12n)).toBe("0.12");
  });

  it("still formats legacy 6-decimal values when decimals passed explicitly", () => {
    expect(formatUsd(1_000_000n, 6)).toBe("1.00");
  });
});
