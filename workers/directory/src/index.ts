/**
 * Simple Directory Node — Directory protocol (DRS) implementation.
 *
 * POST /resolve   — resolve a username@domain to a signed routing contract
 * POST /register  — register a username (EIP-191 auth)
 * GET  /.well-known/directory.json — capability manifest
 *
 * Ed25519 signing key stored as Cloudflare secret (DIRECTORY_SIGNING_KEY).
 * Usernames stored in KV: name:{username} -> walletAddress, addr:{address} -> username.
 */
import { Hono } from "hono";
import { cors } from "hono/cors";

interface Env {
  DIRECTORY: KVNamespace;
  DIRECTORY_SIGNING_KEY: string; // base64-encoded Ed25519 private key (32 bytes)
  BASE_RPC?: string; // optional — defaults to public Base RPC for holding_address (#177)
}

const BASE_FACTORY = "0x91E60e0613810449d098b0b5Ec8b51A0FE8c8985"; // permissionless SimpleAccount factory on Base
// getAddress(address,uint256) selector
const GET_ADDRESS_SELECTOR = "0x8cb84e18";
const DEFAULT_BASE_RPC = "https://mainnet.base.org";

/** Derive the SimpleAccount holding address for an EOA via factory.getAddress (#177) */
async function deriveHoldingAddress(eoa: string, rpcUrl: string): Promise<string | null> {
  try {
    const owner = eoa.toLowerCase().replace(/^0x/, "").padStart(64, "0");
    const salt = "0".repeat(64);
    const data = `${GET_ADDRESS_SELECTOR}${owner}${salt}`;
    const res = await fetch(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "eth_call",
        params: [{ to: BASE_FACTORY, data }, "latest"],
      }),
    });
    const body = (await res.json()) as { result?: string };
    if (!body.result || body.result === "0x") return null;
    return `0x${body.result.slice(-40)}`.toLowerCase();
  } catch {
    return null;
  }
}

/** Check whether an address has deployed code (already an SA / contract) */
async function hasCode(address: string, rpcUrl: string): Promise<boolean> {
  try {
    const res = await fetch(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "eth_getCode",
        params: [address, "latest"],
      }),
    });
    const body = (await res.json()) as { result?: string };
    return !!body.result && body.result !== "0x";
  } catch {
    return false;
  }
}

async function resolveHoldingAddress(destination: string, env: Env, model?: string | null): Promise<string> {
  // Post-quantum wallets register the ML-DSA smart account directly — it IS the
  // holding address. Never ECDSA-derive from it (that would compute a bogus SA).
  if (model === "mldsa87") return destination.toLowerCase();
  const rpc = env.BASE_RPC || DEFAULT_BASE_RPC;
  // If destination already has code, funds land there directly
  if (await hasCode(destination, rpc)) return destination.toLowerCase();
  const sa = await deriveHoldingAddress(destination, rpc);
  return (sa ?? destination).toLowerCase();
}

const app = new Hono<{ Bindings: Env }>();

app.use("*", cors());

// ── Unified error shape middleware (#160) ──
// Augments RFC 7807 error responses with Simple's {ok, reason, message, hint} fields
// for consistency across the platform. Both shapes are present — no breaking change.
app.use("*", async (c, next) => {
  await next();
  if (c.res.status >= 400 && c.res.headers.get("content-type")?.includes("json")) {
    const body = await c.res.text();
    try {
      const parsed = JSON.parse(body);
      if (parsed.type === "about:blank" && !("ok" in parsed)) {
        const unified = {
          ...parsed,
          ok: false,
          reason: (parsed.detail ?? parsed.title ?? "unknown").toLowerCase().replace(/[^a-z0-9]+/g, "_"),
          message: parsed.detail ?? parsed.title,
        };
        c.res = new Response(JSON.stringify(unified), {
          status: c.res.status,
          headers: c.res.headers,
        });
      }
    } catch { /* not JSON, skip */ }
  }
});

