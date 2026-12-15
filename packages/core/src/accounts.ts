/**
 * Account derivation: compute counterfactual smart account addresses
 * from an owner private key without deploying anything.
 *
 * Radius: SimpleAccount (custom EntryPoint, custom factory)
 * Base:   Kernel v3.1 (canonical EntryPoint v0.7)
 *
 * IMPORTANT: On Radius, the permissionless default factory (0x91E60e06...)
 * has NO CODE — it was never deployed. We must use the Radius factory
 * (0x7d8fB3E5...). Additionally, permissionless's local CREATE2
 * computation doesn't match this factory's actual derivation, so we
 * query factory.getAddress() on-chain and pass the result explicitly.
 */
import { createPublicClient, http, parseAbi, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { toSimpleSmartAccount } from "permissionless/accounts";
import { CHAINS, HOME_CHAIN } from "./chains";

/** Base mainnet RPC used for the home (account-of-record) SimpleAccount. */
const BASE_RPC = "https://mainnet.base.org";

const factoryAbi = parseAbi([
  "function getAddress(address owner, uint256 salt) view returns (address)",
]);

/**
 * Query the Radius SimpleAccount factory on-chain for the real SA address.
 * This is necessary because permissionless's local CREATE2 math doesn't
 * match the custom factory's implementation.
 */
async function getRadiusSaAddress(
  ownerAddress: Hex,
  client: ReturnType<typeof createPublicClient>,
): Promise<Hex> {
  const address = await client.readContract({
    address: CHAINS.radius.simpleAccountFactory,
    abi: factoryAbi,
    functionName: "getAddress",
    args: [ownerAddress, 0n],
  });
  return address as Hex;
}

export interface WalletAddresses {
  /** Home account of record = Base SimpleAccount. The single display balance
   * (SBC on Base) lives here. */
  home: Hex;
  /** @deprecated Legacy Radius SimpleAccount. Retained only for one-way
   * evacuation of historical Radius balances — never a destination. */
  radius: Hex;
  /** Base SimpleAccount (same as `home`). */
  base: Hex;
  /** Owner EOA — the receive/courier address (x402, EIP-3009, Base receive). */
  eoa: Hex;
}

/** Build the home (Base) SimpleAccount instance for signing UserOps. */
export async function getHomeAccount(evmPrivateKey: Hex) {
  const owner = privateKeyToAccount(evmPrivateKey);
  const client = createPublicClient({
    chain: HOME_CHAIN.chain,
    transport: http(BASE_RPC),
  });
  return toSimpleSmartAccount({
    client,
    owner,
    entryPoint: { address: HOME_CHAIN.entryPoint, version: "0.7" },
    factoryAddress: HOME_CHAIN.simpleAccountFactory,
  });
}

/**
 * Derive all chain addresses from keys.
 * This is read-only — no deployment transactions are sent.
 *
 * @param evmPrivateKey - secp256k1 key for the home (Base) account + EOA
 */
export async function deriveAddresses(
  evmPrivateKey: Hex,
): Promise<WalletAddresses> {
  const owner = privateKeyToAccount(evmPrivateKey);

  // Home: Base SimpleAccount (account of record)
  const homeAccount = await getHomeAccount(evmPrivateKey);

  // Legacy Radius SA — only used by evacuation tooling to read/move historical
  // balances. Derived best-effort; failure here must not block onboarding.
  let radiusAddress: Hex = homeAccount.address;
  try {
    const radiusClient = createPublicClient({
      chain: CHAINS.radius.chain,
      transport: http(),
    });
    radiusAddress = await getRadiusSaAddress(owner.address, radiusClient);
  } catch {
    // Radius RPC unavailable (expected post-sunset) — leave as home address.
  }

  return {
    home: homeAccount.address,
    radius: radiusAddress,
    base: homeAccount.address,
    eoa: owner.address,
  };
}

/**
 * Build a SimpleAccount instance on **Radius** for signing UserOps.
 * Used ONLY by evacuation/consolidation tooling (Radius SBC -> Base). Nothing
 * in the product path should call this; the home account is `getHomeAccount`.
 *
 * Uses the custom Radius factory and passes the on-chain-derived address
 * explicitly to avoid permissionless's mismatched local CREATE2.
 */
export async function getRadiusAccount(evmPrivateKey: Hex) {
  const owner = privateKeyToAccount(evmPrivateKey);
  const client = createPublicClient({
    chain: CHAINS.radius.chain,
    transport: http(),
  });

  const realAddress = await getRadiusSaAddress(owner.address, client);

  return toSimpleSmartAccount({
    client,
    owner,
    entryPoint: { address: CHAINS.radius.entryPoint, version: "0.7" },
    factoryAddress: CHAINS.radius.simpleAccountFactory,
    address: realAddress,
  });
}
