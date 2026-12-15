import { describe, it, expect, vi, beforeEach } from "vitest";
import { encodeFunctionData, erc20Abi, parseUnits, type Hex } from "viem";
import { CHAINS } from "./chains";

// Capture what sendUserOperation receives
const mockSendUserOperation = vi.fn();
const mockBundlerRequest = vi.fn();
const mockGetGasPrice = vi.fn();
const mockReadContract = vi.fn();

vi.mock("viem", async (importOriginal) => {
  const actual = await importOriginal<typeof import("viem")>();
  return {
    ...actual,
    createPublicClient: vi.fn(() => ({
      readContract: mockReadContract,
      getGasPrice: mockGetGasPrice,
    })),
  };
});

vi.mock("viem/account-abstraction", () => ({
  createBundlerClient: vi.fn(() => ({
    sendUserOperation: mockSendUserOperation,
    request: mockBundlerRequest,
  })),
  createPaymasterClient: vi.fn(() => ({})),
}));

vi.mock("permissionless/accounts", () => ({
  toSimpleSmartAccount: vi.fn(async (opts: { address: string }) => ({
    address: opts.address,
    type: "simple",
  })),
}));

// Use a fixed test private key
const TEST_PK = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as Hex;
const TEST_RECIPIENT = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as Hex;
const MOCK_SA = "0x52b6ce2a3c8e9ba0080dea0e06c5ef1cfc4e7742";
const MOCK_OP_HASH = "0xaaaa" as Hex;

describe("send", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockReadContract.mockResolvedValue(MOCK_SA);
    mockGetGasPrice.mockResolvedValue(1000000n);
    mockSendUserOperation.mockResolvedValue(MOCK_OP_HASH);
    // Mock gas estimation to return null (use ceilings)
    mockBundlerRequest.mockImplementation(async ({ method }: { method: string }) => {
      if (method === "eth_estimateUserOperationGas") return null;
      if (method === "eth_getUserOperationReceipt") {
        return { success: true, receipt: { transactionHash: "0xbbbb" } };
      }
      return null;
    });
  });

  it("builds correct transfer calldata for SBC", async () => {
    const { sendSbc } = await import("./send");
    await sendSbc(TEST_PK, TEST_RECIPIENT, "1.50", "https://relay.example.com");

    expect(mockSendUserOperation).toHaveBeenCalledOnce();
    const callArgs = mockSendUserOperation.mock.calls[0][0];

    // Should target the SBC contract on Base (the home chain)
    expect(callArgs.calls[0].to).toBe(CHAINS.base.sbc.address);

    // The data should be an ERC-20 transfer at Base SBC decimals (18)
    const expected = encodeFunctionData({
      abi: erc20Abi,
      functionName: "transfer",
      args: [TEST_RECIPIENT, parseUnits("1.50", CHAINS.base.sbc.decimals)],
    });
    expect(callArgs.calls[0].data).toBe(expected);
    expect(callArgs.calls[0].value).toBe(0n);
  });

  it("throws on zero amount", async () => {
    const { sendSbc } = await import("./send");
    await expect(sendSbc(TEST_PK, TEST_RECIPIENT, "0", "https://relay.example.com"))
      .rejects.toThrow("Amount must be positive");
  });

  it("throws on negative amount", async () => {
    const { sendSbc } = await import("./send");
    await expect(sendSbc(TEST_PK, TEST_RECIPIENT, "-5", "https://relay.example.com"))
      .rejects.toThrow();
  });

  it("returns success when receipt arrives", async () => {
    const { sendSbc } = await import("./send");
    const result = await sendSbc(TEST_PK, TEST_RECIPIENT, "0.01", "https://relay.example.com");

    expect(result.userOpHash).toBe(MOCK_OP_HASH);
    expect(result.txHash).toBe("0xbbbb");
    expect(result.success).toBe(true);
    expect(result.pending).toBe(false);
  });

  it("uses gas ceilings as upper bounds", async () => {
    const { sendSbc } = await import("./send");
    await sendSbc(TEST_PK, TEST_RECIPIENT, "1.00", "https://relay.example.com");

    const callArgs = mockSendUserOperation.mock.calls[0][0];
    expect(callArgs.preVerificationGas).toBeLessThanOrEqual(25_000n);
    expect(callArgs.verificationGasLimit).toBeLessThanOrEqual(240_000n);
    expect(callArgs.callGasLimit).toBeLessThanOrEqual(150_000n);
    expect(callArgs.paymasterVerificationGasLimit).toBeLessThanOrEqual(60_000n);
    expect(callArgs.paymasterPostOpGasLimit).toBeLessThanOrEqual(30_000n);
  });

  it("parses dollar amounts with 18-decimal precision (SBC on Base)", async () => {
    const { sendSbc } = await import("./send");
    await sendSbc(TEST_PK, TEST_RECIPIENT, "0.50", "https://relay.example.com");

    const callArgs = mockSendUserOperation.mock.calls[0][0];
    const expected = encodeFunctionData({
      abi: erc20Abi,
      functionName: "transfer",
      args: [TEST_RECIPIENT, 500_000_000_000_000_000n], // 0.50 * 10^18
    });
    expect(callArgs.calls[0].data).toBe(expected);
  });
});