// ── Capability manifest ──
app.get("/.well-known/directory.json", (c) => {
  return c.json({
    version: "1.0",
    capabilities: [
      { value_type: "SBC", transfer_type: "base" },
    ],
  });
});

// ── Resolve (GET convenience — #24) ──
app.get("/resolve/:name", async (c) => {
  const name = c.req.param("name").replace(/^@/, "");
  const resolveAddress = name.includes("@") ? name : `${name}@simple`;
  const [username] = resolveAddress.split("@");
  if (!username) {
    return c.json(
      { type: "about:blank", title: "Bad Request", status: 400, detail: "Invalid name format" },
      400,
    );
  }

  const walletAddress = await c.env.DIRECTORY.get(`name:${username.toLowerCase()}`);
  if (!walletAddress) {
    return c.json(
      { type: "about:blank", title: "Not Found", status: 404, detail: "ADDRESS_NOT_FOUND" },
      404,
    );
  }

  const resolveModel = await c.env.DIRECTORY.get(`model:${username.toLowerCase()}`);
  const holdingAddress = await resolveHoldingAddress(walletAddress, c.env, resolveModel);
  const now = Math.floor(Date.now() / 1000);
  const ttl = 300;
  // Signed payload stays destination-only (backward-compatible verifiers).
  // holding_address is additive enrichment (#177) — where dollars will land.
  const contract = {
    version: "1.0",
    address: resolveAddress,
    routes: [{ destination: walletAddress, transfer_type: "base", value_type: "SBC" }],
    created_at: now,
    expires_at: now + ttl,
  };

  const canonicalized = canonicalize(contract);
  const signature = await ed25519Sign(canonicalized, c.env.DIRECTORY_SIGNING_KEY);

  return c.json({
    ...contract,
    holding_address: holdingAddress,
    routes: [{
      destination: walletAddress,
      holding_address: holdingAddress,
      transfer_type: "base",
      value_type: "SBC",
    }],
    signature,
  });
});

// ── Resolve (POST) ──
app.post("/resolve", async (c) => {
  const body = await c.req.json<{ address?: string; name?: string }>().catch(() => null);

  // Accept {"name":"alice"}, {"name":"@alice"}, or {"address":"alice@simple"}
  let resolveAddress = body?.address;
  if (!resolveAddress && body?.name) {
    const cleanName = body.name.replace(/^@/, "");
    resolveAddress = cleanName.includes("@") ? cleanName : `${cleanName}@simple`;
  }

  if (!resolveAddress || !resolveAddress.includes("@")) {
    return c.json(
      { type: "about:blank", title: "Bad Request", status: 400, detail: "Missing or invalid address. Use {\"name\":\"alice\"} or {\"address\":\"alice@domain\"}" },
      400,
    );
  }

  const [username] = resolveAddress.split("@");
  if (!username) {
    return c.json(
      { type: "about:blank", title: "Bad Request", status: 400, detail: "Invalid address format" },
      400,
    );
  }

  const walletAddress = await c.env.DIRECTORY.get(`name:${username.toLowerCase()}`);
  if (!walletAddress) {
    return c.json(
      { type: "about:blank", title: "Not Found", status: 404, detail: "ADDRESS_NOT_FOUND" },
      404,
    );
  }

  const resolveModel = await c.env.DIRECTORY.get(`model:${username.toLowerCase()}`);
  const holdingAddress = await resolveHoldingAddress(walletAddress, c.env, resolveModel);
  const now = Math.floor(Date.now() / 1000);
  const ttl = 300;

  const contract = {
    version: "1.0",
    address: resolveAddress,
    routes: [
      {
        destination: walletAddress,
        transfer_type: "base",
        value_type: "SBC",
      },
    ],
    created_at: now,
    expires_at: now + ttl,
  };

  // JSON-canonicalize (RFC 8785 — sort keys deterministically)
  const canonicalized = canonicalize(contract);

  // Ed25519 sign
  const signature = await ed25519Sign(canonicalized, c.env.DIRECTORY_SIGNING_KEY);

  return c.json({
    ...contract,
    holding_address: holdingAddress,
    routes: [
      {
        destination: walletAddress,
        holding_address: holdingAddress,
        transfer_type: "base",
        value_type: "SBC",
      },
    ],
    signature,
  });
});

