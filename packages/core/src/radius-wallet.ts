/**
 * Radius wallet identity router.
 *
 * One BIP-39 mnemonic yields BOTH key materials for a Radius wallet:
 *
 *   • ML-DSA-87 PQ keypair  — derived via `pqSeedFromMnemonic` → the sole FUND
 *     signer and the single smart-account address the user ever sees.
 *   • ECDSA "auth key"      — derived via BIP-44 (`deriveKeys`), INVISIBLE to the
 *     user. It never controls funds; it only signs backend/relay requests (so
 *     the relay can rate-limit by EOA), owns the directory `@name`, and is the
 *     Base (incoming-only) EVM address.
 *
 * For a post-quantum wallet (`model === "mldsa87"`), the shown `smartAccount` is
 * the ML-DSA SA. For a legacy ECDSA wallet (`model === "ecdsa-simple"`), the
 * shown `smartAccount` is the ECDSA SimpleAccount and there is no PQ material.
 *
 * `model` defaults to the network's `accountModel` (what NEW wallets use); pass
 * an explicit model to resolve an EXISTING wallet of a known kind.
 */
import {
  createPublicClient,
  http,
  parseAbi,
  getAddress,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { type RadiusNetwork } from "./networks.js";
import { deriveKeys } from "./vault.js";
import { pqSeedFromMnemonic } from "./pq-client.js";
import { generateMlDsa87Keypair } from "./mldsa.js";
import { getMldsaAccountAddress } from "./mldsa-account.js";
import { mldsaHexUtils } from "./mldsa.js";

export type AccountModel = "ecdsa-simple" | "mldsa87";

/** ML-DSA (PQ) fund-signer material + resolved SA address. */
export interface PqIdentity {
  smartAccount: Address;
  publicKey: Uint8Array;
  secretKey: Uint8Array;
  publicKeyHex: Hex;
  secretKeyHex: Hex;
}

/** The invisible ECDSA auth key (request signing, directory, Base). */
export interface AuthIdentity {
  privateKey: Hex;
  address: Address;
}

export interface RadiusWallet {
  model: AccountModel;
  /** The single address shown to the user (the account of record). */
  smartAccount: Address;
  /** Invisible ECDSA auth key — request signing / directory / Base origin. */
  auth: AuthIdentity;
  /** PQ fund signer — present only when `model === "mldsa87"`. */
  pq?: PqIdentity;
}

const factoryAbi = parseAbi([
  "function getAddress(address owner, uint256 salt) view returns (address)",
]);

/** The legacy ECDSA SimpleAccount address for an owner (on-chain CREATE2 source of truth). */
async function ecdsaSmartAccount(net: RadiusNetwork, owner: Address): Promise<Address> {
  if (!net.factory) throw new Error(`${net.name}.factory is not set`);
  const client = createPublicClient({ transport: http(net.rpc) });
  const addr = (await client.readContract({
    address: getAddress(net.factory),
    abi: factoryAbi,
    functionName: "getAddress",
    args: [owner, 0n],
  })) as Address;
  return addr;
}

/**
 * Derive a Radius wallet from a mnemonic for a given network + account model.
 *
 * @param mnemonic BIP-39 phrase
 * @param net      target Radius network
 * @param model    account model (defaults to `net.accountModel` — new-wallet default)
 */
export async function deriveRadiusWallet(
  mnemonic: string,
  net: RadiusNetwork,
  model: AccountModel = net.accountModel,
): Promise<RadiusWallet> {
  // The invisible ECDSA auth key (always derived — needed for request signing).
  const keys = deriveKeys(mnemonic);
  const authAccount = privateKeyToAccount(keys.evmPrivateKeyHex);
  const auth: AuthIdentity = {
    privateKey: keys.evmPrivateKeyHex,
    address: authAccount.address,
  };

  if (model === "mldsa87") {
    const factory = net.mldsaFactory ?? net.factory;
    if (!factory) throw new Error(`${net.name}.mldsaFactory is not set`);
    const kp = generateMlDsa87Keypair(pqSeedFromMnemonic(mnemonic));
    const smartAccount = await getMldsaAccountAddress({
      rpc: net.rpc,
      factory: getAddress(factory),
      publicKey: kp.publicKey,
      salt: 0n,
    });
    return {
      model,
      smartAccount,
      auth,
      pq: {
        smartAccount,
        publicKey: kp.publicKey,
        secretKey: kp.secretKey,
        publicKeyHex: mldsaHexUtils.toHex(kp.publicKey),
        secretKeyHex: mldsaHexUtils.toHex(kp.secretKey),
      },
    };
  }

  // Legacy ECDSA wallet — the auth key IS the fund signer; SA is the ECDSA SA.
  const smartAccount = await ecdsaSmartAccount(net, authAccount.address);
  return { model, smartAccount, auth };
}
