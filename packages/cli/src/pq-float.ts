/**
 * Post-quantum x402 courier float.
 *
 * x402 pays via EIP-3009 `transferWithAuthorization`, which requires an ECDSA
 * signature from the account that holds the token. An ML-DSA-87 smart account
 * can't produce an ECDSA signature, so the quantum vault can never be the x402
 * payer directly. Instead, every PQ wallet carries an invisible ECDSA "courier"
 * key (the auth EOA). This module guarantees that courier holds enough SBC to
 * cover an x402 payment by topping it up from the ML-DSA SA via a gasless
 * sponsored UserOp — vault holds the funds, courier signs the payment. (#203)
 */
import {
  createPublicClient,
  http,
  erc20Abi,
  encodeFunctionData,
  getAddress,
  formatUnits,
  type Hex,
  type Address,
} from "viem";
import { RADIUS_MAINNET, deriveRadiusWallet, pqSendSponsored } from "./pq/index.js";
import type { PqStoredWallet } from "./pq-store.js";

export interface PqX402Signer {
  /** The ECDSA courier key that signs the x402 payment. */
  signerKey: Hex;
  /** The courier EOA (where the x402 float lives). */
  eoa: Address;
  /** The ML-DSA smart account (the vault that funds the courier). */
  smartAccount: Address;
  /** Raw SBC moved from the vault to the courier this call (0 if none needed). */
  toppedUp: bigint;
}

/**
 * Resolve a PQ wallet's ECDSA courier and ensure it holds at least `minUsd` of
 * SBC float, topping up from the ML-DSA SA when short. Aims for ~3× headroom so
 * repeated small payments don't re-trigger a sponsored UserOp each time.
 *
 * @throws if the wallet predates mnemonic storage, or vault + courier together
 *         can't cover `minUsd`, or the top-up UserOp reverts.
 */
export async function ensurePqEoaFloat(
  pq: PqStoredWallet,
  minUsd: number,
  log?: (m: string) => void,
): Promise<PqX402Signer> {
  if (!pq.mnemonic) {
    throw new Error(
      "This post-quantum wallet predates mnemonic storage and has no ECDSA courier key for x402. Re-onboard to enable paid x402.",
    );
  }

  const net = RADIUS_MAINNET;
  const sbc = getAddress(net.sbc);
  const dec = net.sbcDecimals;
  const wallet = await deriveRadiusWallet(pq.mnemonic, net, "mldsa87");
  const eoa = wallet.auth.address;
  const sa = wallet.pq!.smartAccount;

  const pub = createPublicClient({ transport: http(net.rpc) });
  const balanceOf = (a: Address) =>
    pub.readContract({ address: sbc, abi: erc20Abi, functionName: "balanceOf", args: [a] }) as Promise<bigint>;

  const need = BigInt(Math.ceil(minUsd * 10 ** dec));
  const eoaBal = await balanceOf(eoa);

  if (eoaBal >= need) {
    return { signerKey: wallet.auth.privateKey, eoa, smartAccount: sa, toppedUp: 0n };
  }

  // Short — move SBC from the vault (SA) to the courier (EOA). Aim for ~3× the
  // requirement so we don't re-top-up on every small payment, but never try to
  // move more than the vault holds.
  const target = need * 3n;
  const saBal = await balanceOf(sa);
  const move = target - eoaBal > saBal ? saBal : target - eoaBal;

  if (eoaBal + move < need) {
    const total = formatUnits(saBal + eoaBal, dec);
    throw new Error(
      `Insufficient balance for x402: need $${minUsd.toFixed(6)} but the wallet holds $${total} (SA $${formatUnits(saBal, dec)} + courier $${formatUnits(eoaBal, dec)}).`,
    );
  }

  log?.(`↻ Seeding x402 float — moving $${formatUnits(move, dec)} SBC from your vault to the courier key...`);

  const transferData = encodeFunctionData({
    abi: erc20Abi,
    functionName: "transfer",
    args: [eoa, move],
  });

  const res = await pqSendSponsored({
    net,
    signer: { smartAccount: sa, publicKey: wallet.pq!.publicKey, secretKey: wallet.pq!.secretKey },
    authKey: wallet.auth.privateKey,
    calls: [{ to: sbc, value: 0n, data: transferData }],
  });

  if (res.success === false) {
    throw new Error("x402 float top-up reverted — could not seed the courier key from the vault.");
  }

  return { signerKey: wallet.auth.privateKey, eoa, smartAccount: sa, toppedUp: move };
}
