/**
 * Radius wallet identity router (vendored for the published CLI).
 *
 * One BIP-39 mnemonic yields BOTH key materials:
 *   • ML-DSA-87 PQ keypair  — the sole FUND signer + the single SA address shown.
 *   • ECDSA "auth key"      — INVISIBLE; signs relay/lighthouse requests, owns
 *     the directory @name, and is the Base (incoming-only) address. Never funds.
 *
 * Uses viem's mnemonic support (BIP-44 m/44'/60'/0'/0/0) for the auth key so the
 * CLI needs no extra @scure dependency. Source of truth: packages/core/src/radius-wallet.ts.
 */
import {
  createPublicClient,
  http,
  parseAbi,
  getAddress,
  type Address,
  type Hex,
} from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { type RadiusNetwork } from "./networks.js";
import { pqSeedFromMnemonic } from "./pq-client.js";
import { generateMlDsa87Keypair, mldsaHexUtils } from "./mldsa.js";
import { getMldsaAccountAddress } from "./mldsa-account.js";

export type AccountModel = "ecdsa-simple" | "mldsa87";

export interface PqIdentity {
  smartAccount: Address;
  publicKey: Uint8Array;
  secretKey: Uint8Array;
  publicKeyHex: Hex;
  secretKeyHex: Hex;
}

export interface AuthIdentity {
  privateKey: Hex;
  address: Address;
}

export interface RadiusWallet {
  model: AccountModel;
  smartAccount: Address;
  auth: AuthIdentity;
  pq?: PqIdentity;
}

const factoryAbi = parseAbi([
  "function getAddress(address owner, uint256 salt) view returns (address)",
]);

/** Derive the invisible ECDSA auth key from a mnemonic (BIP-44 EVM path). */
export function deriveAuthKey(mnemonic: string): AuthIdentity {
  const account = mnemonicToAccount(mnemonic.trim());
  const privateKey = ("0x" +
    Buffer.from(account.getHdKey().privateKey as Uint8Array).toString("hex")) as Hex;
  return { privateKey, address: getAddress(account.address) };
}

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

/** Derive a Radius wallet (PQ or legacy ECDSA) from a mnemonic for a network. */
export async function deriveRadiusWallet(
  mnemonic: string,
  net: RadiusNetwork,
  model: AccountModel = net.accountModel,
): Promise<RadiusWallet> {
  const auth = deriveAuthKey(mnemonic);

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

  const smartAccount = await ecdsaSmartAccount(net, auth.address);
  return { model, smartAccount, auth };
}
