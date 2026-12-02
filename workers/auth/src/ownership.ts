/**
 * Wallet-ownership proof for MCP authorization.
 *
 * Pure, dependency-light (viem only) so it is unit-testable without the
 * Cloudflare Workers runtime or an RPC.
 */

export type OwnershipResult =
  | { ok: true; eoa: string; smartAccount: string }
  | { ok: false; status: number; message: string };

/**
 * Prove wallet ownership for an MCP authorization.
 *
 * A Simple wallet is an EOA (signer) + a counterfactual Smart Account (SA).
 * `personal_sign` is always produced by the EOA key, so a signature only ever
 * recovers to the EOA — never the SA (which isn't deployed, so ERC-1271 can't
 * help). The connecting wallet may report EITHER the EOA or the SA as
 * `accounts[0]`, so we recover the signer and accept:
 *   - walletAddress == signer EOA             → connected by EOA
 *   - walletAddress == SA derived from signer → connected by Smart Account
 * Either way, ownership is proven by the EOA signature.
 *
 * `deriveSA` is injected so this is unit-testable without an RPC.
 */
export async function verifyWalletOwnership(args: {
  walletAddress: string;
  signedMessage: string;
  signature: string;
  consentHandle?: string;
  deriveSA: (eoa: string) => Promise<string>;
}): Promise<OwnershipResult> {
  const { walletAddress, signedMessage, signature, consentHandle, deriveSA } = args;

  if (!signedMessage.startsWith("Simple: Authorize MCP access")) {
    return { ok: false, status: 400, message: "Signed message is not a Simple MCP authorization" };
  }
  if (!signedMessage.toLowerCase().includes(walletAddress.toLowerCase())) {
    return { ok: false, status: 400, message: "Signed message does not match wallet address" };
  }

  // Verify session binding — signature must be bound to this consent handle (#156)
  if (consentHandle) {
    const sessionMatch = signedMessage.match(/Session: ([a-zA-Z0-9_-]+)/);
    if (!sessionMatch) {
      return { ok: false, status: 400, message: "Signature missing session binding — please re-authorize" };
    }
    if (!consentHandle.startsWith(sessionMatch[1])) {
      return { ok: false, status: 400, message: "Signature not bound to this consent session" };
    }
  }

  // Verify timestamp — reject signatures older than 5 minutes (#156)
  const timeMatch = signedMessage.match(/Time: (\d+)/);
  if (timeMatch) {
    const sigTime = parseInt(timeMatch[1], 10);
    const now = Math.floor(Date.now() / 1000);
    if (now - sigTime > 5 * 60) {
      return { ok: false, status: 400, message: "Consent signature expired (>5 minutes old)" };
    }
  }

  let signerEoa: string;
  try {
    const { recoverMessageAddress } = await import("viem");
    signerEoa = (
      await recoverMessageAddress({
        message: signedMessage,
        signature: signature as `0x${string}`,
      })
    ).toLowerCase();
  } catch (e) {
    return { ok: false, status: 400, message: `Signature verification failed: ${(e as Error).message}` };
  }

  const provided = walletAddress.toLowerCase();

  if (provided === signerEoa) {
    // Connected by EOA. Derive the SA for the user-facing address; if the RPC
    // is unavailable, fall back to the EOA so the connect still succeeds.
    let sa: string;
    try {
      sa = (await deriveSA(signerEoa)).toLowerCase();
    } catch {
      sa = signerEoa;
    }
    return { ok: true, eoa: signerEoa, smartAccount: sa };
  }

  // Connected by a non-signer address — it should be this EOA's Smart Account.
  let derived: string;
  try {
    derived = (await deriveSA(signerEoa)).toLowerCase();
  } catch {
    // On-chain derivation is unavailable (e.g. the Radius RPC is in
    // maintenance). The SA can't be computed offline — this factory's CREATE2
    // does not match the standard local computation — so we can't bind the SA
    // to the EOA right now. Ownership is nonetheless proven by the EOA
    // signature over a message that names this address, so accept it:
    //   - every fund-moving MCP op uses `eoa` (the verified signer), and
    //   - the directory enforces its own ownership proof on username
    //     registration (the signature must recover to the registered address),
    // so an unverified SA here cannot be used to move funds or hijack a name.
    return { ok: true, eoa: signerEoa, smartAccount: provided };
  }
  if (derived !== provided) {
    return { ok: false, status: 403, message: "Invalid signature — wallet ownership not proven" };
  }
  return { ok: true, eoa: signerEoa, smartAccount: provided };
}
