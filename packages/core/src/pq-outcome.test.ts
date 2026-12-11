import { describe, it, expect } from "vitest";
import { encodeAbiParameters, type Hex } from "viem";
import {
  pqUserOpOutcome,
  assertSendableSbc,
  classifyHandleOpsError,
  USER_OPERATION_EVENT_TOPIC,
  USER_OPERATION_REVERT_REASON_TOPIC,
  type OutcomeLog,
} from "./pq-outcome";

const EP = "0x0000000071727De22E5E9d8BAf0edAc6f37da032" as const;

/**
 * Real Radius testnet receipt logs (EntryPoint only) for `simple send <to> 5` from a PQ SA holding $0.021:
 * tx 0x752b38a582171a7e658cf7b7470ac5d0833036db785e4778d8acf85240ea1d00
 * handleOps status = success, but UserOperationEvent.success = false → 0 SBC moved.
 */
const SEND5 = {
  userOpHash: "0x89ebe67e7417a5a4ace21dde212bb8a55769f42f260031a11e814a9c1830d783" as Hex,
  logs: [
  {
    "address": "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
    "topics": [
      "0x2da466a7b24304f47e87fa2e1e5a81b9831ce54fec19055ce277ca2f39ba42c4",
      "0x0000000000000000000000003048ff89a9bf60d8a1db8efa403dd18209c0e0e0"
    ],
    "data": "0x0000000000000000000000000000000000000000000000000002fa3f20ccd600"
  },
  {
    "address": "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
    "topics": [
      "0xbb47ee3e183a558b1a2ff0874b079f3fc5478b7454eacf2bfc5af2ff5878f972"
    ],
    "data": "0x"
  },
  {
    "address": "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
    "topics": [
      "0x1c4fada7374c0a9ee8841fc38afe82932dc0f8e69012e927f061a8bae611a201",
      "0x89ebe67e7417a5a4ace21dde212bb8a55769f42f260031a11e814a9c1830d783",
      "0x0000000000000000000000003048ff89a9bf60d8a1db8efa403dd18209c0e0e0"
    ],
    "data": "0x00000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000040000000000000000000000000000000000000000000000000000000000000008408c379a00000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000002645524332303a207472616e7366657220616d6f756e7420657863656564732062616c616e6365000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000"
  },
  {
    "address": "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
    "topics": [
      "0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f",
      "0x89ebe67e7417a5a4ace21dde212bb8a55769f42f260031a11e814a9c1830d783",
      "0x0000000000000000000000003048ff89a9bf60d8a1db8efa403dd18209c0e0e0",
      "0x0000000000000000000000000000000000000000000000000000000000000000"
    ],
    "data": "0x00000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000105841b8c65200000000000000000000000000000000000000000000000000000000000047327"
  }
] as unknown as OutcomeLog[],
};

const pad = (h: string) => ("0x" + h.replace(/^0x/, "").padStart(64, "0")) as Hex;
function uoe(hash: Hex, success: boolean, gas = 123n) {
  return {
    address: EP,
    topics: [USER_OPERATION_EVENT_TOPIC, hash, pad("01"), pad("00")],
    data: encodeAbiParameters(
      [{ type: "uint256" }, { type: "bool" }, { type: "uint256" }, { type: "uint256" }],
      [0n, success, 1n, gas],
    ),
  };
}

describe("pqUserOpOutcome", () => {
  it("flags the real testnet `send 5` as FAILED with the token's reason (the receipt said success)", () => {
    const o = pqUserOpOutcome(SEND5.logs, SEND5.userOpHash, EP);
    expect(o.found).toBe(true);
    expect(o.success).toBe(false);
    expect(o.revertReason).toBe("ERC20: transfer amount exceeds balance");
    expect(o.actualGasUsed).toBe(291623n);
  });

  it("reports success when the UserOperationEvent says so", () => {
    const h = pad("ab");
    expect(pqUserOpOutcome([uoe(h, true, 777n)], h, EP)).toEqual({ found: true, success: true, actualGasUsed: 777n });
  });

  it("ignores events for other userOpHashes and from other contracts", () => {
    const mine = pad("aa"), other = pad("bb");
    const fake = { ...uoe(mine, true), address: "0x000000000000000000000000000000000000dEaD" };
    expect(pqUserOpOutcome([uoe(other, true), fake], mine, EP).found).toBe(false);
  });

  it("is not found (not success) when there is no event at all", () => {
    expect(pqUserOpOutcome([], pad("01"), EP)).toEqual({ found: false, success: false });
  });

  it("explains a failure with no revert reason (out of gas)", () => {
    const h = pad("cc");
    const o = pqUserOpOutcome([uoe(h, false)], h, EP);
    expect(o.success).toBe(false);
    expect(o.revertReason).toMatch(/out of gas/);
  });

  it("decodes non-Error(string) revert data as hex", () => {
    const h = pad("dd");
    const rr = {
      address: EP,
      topics: [USER_OPERATION_REVERT_REASON_TOPIC, h, pad("01")],
      data: encodeAbiParameters([{ type: "uint256" }, { type: "bytes" }], [0n, "0x12345678"]),
    };
    expect(pqUserOpOutcome([uoe(h, false), rr], h, EP).revertReason).toBe("revert data 0x12345678");
  });
});

describe("assertSendableSbc", () => {
  it("rejects amounts that round to zero (SBC has 6 decimals)", () => {
    expect(() => assertSendableSbc(10n ** 6n, 0n)).toThrow(/6 decimals/);
  });
  it("rejects amounts above the balance before any gas is spent", () => {
    expect(() => assertSendableSbc(21_000n, 5_000_000n)).toThrow(/Insufficient SBC.*0\.021000.*5\.000000/);
  });
  it("allows the exact balance", () => {
    expect(() => assertSendableSbc(21_000n, 21_000n)).not.toThrow();
  });
});

describe("classifyHandleOpsError", () => {
  it("recognises nonce conflicts from concurrent sends (not 'cannot pay gas')", () => {
    expect(classifyHandleOpsError("replacement transaction underpriced")).toBe("nonce_conflict");
    expect(classifyHandleOpsError("nonce too low: next nonce 70, tx nonce 69")).toBe("nonce_conflict");
    expect(classifyHandleOpsError("FailedOp(0, AA25 invalid account nonce)")).toBe("nonce_conflict");
  });
  it("recognises a submitter out of gas", () => {
    expect(classifyHandleOpsError("insufficient funds for gas * price + value")).toBe("submitter_gas");
  });
  it("leaves other errors alone", () => {
    expect(classifyHandleOpsError("connection refused")).toBe("other");
  });
});
