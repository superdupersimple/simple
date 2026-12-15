import { describe, it, expect, vi, beforeEach } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { CHAINS } from "./chains";

// Mock viem's createPublicClient so no real RPC calls are made
const mockReadContract = vi.fn();
vi.mock("viem", async (importOriginal) => {
  const actual = await importOriginal<typeof import("viem")>();
  return {
    ...actual,
    createPublicClient: vi.fn(() => ({
      readContract: mockReadContract,
    })),
  };
});

const MOCK_BASE_SA = "0x5dd7fa2901db94b083bfea8a73389d045cece70f";

// Mock permissionless accounts to avoid real RPC calls. The home (Base)
// SimpleAccount is derived with no explicit address, so return a fixed SA.
vi.mock("permissionless/accounts", () => ({
  toSimpleSmartAccount: vi.fn(async (opts: { address?: string }) => ({
    address: opts.address ?? MOCK_BASE_SA,
    type: "simple",
  })),
}));

describe("accounts", () => {
  const testPk = generatePrivateKey();
  const testOwner = privateKeyToAccount(testPk);
  const mockRadiusSa = "0x52b6ce2a3c8e9ba0080dea0e06c5ef1cfc4e7742";

  beforeEach(() => {
    vi.clearAllMocks();
    mockReadContract.mockResolvedValue(mockRadiusSa);
  });

  it("deriveAddresses sets home = base = Base SimpleAccount", async () => {
    const { deriveAddresses } = await import("./accounts");
    const addrs = await deriveAddresses(testPk);

    expect(addrs.home).toBe(MOCK_BASE_SA);
    expect(addrs.base).toBe(MOCK_BASE_SA);
    expect(addrs.eoa).toBe(testOwner.address);
  });

  it("deriveAddresses still derives the legacy Radius SA (evacuation)", async () => {
    const { deriveAddresses } = await import("./accounts");
    const addrs = await deriveAddresses(testPk);

    // Best-effort Radius SA via the custom factory getAddress(owner, 0).
    expect(mockReadContract).toHaveBeenCalledWith({
      address: CHAINS.radius.simpleAccountFactory,
      abi: expect.any(Array),
      functionName: "getAddress",
      args: [testOwner.address, 0n],
    });
    expect(addrs.radius).toBe(mockRadiusSa);
  });

  it("deriveAddresses returns all address types as hex", async () => {
    const { deriveAddresses } = await import("./accounts");
    const addrs = await deriveAddresses(testPk);

    expect(addrs.home).toMatch(/^0x[0-9a-f]{40}$/i);
    expect(addrs.radius).toMatch(/^0x[0-9a-f]{40}$/i);
    expect(addrs.base).toMatch(/^0x[0-9a-f]{40}$/i);
    expect(addrs.eoa).toMatch(/^0x[0-9a-f]{40}$/i);
  });

  it("getHomeAccount builds a Base SimpleAccount via the permissionless factory", async () => {
    const { getHomeAccount } = await import("./accounts");
    const { toSimpleSmartAccount } = await import("permissionless/accounts");

    const acct = await getHomeAccount(testPk);
    expect(acct.address).toBe(MOCK_BASE_SA);
    expect(toSimpleSmartAccount).toHaveBeenCalledWith(
      expect.objectContaining({
        factoryAddress: CHAINS.base.simpleAccountFactory,
        entryPoint: { address: CHAINS.base.entryPoint, version: "0.7" },
      }),
    );
  });

  it("getRadiusAccount (evacuation only) uses the Radius custom factory + explicit address", async () => {
    const { getRadiusAccount } = await import("./accounts");
    const { toSimpleSmartAccount } = await import("permissionless/accounts");

    await getRadiusAccount(testPk);

    expect(mockReadContract).toHaveBeenCalledWith(
      expect.objectContaining({
        address: CHAINS.radius.simpleAccountFactory,
        functionName: "getAddress",
      }),
    );

    expect(toSimpleSmartAccount).toHaveBeenCalledWith(
      expect.objectContaining({
        factoryAddress: CHAINS.radius.simpleAccountFactory,
        address: mockRadiusSa,
      }),
    );
  });
});
