/**
 * Directory protocol resolution for Simple.
 *
 * Two resolution paths:
 * - @alice (our domain): calls our Worker directly at SIMPLE_DIRECTORY_URL — no DNS needed.
 * - user@domain.com (external): when @directory/client SDK is available, uses full DNS discovery.
 *   For now, only our own domain is supported.
 *
 * SIMPLE_DIRECTORY_URL is a single constant — change it when we move to a custom domain.
 */

export const SIMPLE_DIRECTORY_URL = "https://directory.superdupersimple.com";

export interface DirectoryResult {
  /** Resolved on-chain destination address */
  destination: string;
  /** Transfer type (e.g., "radius") */
  chain: string;
  /** Value type (e.g., "SBC") */
  currency: string;
  /** Contract expiry timestamp (unix seconds) */
  expiresAt: number;
  /** The Directory address used for resolution */
  directoryAddress: string;
}

/** Errors specific to Directory resolution */
export class DirectoryError extends Error {
  constructor(
    message: string,
    public readonly code: "NOT_FOUND" | "DISCOVERY_ERROR" | "VERIFICATION_ERROR" | "NO_ROUTES" | "NETWORK_ERROR",
  ) {
    super(message);
    this.name = "DirectoryError";
  }
}

/**
 * Check if an input looks like a Directory address (contains @).
 * Returns false for raw 0x addresses.
 */
export function isDirectoryAddress(input: string): boolean {
  return input.includes("@") || input.startsWith("@");
}

/**
 * Resolve a Directory address to an on-chain destination.
 *
 * Supported formats:
 * - @alice         -> resolves via our Directory Worker
 * - alice@domain   -> resolves via our Worker (if domain is ours) or DNS discovery (future)
 * - 0x...          -> not a Directory address, should not be passed here
 */
export async function resolveDirectoryAddress(input: string): Promise<DirectoryResult> {
  // @alice -> resolve directly against our Worker
  if (input.startsWith("@")) {
    const username = input.slice(1).toLowerCase();
    return resolveViaSimpleWorker(username, `@${username}`);
  }

  // user@domain -> for now, resolve all via our Worker (treat as our domain)
  // When @directory/client SDK is published, external domains will use DNS discovery
  if (input.includes("@")) {
    const [username] = input.split("@");
    return resolveViaSimpleWorker(username.toLowerCase(), input);
  }

  throw new DirectoryError("Not a Directory address", "DISCOVERY_ERROR");
}

/** Resolve a username via our own Directory Worker (no DNS needed) */
async function resolveViaSimpleWorker(
  username: string,
  displayAddress: string,
): Promise<DirectoryResult> {
  let res: Response;
  try {
    res = await fetch(`${SIMPLE_DIRECTORY_URL}/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ address: `${username}@simple` }),
    });
  } catch {
    throw new DirectoryError("Could not reach directory — check connection", "NETWORK_ERROR");
  }

  if (!res.ok) {
    const body = await res.json().catch(() => ({ detail: "Resolution failed" })) as { detail?: string };
    const detail = body.detail ?? "Resolution failed";

    if (detail === "ADDRESS_NOT_FOUND") {
      throw new DirectoryError("Username not found", "NOT_FOUND");
    }
    throw new DirectoryError(detail, "DISCOVERY_ERROR");
  }

  const contract = await res.json() as {
    routes: Array<{ destination: string; transfer_type: string; value_type: string }>;
    expires_at: number;
  };

  if (!contract.routes || contract.routes.length === 0) {
    throw new DirectoryError("Recipient doesn't accept SBC on Base", "NO_ROUTES");
  }

  const route = contract.routes[0];
  return {
    destination: route.destination,
    chain: route.transfer_type,
    currency: route.value_type,
    expiresAt: contract.expires_at,
    directoryAddress: displayAddress,
  };
}
