/**
 * Radius destination guard.
 *
 * Radius is being sunset as Simple's home chain. The product home is now Base.
 * To make sure funds are NEVER swapped or settled back onto Radius again, every
 * worker / SDK path that can build a Brale swap order, a cross-chain settle, or
 * a UserOp must run its destination through `assertNotRadiusDestination` and
 * fail closed.
 *
 * The one-way Radius -> Base evacuation tooling is the only sanctioned path that
 * touches Radius, and it opts out explicitly (it never routes TO Radius).
 */

/** Radius chain ids (mainnet, testnet). */
export const RADIUS_CHAIN_IDS: ReadonlySet<number> = new Set([723487, 72344]);

/** Radius-bound contract addresses (lowercased) that must never be a destination. */
export const RADIUS_ADDRESSES: ReadonlySet<string> = new Set(
  [
    "0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb", // SBC (Radius)
    "0xd6b99696C2A1363b30B47b850027d38fe177FC55", // swap escrow (Radius)
    "0xfA15FF1e8e3a66737fb161e4f9Fa8935daD7B04F", // custom EntryPoint (Radius)
    "0x7d8fB3E53d345601a02C3214e314f28668510b03", // ECDSA SimpleAccount factory (Radius)
    "0x6bD3AD141d21A51Cc5262dF225F084f36EE45CB8", // ML-DSA factory (Radius)
    "0xeAe0528eCfa059D96421268dc8FaeC7DcAf5b9F0", // paymaster (Radius)
  ].map((a) => a.toLowerCase()),
);

/** Destination labels that mean "Radius" in Brale swap payloads. */
const RADIUS_DST_LABELS: ReadonlySet<string> = new Set(["radius", "radius-testnet", "radiustestnet"]);

export class RadiusDisabledError extends Error {
  readonly code = "radius_disabled";
  constructor(reason: string) {
    super(`Radius is disabled as a destination: ${reason}. Simple settles on Base only.`);
    this.name = "RadiusDisabledError";
  }
}

export interface RadiusDestinationInput {
  /** Brale swap destination rail, e.g. "radius" / "base". */
  dst?: string | null;
  /** Alternate field name some callers use. */
  toChain?: string | null;
  /** Numeric chain id of the destination. */
  chainId?: number | string | null;
  /** Any addresses involved as destination/recipient/settlement/token. */
  addresses?: (string | null | undefined)[];
  /** A single recipient address convenience field. */
  recipient?: string | null;
}

/** True if the given destination resolves to Radius in any form. */
export function isRadiusDestination(input: RadiusDestinationInput): boolean {
  const labels = [input.dst, input.toChain]
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim().toLowerCase());
  if (labels.some((l) => RADIUS_DST_LABELS.has(l))) return true;

  if (input.chainId != null) {
    const id = typeof input.chainId === "string" ? parseInt(input.chainId, 10) : input.chainId;
    if (Number.isFinite(id) && RADIUS_CHAIN_IDS.has(id as number)) return true;
  }

  const addrs = [...(input.addresses ?? []), input.recipient]
    .filter((v): v is string => typeof v === "string" && v.length > 0)
    .map((v) => v.toLowerCase());
  if (addrs.some((a) => RADIUS_ADDRESSES.has(a))) return true;

  return false;
}

/**
 * Throw `RadiusDisabledError` if the destination resolves to Radius.
 * Call this before building any swap order / settle / UserOp.
 */
export function assertNotRadiusDestination(input: RadiusDestinationInput): void {
  if (isRadiusDestination(input)) {
    const detail =
      input.dst ?? input.toChain ?? (input.chainId != null ? `chainId ${input.chainId}` : "a Radius address");
    throw new RadiusDisabledError(String(detail));
  }
}