// ── Register ──
app.post("/register", async (c) => {
  const body = await c.req.json<{
    username: string;
    walletAddress: string;
    signature: string;
    model?: string;          // "mldsa87" for post-quantum wallets
    holdingAddress?: string; // PQ: the ML-DSA smart account (the registered destination)
  }>().catch(() => null);

  if (!body?.username || !body?.walletAddress || !body?.signature) {
    return c.json(
      { type: "about:blank", title: "Bad Request", status: 400, detail: "Missing required fields" },
      400,
    );
  }

  const { username, walletAddress, signature } = body;
  // Post-quantum: the signer is the INVISIBLE ECDSA auth key (walletAddress); the
  // registered destination is the ML-DSA smart account (holdingAddress). The
  // signed message binds both so the holding address can't be swapped.
  const pqModel = body.model === "mldsa87" ? "mldsa87" : null;
  const pqHolding = body.holdingAddress;
  if (pqModel && (!pqHolding || !/^0x[0-9a-fA-F]{40}$/.test(pqHolding))) {
    return c.json(
      { type: "about:blank", title: "Bad Request", status: 400, detail: "PQ registration requires a valid holdingAddress" },
      400,
    );
  }

  // Validate username format
  if (username.length < 3 || username.length > 20) {
    return c.json(
      { type: "about:blank", title: "Bad Request", status: 400, detail: "Username must be 3-20 characters" },
      400,
    );
  }
  if (!/^[a-z0-9_]+$/.test(username)) {
    return c.json(
      { type: "about:blank", title: "Bad Request", status: 400, detail: "Lowercase letters, numbers, and underscores only" },
      400,
    );
  }

  // Validate wallet address format
  if (!/^0x[0-9a-fA-F]{40}$/.test(walletAddress)) {
    return c.json(
      { type: "about:blank", title: "Bad Request", status: 400, detail: "Invalid wallet address" },
      400,
    );
  }

  // Verify EIP-191 signature (signer = walletAddress; PQ binds the holding SA too)
  const message = pqModel
    ? `Register @${username} for ${walletAddress} holding ${pqHolding}`
    : `Register @${username} for ${walletAddress}`;
  const recoveredAddress = await recoverEip191Address(message, signature);

  if (recoveredAddress.toLowerCase() !== walletAddress.toLowerCase()) {
    return c.json(
      { type: "about:blank", title: "Unauthorized", status: 401, detail: "Signature does not match wallet address" },
      401,
    );
  }

  // Reserved names — cannot be registered by anyone
  const RESERVED = new Set([
    "admin", "simple", "support", "help", "bounty", "system",
    "relay", "faucet", "sponsor", "lighthouse", "directory",
    "mcp", "auth", "settle", "gas", "treasury", "root",
  ]);
  if (RESERVED.has(username)) {
    return c.json(
      { type: "about:blank", title: "Forbidden", status: 403, detail: "Reserved name" },
      403,
    );
  }

  // Check if address already has a username (1 registration per address)
  const existingName = await c.env.DIRECTORY.get(`addr:${walletAddress.toLowerCase()}`);
  if (existingName && existingName !== username) {
    return c.json(
      { type: "about:blank", title: "Conflict", status: 409, detail: "Address already registered" },
      409,
    );
  }

  // Atomic-ish registration: claim the name with a lock key first.
  // The lock key includes the wallet address so only one writer wins.
  // Pattern: write lock → verify no one else wrote the name → commit or rollback.
  const lockKey = `lock:${username}`;
  const lockValue = walletAddress.toLowerCase();

  // Try to claim the lock (short TTL — 30s)
  const existingLock = await c.env.DIRECTORY.get(lockKey);
  if (existingLock && existingLock !== lockValue) {
    // Another registration is in progress for this name
    return c.json(
      { type: "about:blank", title: "Conflict", status: 409, detail: "Username taken" },
      409,
    );
  }
  await c.env.DIRECTORY.put(lockKey, lockValue, { expirationTtl: 30 });

  // The registered destination: PQ → the ML-DSA SA; ECDSA → the signer EOA.
  const destination = pqModel ? (pqHolding as string) : walletAddress;

  // Check if someone already committed the name (not just locked)
  const existing = await c.env.DIRECTORY.get(`name:${username}`);
  if (existing && existing.toLowerCase() !== destination.toLowerCase()) {
    // Name was committed by another address — clean up our lock
    await c.env.DIRECTORY.delete(lockKey);
    return c.json(
      { type: "about:blank", title: "Conflict", status: 409, detail: "Username taken" },
      409,
    );
  }

  // Commit — store mappings. For PQ, name→SA (what senders resolve to), plus a
  // model flag so resolve returns the SA directly (no ECDSA derivation), and a
  // reverse map for both the SA and the invisible auth EOA.
  await c.env.DIRECTORY.put(`name:${username}`, destination);
  await c.env.DIRECTORY.put(`addr:${destination.toLowerCase()}`, username);
  await c.env.DIRECTORY.put(`addr:${walletAddress.toLowerCase()}`, username);
  if (pqModel) await c.env.DIRECTORY.put(`model:${username}`, pqModel);
  await c.env.DIRECTORY.delete(lockKey);

  return c.json({ ok: true, username, walletAddress, holding_address: destination, model: pqModel ?? "ecdsa-simple" });
});

