import { describe, it, expect } from "vitest";
import { coalesceFaucetToHoldingAddress, type ActivityItem } from "./history";

const HOLDING = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as const;
const EOA = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as const;
const FUNDER = "0xcd86e7e0204d9dd8e90913bc2c50815c30765f2b";
const TX = "0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef";

function leg(partial: Partial<ActivityItem> & Pick<ActivityItem, "amount" | "to">): ActivityItem {
  return {
    id: `${TX}:${partial.to}:${partial.amount}`,
    type: "receive",
    chain: "base",
    counterparty: "Faucet",
    label: "Funded",
    txHash: TX,
    timestamp: "2026-12-15T00:00:00.000Z",
    detailUrl: "",
    asset: "SBC",
    ...partial,
  };
}

describe("coalesceFaucetToHoldingAddress (#202)", () => {
  it("merges SA + EOA faucet legs into one $0.01 Funded line on the holding SA", () => {
    const items = [
      leg({ amount: "0.007", to: HOLDING, counterparty: FUNDER }),
      leg({ amount: "0.003", to: EOA, counterparty: FUNDER }),
    ];
    const out = coalesceFaucetToHoldingAddress(items, HOLDING);
    expect(out).toHaveLength(1);
    expect(out[0]!.amount).toBe("0.01");
    expect(out[0]!.to).toBe(HOLDING);
    expect(out[0]!.label).toBe("Funded");
    expect(out[0]!.counterparty).toBe("Faucet");
  });

  it("leaves non-faucet activity untouched", () => {
    const send: ActivityItem = {
      id: "x",
      type: "send",
      amount: "0.001",
      chain: "base",
      counterparty: "0x1111111111111111111111111111111111111111",
      txHash: "0xabc",
      timestamp: "2026-12-15T00:00:00.000Z",
      detailUrl: "",
      asset: "SBC",
    };
    expect(coalesceFaucetToHoldingAddress([send], HOLDING)).toEqual([send]);
  });
});
