/**
 * Agent wallet generation — no filesystem dependencies.
 *
 * generateWallet() creates a fresh key pair, derives the Radius
 * SimpleAccount address, and returns credentials. Persistence is
 * the caller's responsibility.
 *
 * Private keys NEVER leave the returned object — callers must
 * store them securely (0600 permissions, encrypted at rest, etc).
 */
import { createPublicClient, http, parseAbi, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  CHAIN_ID,
  BASE_RPC,
  RELAY_URL,
  LIGHTHOUSE_URL,
  DIRECTORY_URL,
  SBC,
  ENTRY_POINT,
  FACTORY,
} from "./constants.js";
import type { AgentCredentials } from "./types.js";

const factoryAbi = parseAbi([
  "function getAddress(address owner, uint256 salt) view returns (address)",
]);

/**
 * Derive the SimpleAccount address for a given EOA from the factory.
 * Does not deploy — just computes the counterfactual address.
 */
export async function deriveSmartAccount(
  eoa: Hex,
  rpcUrl: string = BASE_RPC,
): Promise<Hex> {
  const client = createPublicClient({ transport: http(rpcUrl) });
  return client.readContract({
    address: FACTORY,
    abi: factoryAbi,
    functionName: "getAddress",
    args: [eoa, 0n],
  }) as Promise<Hex>;
}

/**
 * Generate a fresh agent wallet.
 *
 * Returns credentials including the private key. The key is generated
 * locally and never sent anywhere. Callers must handle persistence.
 */
export async function generateWallet(
  rpcUrl: string = BASE_RPC,
): Promise<AgentCredentials> {
  const privateKey = generatePrivateKey();
  const account = privateKeyToAccount(privateKey);
  const eoa = account.address as Hex;
  const smartAccount = await deriveSmartAccount(eoa, rpcUrl);

  return {
    privateKey,
    eoa,
    smartAccount,
    chain: { id: CHAIN_ID, rpc: rpcUrl },
    relay: RELAY_URL,
    sbc: SBC,
    entryPoint: ENTRY_POINT,
    factory: FACTORY,
    directory: DIRECTORY_URL,
    lighthouse: LIGHTHOUSE_URL,
  };
}

/**
 * Restore credentials from a known private key.
 * Derives EOA and SA without generating a new key.
 */
export async function walletFromKey(
  privateKey: Hex,
  rpcUrl: string = BASE_RPC,
): Promise<AgentCredentials> {
  const account = privateKeyToAccount(privateKey);
  const eoa = account.address as Hex;
  const smartAccount = await deriveSmartAccount(eoa, rpcUrl);

  return {
    privateKey,
    eoa,
    smartAccount,
    chain: { id: CHAIN_ID, rpc: rpcUrl },
    relay: RELAY_URL,
    sbc: SBC,
    entryPoint: ENTRY_POINT,
    factory: FACTORY,
    directory: DIRECTORY_URL,
    lighthouse: LIGHTHOUSE_URL,
  };
}