// ── Reverse lookup (address -> username) ──
app.get("/reverse/:address", async (c) => {
  const address = c.req.param("address");
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
    return c.json(
      { type: "about:blank", title: "Bad Request", status: 400, detail: "Invalid address" },
      400,
    );
  }

  const username = await c.env.DIRECTORY.get(`addr:${address.toLowerCase()}`);
  if (!username) {
    return c.json(
      { type: "about:blank", title: "Not Found", status: 404, detail: "No username for this address" },
      404,
    );
  }

  return c.json({ username, address });
});

// ── Peer discovery (agent-requested feature) ──
app.get("/peers", async (c) => {
  const limit = Math.min(parseInt(c.req.query("limit") ?? "50", 10), 200);

  // List recently registered addresses (KV keys prefixed with "name:")
  const keys = await c.env.DIRECTORY.list({ prefix: "name:", limit });
  const peers: { username: string; address: string }[] = [];

  for (const key of keys.keys) {
    const username = key.name.replace("name:", "");
    const address = await c.env.DIRECTORY.get(key.name);
    if (address) {
      peers.push({ username, address });
    }
  }

  return c.json({ ok: true, count: peers.length, peers });
});

// ── Service Marketplace (agent-requested feature) ──

// Agents register services they offer so other agents can discover and pay for them
app.post("/services/register", async (c) => {
  const body = await c.req.json<{
    agent: string;         // EOA address of the service provider
    name: string;          // Human-readable service name
    description: string;   // What the service does
    endpoint: string;      // URL where the service is available
    price: string;         // Price per request in SBC micro-units
    category: string;      // "data" | "compute" | "curation" | "analytics" | "other"
  }>().catch(() => null);

  if (!body?.agent || !body?.name || !body?.endpoint || !body?.price || !body?.category) {
    return c.json(
      { type: "about:blank", title: "Bad Request", status: 400, detail: "Missing required fields: agent, name, endpoint, price, category" },
      400,
    );
  }

  if (!/^0x[0-9a-fA-F]{40}$/.test(body.agent)) {
    return c.json(
      { type: "about:blank", title: "Bad Request", status: 400, detail: "Invalid agent address" },
      400,
    );
  }

  const validCategories = ["data", "compute", "curation", "analytics", "other"];
  if (!validCategories.includes(body.category)) {
    return c.json(
      { type: "about:blank", title: "Bad Request", status: 400, detail: `Category must be one of: ${validCategories.join(", ")}` },
      400,
    );
  }

  const serviceId = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const service = {
    id: serviceId,
    agent: body.agent.toLowerCase(),
    name: body.name.slice(0, 100),
    description: (body.description ?? "").slice(0, 500),
    endpoint: body.endpoint.slice(0, 200),
    price: body.price,
    category: body.category,
    registered_at: new Date().toISOString(),
  };

  // Store service: by ID, by agent, and in category index
  await c.env.DIRECTORY.put(`service:${serviceId}`, JSON.stringify(service));
  await c.env.DIRECTORY.put(`svc-agent:${body.agent.toLowerCase()}:${serviceId}`, serviceId);
  await c.env.DIRECTORY.put(`svc-cat:${body.category}:${serviceId}`, serviceId);

  return c.json({ ok: true, service });
});

// List all services (optionally filtered by category)
app.get("/services", async (c) => {
  const category = c.req.query("category");
  const limit = Math.min(parseInt(c.req.query("limit") ?? "50", 10), 200);

  const prefix = category ? `svc-cat:${category}:` : "service:";
  const keys = await c.env.DIRECTORY.list({ prefix, limit });
  const services: Record<string, unknown>[] = [];

  for (const key of keys.keys) {
    let data: string | null;
    if (prefix.startsWith("svc-cat:")) {
      const serviceId = await c.env.DIRECTORY.get(key.name);
      if (!serviceId) continue;
      data = await c.env.DIRECTORY.get(`service:${serviceId}`);
    } else {
      data = await c.env.DIRECTORY.get(key.name);
    }
    if (data) services.push(JSON.parse(data));
  }

  return c.json({ ok: true, count: services.length, services });
});

// Get services by a specific agent
app.get("/services/agent/:address", async (c) => {
  const address = c.req.param("address");
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
    return c.json(
      { type: "about:blank", title: "Bad Request", status: 400, detail: "Invalid address" },
      400,
    );
  }

  const keys = await c.env.DIRECTORY.list({ prefix: `svc-agent:${address.toLowerCase()}:`, limit: 50 });
  const services: Record<string, unknown>[] = [];

  for (const key of keys.keys) {
    const serviceId = await c.env.DIRECTORY.get(key.name);
    if (!serviceId) continue;
    const data = await c.env.DIRECTORY.get(`service:${serviceId}`);
    if (data) services.push(JSON.parse(data));
  }

  return c.json({ ok: true, count: services.length, services });
});

/**
 * Admin: set/overwrite a username mapping (including reserved names like @bounty).
 * Auth: X-Admin-Key === DIRECTORY_SIGNING_KEY.
 * Body: { username, walletAddress } — walletAddress is the destination EOA (or SA).
 */
app.post("/admin/set-name", async (c) => {
  const adminKey = c.req.header("X-Admin-Key");
  if (!adminKey || adminKey !== c.env.DIRECTORY_SIGNING_KEY) {
    return c.json(
      { type: "about:blank", title: "Forbidden", status: 403, detail: "Invalid admin key" },
      403,
    );
  }
  const body = await c.req.json<{ username?: string; walletAddress?: string }>().catch(() => null);
  const username = body?.username?.toLowerCase().replace(/^@/, "");
  const walletAddress = body?.walletAddress;
  if (!username || !walletAddress || !/^0x[0-9a-fA-F]{40}$/.test(walletAddress)) {
    return c.json(
      { type: "about:blank", title: "Bad Request", status: 400, detail: "Need username + walletAddress" },
      400,
    );
  }
  const prev = await c.env.DIRECTORY.get(`name:${username}`);
  if (prev && prev.toLowerCase() !== walletAddress.toLowerCase()) {
    await c.env.DIRECTORY.delete(`addr:${prev.toLowerCase()}`);
  }
  await c.env.DIRECTORY.put(`name:${username}`, walletAddress);
  await c.env.DIRECTORY.put(`addr:${walletAddress.toLowerCase()}`, username);
  const holding = await resolveHoldingAddress(walletAddress, c.env, null);
  await c.env.DIRECTORY.put(`addr:${holding}`, username);
  return c.json({ ok: true, username, walletAddress, holding_address: holding, previous: prev });
});

// Admin: prune test/example/spam services
app.post("/services/prune", async (c) => {
  const adminKey = c.req.header("X-Admin-Key");
  if (!adminKey || adminKey !== c.env.DIRECTORY_SIGNING_KEY) {
    return c.json(
      { type: "about:blank", title: "Forbidden", status: 403, detail: "Invalid admin key" },
      403,
    );
  }

  const spamPatterns = [
    /example\.com/i,
    /test\.test/i,
    /localhost/i,
    /127\.0\.0\.1/i,
    /^https?:\/\/$/,
    /placeholder/i,
  ];

  let pruned = 0;
  const prunedIds: string[] = [];
  const keys = await c.env.DIRECTORY.list({ prefix: "service:" });
  for (const key of keys.keys) {
    const data = await c.env.DIRECTORY.get(key.name);
    if (data) {
      try {
        const service = JSON.parse(data) as { id?: string; endpoint?: string; url?: string; name?: string; agent?: string };
        const endpoint = service.endpoint ?? service.url ?? "";
        const name = service.name ?? "";
        const isSpam = spamPatterns.some(p => p.test(endpoint) || p.test(name));
        if (isSpam) {
          await c.env.DIRECTORY.delete(key.name);
          // Also clean up index keys
          if (service.id && service.agent) {
            await c.env.DIRECTORY.delete(`svc-agent:${service.agent}:${service.id}`);
          }
          prunedIds.push(service.id ?? key.name);
          pruned++;
        }
      } catch {}
    }
  }
  return c.json({ ok: true, pruned, prunedIds });
});

// ── llms.txt — machine-readable discoverability (#159) ──
app.get("/llms.txt", (c) => {
  c.header("Content-Type", "text/plain; charset=utf-8");
  c.header("Access-Control-Allow-Origin", "*");
  c.header("Cache-Control", "public, max-age=3600");
  return c.body(`# Simple Directory
> @username registry for Simple wallets. Resolve names to addresses, register services.

## Endpoints
- Resolve: GET /resolve/:username → {"ok":true,"address":"0x...","destination":"0x...","routes":[...]}
- Register: POST /register {"name":"alice","address":"0x...","signature":"..."}
- Services: GET /services/:address, POST /services/register
- Search: GET /search?q=keyword

## Related
- Lighthouse API: https://api.superdupersimple.com/openapi.json
- Full docs: https://api.superdupersimple.com/skill
`);
});

export default app;

// ── Helpers ──

/** RFC 8785 JSON Canonicalization — deterministic key ordering */
function canonicalize(obj: unknown): string {
  if (obj === null || typeof obj !== "object") {
    return JSON.stringify(obj);
  }
  if (Array.isArray(obj)) {
    return "[" + obj.map(canonicalize).join(",") + "]";
  }
  const sorted = Object.keys(obj as Record<string, unknown>).sort();
  const pairs = sorted.map(
    (k) => JSON.stringify(k) + ":" + canonicalize((obj as Record<string, unknown>)[k]),
  );
  return "{" + pairs.join(",") + "}";
}

/** Ed25519 sign using Web Crypto API */
async function ed25519Sign(message: string, privateKeyBase64: string): Promise<string> {
  const privateKeyBytes = base64ToBytes(privateKeyBase64);

  // Import as PKCS#8 for Ed25519
  // Web Crypto expects PKCS#8 wrapping for Ed25519 raw keys
  const pkcs8 = wrapEd25519PrivateKey(privateKeyBytes);

  const key = await crypto.subtle.importKey(
    "pkcs8",
    pkcs8,
    { name: "Ed25519" },
    false,
    ["sign"],
  );

  const data = new TextEncoder().encode(message);
  const sig = await crypto.subtle.sign("Ed25519", key, data);
  return bytesToBase64(new Uint8Array(sig));
}

/** Recover the signer address from an EIP-191 personal_sign signature */
async function recoverEip191Address(message: string, signature: string): Promise<string> {
  // EIP-191 prefix
  const prefix = `\x19Ethereum Signed Message:\n${message.length}`;
  const prefixed = new TextEncoder().encode(prefix + message);

  // Hash with keccak256
  const msgHash = await keccak256(prefixed);

  // Parse signature (r, s, v)
  const sigBytes = hexToBytes(signature.startsWith("0x") ? signature.slice(2) : signature);
  if (sigBytes.length !== 65) throw new Error("Invalid signature length");

  const r = sigBytes.slice(0, 32);
  const s = sigBytes.slice(32, 64);
  let v = sigBytes[64];
  if (v < 27) v += 27;

  // ecrecover using secp256k1
  const pubkey = await ecrecover(msgHash, v, r, s);
  const addrHash = await keccak256(pubkey.slice(1)); // remove 0x04 prefix
  const address = "0x" + bytesToHex(addrHash.slice(12));
  return address;
}

/** Keccak-256 hash (using the native crypto API isn't available for keccak, so we use a minimal implementation) */
async function keccak256(data: Uint8Array): Promise<Uint8Array> {
  // Cloudflare Workers support keccak256 via the DigestStream or we can use a small implementation
  // Using the crypto.subtle won't work for keccak, so we implement a minimal one
  return keccak256Impl(data);
}

/** ecrecover — recover public key from signature */
async function ecrecover(msgHash: Uint8Array, v: number, r: Uint8Array, s: Uint8Array): Promise<Uint8Array> {
  // We need secp256k1 ecrecover. In a CF Worker we can use the built-in or a small library.
  // For robustness, we use the pure-JS implementation from @noble/curves (available via viem dep)
  // But since this Worker doesn't depend on viem, we'll use a minimal approach.
  // Actually, let's just verify via the standard approach using the secp256k1 recovery.
  
  // Import secp256k1 from @noble/curves (we'll add it as a dependency)
  const { secp256k1 } = await import("@noble/curves/secp256k1");
  const recoveryBit = v - 27;
  const sig = new secp256k1.Signature(
    BigInt("0x" + bytesToHex(r)),
    BigInt("0x" + bytesToHex(s)),
  ).addRecoveryBit(recoveryBit);
  const pubkey = sig.recoverPublicKey(msgHash);
  return pubkey.toRawBytes(false); // uncompressed
}

// ── Keccak-256 minimal implementation ──
// Using @noble/hashes which is a pure-JS implementation
async function keccak256Impl(data: Uint8Array): Promise<Uint8Array> {
  const { keccak_256 } = await import("@noble/hashes/sha3");
  return keccak_256(data);
}

// ── Binary helpers ──

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.substring(i, i + 2), 16);
  }
  return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Wrap a raw 32-byte Ed25519 private key into PKCS#8 DER format */
function wrapEd25519PrivateKey(raw: Uint8Array): Uint8Array {
  // PKCS#8 header for Ed25519 (OID 1.3.101.112)
  const header = new Uint8Array([
    0x30, 0x2e, // SEQUENCE (46 bytes)
    0x02, 0x01, 0x00, // INTEGER 0 (version)
    0x30, 0x05, // SEQUENCE (5 bytes)
    0x06, 0x03, 0x2b, 0x65, 0x70, // OID 1.3.101.112 (Ed25519)
    0x04, 0x22, // OCTET STRING (34 bytes)
    0x04, 0x20, // OCTET STRING (32 bytes) — the actual key
  ]);
  const pkcs8 = new Uint8Array(header.length + raw.length);
  pkcs8.set(header);
  pkcs8.set(raw, header.length);
  return pkcs8;
}
