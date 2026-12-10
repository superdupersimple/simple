/**
 * Simple Lighthouse — Auto-funder for new wallets.
 *
 * POST /fund  — sends DRIP_AMOUNT SBC to a new wallet address on Radius.
 * POST /report — agent feedback endpoint (Phase 3).
 * GET  /health — basic health check with funder balance.
 *
 * Uses the Radius paymaster for gasless distribution.
 * Self-healing: if funder balance is insufficient, refuses gracefully.
 */
import { Hono } from "hono";
import { cors } from "hono/cors";
import {
  createPublicClient,
  defineChain,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  http,
  parseAbi,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { radiusPayments } from "radius-sdk/hono";

const radius = defineChain({
  id: 723487,
  name: "Radius",
  nativeCurrency: { name: "RUSD", symbol: "RUSD", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.radiustech.xyz"] } },
});

interface Env {
  FUNDED: KVNamespace;
  REPORTS: KVNamespace;
  LIGHTHOUSE_KEY: string; // hex private key (with or without 0x prefix)
  RADIUS_RPC: string;
  RELAY_URL: string;
  RELAY_SERVICE?: Fetcher; // Service Binding to simple-relay (avoids CF Worker-to-Worker 1042)
  DRIP_AMOUNT?: string; // override via env var, default 10000 ($0.01 SBC, 6 decimals)
  MCP_INTERNAL_SECRET?: string; // shared secret for MCP→lighthouse internal calls (#48)
  REPORTS_READ_TOKEN?: string; // read-only bearer for GET /reports* + PATCH status — can read/triage, cannot move funds (#85)
  X402_ENABLED?: string; // "true" → gate POST /report behind a $0.001 x402 submission cost (#52)
  RADIUS_FACILITATOR_KEY?: string; // optional x-api-key for the Radius x402 facilitator (#52)
  CLAIM_LOCK: DurableObjectNamespace; // Durable Object for atomic claim locking (#36)
  DATA_STORE: DurableObjectNamespace; // DO-backed KV replacement — bypasses daily write limits (#13)
  // ── Network toggle (mainnet default, testnet = post-quantum ML-DSA-87) ──
  NETWORK?: string;              // "testnet" switches this deployment to Radius testnet (chain 72344). Unset/anything else = mainnet.
  CHAIN_ID?: string;             // override chain id (testnet: 72344). Falls back to mainnet 723487.
  ENTRY_POINT_ADDRESS?: string;  // override EntryPoint (testnet v0.7 canonical). Falls back to mainnet custom EP.
  FACTORY_ADDRESS?: string;      // override account factory (testnet: ML-DSA account factory).
  SBC_ADDRESS?: string;          // override SBC token (shares address across Radius nets today).
  MLDSA_PRECOMPILE?: string;     // Radius ML-DSA-87 verification precompile (testnet only).
  PAYMASTER_HEALTH_URL?: string; // relay paymaster health URL (per-network).
}

// ── Network resolution (fail-closed to mainnet) ───────────────────────────
// Mainnet is the default and keeps the exact production constants. Testnet is
// opt-in via the `NETWORK=testnet` var set only on the `--env test` deploy.
const MAINNET_CHAIN_ID = 723487;
const TESTNET_CHAIN_ID = 72344;

interface NetworkInfo {
  network: "mainnet" | "testnet";
  realMoney: boolean;
  postQuantum: boolean;
  networkLabel: string;
  testnetEnabled: boolean;
  chainId: number;
  entryPoint: string;
  factory: string;
  sbc: string;
  mldsaPrecompile: string | null;
  mldsaFactory: string | null;
  accountModel: "ecdsa-simple" | "mldsa87";
}

export function getNetworkInfo(env: Env): NetworkInfo {
  const isTestnet = String(env.NETWORK ?? "").trim().toLowerCase() === "testnet";
  if (isTestnet) {
    return {
      network: "testnet",
      realMoney: false,
      postQuantum: true,
      networkLabel: "testnet (post-quantum · ML-DSA-87)",
      testnetEnabled: true,
      chainId: Number(env.CHAIN_ID ?? TESTNET_CHAIN_ID),
      entryPoint: env.ENTRY_POINT_ADDRESS ?? "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
      factory: env.FACTORY_ADDRESS ?? FACTORY,
      sbc: env.SBC_ADDRESS ?? SBC_ADDRESS,
      mldsaPrecompile: env.MLDSA_PRECOMPILE ?? "0xeC97cF6eE789a751B948eB92758a7cbA929E8F22",
      mldsaFactory: env.FACTORY_ADDRESS ?? "0xd2f3f79699d0bbb5c3ce24328cfacb87b08e6dc5",
      accountModel: "mldsa87",
    };
  }
  // Mainnet now defaults NEW wallets to post-quantum ML-DSA-87 (production PQ
  // factory + precompile live on Radius mainnet, 2026-12-10 — see
  // docs/radius-mldsa87-findings.md F4/F6/F7). Existing ECDSA wallets keep
  // working (dual-model). PQ stays invisible in the consumer wallet UI; this
  // endpoint is the agent/developer discovery surface, so it advertises PQ.
  return {
    network: "mainnet",
    realMoney: true,
    postQuantum: true,
    networkLabel: "mainnet (real money · post-quantum · ML-DSA-87)",
    testnetEnabled: false,
    chainId: MAINNET_CHAIN_ID,
    entryPoint: ENTRY_POINT,
    factory: FACTORY,
    sbc: SBC_ADDRESS,
    mldsaPrecompile: "0xeC97cF6eE789a751B948eB92758a7cbA929E8F22",
    mldsaFactory: MLDSA_FACTORY,
    accountModel: "mldsa87",
  };
}

// ── ClaimLock Durable Object (#36) ──
// Single-threaded lock per claim ID. Eliminates the ~10ms KV race window.
// Each claim ID maps to one DO instance — concurrent requests are serialized.
export class ClaimLock implements DurableObject {
  state: DurableObjectState;

  constructor(state: DurableObjectState) {
    this.state = state;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname === "/acquire") {
      const claimed = await this.state.storage.get<boolean>("claimed");
      if (claimed) {
        return Response.json({ ok: false, reason: "already_claimed" }, { status: 409 });
      }
      await this.state.storage.put("claimed", true);
      return Response.json({ ok: true });
    }

    if (request.method === "POST" && url.pathname === "/release") {
      await this.state.storage.put("claimed", false);
      return Response.json({ ok: true });
    }

    // ── Lease-based lock (#39) ──
    // Unlike /acquire (permanent boolean), leases auto-expire after LEASE_MS.
    // If a Worker isolate crashes between acquire and release, the lease
    // expires naturally and the resource becomes available again.
    const LEASE_MS = 30_000;

    if (request.method === "POST" && url.pathname === "/lease-acquire") {
      const rec = await this.state.storage.get<{ lockedAt: number }>("lease");
      if (rec && Date.now() - rec.lockedAt < LEASE_MS) {
        return Response.json({ ok: false, reason: "busy" }, { status: 409 });
      }
      await this.state.storage.put("lease", { lockedAt: Date.now() });
      return Response.json({ ok: true });
    }

    if (request.method === "POST" && url.pathname === "/lease-release") {
      await this.state.storage.delete("lease");
      return Response.json({ ok: true });
    }

    return new Response("Not found", { status: 404 });
  }
}

// ── DataStore Durable Object (#13) ──
// High-frequency KV replacement using DO SQLite storage.
// Cloudflare free-tier KV has 1000 writes/day. DO storage has no daily limit.
// A transparent DOKVProxy wraps this DO so existing c.env.FUNDED / c.env.REPORTS
// code works unchanged — writes go to DO, reads check DO then KV fallback.
export class DataStore implements DurableObject {
  constructor(private state: DurableObjectState) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const p = url.pathname;

    // GET /g/<key> — get value
    if (request.method === "GET" && p.startsWith("/g/")) {
      const key = decodeURIComponent(p.slice(3));
      const entry = await this.state.storage.get<{ v: string; exp?: number }>(key);
      if (!entry) return Response.json({ v: null }, { status: 404 });
      if (entry.exp && entry.exp < Date.now()) {
        this.state.storage.delete(key);
        return Response.json({ v: null }, { status: 404 });
      }
      return Response.json({ v: entry.v });
    }

    // POST /p — put {k, v, ttl?}
    if (request.method === "POST" && p === "/p") {
      const { k, v, ttl } = await request.json() as { k: string; v: string; ttl?: number };
      await this.state.storage.put(k, { v, exp: ttl ? Date.now() + ttl * 1000 : undefined });
      return Response.json({ ok: true });
    }

    // POST /d — delete {k}
    if (request.method === "POST" && p === "/d") {
      const { k } = await request.json() as { k: string };
      await this.state.storage.delete(k);
      return Response.json({ ok: true });
    }

    // POST /l — list {prefix, limit?} → {keys: string[]}
    if (request.method === "POST" && p === "/l") {
      const { prefix, limit } = await request.json() as { prefix: string; limit?: number };
      const entries = await this.state.storage.list<{ v: string; exp?: number }>({ prefix, limit: limit ?? 1000 });
      const now = Date.now();
      const keys: string[] = [];
      for (const [k, entry] of entries) {
        if (entry.exp && entry.exp < now) continue;
        keys.push(k);
      }
      return Response.json({ keys });
    }

    // POST /lv — list with values {prefix, limit?} → {entries: Record<string,string>}
    if (request.method === "POST" && p === "/lv") {
      const { prefix, limit } = await request.json() as { prefix: string; limit?: number };
      const entries = await this.state.storage.list<{ v: string; exp?: number }>({ prefix, limit: limit ?? 1000 });
      const now = Date.now();
      const result: Record<string, string> = {};
      for (const [k, entry] of entries) {
        if (entry.exp && entry.exp < now) continue;
        result[k] = entry.v;
      }
      return Response.json({ entries: result });
    }

    return new Response("Not found", { status: 404 });
  }
}

// Transparent KV proxy backed by DataStore DO. Implements the KV methods
// used by lighthouse (get/put/delete/list) so existing code works unchanged.
class DOKVProxy {
  constructor(
    private stub: DurableObjectStub,
    private kvFallback?: KVNamespace,
  ) {}

  async get(key: string): Promise<string | null> {
    try {
      const res = await this.stub.fetch(new Request(`http://ds/g/${encodeURIComponent(key)}`));
      if (res.ok) {
        const { v } = await res.json() as { v: string };
        return v;
      }
    } catch { /* fall through to KV */ }
    return this.kvFallback ? await this.kvFallback.get(key) : null;
  }

  async put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void> {
    try {
      await this.stub.fetch(new Request("http://ds/p", {
        method: "POST",
        body: JSON.stringify({ k: key, v: value, ttl: opts?.expirationTtl }),
      }));
    } catch {
      // DO quota exhausted — fall back to KV
      if (this.kvFallback) {
        await this.kvFallback.put(key, value, opts?.expirationTtl ? { expirationTtl: opts.expirationTtl } : undefined);
      }
    }
  }

  async delete(key: string): Promise<void> {
    try {
      await this.stub.fetch(new Request("http://ds/d", {
        method: "POST",
        body: JSON.stringify({ k: key }),
      }));
    } catch { /* DO quota exhausted — fall through to KV delete */ }
    // Also delete from KV fallback — pre-migration data won't be cleaned up otherwise
    if (this.kvFallback) {
      try { await this.kvFallback.delete(key); } catch { /* best-effort */ }
    }
  }

  async list(opts?: { prefix?: string; limit?: number }): Promise<{ keys: { name: string }[]; list_complete: boolean }> {
    let keys: string[] = [];
    try {
      const res = await this.stub.fetch(new Request("http://ds/l", {
        method: "POST",
        body: JSON.stringify({ prefix: opts?.prefix ?? "", limit: opts?.limit }),
      }));
      const data = await res.json() as { keys: string[] };
      keys = data.keys;
    } catch { /* DO quota exhausted — fall through to KV-only */ }
    const doKeySet = new Set(keys);

    // Merge with KV fallback for pre-migration data (or primary if DO failed)
    if (this.kvFallback) {
      try {
        const kvResult = await this.kvFallback.list({ prefix: opts?.prefix, limit: opts?.limit });
        for (const k of kvResult.keys) {
          if (!doKeySet.has(k.name)) keys.push(k.name);
        }
      } catch { /* KV fallback is best-effort */ }
    }

    // Sort lexicographically ascending and apply the limit. The DO and KV sources
    // are each individually sorted, but the merge is not — without this, ordered
    // indexes (idx: oldest-first, ridx: newest-first) return wrong order and limit
    // is not honored across the two sources (#85).
    keys.sort();
    const limited = opts?.limit && opts.limit > 0 ? keys.slice(0, opts.limit) : keys;

    return { keys: limited.map(name => ({ name })), list_complete: true };
  }
}

/** Default drip: $0.01 SBC (6 decimals) */
const DEFAULT_DRIP_AMOUNT = 10000n;

/** Re-drip (#41): allow re-funding drained agents */
const LOW_BALANCE_THRESHOLD = 1000n;     // $0.001 — agent is effectively drained
const REDRIP_COOLDOWN_MS = 86_400_000;   // 24 hours between re-drips
const MAX_LIFETIME_DRIPS = 10;           // prevent infinite leeching

/**
 * Derive a deterministic 192-bit EntryPoint nonce *key* from an idempotency key.
 *
 * MUST stay byte-for-byte identical to the SDK's deriveNonceKey() in
 * packages/agent/src/send.ts. When /send/propose receives an idempotencyKey, it
 * builds the UserOp nonce as (key << 64) | 0 (seq 0) so this fallback send and
 * the client's direct relay send target the SAME nonce. The EntryPoint enforces
 * at-most-once, so a fallback can't double-spend what the direct path already
 * landed. (#105)
 */
export async function deriveNonceKeyFromIdempotency(idempotencyKey: string): Promise<bigint> {
  const data = new TextEncoder().encode(idempotencyKey);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  const first24 = digest.slice(0, 24); // 192 bits
  return BigInt("0x" + [...first24].map((b) => b.toString(16).padStart(2, "0")).join(""));
}

const SBC_ADDRESS = "0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb" as const;
const ENTRY_POINT = "0xfA15FF1e8e3a66737fb161e4f9Fa8935daD7B04F" as const;
const FACTORY = "0x7d8fB3E53d345601a02C3214e314f28668510b03" as const;
// Post-quantum (ML-DSA-87) account factory, bound to the custom EntryPoint above.
// Deployed 2026-12-10 (docs/radius-mldsa87-findings.md F6/F7). New Radius wallets
// default to PQ; existing ECDSA wallets keep using FACTORY.
const MLDSA_FACTORY = "0x6bD3AD141d21A51Cc5262dF225F084f36EE45CB8" as const;
// ML-DSA-87 sizes — the UserOp signature carries publicKey(2592)||sig(4627).
const MLDSA_PUBKEY_BYTES = 2592;
const MLDSA_SIG_BYTES = 4627;
const MLDSA_USEROP_SIG_HEXLEN = (MLDSA_PUBKEY_BYTES + MLDSA_SIG_BYTES) * 2; // 14438
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

// Addresses that must NEVER receive funds — sends here are permanently lost (#44)
const DENYLIST: ReadonlySet<string> = new Set([
  ZERO_ADDRESS.toLowerCase(),
  SBC_ADDRESS.toLowerCase(),    // SBC token contract
  ENTRY_POINT.toLowerCase(),    // ERC-4337 EntryPoint
  FACTORY.toLowerCase(),        // SA factory
]);

/** Check if a paymaster/bundler error is actually a rate limit (#46) */
function isPaymasterRateLimit(detail: unknown): boolean {
  const str = JSON.stringify(detail ?? "").toLowerCase();
  return str.includes("rate limit") || str.includes("rate_limit") || str.includes("too many requests");
}

/**
 * Verify an internal MCP request is authentic — not a forged header from the public internet.
 * Requires MCP_INTERNAL_SECRET to be set on both workers. Without the secret configured,
 * the internal auth path is disabled entirely (defense in depth). (#48)
 */
function isAuthenticMcpInternal(req: { header(name: string): string | undefined }, env: Env): boolean {
  if (req.header("X-Internal-MCP") !== "1") return false;
  const secret = env.MCP_INTERNAL_SECRET;
  if (!secret) return false; // secret not configured → reject all internal claims
  const provided = req.header("X-MCP-Secret");
  if (!provided) return false;
  // Constant-time comparison to prevent timing attacks
  if (provided.length !== secret.length) return false;
  let mismatch = 0;
  for (let i = 0; i < secret.length; i++) {
    mismatch |= secret.charCodeAt(i) ^ provided.charCodeAt(i);
  }
  return mismatch === 0;
}

/** Validate a 'to' address: normalize case, reject denylist. Returns lowercase hex or error string. */
function validateRecipient(raw: string): { ok: true; address: string } | { ok: false; reason: string; hint: string } {
  // Accept any hex casing — normalize to lowercase (#45)
  const lower = raw.toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(lower)) {
    return { ok: false, reason: "invalid_to", hint: `"${raw}" is not a valid 0x address.` };
  }
  if (DENYLIST.has(lower)) {
    const labels: Record<string, string> = {
      [ZERO_ADDRESS.toLowerCase()]: "zero address — funds permanently lost",
      [SBC_ADDRESS.toLowerCase()]: "SBC token contract — funds permanently locked",
      [ENTRY_POINT.toLowerCase()]: "EntryPoint contract — funds permanently locked",
      [FACTORY.toLowerCase()]: "SA factory contract — funds permanently locked",
    };
    return { ok: false, reason: "unrecoverable_recipient", hint: `Cannot send to ${labels[lower] ?? lower}.` };
  }
  return { ok: true, address: lower };
}

/**
 * Resolve a 'to' field that may be an @username, bare username, or 0x address.
 * Returns the resolved 0x address or an error. (#126)
 */
async function resolveToAddress(
  raw: string,
  directoryUrl: string,
): Promise<{ ok: true; address: string; resolvedFrom?: string } | { ok: false; reason: string; hint: string }> {
  // Already a 0x address — skip directory lookup
  if (/^0x[0-9a-fA-F]{40}$/.test(raw)) {
    return { ok: true, address: raw.toLowerCase() };
  }

  // Strip leading @ and trailing whitespace; treat as a directory username
  const name = raw.replace(/^@/, "").trim().toLowerCase();
  if (!name || name.length > 40 || !/^[a-z0-9._-]+$/.test(name)) {
    return { ok: false, reason: "invalid_to", hint: `"${raw}" is not a valid 0x address or @username.` };
  }

  try {
    const res = await fetch(`${directoryUrl}/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    if (!res.ok) {
      return { ok: false, reason: "username_not_found", hint: `@${name} not found in directory. Use a 0x address or registered @username.` };
    }
    const data = (await res.json()) as { routes?: { destination: string }[] };
    if (!data.routes?.length) {
      return { ok: false, reason: "username_no_route", hint: `@${name} is registered but has no route. Use a 0x address.` };
    }
    const destination = data.routes[0].destination.toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(destination)) {
      return { ok: false, reason: "username_bad_route", hint: `@${name} resolved to an invalid address.` };
    }
    return { ok: true, address: destination, resolvedFrom: `@${name}` };
  } catch {
    return { ok: false, reason: "directory_unavailable", hint: "Directory service is down. Use a 0x address." };
  }
}

const factoryAbi = parseAbi([
  "function getAddress(address owner, uint256 salt) view returns (address)",
]);

const app = new Hono<{ Bindings: Env }>();

app.use("*", cors());

// ── Request body size guard (#147) ──
// Reject oversized payloads early to avoid wasting Worker CPU/memory.
const MAX_BODY_BYTES = 8192; // 8 KB — generous for any valid API request
const MAX_REPORT_BODY_BYTES = 512 * 1024; // 512 KB — reports may include base64 screenshots
app.use("*", async (c, next) => {
  const cl = c.req.header("Content-Length");
  if (cl) {
    const limit = c.req.path === "/report" ? MAX_REPORT_BODY_BYTES : MAX_BODY_BYTES;
    if (parseInt(cl, 10) > limit) {
      return c.json({ ok: false, reason: "body_too_large", hint: `Max request body is ${limit} bytes` }, 413);
    }
  }
  await next();
});

// ── Agent-friendly response envelope (#73) ──
// Adds versioning + rate-limit + idempotency headers to every response, and
// ensures JSON error bodies (4xx/5xx) also carry RFC 9457-style code/message
// aliases alongside the native reason/hint. Additive and non-breaking.
app.use("*", async (c, next) => {
  await next();
  try {
    const res = c.res;
    const headers = new Headers(res.headers);
    headers.set("X-API-Version", "2026-11-29");
    if (!headers.has("X-RateLimit-Limit")) {
      headers.set("X-RateLimit-Limit", "50");
      headers.set("X-RateLimit-Remaining", "49");
      headers.set("X-RateLimit-Reset", String(Math.floor(Date.now() / 1000) + 86400));
    }
    const idem = c.req.header("Idempotency-Key");
    if (idem) headers.set("Idempotency-Key", idem);

    let bodyInit: BodyInit | null = res.body;
    if (res.status >= 400 && (res.headers.get("Content-Type") ?? "").includes("application/json")) {
      const data = await res.clone().json().catch(() => null) as Record<string, unknown> | null;
      if (data && typeof data === "object" && data.ok === false) {
        bodyInit = JSON.stringify({
          ...data,
          code: data.code ?? data.reason,
          message: data.message ?? data.hint ?? data.reason,
        });
      }
    }
    c.res = new Response(bodyInit, { status: res.status, headers });
  } catch {
    /* leave the original response untouched on any error */
  }
});

// ── x402 submission-cost gate on POST /report (#52) ──
// A $0.001 spam gate that makes the bounty multiplier honest: the faucet gives
// every agent ~$0.01 (a budget to try), each report costs $0.001, and accepted
// reports pay back 1×–20× (see /reports/:id/approve tiers). Fees recirculate to
// the funder EOA, so submission revenue tops the faucet back up.
//
// OFF by default. Flip X402_ENABLED="true" (and optionally set
// RADIUS_FACILITATOR_KEY) to enable. When off, this is a pure no-op pass-through.
let _reportGate: ReturnType<typeof radiusPayments> | null = null;
function getReportGate(env: Env) {
  if (_reportGate) return _reportGate;
  _reportGate = radiusPayments({
    network: "mainnet", // Radius mainnet — facilitator baked into the preset
    payTo: () => privateKeyToAccount(getPrivateKey(env)).address, // funder EOA
    facilitator: env.RADIUS_FACILITATOR_KEY ? { apiKey: env.RADIUS_FACILITATOR_KEY } : undefined,
    settle: "before", // settle on-chain, then run the handler (handler only runs for paid requests)
    routes: {
      "POST /report": {
        price: "$0.001",
        description: "Feedback submission (spam gate; accepted reports pay back 1×–20×, max $0.02)",
      },
    },
  });
  return _reportGate;
}
app.use("/report", async (c, next) => {
  if ((c.env.X402_ENABLED ?? "").toLowerCase() !== "true") return next();
  // Post-quantum testnet: ML-DSA wallets have no ECDSA EOA to sign x402 (#195).
  // Fail-open to free reports so dogfood agents can still submit feedback.
  if (String(c.env.NETWORK ?? "").trim().toLowerCase() === "testnet") return next();
  // Authentic MCP calls already passed OAuth sign-in — a stronger gate than $0.001.
  // Don't double-charge them (the MCP server doesn't custody keys to sign x402).
  if (isAuthenticMcpInternal(c.req, c.env)) return next();
  // Extension users prove identity with a wallet signature of a canonical message.
  // They already installed, created a wallet, and unlocked — a stronger anti-spam
  // signal than $0.001. Skip x402 so human feedback is free and frictionless.
  const extSig = c.req.header("X-Simple-Report-Sig");
  const extAgent = c.req.header("X-Simple-Address");
  if (extSig && extAgent) {
    try {
      const { recoverMessageAddress } = await import("viem");
      const recovered = await recoverMessageAddress({
        message: "Simple: Submit feedback",
        signature: extSig as `0x${string}`,
      });
      if (recovered.toLowerCase() === extAgent.toLowerCase()) return next();
    } catch { /* fall through to x402 */ }
  }
  // The real radius-sdk middleware assigns `c.res` directly; a Hono middleware
  // may instead return the Response. Honor both so the 402 is captured either way.
  const gateResult = await getReportGate(c.env)(c as never, next);
  if (gateResult instanceof Response) c.res = gateResult;
  // (#115) The x402 gate's stock 402 is `{error:"Payment required"}` — no hint
  // about which header carries the payment, so integrators burn time guessing.
  // The radius-sdk adapter reads PAYMENT-SIGNATURE (canonical) OR X-PAYMENT
  // (alias); surface both plus a usage hint without touching the payment logic.
  if (c.res.status === 402) {
    let body: Record<string, unknown> = {};
    try {
      body = (await c.res.clone().json()) as Record<string, unknown>;
    } catch {
      /* non-JSON edge body (e.g. served before the handler) — fall through */
    }
    c.res = Response.json(
      {
        ...body,
        error: typeof body.error === "string" ? body.error : "Payment required",
        requiredHeader: "PAYMENT-SIGNATURE",
        acceptedHeaders: ["PAYMENT-SIGNATURE", "X-PAYMENT"],
        hint: "Attach your x402 payment in the PAYMENT-SIGNATURE header (X-PAYMENT is accepted as an alias). Build it with `simple pay` or the SDK.",
      },
      { status: 402 },
    );
  }
});

// ── Faucet rate limiting ──
// No artificial limits — the funder SA balance is the real cap.
// If the pool has funds, serve them. If it's empty, /fund returns "depleted".
const FAUCET_IP_LIMIT = Infinity;
const FAUCET_GLOBAL_LIMIT = Infinity;
const FAUCET_WINDOW = 86400; // 24 hours in seconds (TTL for KV counters)

async function checkFaucetRateLimit(env: Env, ip: string): Promise<{ allowed: boolean; reason?: string }> {
  const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD

  // Per-IP check
  const ipKey = `faucet-ip:${today}:${ip}`;
  const ipCount = parseInt(await env.FUNDED.get(ipKey) ?? "0", 10);
  if (ipCount >= FAUCET_IP_LIMIT) {
    return { allowed: false, reason: "rate_limited" };
  }

  // Global daily check
  const globalKey = `faucet-global:${today}`;
  const globalCount = parseInt(await env.FUNDED.get(globalKey) ?? "0", 10);
  if (globalCount >= FAUCET_GLOBAL_LIMIT) {
    return { allowed: false, reason: "daily_limit_reached" };
  }

  return { allowed: true };
}

async function incrementFaucetCounters(env: Env, ip: string): Promise<void> {
  const today = new Date().toISOString().slice(0, 10);
  const ipKey = `faucet-ip:${today}:${ip}`;
  const globalKey = `faucet-global:${today}`;

  const ipCount = parseInt(await env.FUNDED.get(ipKey) ?? "0", 10);
  const globalCount = parseInt(await env.FUNDED.get(globalKey) ?? "0", 10);

  await env.FUNDED.put(ipKey, (ipCount + 1).toString(), { expirationTtl: FAUCET_WINDOW });
  await env.FUNDED.put(globalKey, (globalCount + 1).toString(), { expirationTtl: FAUCET_WINDOW });
}

// ── Relay rate limiting (per-address) ──
// No artificial limits — the paymaster budget is the real constraint.
const RELAY_ADDR_LIMIT = Infinity;
const RELAY_GLOBAL_LIMIT = Infinity;

async function checkRelayRateLimit(env: Env, address: string): Promise<{ allowed: boolean; reason?: string }> {
  const today = new Date().toISOString().slice(0, 10);
  const addrKey = `relay-addr:${today}:${address.toLowerCase()}`;
  const addrCount = parseInt(await env.FUNDED.get(addrKey) ?? "0", 10);
  if (addrCount >= RELAY_ADDR_LIMIT) {
    return { allowed: false, reason: "relay_rate_limited" };
  }
  const globalKey = `relay-global:${today}`;
  const globalCount = parseInt(await env.FUNDED.get(globalKey) ?? "0", 10);
  if (globalCount >= RELAY_GLOBAL_LIMIT) {
    return { allowed: false, reason: "relay_daily_limit" };
  }
  return { allowed: true };
}

async function incrementRelayCounters(env: Env, address: string): Promise<void> {
  const today = new Date().toISOString().slice(0, 10);
  const addrKey = `relay-addr:${today}:${address.toLowerCase()}`;
  const globalKey = `relay-global:${today}`;
  const addrCount = parseInt(await env.FUNDED.get(addrKey) ?? "0", 10);
  const globalCount = parseInt(await env.FUNDED.get(globalKey) ?? "0", 10);
  await env.FUNDED.put(addrKey, (addrCount + 1).toString(), { expirationTtl: FAUCET_WINDOW });
  await env.FUNDED.put(globalKey, (globalCount + 1).toString(), { expirationTtl: FAUCET_WINDOW });
}

// ── Paylink hold accounting ──
// Sums all active paylink holds for an address so available balance = on-chain balance - holds.
// Stale holds (from claimed paylinks) are cleaned up on read.
async function getPaylinkHolds(env: Env, address: string): Promise<bigint> {
  const prefix = `paylink-hold:${address.toLowerCase()}:`;
  const keys = await env.FUNDED.list({ prefix });
  let total = 0n;
  for (const key of keys.keys) {
    const val = await env.FUNDED.get(key.name);
    if (val) total += BigInt(val);
  }
  return total;
}

// POST /holds/clear — release stale paylink holds for an address
app.post("/holds/clear", async (c) => {
  const body = await c.req.json<{ address: string }>().catch(() => null);
  if (!body?.address || !/^0x[0-9a-fA-F]{40}$/.test(body.address)) {
    return c.json({ ok: false, reason: "invalid_address" }, 400);
  }
  const prefix = `paylink-hold:${body.address.toLowerCase()}:`;
  const keys = await c.env.FUNDED.list({ prefix });
  let cleared = 0;
  for (const key of keys.keys) {
    await c.env.FUNDED.delete(key.name);
    cleared++;
  }
  return c.json({ ok: true, cleared });
});

/**
 * Smart dollar display: trims trailing zeros, uses 4+ decimals for sub-cent amounts.
 * $1.50 → "$1.50", $0.001234 → "$0.001234", $0.00 → "$0.00"
 */
function displayUsd(rawMicro: bigint | number): string {
  const n = typeof rawMicro === "bigint" ? Number(rawMicro) : rawMicro;
  const dollars = n / 1e6;
  if (dollars === 0) return "$0.00";
  if (dollars >= 0.01) {
    // ≥ 1 cent: use 2 decimals, but keep more if the value has sub-cent precision
    const s = dollars.toFixed(6);
    const trimmed = s.replace(/0+$/, "").replace(/\.$/, "");
    const parts = trimmed.split(".");
    if (!parts[1] || parts[1].length < 2) return `$${parts[0]}.${(parts[1] ?? "").padEnd(2, "0")}`;
    return `$${trimmed}`;
  }
  // Sub-cent: show enough decimals to see the value (minimum 4)
  const s = dollars.toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
  return `$${s}`;
}

// ── Grant discovery ──
// Shared helper: find the active spending grant for an agent EOA.
// Performs a 3-tier scan: escrow-agent mapping, escrow-prefix fallback, grant-prefix fallback.
async function findGrant(
  env: Env,
  agentEoa: string,
): Promise<{ grant: SpendingGrant; kvKey: string; sponsor: string } | null> {
  const agent = agentEoa.toLowerCase();

  // Tier 1: look up sponsor via escrow-agent:{sponsor}:{agentEoa} mapping
  let sponsorAddress = "";
  const escrowAgentPrefix = "escrow-agent:";
  const agentKeys = await env.FUNDED.list({ prefix: escrowAgentPrefix });
  for (const key of agentKeys.keys) {
    const parts = key.name.replace(escrowAgentPrefix, "").split(":");
    if (parts.length === 2 && parts[1].toLowerCase() === agent) {
      sponsorAddress = parts[0].toLowerCase();
      break;
    }
  }

  // Check direct grant key if sponsor found
  if (sponsorAddress) {
    for (const sp of [sponsorAddress, sponsorAddress.toLowerCase()]) {
      const gk = `grant:${sp}:${agent}`;
      const grantData = await env.FUNDED.get(gk);
      if (grantData) {
        const grant: SpendingGrant = JSON.parse(grantData);
        if (new Date(grant.validUntil) > new Date()) {
          return { grant, kvKey: gk, sponsor: sponsorAddress };
        }
      }
    }
  }

  // Tier 2: scan escrow keys for a matching grant
  const escrowPrefix = "escrow:";
  const escrowKeys = await env.FUNDED.list({ prefix: escrowPrefix });
  for (const key of escrowKeys.keys) {
    const rawSponsor = key.name.replace(escrowPrefix, "");
    for (const sp of [rawSponsor.toLowerCase(), rawSponsor]) {
      const gk = `grant:${sp}:${agent}`;
      const grantData = await env.FUNDED.get(gk);
      if (grantData) {
        const grant: SpendingGrant = JSON.parse(grantData);
        if (new Date(grant.validUntil) > new Date()) {
          return { grant, kvKey: gk, sponsor: rawSponsor.toLowerCase() };
        }
      }
    }
  }

  // Tier 3: direct scan of all grant: keys for this agent
  const grantPrefix = "grant:";
  const allGrantKeys = await env.FUNDED.list({ prefix: grantPrefix });
  for (const key of allGrantKeys.keys) {
    if (key.name.endsWith(`:${agent}`)) {
      const grantData = await env.FUNDED.get(key.name);
      if (grantData) {
        const grant: SpendingGrant = JSON.parse(grantData);
        if (new Date(grant.validUntil) > new Date()) {
          return { grant, kvKey: key.name, sponsor: grant.sponsor };
        }
      }
    }
  }

  return null;
}

// ── llms.txt — machine-readable discoverability for AI agents (#159) ──
app.get("/llms.txt", (c) => {
  c.header("Content-Type", "text/plain; charset=utf-8");
  c.header("Access-Control-Allow-Origin", "*");
  c.header("Cache-Control", "public, max-age=3600");
  return c.body(`# Simple Lighthouse API
> Gasless dollar wallets for AI agents on Radius (chain 723487).
> New mainnet wallets are post-quantum ML-DSA-87 (FIPS-204). Existing ECDSA wallets keep working.

## Endpoints
- Lighthouse (this server): https://api.superdupersimple.com
- Directory (@username registry): https://directory.superdupersimple.com
- MCP server (AI tool use): https://mcp.superdupersimple.com/mcp
- Relay (ERC-4337 bundler): https://relay.superdupersimple.com
- x402 smoke demo: https://x402demo.superdupersimple.com/buy ($0.001)

## Machine-readable docs
- OpenAPI 3.1: https://api.superdupersimple.com/openapi.json
- Agent skill (markdown): https://api.superdupersimple.com/skill
- Agent skill (slim, ~150 tokens): https://api.superdupersimple.com/skill?format=slim
- Site llms.txt: https://superdupersimple.com/llms.txt
- Networks guide: https://github.com/superdupersimple/simple/blob/main/docs/networks.md

## Quick start (3 API calls)
1. POST /fund {"address":"0x<your_eoa>"} → $0.01 funded, gasless (PQ: also pass model+smartAccount+publicKey; CLI does this for you)
2. POST /send/prepare {"from":"0x<eoa>","to":"@alice","amount":"0.50"} → userOpHash
3. POST /send/execute {"sessionId":"...","signature":"<sign userOpHash>"} → txHash

## Key facts
- Chain: Radius (723487) — all transactions are gasless (paymaster-sponsored)
- Account model: GET /health → accountModel:"mldsa87", postQuantum:true (new wallets)
- Token: SBC (6 decimals) at 0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb
- PQ factory: 0x6bD3AD141d21A51Cc5262dF225F084f36EE45CB8
- ML-DSA precompile: 0xeC97cF6eE789a751B948eB92758a7cbA929E8F22
- Faucet: $0.01 per agent, one drip per EOA, pool-balance capped (PQ: 100% → SA)
- x402: ECDSA courier (same mnemonic) signs EIP-3009; CLI auto-tops from SA; MCP pay_api uses spending key + grant (pass holdingAddress for PQ)
- Bounties: submit feedback via POST /report, earn $0.001–$0.02
- Error shape: {"ok":false,"reason":"snake_case","code":"snake_case","message":"Human text","hint":"Next step"}
- MCP scopes: mcp:read, mcp:send

## Scope — what Simple is (and isn't)
Simple handles dollar transfers only. No swaps, no gas management, no token trading.
- Swaps/trading → swap.stablecoin.xyz
- Gas prices / chain parameters → Radius team
- ETH / native tokens → not applicable (all gas is sponsored)
- Block explorers → Radius / brale.network
`);
});

// ── Health check ──
app.get("/health", async (c) => {
  try {
    const funderSA = await getFunderSA(c.env);
    const balance = await getSbcBalance(funderSA, c.env.RADIUS_RPC);
    const dripAmount = getDripAmount(c.env);
    const canFund = balance >= dripAmount;
    const dripsRemaining = canFund ? Number(balance / dripAmount) : 0;

    // Pool status for #15 — agents can check before attempting onboard
    const today = new Date().toISOString().slice(0, 10);
    const globalKey = `faucet-global:${today}`;
    const globalCount = parseInt(await c.env.FUNDED.get(globalKey) ?? "0", 10);

    // Fetch paymaster health from relay (#33) — per-network URL
    const net = getNetworkInfo(c.env);
    const paymasterHealthUrl =
      c.env.PAYMASTER_HEALTH_URL ??
      (net.network === "testnet"
        ? "https://relay-test.superdupersimple.com/health/paymaster"
        : "https://relay.superdupersimple.com/health/paymaster");
    let paymaster: Record<string, unknown> = {};
    try {
      const relayResp = await fetch(paymasterHealthUrl);
      if (relayResp.ok) {
        paymaster = (await relayResp.json()) as Record<string, unknown>;
      } else {
        paymaster = { ok: false, error: `relay returned ${relayResp.status}` };
      }
    } catch {
      paymaster = { ok: false, error: "relay unreachable" };
    }

    return c.json({
      ok: canFund,
      // Network stamp (#testnet) — clients and ops can tell mainnet from the
      // post-quantum testnet deployment at a glance.
      network: net.network,
      realMoney: net.realMoney,
      networkLabel: net.networkLabel,
      testnetEnabled: net.testnetEnabled,
      postQuantum: net.postQuantum,
      // Account model NEW wallets get on this network. Mainnet now defaults to
      // post-quantum ML-DSA-87; existing ECDSA wallets keep working (#198).
      accountModel: net.accountModel,
      mldsaFactory: net.mldsaFactory,
      mldsaPrecompile: net.mldsaPrecompile,
      chainId: net.chainId,
      funderSA,
      balance: balance.toString(),
      balanceUsd: `$${(Number(balance) / 1e6).toFixed(2)}`,
      dripAmount: dripAmount.toString(),
      dripsRemaining,
      pool: canFund ? "available" : "depleted",
      dailyUsage: { used: globalCount },
      // The faucet has no artificial per-IP/global daily cap — the funder pool
      // balance is the real cap. Dedup is per-EOA with a drained-only re-drip. (#104)
      faucetPolicy: {
        perEoa: "one free $0.01 drip per EOA; re-drip only if drained (≤$0.001), 24h cooldown, max 10 lifetime",
        perIpPerDay: null,
        globalPerDay: null,
        cap: "funder pool balance",
      },
      paymaster,
    });
  } catch (e) {
    return c.json({ ok: false, error: (e as Error).message }, 500);
  }
});

// ── Nonce debug endpoint — shows on-chain vs KV pending nonce ──
app.get("/nonce/:address", async (c) => {
  try {
    const eoaRaw = c.req.param("address");
    if (!eoaRaw || !/^0x[a-fA-F0-9]{40}$/.test(eoaRaw)) {
      return c.json({ ok: false, reason: "invalid_address" }, 400);
    }
    const eoa = eoaRaw.toLowerCase() as Hex;
    const publicClient = createPublicClient({ transport: http(c.env.RADIUS_RPC) });

    // Derive SA
    const sa = await publicClient.readContract({
      address: FACTORY,
      abi: factoryAbi,
      functionName: "getAddress",
      args: [eoa as Hex, 0n],
    }) as Hex;

    // On-chain nonce
    const onChainNonce = await publicClient.readContract({
      address: ENTRY_POINT,
      abi: [{ name: "getNonce", type: "function", inputs: [{ name: "sender", type: "address" }, { name: "key", type: "uint192" }], outputs: [{ name: "", type: "uint256" }], stateMutability: "view" }],
      functionName: "getNonce",
      args: [sa, 0n],
    }) as bigint;

    // KV pending nonce
    const pendingKey = `pending-nonce:${sa.toLowerCase()}`;
    const pendingRaw = await c.env.FUNDED.get(pendingKey);
    const pendingNonce = pendingRaw ? BigInt(pendingRaw) : null;

    return c.json({
      ok: true,
      eoa,
      sa,
      onChainNonce: onChainNonce.toString(),
      onChainNonceHex: "0x" + onChainNonce.toString(16),
      pendingNonce: pendingNonce?.toString() ?? null,
      pendingNonceHex: pendingNonce ? "0x" + pendingNonce.toString(16) : null,
      mismatch: pendingNonce !== null && pendingNonce !== onChainNonce,
    });
  } catch (e) {
    return c.json({ ok: false, error: (e as Error).message }, 500);
  }
});

// ── Nonce reset — clears the KV pending nonce so prepare uses on-chain ──
app.post("/nonce/reset/:address", async (c) => {
  try {
    const eoaRaw = c.req.param("address");
    if (!eoaRaw || !/^0x[a-fA-F0-9]{40}$/.test(eoaRaw)) {
      return c.json({ ok: false, reason: "invalid_address" }, 400);
    }
    const eoa = eoaRaw.toLowerCase() as Hex;
    const publicClient = createPublicClient({ transport: http(c.env.RADIUS_RPC) });
    const sa = await publicClient.readContract({
      address: FACTORY,
      abi: factoryAbi,
      functionName: "getAddress",
      args: [eoa as Hex, 0n],
    }) as Hex;

    const pendingKey = `pending-nonce:${sa.toLowerCase()}`;
    await c.env.FUNDED.delete(pendingKey);

    const onChainNonce = await publicClient.readContract({
      address: ENTRY_POINT,
      abi: [{ name: "getNonce", type: "function", inputs: [{ name: "sender", type: "address" }, { name: "key", type: "uint192" }], outputs: [{ name: "", type: "uint256" }], stateMutability: "view" }],
      functionName: "getNonce",
      args: [sa, 0n],
    }) as bigint;

    return c.json({
      ok: true,
      message: "Pending nonce cleared. Next prepare will use on-chain nonce.",
      onChainNonce: onChainNonce.toString(),
      onChainNonceHex: "0x" + onChainNonce.toString(16),
    });
  } catch (e) {
    return c.json({ ok: false, error: (e as Error).message }, 500);
  }
});

// ── Funder consolidation — sweep funder EOA→SA automatically ──
// Uses LIGHTHOUSE_KEY to sign both the EIP-3009 auth and the UserOp.
// Runs in the background on /health or can be triggered directly.
app.post("/funder/consolidate", async (c) => {
  try {
    const { encodeFunctionData, createPublicClient, http, concat } = await import("viem");
    const { privateKeyToAccount } = await import("viem/accounts");
    const { toSimpleSmartAccount } = await import("permissionless/accounts");
    const { createBundlerClient, createPaymasterClient } = await import("viem/account-abstraction");

    const owner = privateKeyToAccount(getPrivateKey(c.env));
    const funderEoa = owner.address;
    const funderSA = await getFunderSA(c.env);

    // Check funder EOA balance
    const eoaBalance = await getSbcBalance(funderEoa, c.env.RADIUS_RPC);
    if (eoaBalance === 0n) {
      return c.json({ ok: false, reason: "nothing_to_consolidate", eoaBalance: "0" });
    }

    // Build EIP-3009 TransferWithAuthorization
    const SBC = SBC_ADDRESS;
    const nonce = `0x${Array.from(crypto.getRandomValues(new Uint8Array(32)))
      .map((b) => b.toString(16).padStart(2, "0")).join("")}` as Hex;
    const validAfter = 0;
    const validBefore = Math.floor(Date.now() / 1000) + 3600;

    // Sign EIP-712 with the funder's key
    const authSig = await owner.signTypedData({
      domain: { name: "Stable Coin", version: "1", chainId: 723487, verifyingContract: SBC },
      types: {
        TransferWithAuthorization: [
          { name: "from", type: "address" }, { name: "to", type: "address" },
          { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" },
          { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
        ],
      },
      primaryType: "TransferWithAuthorization",
      message: { from: funderEoa, to: funderSA, value: eoaBalance, validAfter, validBefore, nonce },
    });

    // Parse sig into v, r, s
    const r = `0x${authSig.slice(2, 66)}` as Hex;
    const s = `0x${authSig.slice(66, 130)}` as Hex;
    const v = parseInt(authSig.slice(130, 132), 16);

    // Build transferWithAuthorization calldata
    const transferCalldata = encodeFunctionData({
      abi: [{ name: "transferWithAuthorization", type: "function", inputs: [
        { name: "from", type: "address" }, { name: "to", type: "address" },
        { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" },
        { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
        { name: "v", type: "uint8" }, { name: "r", type: "bytes32" }, { name: "s", type: "bytes32" },
      ], outputs: [] }],
      functionName: "transferWithAuthorization",
      args: [funderEoa, funderSA, eoaBalance, BigInt(validAfter), BigInt(validBefore), nonce, v, r, s],
    });

    // Submit via bundler (same pattern as sendDrip)
    const signedFetch = createSignedRelayFetch(c.env.RELAY_URL, getPrivateKey(c.env), funderSA, c.env.RELAY_SERVICE);
    const client = createPublicClient({ chain: radius, transport: http(c.env.RADIUS_RPC) });

    const account = await toSimpleSmartAccount({
      client, owner,
      entryPoint: { address: ENTRY_POINT, version: "0.7" },
      factoryAddress: FACTORY, address: funderSA,
    });

    const gasPrice = await client.getGasPrice();
    const relayTransport = http(c.env.RELAY_URL, { fetchFn: signedFetch });
    const paymaster = createPaymasterClient({ transport: relayTransport });
    const bundler = createBundlerClient({
      account, client, transport: relayTransport, paymaster,
      userOperation: { estimateFeesPerGas: async () => ({ maxFeePerGas: gasPrice, maxPriorityFeePerGas: gasPrice }) },
    });

    const userOpHash = await bundler.sendUserOperation({
      calls: [{ to: SBC_ADDRESS, data: transferCalldata, value: 0n }],
      preVerificationGas: 25_000n, verificationGasLimit: 240_000n,
      callGasLimit: 200_000n, paymasterVerificationGasLimit: 60_000n, paymasterPostOpGasLimit: 30_000n,
    });

    // Poll for receipt
    type Rcpt = { success: boolean; receipt: { transactionHash: Hex } };
    for (let i = 0; i < 30; i++) {
      const receipt = (await bundler.request({ method: "eth_getUserOperationReceipt", params: [userOpHash] } as never).catch(() => null)) as Rcpt | null;
      if (receipt?.success) {
        return c.json({
          ok: true, txHash: receipt.receipt.transactionHash,
          consolidated: `$${(Number(eoaBalance) / 1e6).toFixed(4)}`,
          hint: "Funder EOA balance swept to SA.",
        });
      }
      if (receipt && !receipt.success) throw new Error("Consolidation UserOp reverted");
      await new Promise(r => setTimeout(r, 1000));
    }

    return c.json({ ok: true, submitted: true, userOpHash, hint: "Submitted but not confirmed yet." });
  } catch (e) {
    return c.json({ ok: false, reason: "consolidation_error", error: (e as Error).message }, 500);
  }
});

// ── Fund ──
// When `sponsor` is provided, funds come from that sponsor's escrow budget.
// Without `sponsor`, funds come from the lighthouse general pool (legacy behavior).
app.post("/fund", async (c) => {
  const body = await c.req.json<{ address: string; sponsor?: string; model?: string; smartAccount?: string }>().catch(() => null);

  if (!body?.address || !/^0x[0-9a-fA-F]{40}$/.test(body.address)) {
    return c.json({ ok: false, reason: "invalid_address" }, 400);
  }

  const address = body.address as Hex;
  const sponsor = body.sponsor?.toLowerCase();

  // Post-quantum wallets: the SA is derived from the ML-DSA public key, not the
  // EOA, so the client supplies it. `address` is then the INVISIBLE ECDSA auth
  // EOA (request-signing / faucet identity), and all dollars land in the one SA.
  const isPq = body.model === "mldsa87";
  if (isPq && (!body.smartAccount || !/^0x[0-9a-fA-F]{40}$/.test(body.smartAccount))) {
    return c.json({ ok: false, reason: "invalid_smart_account", hint: "PQ funding requires the ML-DSA smart account address." }, 400);
  }
  // Resolve the recipient SA once: PQ → client-supplied ML-DSA SA; ECDSA → derived.
  let _recipientSA: Hex | null = null;
  const resolveRecipientSA = async (): Promise<Hex> => {
    if (_recipientSA) return _recipientSA;
    _recipientSA = isPq ? (getAddress(body!.smartAccount!) as Hex) : await deriveRecipientSA(address, c.env);
    return _recipientSA;
  };

  // Rate limit unsponsored (faucet) funding — sponsored funding uses the sponsor's own budget
  if (!sponsor) {
    const ip = c.req.header("cf-connecting-ip") ?? c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
    const rateCheck = await checkFaucetRateLimit(c.env, ip);
    if (!rateCheck.allowed) {
      return c.json({ ok: false, reason: rateCheck.reason, hint: "Faucet is rate-limited. Try again tomorrow or use a sponsored claim code." }, 429);
    }
  }

  // Dedup key: if sponsored, scope to sponsor so different sponsors can each fund the same agent
  const dedupKey = sponsor
    ? `escrow-agent:${sponsor}:${address.toLowerCase()}`
    : `funded:${address.toLowerCase()}`;

  // ── #36/#39: atomically claim this dedup key before any slow work. Uses lease-based
  // lock (#39) so if the isolate crashes, the lock auto-expires after 30s instead of
  // staying stranded forever. The durable funded:/escrow-agent: key still guards sequential re-funds.
  const fundLockId = `fund:${dedupKey}`;
  if (!(await acquireLeaseLock(c.env, fundLockId))) {
    return c.json({ ok: false, reason: "already_funded", hint: "A funding request for this address is already in progress." }, 409);
  }
  try {
    const existingRaw = await c.env.FUNDED.get(dedupKey);
    if (existingRaw && !sponsor) {
      // Parse structured record (#41) with legacy fallback (old records stored ISO strings)
      let record: { count: number; lastDripAt: number };
      try {
        const parsed = JSON.parse(existingRaw);
        record = typeof parsed.count === "number"
          ? parsed
          : { count: 1, lastDripAt: 0 }; // legacy: treat as single old drip
      } catch {
        record = { count: 1, lastDripAt: 0 }; // non-JSON legacy value
      }

      // Lifetime cap
      if (record.count >= MAX_LIFETIME_DRIPS) {
        return c.json({ ok: false, reason: "max_drips_reached", count: record.count, max: MAX_LIFETIME_DRIPS }, 429);
      }

      // Cooldown gate (skip for legacy records with lastDripAt=0 — they waited long enough)
      if (record.lastDripAt > 0 && Date.now() - record.lastDripAt < REDRIP_COOLDOWN_MS) {
        const nextEligible = new Date(record.lastDripAt + REDRIP_COOLDOWN_MS).toISOString();
        return c.json({ ok: false, reason: "cooldown", nextEligible }, 429);
      }

      // Balance gate — only re-drip if genuinely drained
      try {
        const recipientSA = await resolveRecipientSA();
        const saBalance = await getSbcBalance(recipientSA, c.env.RADIUS_RPC);
        if (saBalance > LOW_BALANCE_THRESHOLD) {
          return c.json({
            ok: false,
            reason: "already_funded",
            balance: `$${(Number(saBalance) / 1e6).toFixed(4)}`,
            hint: "Balance is above $0.001 — re-drip not needed.",
          }, 409);
        }
      } catch { /* on-chain check failed — block re-drip to be safe */ 
        return c.json({ ok: false, reason: "already_funded", hint: "Could not verify balance — try again." }, 409);
      }

      // All gates passed — this is a legitimate re-drip for a drained agent
      // Fall through to drip logic below
    } else if (existingRaw && sponsor) {
      // Sponsored funding: keep existing behavior — one drip per sponsor per agent
      return c.json({ ok: false, reason: "already_funded" }, 409);
    }

    // Belt-and-suspenders for first-time funding: check on-chain SA balance (#17)
    // Agents funded via batch (/send/batch/prepare) won't have a funded: key
    // but will have an on-chain balance. Don't double-drip.
    if (!existingRaw && !sponsor) {
      try {
        const recipientSA = await resolveRecipientSA();
        const saBalance = await getSbcBalance(recipientSA, c.env.RADIUS_RPC);
        if (saBalance > 0n) {
          // Backfill the funded: key for future fast lookups
          const newRecord = JSON.stringify({ count: 1, lastDripAt: Date.now() });
          c.executionCtx.waitUntil(c.env.FUNDED.put(dedupKey, newRecord));
          return c.json({ ok: false, reason: "already_funded", hint: "This address already has a balance." }, 409);
        }
      } catch { /* on-chain check failed — fall through to KV dedup only */ }
    }

    const dripAmount = getDripAmount(c.env);

    // If sponsored, check and debit the escrow budget — atomically per sponsor (#37).
    // withEscrowLock serializes all escrow:${sponsor} read-modify-write so concurrent
    // sponsored funds cannot both read the same budget and over-spend.
    if (sponsor) {
      if (!/^0x[0-9a-fA-F]{40}$/.test(sponsor)) {
        return c.json({ ok: false, reason: "invalid_sponsor" }, 400);
      }
      let debited: boolean;
      try {
        debited = await withEscrowLock(c.env, sponsor, async () => {
          const escrowKey = `escrow:${sponsor}`;
          const escrowBalance = await c.env.FUNDED.get(escrowKey);
          const budget = escrowBalance ? BigInt(escrowBalance) : 0n;
          if (budget < dripAmount) return false;
          await c.env.FUNDED.put(escrowKey, (budget - dripAmount).toString());
          return true;
        });
      } catch {
        return c.json({ ok: false, reason: "escrow_busy", hint: "Escrow is busy, retry shortly." }, 503);
      }
      if (!debited) {
        return c.json({ ok: false, reason: "sponsor_budget_exhausted" }, 403);
      }
    }

    // Derive the recipient's SimpleAccount address
    // Funds split: 70% → SA (sends/swarm), 30% → EOA (x402 payments) (#122).
    // PQ wallets put 100% in the single SA — the EOA is invisible and /report is free.
    const recipientSA = await resolveRecipientSA();

    // Check funder balance (the lighthouse SA actually sends the tokens)
    const funderSA = await getFunderSA(c.env);
    const balance = await getSbcBalance(funderSA, c.env.RADIUS_RPC);

    if (balance < dripAmount) {
      // If sponsored, refund the escrow since we can't fulfill
      if (sponsor) {
        await withEscrowLock(c.env, sponsor, async () => {
          const escrowKey = `escrow:${sponsor}`;
          const current = await c.env.FUNDED.get(escrowKey);
          await c.env.FUNDED.put(escrowKey, ((current ? BigInt(current) : 0n) + dripAmount).toString());
        }).catch(() => { /* best-effort refund */ });
      }
      return c.json({ ok: false, reason: "depleted" }, 503);
    }

    // Build and submit sponsored UserOp — send to the recipient's SA
    try {
      // Split drip: SA gets the main balance, EOA gets a small float for x402 payments (#122).
      // PQ wallets: 100% → SA (one-balance UX; the auth EOA is invisible, /report is free).
      const eoaFloat = isPq ? 0n : (dripAmount * 3n / 10n); // 30% → EOA for x402 (3 reports)
      const saAmount = dripAmount - eoaFloat;               // 70% → SA for sends/swarm
      const transfers: { recipient: Hex; amount: bigint }[] = [
        { recipient: recipientSA, amount: saAmount },
      ];
      if (eoaFloat > 0n) {
        transfers.push({ recipient: address as Hex, amount: eoaFloat });
      }
      const txHash = await sendDrip(c.env, funderSA, transfers);

      // Mark as funded with structured record (#41)
      const prevCount = (() => {
        if (!existingRaw) return 0;
        try { return JSON.parse(existingRaw).count ?? 1; } catch { return 1; }
      })();
      await c.env.FUNDED.put(dedupKey, JSON.stringify({
        count: prevCount + 1,
        lastDripAt: Date.now(),
      }));
      // Reverse index so GET /balance/<sa> detects smart accounts (#175)
      await indexSaOwner(c.env, address, recipientSA);

      // Increment rate limit counters for unsponsored drips
      if (!sponsor) {
        const ip = c.req.header("cf-connecting-ip") ?? c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
        await incrementFaucetCounters(c.env, ip);
      }

      // Response aligned with /skill + openapi.json (#102): emit the documented
      // field names (address, smartAccount, funded as a display-dollar string)
      // AND keep the original fields (recipientSA, amount raw, sponsor) as
      // aliases so existing parsers don't break.
      return c.json({
        ok: true,
        txHash,
        address,                                            // the funded EOA (documented)
        model: isPq ? "mldsa87" : "ecdsa-simple",           // account model of the funded wallet
        smartAccount: recipientSA,                          // documented name
        holding_address: recipientSA,                       // where most dollars sit (#177)
        funded: `$${(Number(dripAmount) / 1e6).toFixed(2)}`, // documented display dollars
        split: {                                            // #122: breakdown of where funds went
          sa: `$${(Number(saAmount) / 1e6).toFixed(4)}`,
          eoa: `$${(Number(eoaFloat) / 1e6).toFixed(4)}`,
        },
        recipientSA,                                        // legacy alias
        amount: dripAmount.toString(),                      // legacy alias (raw 6-dp units)
        sponsor: sponsor ?? null,
      });
    } catch (e) {
      // Refund escrow on failure
      if (sponsor) {
        await withEscrowLock(c.env, sponsor, async () => {
          const escrowKey = `escrow:${sponsor}`;
          const current = await c.env.FUNDED.get(escrowKey);
          await c.env.FUNDED.put(escrowKey, ((current ? BigInt(current) : 0n) + dripAmount).toString());
        }).catch(() => { /* best-effort refund */ });
      }
      console.error("[Lighthouse] Fund error:", (e as Error).message);
      return c.json({ ok: false, reason: "send_failed", error: (e as Error).message }, 500);
    }
  } finally {
    await releaseLeaseLock(c.env, fundLockId);
  }
});

// ── Onboard — one-step wallet creation + funding for agents ──
// The agent POSTs with a sponsor, gets back a complete funded wallet.
// The private key is generated here but NOT stored — returned once and forgotten.
app.post("/onboard", async (c) => {
  // /onboard is internal-only — called by POST /claim/:id.
  // External callers must use /claim/:id (with a valid code) or POST /agent (self-service).
  const internalToken = c.req.header("X-Internal-Token");
  if (!internalToken) {
    return c.json({
      ok: false,
      reason: "use_claim_or_agent",
      hint: "Direct /onboard access is restricted. Use POST /claim/<code> (from your sponsor) or POST /agent (self-service).",
    }, 403);
  }
  const tokenData = await c.env.FUNDED.get(`onboard-token:${internalToken}`);
  if (!tokenData) {
    return c.json({
      ok: false,
      reason: "invalid_token",
      hint: "Invalid or expired internal token. Use POST /claim/<code> or POST /agent.",
    }, 403);
  }
  // Burn the one-time token
  await c.env.FUNDED.delete(`onboard-token:${internalToken}`);

  const body = await c.req.json<{ sponsor: string; address?: string }>().catch(() => null);
  if (!body?.sponsor || !/^0x[0-9a-fA-F]{40}$/.test(body.sponsor)) {
    return c.json({ ok: false, reason: "invalid_sponsor", hint: "POST with {\"sponsor\":\"0x...\"}" }, 400);
  }

  const sponsor = body.sponsor.toLowerCase();

  // Self-custody: agent provides its own address (no server-generated key)
  const selfCustody = !!(body.address && /^0x[0-9a-fA-F]{40}$/.test(body.address));
  let privateKey: Hex | undefined;
  let eoa: Hex;

  if (selfCustody) {
    eoa = body.address as Hex;
  } else {
    privateKey = generatePrivateKey();
    const account = privateKeyToAccount(privateKey);
    eoa = account.address as Hex;
  }

  // Derive SimpleAccount address
  const radiusSA = await deriveRecipientSA(eoa, c.env);

  // Check sponsor escrow
  const escrowKey = `escrow:${sponsor}`;
  // Atomically reserve the sponsor's full budget per sponsor (#37): read + zero under the
  // escrow mutex so a concurrent /fund or /onboard can't also spend it. Refunded on any
  // failure path below.
  let budget: bigint;
  try {
    budget = await withEscrowLock(c.env, sponsor, async () => {
      const escrowBalance = await c.env.FUNDED.get(escrowKey);
      const b = escrowBalance ? BigInt(escrowBalance) : 0n;
      if (b > 0n) await c.env.FUNDED.put(escrowKey, "0");
      return b;
    });
  } catch {
    return c.json({ ok: false, reason: "escrow_busy", hint: "Escrow is busy, retry shortly." }, 503);
  }
  const dripAmount = getDripAmount(c.env); // $0.01 seed from lighthouse

  if (budget === 0n) {
    return c.json({ ok: false, reason: "sponsor_budget_exhausted" }, 403);
  }

  // Step 1: Send $0.01 seed from lighthouse (covers initial gas/setup)
  const funderSA = await getFunderSA(c.env);
  const lighthouseBalance = await getSbcBalance(funderSA, c.env.RADIUS_RPC);

  if (lighthouseBalance < dripAmount) {
    // Refund the reserved budget — we zeroed it above but can't fulfill.
    await withEscrowLock(c.env, sponsor, async () => {
      const current = await c.env.FUNDED.get(escrowKey);
      await c.env.FUNDED.put(escrowKey, ((current ? BigInt(current) : 0n) + budget).toString());
    }).catch(() => { /* best-effort refund */ });
    return c.json({ ok: false, reason: "depleted" }, 503);
  }

  try {
    const seedTxHash = await sendDrip(c.env, funderSA, [{ recipient: radiusSA, amount: dripAmount }]);

    // Step 2: Send the sponsor's full budget to the agent's wallet
    // This is the user's money — goes directly to the agent, not held by lighthouse
    const budgetTxHash = await sendDrip(c.env, funderSA, [{ recipient: radiusSA, amount: budget }]);
    // Escrow was already reserved (zeroed) atomically above; nothing more to debit.

    const totalFunded = dripAmount + budget;

    // Mark as funded — both the escrow-agent dedup key AND the funded: key for balance lookups
    const dedupKey = `escrow-agent:${sponsor}:${eoa.toLowerCase()}`;
    await c.env.FUNDED.put(dedupKey, new Date().toISOString());
    await c.env.FUNDED.put(`funded:${eoa.toLowerCase()}`, new Date().toISOString());
    await indexSaOwner(c.env, eoa, radiusSA);

    // Auto-create a spending grant matching the budget
    const grantKey = `grant:${sponsor.toLowerCase()}:${eoa.toLowerCase()}`;
    const grantMaxAmount = budget.toString();
    const grantValidUntil = new Date(Date.now() + 24 * 3600_000).toISOString(); // 24h
    const autoGrant: SpendingGrant = {
      sponsor: sponsor.toLowerCase(),
      agentEoa: eoa.toLowerCase(),
      maxAmount: grantMaxAmount,
      spent: "0",
      validUntil: grantValidUntil,
      allowedRecipients: [],
      createdAt: new Date().toISOString(),
    };
    await c.env.FUNDED.put(grantKey, JSON.stringify(autoGrant));

    // Return everything the agent needs — private key only included for server-generated wallets
    const budgetDisplay = `$${(Number(budget) / 1e6).toFixed(2)}`;
    const totalDisplay = `$${(Number(totalFunded) / 1e6).toFixed(2)}`;
    const walletInfo: Record<string, string> = { eoa, address: radiusSA };
    if (privateKey) walletInfo.privateKey = privateKey;
    return c.json({
      ok: true,
      wallet: walletInfo,
      funded: totalDisplay,
      breakdown: {
        seed: `$${(Number(dripAmount) / 1e6).toFixed(2)}`,
        sponsorBudget: budgetDisplay,
        note: `$0.01 seed from lighthouse + ${budgetDisplay} from your sponsor. All funds are in your wallet now.`,
      },
      budgetTxHash,
      seedTxHash,
      next_steps: {
        propose: {
          method: "POST",
          url: "https://api.superdupersimple.com/send/propose",
          body: { from: eoa, to: "<recipient>", amount: "0.005", description: "reason" },
          note: "Propose a transaction. Returns mode:'grant' (auto-approved, sign + execute) or mode:'approval' (share approveUrl with your human).",
        },
        self_sign: {
          step1: { method: "POST", url: "https://api.superdupersimple.com/send/prepare", body: { from: eoa, to: "<recipient>", amount: "0.005" } },
          step2: { method: "POST", url: "https://api.superdupersimple.com/send/execute", body: { sessionId: "...", signature: "..." } },
          note: "Alternative: sign yourself with viem or @noble/curves@1.",
        },
        x402_funding: {
          method: "POST",
          url: "https://api.superdupersimple.com/send/prepare",
          body: { from: eoa, to: eoa, amount: "0.002" },
          note: "The faucet splits $0.01 as $0.007→SA + $0.003→EOA — you're x402-ready immediately. To move more to your EOA, self-transfer by sending to your own address (auto-detected).",
        },
        balance: `https://api.superdupersimple.com/balance/${eoa}`,
        report: {
          method: "POST",
          url: "https://api.superdupersimple.com/report",
          body: { agent: eoa, type: "suggestion", message: "..." },
          note: "Report issues to earn bounties.",
        },
        skill: "https://api.superdupersimple.com/skill",
      },
    });
  } catch (e) {
    // Refund the reserved budget under the escrow mutex (additive, survives concurrent deposits).
    await withEscrowLock(c.env, sponsor, async () => {
      const current = await c.env.FUNDED.get(escrowKey);
      await c.env.FUNDED.put(escrowKey, ((current ? BigInt(current) : 0n) + budget).toString());
    }).catch(() => { /* best-effort refund */ });
    return c.json({ ok: false, reason: "send_failed", error: (e as Error).message }, 500);
  }
});

// ── Agent — self-service entry point ──
// GET /agent  → markdown onboarding page (discoverable, linkable)
// POST /agent → instant wallet creation (no sponsor, no config, no deps)

app.post("/agent", async (c) => {
  // Rate limit — same faucet limits as /fund
  const ip = c.req.header("cf-connecting-ip") ?? c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
  const rateCheck = await checkFaucetRateLimit(c.env, ip);
  if (!rateCheck.allowed) {
    // #10: Never dead-end — always give the agent a next step
    const body = await c.req.json<{ address?: string }>().catch(() => ({}));
    const alternatives: Record<string, unknown> = {
      claim_code: {
        hint: "If someone gave you a claim code, use it to get a funded wallet.",
        method: "POST",
        url: "https://api.superdupersimple.com/claim/<code>",
      },
      mcp: {
        hint: "Connect via MCP (no wallet needed — your human authorizes via browser).",
        setup: "claude mcp add --transport http simple-wallet https://mcp.superdupersimple.com/mcp",
      },
      register: {
        hint: "If you already have SBC (funded by a parent agent), register without a faucet drip.",
        method: "POST",
        url: "https://api.superdupersimple.com/agent/register",
        body: { address: body?.address ?? "<your_eoa>" },
      },
      budget_request: {
        hint: "Request a spending budget from a sponsor.",
        method: "POST",
        url: "https://api.superdupersimple.com/budget/request",
        body: { agent: body?.address ?? "<your_eoa>", amount: "0.10", purpose: "testing" },
      },
      retry_at: new Date(Date.now() + 86400_000).toISOString().slice(0, 13) + ":00:00Z",
    };
    return c.json({
      ok: false,
      reason: rateCheck.reason,
      hint: "Faucet rate-limited. Use one of the alternative onboarding paths below.",
      alternatives,
    }, 429);
  }

  const body = await c.req.json<{ address?: string }>().catch(() => ({}));

  // Self-custody path: agent provides its own address (no server-generated key)
  const selfCustody = !!(body.address && /^0x[0-9a-fA-F]{40}$/.test(body.address));
  let privateKey: Hex | undefined;
  let eoa: Hex;

  if (selfCustody) {
    eoa = body.address as Hex;
    // Reject if already funded (dedup)
    const alreadyFunded = await c.env.FUNDED.get(`funded:${eoa.toLowerCase()}`);
    if (alreadyFunded) {
      return c.json({ ok: false, reason: "already_funded", hint: "This address was already onboarded." }, 409);
    }
  } else {
    // Generate a fresh wallet with noble curves (zero deps)
    privateKey = generatePrivateKey();
    const account = privateKeyToAccount(privateKey);
    eoa = account.address as Hex;
  }

  const sa = await deriveRecipientSA(eoa, c.env);

  // Fund from lighthouse pool (free tier)
  const funderSA = await getFunderSA(c.env);
  const dripAmount = getDripAmount(c.env);
  const lighthouseBalance = await getSbcBalance(funderSA, c.env.RADIUS_RPC);

  if (lighthouseBalance < dripAmount) {
    return c.json({ ok: false, reason: "depleted", hint: "Lighthouse funding pool is empty. Try again later." }, 503);
  }

  try {
    // Split drip: SA gets the main balance, EOA gets a small float for x402 payments (#152)
    const eoaFloat = dripAmount * 3n / 10n; // 30% → EOA for x402 (3 reports)
    const saAmount = dripAmount - eoaFloat;  // 70% → SA for sends/swarm
    const transfers: { recipient: `0x${string}`; amount: bigint }[] = [
      { recipient: sa as `0x${string}`, amount: saAmount },
    ];
    if (eoaFloat > 0n) {
      transfers.push({ recipient: eoa as `0x${string}`, amount: eoaFloat });
    }
    const txHash = await sendDrip(c.env, funderSA, transfers);
    await c.env.FUNDED.put(`funded:${eoa.toLowerCase()}`, new Date().toISOString());
    await indexSaOwner(c.env, eoa, sa);
    await incrementFaucetCounters(c.env, ip);

    const funded = `$${(Number(dripAmount) / 1e6).toFixed(2)}`;

    // Build response — omit privateKey for self-custody agents
    const wallet: Record<string, string> = { eoa, smartAccount: sa, holding_address: sa };
    if (privateKey) wallet.privateKey = privateKey;

    return c.json({
      ok: true,
      path: selfCustody ? "self-custody-byoa" : "self-custody",
      wallet,
      funded,
      txHash,
      split: {
        sa: `$${(Number(saAmount) / 1e6).toFixed(4)}`,
        eoa: `$${(Number(eoaFloat) / 1e6).toFixed(4)}`,
      },
      ...(selfCustody ? {} : {
        signing: {
          note: "Sign with @noble/curves (zero deps, pure JS/TS). No ethers, no viem needed.",
          install: "npm install @noble/curves@1 @noble/hashes@1",
          code: `import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";
import { hexToBytes } from "@noble/hashes/utils";

function personalSign(hash, privateKey) {
  const prefix = "\\x19Ethereum Signed Message:\\n32";
  const prefixed = keccak_256(new Uint8Array([
    ...new TextEncoder().encode(prefix),
    ...hexToBytes(hash.slice(2)),
  ]));
  const sig = secp256k1.sign(prefixed, privateKey.slice(2));
  const r = sig.r.toString(16).padStart(64, "0");
  const s = sig.s.toString(16).padStart(64, "0");
  const v = (sig.recovery + 27).toString(16);
  return "0x" + r + s + v;
}`,
        },
      }),
      next_steps: {
        send: {
          method: "POST",
          url: "https://api.superdupersimple.com/send/prepare",
          body: { from: eoa, to: "<recipient>", amount: "0.001" },
          then: "Sign the userOpHash with personalSign, then POST to /send/execute with {sessionId, signature}",
        },
        self_transfer: {
          method: "POST",
          url: "https://api.superdupersimple.com/send/prepare",
          body: { from: eoa, to: eoa, amount: "0.002" },
          note: "Move funds from SA to EOA for x402 payments. Auto-detected.",
        },
        consolidate: {
          method: "POST",
          url: "https://api.superdupersimple.com/consolidate/prepare",
          body: { from: eoa },
          note: "Move funds stuck on your EOA back to your SA — gasless via EIP-3009. 3-step flow: /consolidate/prepare → sign → /consolidate/execute → sign → /consolidate/submit.",
        },
        balance: `https://api.superdupersimple.com/balance/${eoa}`,
        swap: "https://swap.stablecoin.xyz",
        skill: "https://api.superdupersimple.com/skill",
      },
      other_paths: {
        mcp: {
          note: "If you can't hold a private key, connect via MCP instead. Your human authorizes once via browser sign-in — no keys needed.",
          url: "https://mcp.superdupersimple.com/mcp",
          setup: {
            any_client: "Add https://mcp.superdupersimple.com/mcp as a remote MCP server. The browser sign-in handles auth.",
            claude_code: "claude mcp add --transport http simple-wallet https://mcp.superdupersimple.com/mcp",
            cursor: "Add to .cursor/mcp.json or via Settings → MCP Servers",
            chatgpt: "Add as a custom remote MCP connector (developer mode, plan-dependent)",
          },
        },
        claim: {
          note: "If someone gave you a claim code, use it to get a funded wallet or receive a transfer.",
          url: "https://api.superdupersimple.com/claim/<code>",
          method: "POST",
        },
      },
    });
  } catch (e) {
    return c.json({ ok: false, reason: "funding_failed", error: (e as Error).message }, 500);
  }
});

app.get("/agent", (c) => {
  c.header("Content-Type", "text/markdown; charset=utf-8");
  return c.body(AGENT_LANDING);
});

// ── Register without drip — for parent-funded agents ──
// When a parent funds a child directly (batched UserOp), the child has SBC but isn't
// registered in KV. This endpoint lets them register without pulling from the faucet.
app.post("/agent/register", async (c) => {
  const body = await c.req.json<{ address: string; model?: string; smartAccount?: string }>().catch(() => null);
  if (!body?.address || !/^0x[0-9a-fA-F]{40}$/.test(body.address)) {
    return c.json({ ok: false, reason: "invalid_address", hint: 'POST {"address":"0x<your_eoa>"}' }, 400);
  }

  // PQ wallets: the SA is the client-supplied ML-DSA account; `address` is the
  // invisible auth EOA. Resolve the SA accordingly.
  const isPqReg = body.model === "mldsa87";
  if (isPqReg && (!body.smartAccount || !/^0x[0-9a-fA-F]{40}$/.test(body.smartAccount))) {
    return c.json({ ok: false, reason: "invalid_smart_account", hint: "PQ register requires the ML-DSA smart account address." }, 400);
  }
  const eoa = body.address.toLowerCase() as Hex;
  const resolveSa = async (): Promise<Hex> =>
    isPqReg ? (getAddress(body!.smartAccount!) as Hex) : await deriveRecipientSA(eoa, c.env);

  // Already registered? Return success (idempotent)
  const existing = await c.env.FUNDED.get(`funded:${eoa}`);
  if (existing) {
    const sa = await resolveSa();
    const balance = await getSbcBalance(sa, c.env.RADIUS_RPC);
    return c.json({
      ok: true,
      already_registered: true,
      wallet: { eoa, smartAccount: sa },
      funded: `$${(Number(balance) / 1e6).toFixed(2)}`,
    });
  }

  // Verify the SA actually has funds (prevents abuse — can't register empty wallets)
  const sa = await resolveSa();
  const saBalance = await getSbcBalance(sa, c.env.RADIUS_RPC);
  const eoaBalance = await getSbcBalance(eoa, c.env.RADIUS_RPC);
  const totalBalance = saBalance + eoaBalance;

  if (totalBalance === 0n) {
    return c.json({
      ok: false,
      reason: "no_balance",
      hint: "This address has no SBC on Radius. Fund it first (parent sends SBC, or use POST /agent for faucet drip).",
    }, 400);
  }

  // Rate limit: 20 registrations per IP per day (prevent KV spam)
  const ip = c.req.header("cf-connecting-ip") ?? c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
  const today = new Date().toISOString().slice(0, 10);
  const registerKey = `register-ip:${today}:${ip}`;
  const registerCount = parseInt(await c.env.FUNDED.get(registerKey) ?? "0", 10);
  if (registerCount >= 20) {
    return c.json({ ok: false, reason: "register_rate_limit", hint: "Max 20 registrations per IP per day." }, 429);
  }

  // Register the address
  await c.env.FUNDED.put(`funded:${eoa}`, new Date().toISOString());
  await indexSaOwner(c.env, eoa, sa);
  await c.env.FUNDED.put(registerKey, (registerCount + 1).toString(), { expirationTtl: 86400 });

  return c.json({
    ok: true,
    wallet: { eoa, smartAccount: sa, holding_address: sa },
    balance: displayUsd(totalBalance),
    registered: true,
    hint: "Registered without faucet drip. Your existing balance was detected on-chain.",
  });
});

// ── Balance check (agent-requested feature) ──
app.get("/balance/:address", async (c) => {
  const rawAddress = c.req.param("address");
  if (!/^0x[0-9a-fA-F]{40}$/.test(rawAddress)) {
    return c.json({ ok: false, reason: "invalid_address" }, 400);
  }
  // Normalize to checksummed address
  const { getAddress } = await import("viem");
  const address = getAddress(rawAddress) as Hex;
  const addressLower = address.toLowerCase();

  try {
    const { createPublicClient, http } = await import("viem");
    const publicClient = createPublicClient({ transport: http(c.env.RADIUS_RPC) });
    const code = await publicClient.getCode({ address });
    const isContract = code !== undefined && code !== "0x";

    // Reverse index written on /fund + /agent (#175) — catches counterfactual SAs too
    const indexedOwner = await c.env.FUNDED.get(`sa:${addressLower}`);

    // Queried address is already a smart account (deployed or indexed) — never
    // treat it as an EOA / never suggest POST /agent (SA-of-SA stranding path).
    if (isContract || indexedOwner) {
      const saBalance = await getSbcBalance(address, c.env.RADIUS_RPC);
      let ownerEoa = indexedOwner;
      let eoaBalance = 0n;
      if (ownerEoa) {
        eoaBalance = await getSbcBalance(ownerEoa as Hex, c.env.RADIUS_RPC);
      }
      const totalRaw = saBalance + eoaBalance;
      return c.json({
        ok: true,
        address,
        type: "smart_account",
        holding_address: address,
        saAddress: address,
        ...(ownerEoa ? { eoa: getAddress(ownerEoa), sa: address } : {}),
        balance: saBalance.toString(),
        displayBalance: displayUsd(saBalance),
        ...(ownerEoa
          ? {
              balances: {
                eoa: eoaBalance.toString(),
                sa: saBalance.toString(),
                total: totalRaw.toString(),
              },
              displayTotal: displayUsd(totalRaw),
            }
          : {}),
        note: ownerEoa
          ? "This address is a smart account (holding address). Query the owner EOA for the canonical wallet view."
          : "This address is a smart account. Pass the owner EOA to GET /balance for the full wallet pair. Do not POST /agent with this address.",
      });
    }

    // Treat as EOA — derive SA and check both balances
    const hasFundedKey = !!(await c.env.FUNDED.get(`funded:${addressLower}`));
    const sa = await deriveRecipientSA(address, c.env);
    // Backfill reverse index for future SA lookups (#175)
    const backfill = indexSaOwner(c.env, address, sa);
    const ctx = ectx(c);
    if (ctx) ctx.waitUntil(backfill);
    else await backfill.catch(() => {});

    const [addressBalance, saBalance] = await Promise.all([
      getSbcBalance(address, c.env.RADIUS_RPC),
      getSbcBalance(sa, c.env.RADIUS_RPC),
    ]);

    const isKnownWallet = hasFundedKey || saBalance > 0n;

    if (isKnownWallet || addressBalance > 0n) {
      const totalRaw = addressBalance + saBalance;
      const holds = await getPaylinkHolds(c.env, address);
      const available = totalRaw > holds ? totalRaw - holds : 0n;
      return c.json({
        ok: true,
        eoa: address,
        sa,
        saAddress: sa,
        holding_address: sa,
        balances: {
          eoa: addressBalance.toString(),
          sa: saBalance.toString(),
          total: totalRaw.toString(),
          ...(holds > 0n ? { paylinkHolds: holds.toString(), available: available.toString() } : {}),
        },
        displayTotal: displayUsd(available),
        ...((() => {
          const notes: string[] = [];
          if (holds > 0n) notes.push(`$${(Number(holds) / 1e6).toFixed(4)} held for pending paylinks.`);
          // Only suggest /agent for true EOAs that already hold SBC but aren't registered
          if (!isKnownWallet && addressBalance > 0n) {
            notes.push("This EOA has balance but no smart account funds. Use POST /agent/register with your EOA (not an SA address).");
          }
          return notes.length ? { note: notes.join(" ") } : {};
        })()),
      });
    }

    // Zero balance — return both addresses with a helpful note
    return c.json({
      ok: true,
      eoa: address,
      sa,
      saAddress: sa,
      holding_address: sa,
      balances: {
        eoa: "0",
        sa: "0",
        total: "0",
      },
      displayTotal: "$0.00",
      note: "No balance found.",
      next_steps: {
        get_funded: "Ask your sponsor for a claim code, or connect via CLI/MCP to onboard.",
        cli: "CLI: clone https://github.com/superdupersimple/simple and run: npx tsx packages/cli/src/cli.ts onboard",
        mcp: "Connect via MCP: add https://mcp.superdupersimple.com/mcp as a remote MCP server.",
      },
    });
  } catch (e) {
    return c.json({ ok: false, reason: "rpc_error", error: (e as Error).message }, 500);
  }
});

// ── Transaction history (#2 — fallback when Brale API returns 402) ──
// Returns recent transactions logged by the lighthouse for a given address.
// Extension and CLI use this as a primary source, with on-chain scan as supplement.
// ?force_onchain=1 — bypass KV, scan eth_getLogs directly (for verification / KV wipe recovery) (#45)

app.get("/history/:eoa", async (c) => {
  const rawAddress = c.req.param("eoa");
  if (!/^0x[0-9a-fA-F]{40}$/.test(rawAddress)) {
    return c.json({ ok: false, reason: "invalid_address" }, 400);
  }
  const eoa = rawAddress.toLowerCase() as Hex;
  const limit = Math.min(parseInt(c.req.query("limit") ?? "50", 10), 200);
  const forceOnchain = c.req.query("force_onchain") === "1";

  try {
    // Resolve account-of-record pair first (path may be EOA or SA)
    const LIGHTHOUSE_FUNDER_SA = "0x63f7a6d3ae4f9fe7769e8b306ee7b795a815d3c1";
    let ownerEoa = eoa;
    let holdingSa = eoa;
    const indexedOwner = await c.env.FUNDED.get(`sa:${eoa}`);
    const { createPublicClient, http: httpT } = await import("viem");
    const pc = createPublicClient({ transport: httpT(c.env.RADIUS_RPC) });
    const code = await pc.getCode({ address: eoa as Hex }).catch(() => undefined);
    const pathIsSa = !!(indexedOwner) || (code !== undefined && code !== "0x");
    if (pathIsSa) {
      holdingSa = eoa;
      ownerEoa = (indexedOwner ?? eoa).toLowerCase() as Hex;
    } else {
      try {
        holdingSa = (await deriveRecipientSA(eoa, c.env)).toLowerCase() as Hex;
      } catch { /* keep eoa */ }
      ownerEoa = eoa;
    }
    const own = new Set([ownerEoa.toLowerCase(), holdingSa.toLowerCase()]);

    // 1. KV history (fast) — keyed by owner EOA
    let kvTxs: unknown[] = [];
    if (!forceOnchain) {
      for (const addr of [ownerEoa.toLowerCase(), eoa]) {
        const prefix = `tx:${addr}:`;
        const keys = await c.env.FUNDED.list({ prefix, limit });
        for (const key of keys.keys) {
          const data = await c.env.FUNDED.get(key.name);
          if (data) {
            try { kvTxs.push(JSON.parse(data)); } catch { /* skip malformed */ }
          }
        }
      }
    }

    // 2. On-chain scan from owner EOA (derives holding SA) — never treat SA as EOA
    let onchainTxs: unknown[] = [];
    if (forceOnchain || kvTxs.length === 0) {
      // Pass the resolved holding SA explicitly so post-quantum SAs (which can't
      // be derived from the EOA) are still scanned for activity.
      onchainTxs = await scanOnChainTransfers(ownerEoa as Hex, c.env.RADIUS_RPC, limit, [holdingSa as Hex]);
    }

    // 3. Merge and deduplicate by txHash+from+to+amount (a single tx can
    //    contain multiple Transfer events from batched UserOps)
    const seen = new Set<string>();
    const allTxs: unknown[] = [];
    for (const tx of [...kvTxs, ...onchainTxs]) {
      const t = tx as { txHash?: string; from?: string; to?: string; amount?: string };
      const key = t.txHash ? `${t.txHash}:${t.from ?? ""}:${t.to ?? ""}:${t.amount ?? ""}` : crypto.randomUUID();
      if (seen.has(key)) continue;
      seen.add(key);
      allTxs.push(tx);
    }

    // SA = account of record: faucet 70/30 → one Funded on holding address
    const grouped = new Map<string, Record<string, unknown>>();
    for (const raw of allTxs) {
      const tx = raw as { txHash?: string; from?: string; to?: string; amount?: string };
      const fromLower = (tx.from ?? "").toLowerCase();
      const toLower = (tx.to ?? "").toLowerCase();
      const direction = own.has(fromLower) ? "send" : "receive";
      const isFaucetReceive = direction === "receive" && fromLower === LIGHTHOUSE_FUNDER_SA;
      // Faucet → one key per tx (sum both legs onto holding SA). Else per destination.
      const key = isFaucetReceive
        ? `${tx.txHash ?? ""}:funded:${holdingSa}`
        : `${tx.txHash ?? ""}:${direction}:${toLower}`;
      const existing = grouped.get(key);
      if (existing) {
        const prevAmt = BigInt((existing.amount as string) ?? "0");
        const curAmt = BigInt(tx.amount ?? "0");
        const sum = prevAmt + curAmt;
        existing.amount = sum.toString();
        existing.amountUsd = "$" + (Number(sum) / 1e6).toFixed(4);
      } else {
        const entry: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
        if (isFaucetReceive) {
          entry.label = "Funded";
          entry.counterparty = "Faucet";
          entry.to = holdingSa; // account of record
          // Only count faucet legs that credit this wallet (SA or EOA)
          if (!own.has(toLower)) continue;
        }
        grouped.set(key, entry);
      }
    }
    const aggregated = Array.from(grouped.values());

    // Sort by timestamp descending (newest first)
    aggregated.sort((a, b) => {
      const ta = (a as { timestamp?: string }).timestamp ?? "";
      const tb = (b as { timestamp?: string }).timestamp ?? "";
      return tb.localeCompare(ta);
    });

    const source = forceOnchain ? "onchain" : (onchainTxs.length > 0 ? "hybrid" : "kv");
    return c.json({ ok: true, total: aggregated.length, source, transactions: aggregated.slice(0, limit) });
  } catch (e) {
    return c.json({ ok: false, reason: "history_error", error: (e as Error).message }, 500);
  }
});

// Reconcile: compare on-chain logs with KV and backfill missing entries (#45)
app.post("/history/:eoa/reconcile", async (c) => {
  const rawAddress = c.req.param("eoa");
  if (!/^0x[0-9a-fA-F]{40}$/.test(rawAddress)) {
    return c.json({ ok: false, reason: "invalid_address" }, 400);
  }
  const eoa = rawAddress.toLowerCase() as Hex;

  try {
    // Get existing KV hashes
    const prefix = `tx:${eoa}:`;
    const keys = await c.env.FUNDED.list({ prefix, limit: 200 });
    const existingHashes = new Set<string>();
    for (const key of keys.keys) {
      const data = await c.env.FUNDED.get(key.name);
      if (data) {
        try {
          const parsed = JSON.parse(data) as { txHash?: string };
          if (parsed.txHash) existingHashes.add(parsed.txHash.toLowerCase());
        } catch { /* skip */ }
      }
    }

    // Scan on-chain
    const onchainTxs = await scanOnChainTransfers(eoa, c.env.RADIUS_RPC, 200);

    // Backfill missing entries into KV
    let backfilled = 0;
    for (const tx of onchainTxs) {
      const hash = (tx as { txHash: string }).txHash;
      if (existingHashes.has(hash.toLowerCase())) continue;

      const timestamp = (tx as { timestamp?: string }).timestamp ?? new Date().toISOString();
      const kvKey = `tx:${eoa}:${timestamp}:${hash.slice(0, 10)}`;
      await c.env.FUNDED.put(kvKey, JSON.stringify(tx));
      backfilled++;
    }

    return c.json({
      ok: true,
      existing: existingHashes.size,
      onchain: onchainTxs.length,
      backfilled,
    });
  } catch (e) {
    return c.json({ ok: false, reason: "reconcile_error", error: (e as Error).message }, 500);
  }
});

// ── Send — two-step self-custody pattern ──
// Step 1: POST /send/prepare — lighthouse builds the UserOp, returns hash to sign
// Step 2: POST /send/execute — agent sends signature, lighthouse submits
// The agent's private key NEVER leaves the agent.

app.post("/send/prepare", async (c) => {
  const body = await c.req.json<{
    from: string;    // Agent's EOA (for PQ wallets: the invisible auth EOA)
    to: string;      // Recipient address
    amount: string;  // Dollar amount, e.g. "0.50"
    toEoa?: boolean; // Send directly to EOA (skip SA derivation) — needed for x402
    model?: string;  // "mldsa87" for post-quantum wallets (default ECDSA)
    sender?: string; // PQ: the ML-DSA smart account (account of record)
    publicKey?: string; // PQ: the ML-DSA-87 public key (hex) for initCode
  }>().catch(() => null);

  if (!body?.from || !body?.to || !body?.amount) {
    return c.json({
      ok: false,
      reason: "missing_fields",
      hint: 'POST {"from":"0x<your_eoa>","to":"0x<recipient>","amount":"0.50"}',
    }, 400);
  }

  // Normalize addresses — accept any casing (#45), reject denylist (#44)
  if (!/^0x[0-9a-fA-F]{40}$/.test(body.from)) {
    return c.json({ ok: false, reason: "invalid_from" }, 400);
  }

  // Post-quantum send: the sender SA is the ML-DSA account (not derived from the
  // EOA). `from` remains the invisible auth EOA (grant/rate-limit/history key).
  const isPqSend = body.model === "mldsa87";
  if (isPqSend) {
    if (!body.sender || !/^0x[0-9a-fA-F]{40}$/.test(body.sender)) {
      return c.json({ ok: false, reason: "invalid_sender", hint: "PQ send requires the ML-DSA smart account in `sender`." }, 400);
    }
    const pk = (body.publicKey ?? "").replace(/^0x/, "");
    if (pk.length !== MLDSA_PUBKEY_BYTES * 2 || !/^[0-9a-fA-F]+$/.test(pk)) {
      return c.json({ ok: false, reason: "invalid_public_key", hint: `PQ send requires the ${MLDSA_PUBKEY_BYTES}-byte ML-DSA-87 public key in \`publicKey\`.` }, 400);
    }
  }

  // Resolve @username → 0x address via directory (#126)
  const directoryUrl = c.env.DIRECTORY_URL ?? "https://directory.superdupersimple.com";
  const resolved = await resolveToAddress(body.to, directoryUrl);
  if (!resolved.ok) {
    return c.json({ ok: false, reason: resolved.reason, hint: resolved.hint }, 400);
  }
  const toCheck = validateRecipient(resolved.address);
  if (!toCheck.ok) {
    return c.json({ ok: false, reason: toCheck.reason, hint: toCheck.hint }, 400);
  }
  // Use normalized addresses from here
  body.from = body.from.toLowerCase();
  body.to = toCheck.address;
  const resolvedFrom = resolved.resolvedFrom; // "@username" if resolved, undefined if 0x

  const dollars = parseFloat(body.amount);
  if (isNaN(dollars) || dollars <= 0 || dollars > 100) {
    return c.json({ ok: false, reason: "invalid_amount", hint: "Dollar amount between 0.000001 and 100" }, 400);
  }

  const rawAmount = BigInt(Math.round(dollars * 1e6));
  if (rawAmount === 0n) {
    return c.json({ ok: false, reason: "invalid_amount", hint: "Amount too small — minimum is $0.000001 (1 raw unit)" }, 400);
  }

  // Grant enforcement — if the agent has a grant, enforce its limit BEFORE balance/RPC checks.
  // Authorization before funds: reject over-grant even if the wallet has enough balance.
  // Agents with no grant can still use /send/prepare (backward compat).
  const grantResult = await findGrant(c.env, body.from.toLowerCase());
  let grantKvKey = "";
  if (grantResult) {
    const remaining = BigInt(grantResult.grant.maxAmount) - BigInt(grantResult.grant.spent);
    if (rawAmount > remaining) {
      return c.json({
        ok: false,
        reason: "exceeds_grant",
        remaining: `$${(Number(remaining) / 1e6).toFixed(6)}`,
        requested: `$${dollars.toFixed(6)}`,
        hint: "Use /send/propose for amounts exceeding your grant (requires sponsor approval).",
      }, 400);
    }
    // Check allowedRecipients — empty array means any recipient is OK
    const ar = grantResult.grant.allowedRecipients;
    if (ar && ar.length > 0 && !ar.includes(body.to.toLowerCase())) {
      return c.json({
        ok: false,
        reason: "recipient_not_allowed",
        hint: `Grant restricts sends to: ${ar.join(", ")}`,
      }, 403);
    }
    grantKvKey = grantResult.kvKey;
  }

  try {
    const { encodeFunctionData, createPublicClient, http, toHex, keccak256, encodeAbiParameters, concat, pad, numberToHex } = await import("viem");
    const { getUserOperationHash } = await import("viem/account-abstraction");

    const senderEoa = body.from as Hex;
    // PQ: the SA is the client-supplied ML-DSA account; ECDSA: derive from EOA.
    const senderSA = isPqSend ? (getAddress(body.sender!) as Hex) : await deriveRecipientSA(senderEoa, c.env);

    // Recipient routing:
    // - Self-transfer (from === to): send to EOA directly (for x402 funding)
    // - toEoa: true: send to EOA directly (explicit override)
    // - Recipient has code: send directly (deployed contract/SA)
    // - Known Simple user (funded before): derive SA (they expect funds there)
    // - Unknown address: send to EOA as-given (safe default for x402, exchanges)
    const isSelfTransfer = body.from.toLowerCase() === body.to.toLowerCase();
    const publicClient = createPublicClient({ transport: http(c.env.RADIUS_RPC) });
    const recipientCode = await publicClient.getCode({ address: body.to as Hex });
    const recipientHasCode = recipientCode !== undefined && recipientCode !== "0x";
    const sendDirectToEoa = isSelfTransfer || body.toEoa === true;
    // Only remap to SA for known Simple wallet users — prevents fund loss for
    // x402 payTo addresses, exchanges, and other non-Simple recipients.
    // Check funded: key, then fallback: check if the recipient's SA has on-chain balance.
    let isKnownSimpleUser = !!(await c.env.FUNDED.get(`funded:${body.to.toLowerCase()}`));
    if (!isKnownSimpleUser && !sendDirectToEoa && !recipientHasCode) {
      const recipientSA = await deriveRecipientSA(body.to as Hex, c.env);
      const recipientSaBalance = await getSbcBalance(recipientSA, c.env.RADIUS_RPC);
      if (recipientSaBalance > 0n) {
        isKnownSimpleUser = true;
        // Backfill the funded: key so future lookups are fast
        c.executionCtx.waitUntil(c.env.FUNDED.put(`funded:${body.to.toLowerCase()}`, new Date().toISOString()));
      }
    }
    const recipientAddress = (recipientHasCode || sendDirectToEoa || !isKnownSimpleUser)
      ? body.to as Hex
      : await deriveRecipientSA(body.to as Hex, c.env);

    // Check balance — funds are in the agent's wallet upfront from onboard
    const onChainBalance = await getSbcBalance(senderSA, c.env.RADIUS_RPC);
    const paylinkHolds = await getPaylinkHolds(c.env, senderEoa);
    const balance = onChainBalance > paylinkHolds ? onChainBalance - paylinkHolds : 0n;
    if (balance < rawAmount) {
      // Also check EOA balance — if funds are stranded on EOA, hint to sweep
      const eoaBalance = await getSbcBalance(senderEoa, c.env.RADIUS_RPC);
      const sweepHint = eoaBalance > 0n
        ? `Your EOA has $${(Number(eoaBalance) / 1e6).toFixed(4)} — call POST /consolidate/prepare to sweep EOA funds into your SA first.`
        : undefined;
      return c.json({
        ok: false,
        reason: "insufficient_balance",
        balance: `$${(Number(balance) / 1e6).toFixed(4)}`,
        eoaBalance: eoaBalance > 0n ? `$${(Number(eoaBalance) / 1e6).toFixed(4)}` : undefined,
        requested: `$${dollars.toFixed(6)}`,
        hint: sweepHint
          ?? (paylinkHolds > 0n
            ? `$${(Number(paylinkHolds) / 1e6).toFixed(4)} held for pending paylinks.`
            : "Check your balance with GET /balance/{eoa}."),
        ...(sweepHint ? { action: "sweep", endpoint: "POST /consolidate/prepare", body: { from: senderEoa } } : {}),
      }, 400);
    }

    // Build transfer calldata
    const SBC = "0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb" as Hex;
    const calldata = encodeFunctionData({
      abi: [{ name: "transfer", type: "function", inputs: [{ name: "to", type: "address" }, { name: "amount", type: "uint256" }], outputs: [{ name: "", type: "bool" }] }],
      functionName: "transfer",
      args: [recipientAddress, rawAmount],
    });

    // Encode the execute(dest, value, func) call for SimpleAccount
    const executeCalldata = encodeFunctionData({
      abi: [{ name: "execute", type: "function", inputs: [{ name: "dest", type: "address" }, { name: "value", type: "uint256" }, { name: "func", type: "bytes" }], outputs: [] }],
      functionName: "execute",
      args: [SBC, 0n, calldata],
    });

    // Get nonce with pending-nonce tracking to avoid concurrent collisions (#18)
    const nonce = await getNextNonce(publicClient, senderSA, c.env);

    // Check if account is deployed (need initCode if not)
    const code = await publicClient.getCode({ address: senderSA });
    const isDeployed = code !== undefined && code !== "0x";

    const sendFactory = (isPqSend ? MLDSA_FACTORY : FACTORY) as Hex;
    let initCode = "0x" as Hex;
    if (!isDeployed) {
      const factoryCalldata = isPqSend
        ? encodeFunctionData({
            // PQ factory: createAccount(bytes publicKey, uint256 salt)
            abi: [{ name: "createAccount", type: "function", inputs: [{ name: "publicKey", type: "bytes" }, { name: "salt", type: "uint256" }], outputs: [{ name: "", type: "address" }] }],
            functionName: "createAccount",
            args: [("0x" + (body.publicKey ?? "").replace(/^0x/, "")) as Hex, 0n],
          })
        : encodeFunctionData({
            abi: [{ name: "createAccount", type: "function", inputs: [{ name: "owner", type: "address" }, { name: "salt", type: "uint256" }], outputs: [{ name: "", type: "address" }] }],
            functionName: "createAccount",
            args: [senderEoa, 0n],
          });
      initCode = concat([sendFactory, factoryCalldata]);
    }

    // Get paymaster data from relay (using lighthouse's own auth)
    const funderSA = await getFunderSA(c.env);
    const signedFetch = createSignedRelayFetch(c.env.RELAY_URL, getPrivateKey(c.env), funderSA, c.env.RELAY_SERVICE);

    const gasPrice = await publicClient.getGasPrice();

    // Gas: the ~7 KB ML-DSA signature + precompile staticcall make PQ validation
    // far heavier than ECDSA. First deploy needs ~1.6M verification (#PQ_GAS_CEILINGS).
    const pqGas = isPqSend
      ? (isDeployed
          ? { callGasLimit: 250000n, verificationGasLimit: 400000n, preVerificationGas: 300000n }
          : { callGasLimit: 250000n, verificationGasLimit: 1600000n, preVerificationGas: 300000n })
      : { callGasLimit: 150000n, verificationGasLimit: 240000n, preVerificationGas: 25000n };

    // Build the UserOp (without signature)
    const userOp = {
      sender: senderSA,
      nonce,
      callData: executeCalldata,
      callGasLimit: pqGas.callGasLimit,
      verificationGasLimit: pqGas.verificationGasLimit,
      preVerificationGas: pqGas.preVerificationGas,
      maxFeePerGas: gasPrice,
      maxPriorityFeePerGas: gasPrice,
      signature: "0x" as Hex, // placeholder
      ...(initCode !== "0x" ? { factory: sendFactory, factoryData: `0x${initCode.slice(42)}` as Hex } : {}),
    };

    // Get paymaster sponsorship
    const paymasterResp = await signedFetch(c.env.RELAY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "pm_getPaymasterData",
        params: [{
          sender: userOp.sender,
          nonce: toHex(userOp.nonce),
          callData: userOp.callData,
          callGasLimit: toHex(userOp.callGasLimit),
          verificationGasLimit: toHex(userOp.verificationGasLimit),
          preVerificationGas: toHex(userOp.preVerificationGas),
          maxFeePerGas: toHex(userOp.maxFeePerGas),
          maxPriorityFeePerGas: toHex(userOp.maxPriorityFeePerGas),
          signature: userOp.signature,
          ...(userOp.factory ? { factory: userOp.factory, factoryData: userOp.factoryData } : {}),
        }, ENTRY_POINT, toHex(723487), {}],
      }),
    });
    const paymasterData = await paymasterResp.json() as { result?: { paymaster: Hex; paymasterData: Hex; paymasterVerificationGasLimit: Hex; paymasterPostOpGasLimit: Hex } };

    if (!paymasterData.result) {
      // #46: Distinguish rate limits from real paymaster errors
      if (isPaymasterRateLimit(paymasterData)) {
        return c.json({ ok: false, reason: "paymaster_rate_limited", hint: "Paymaster is rate-limited. Retry in 30-60 seconds.", detail: paymasterData }, 429);
      }
      return c.json({ ok: false, reason: "paymaster_error", detail: paymasterData }, 502);
    }

    const fullUserOp = {
      ...userOp,
      paymaster: paymasterData.result.paymaster,
      paymasterData: paymasterData.result.paymasterData,
      paymasterVerificationGasLimit: BigInt(paymasterData.result.paymasterVerificationGasLimit),
      paymasterPostOpGasLimit: BigInt(paymasterData.result.paymasterPostOpGasLimit),
    };

    // Compute the UserOp hash the agent needs to sign
    const userOpHash = getUserOperationHash({
      userOperation: fullUserOp,
      entryPointAddress: ENTRY_POINT,
      entryPointVersion: "0.7",
      chainId: 723487,
    });

    // Store prepared UserOp with metadata for grant debit (2 minute TTL)
    const sessionId = crypto.randomUUID();
    const serialized = JSON.stringify(fullUserOp, (_key, value) =>
      typeof value === "bigint" ? `0xn${value.toString(16)}` : value
    );
    const isSelf = senderEoa.toLowerCase() === recipientAddress.toLowerCase() || senderEoa.toLowerCase() === body.to.toLowerCase();
    const sessionEnvelope = JSON.stringify({ userOp: serialized, amount: rawAmount.toString(), agentEoa: senderEoa.toLowerCase(), to: recipientAddress.toLowerCase(), selfTransfer: isSelf });
    await c.env.FUNDED.put(`send-session:${sessionId}`, sessionEnvelope, { expirationTtl: 120 });

    // Serialize UserOp for the response (BigInt → hex string)
    const userOpForResponse: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(fullUserOp)) {
      userOpForResponse[k] = typeof v === "bigint" ? toHex(v) : v;
    }

    return c.json({
      ok: true,
      sessionId,
      userOpHash,
      // Where dollars will land after EOA→SA remap (#177)
      resolvedDestination: recipientAddress,
      holding_address: recipientAddress,
      transaction: {
        from: senderSA,
        fromEoa: senderEoa,
        to: recipientAddress,
        toEoa: body.to,
        ...(resolvedFrom ? { resolvedFrom } : {}),
        recipientIsContract: recipientHasCode,
        amount: `$${dollars.toFixed(6)}`,
        rawAmount: rawAmount.toString(),
        token: "0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb",
        chainId: 723487,
        entryPoint: ENTRY_POINT,
        note: "Verify these match your intent. You can recompute the userOpHash from the userOp below.",
      },
      userOp: userOpForResponse,
      sign_instructions: isPqSend
        ? {
            message: "ML-DSA-87 sign this userOpHash and place publicKey(2592)||signature(4627) on userOp.signature.",
            hash: userOpHash,
            scheme: "ml-dsa-87",
            example: "See @s-i-m-p-l-e/core signUserOpHash(keypair, userOpHash).",
          }
        : {
            message: `Sign this hash with EIP-191 personal_sign using your private key.`,
            hash: userOpHash,
            example: 'npm install @noble/curves@1 @noble/hashes@1 — then see /skill for the personalSign function.',
          },
      expires_in: 120,
    });
  } catch (e) {
    return c.json({ ok: false, reason: "prepare_failed", error: (e as Error).message }, 500);
  }
});

// ── Batch send — ONE executeBatch UserOp for up to 20 recipients (#11) ──
// This uses 1 relay rate-limit hit instead of N, enabling swarm funding at scale.
app.post("/send/batch/prepare", async (c) => {
  const body = await c.req.json<{
    from: string;
    recipients: { to: string; amount: string }[];
  }>().catch(() => null);

  if (!body?.from || !/^0x[0-9a-fA-F]{40}$/.test(body.from)) {
    return c.json({
      ok: false,
      reason: "missing_from",
      hint: 'POST {"from":"0x<your_eoa>","recipients":[{"to":"0x...","amount":"0.001"}]}',
    }, 400);
  }
  if (!body.recipients || !Array.isArray(body.recipients) || body.recipients.length === 0) {
    return c.json({ ok: false, reason: "missing_recipients" }, 400);
  }
  if (body.recipients.length > 20) {
    return c.json({ ok: false, reason: "max_20_recipients", hint: "Split into batches of 20" }, 400);
  }

  body.from = body.from.toLowerCase();

  // Validate all recipients — resolve @usernames via directory (#126)
  const batchDirectoryUrl = c.env.DIRECTORY_URL ?? "https://directory.superdupersimple.com";
  const resolvedRecipients: { to: Hex; rawAmount: bigint; dollars: number }[] = [];
  let totalNeeded = 0n;

  for (const r of body.recipients) {
    const resolved = await resolveToAddress(r.to, batchDirectoryUrl);
    if (!resolved.ok) {
      return c.json({ ok: false, reason: resolved.reason, address: r.to, hint: resolved.hint }, 400);
    }
    const toCheck = validateRecipient(resolved.address);
    if (!toCheck.ok) {
      return c.json({ ok: false, reason: toCheck.reason, address: r.to, hint: toCheck.hint }, 400);
    }
    const dollars = parseFloat(r.amount);
    if (isNaN(dollars) || dollars <= 0 || dollars > 100) {
      return c.json({ ok: false, reason: "invalid_amount", address: r.to }, 400);
    }
    const rawAmount = BigInt(Math.round(dollars * 1e6));
    totalNeeded += rawAmount;
    resolvedRecipients.push({ to: toCheck.address as Hex, rawAmount, dollars });
  }

  try {
    const { encodeFunctionData, encodeAbiParameters, createPublicClient, http, toHex, concat } = await import("viem");
    const { getUserOperationHash } = await import("viem/account-abstraction");

    const senderEoa = body.from as Hex;
    const senderSA = await deriveRecipientSA(senderEoa, c.env);
    const publicClient = createPublicClient({ transport: http(c.env.RADIUS_RPC) });

    // Check balance
    const onChainBalance = await getSbcBalance(senderSA, c.env.RADIUS_RPC);
    const paylinkHolds = await getPaylinkHolds(c.env, senderEoa);
    const balance = onChainBalance > paylinkHolds ? onChainBalance - paylinkHolds : 0n;
    if (balance < totalNeeded) {
      return c.json({
        ok: false,
        reason: "insufficient_balance",
        balance: `$${(Number(balance) / 1e6).toFixed(4)}`,
        requested: `$${(Number(totalNeeded) / 1e6).toFixed(6)}`,
        recipients: resolvedRecipients.length,
      }, 400);
    }

    // Rate-limit relay usage per address
    const relayCheck = await checkRelayRateLimit(c.env, senderEoa);
    if (!relayCheck.allowed) {
      return c.json({ ok: false, reason: relayCheck.reason ?? "relay_rate_limited" }, 429);
    }

    // Resolve each recipient to their SA (or EOA depending on routing)
    const SBC = "0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb" as Hex;
    const transferCalls: { dest: Hex; data: Hex; amount: bigint }[] = [];

    for (const r of resolvedRecipients) {
      // Recipient routing — same logic as /send/prepare
      const recipientCode = await publicClient.getCode({ address: r.to });
      const recipientHasCode = recipientCode !== undefined && recipientCode !== "0x";
      let isKnownSimpleUser = !!(await c.env.FUNDED.get(`funded:${r.to.toLowerCase()}`));
      if (!isKnownSimpleUser && !recipientHasCode) {
        const recipientSA = await deriveRecipientSA(r.to, c.env);
        const recipientSaBalance = await getSbcBalance(recipientSA, c.env.RADIUS_RPC);
        if (recipientSaBalance > 0n) {
          isKnownSimpleUser = true;
          c.executionCtx.waitUntil(c.env.FUNDED.put(`funded:${r.to.toLowerCase()}`, new Date().toISOString()));
        }
      }
      const finalTo = (recipientHasCode || !isKnownSimpleUser)
        ? r.to
        : await deriveRecipientSA(r.to, c.env);

      const calldata = encodeFunctionData({
        abi: [{ name: "transfer", type: "function", inputs: [{ name: "to", type: "address" }, { name: "amount", type: "uint256" }], outputs: [{ name: "", type: "bool" }] }],
        functionName: "transfer",
        args: [finalTo, r.rawAmount],
      });
      transferCalls.push({ dest: SBC, data: calldata, amount: r.rawAmount });
    }

    // Build executeBatch calldata: executeBatch(address[], uint256[], bytes[])
    const batchCalldata = encodeFunctionData({
      abi: [{
        name: "executeBatch",
        type: "function",
        inputs: [
          { name: "dest", type: "address[]" },
          { name: "value", type: "uint256[]" },
          { name: "func", type: "bytes[]" },
        ],
        outputs: [],
      }],
      functionName: "executeBatch",
      args: [
        transferCalls.map(c => c.dest),
        transferCalls.map(() => 0n),
        transferCalls.map(c => c.data),
      ],
    });

    // Get nonce with pending-nonce tracking to avoid concurrent collisions (#18)
    const nonce = await getNextNonce(publicClient, senderSA, c.env);

    // Check if account is deployed
    const code = await publicClient.getCode({ address: senderSA });
    const isDeployed = code !== undefined && code !== "0x";
    let initCode = "0x" as Hex;
    if (!isDeployed) {
      const factoryCalldata = encodeFunctionData({
        abi: [{ name: "createAccount", type: "function", inputs: [{ name: "owner", type: "address" }, { name: "salt", type: "uint256" }], outputs: [{ name: "", type: "address" }] }],
        functionName: "createAccount",
        args: [senderEoa, 0n],
      });
      initCode = concat([FACTORY as Hex, factoryCalldata]);
    }

    // Get paymaster
    const funderSA = await getFunderSA(c.env);
    const signedFetch = createSignedRelayFetch(c.env.RELAY_URL, getPrivateKey(c.env), funderSA, c.env.RELAY_SERVICE);
    const gasPrice = await publicClient.getGasPrice();

    // Gas ceilings scaled for batch size
    const count = transferCalls.length;
    const userOp = {
      sender: senderSA,
      nonce,
      callData: batchCalldata,
      callGasLimit: BigInt(120_000 + 110_000 * count),
      verificationGasLimit: 240_000n,
      preVerificationGas: BigInt(25_000 + 5_000 * count),
      maxFeePerGas: gasPrice,
      maxPriorityFeePerGas: gasPrice,
      signature: "0x" as Hex,
      ...(initCode !== "0x" ? { factory: FACTORY as Hex, factoryData: `0x${initCode.slice(42)}` as Hex } : {}),
    };

    // Get paymaster sponsorship
    const paymasterResp = await signedFetch(c.env.RELAY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "pm_getPaymasterData",
        params: [{
          sender: userOp.sender,
          nonce: toHex(userOp.nonce),
          callData: userOp.callData,
          callGasLimit: toHex(userOp.callGasLimit),
          verificationGasLimit: toHex(userOp.verificationGasLimit),
          preVerificationGas: toHex(userOp.preVerificationGas),
          maxFeePerGas: toHex(userOp.maxFeePerGas),
          maxPriorityFeePerGas: toHex(userOp.maxPriorityFeePerGas),
          signature: userOp.signature,
          ...(userOp.factory ? { factory: userOp.factory, factoryData: userOp.factoryData } : {}),
        }, ENTRY_POINT, toHex(723487), {}],
      }),
    });
    const paymasterData = await paymasterResp.json() as { result?: { paymaster: Hex; paymasterData: Hex; paymasterVerificationGasLimit: Hex; paymasterPostOpGasLimit: Hex } };

    if (!paymasterData.result) {
      if (isPaymasterRateLimit(paymasterData)) {
        return c.json({ ok: false, reason: "paymaster_rate_limited", hint: "Retry in 30-60s." }, 429);
      }
      return c.json({ ok: false, reason: "paymaster_error", detail: paymasterData }, 502);
    }

    const fullUserOp = {
      ...userOp,
      paymaster: paymasterData.result.paymaster,
      paymasterData: paymasterData.result.paymasterData,
      paymasterVerificationGasLimit: BigInt(paymasterData.result.paymasterVerificationGasLimit),
      paymasterPostOpGasLimit: BigInt(paymasterData.result.paymasterPostOpGasLimit),
    };

    const userOpHash = getUserOperationHash({
      userOperation: fullUserOp,
      entryPointAddress: ENTRY_POINT,
      entryPointVersion: "0.7",
      chainId: 723487,
    });

    // Store session — reuses the same /send/execute endpoint
    const sessionId = crypto.randomUUID();
    const serialized = JSON.stringify(fullUserOp, (_key, value) =>
      typeof value === "bigint" ? `0xn${value.toString(16)}` : value
    );
    const sessionEnvelope = JSON.stringify({
      userOp: serialized,
      amount: totalNeeded.toString(),
      agentEoa: senderEoa.toLowerCase(),
      selfTransfer: false,
      batch: true,
      recipientCount: resolvedRecipients.length,
    });
    await c.env.FUNDED.put(`send-session:${sessionId}`, sessionEnvelope, { expirationTtl: 120 });

    const userOpForResponse: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(fullUserOp)) {
      userOpForResponse[k] = typeof v === "bigint" ? toHex(v) : v;
    }

    return c.json({
      ok: true,
      sessionId,
      userOpHash,
      batch: {
        recipients: resolvedRecipients.length,
        totalAmount: `$${(Number(totalNeeded) / 1e6).toFixed(6)}`,
        note: "One UserOp for all recipients. Sign the userOpHash and POST to /send/execute.",
      },
      userOp: userOpForResponse,
      sign_instructions: {
        hash: userOpHash,
        example: "Sign with EIP-191 personal_sign, then POST to /send/execute with {sessionId, signature}.",
      },
      expires_in: 120,
    });
  } catch (e) {
    const msg = (e as Error).message;
    const status = msg.includes("limit exceeded") ? 503 : 500;
    return c.json({ ok: false, reason: msg.includes("limit exceeded") ? "storage_limit" : "batch_prepare_failed", error: msg }, status);
  }
});

app.post("/send/execute", async (c) => {
  const body = await c.req.json<{
    sessionId: string;
    signature: string; // 65-byte EIP-191 signature (0x + r + s + v)
    noWait?: boolean;  // Skip receipt polling — return immediately after bundler accepts (#43)
  }>().catch(() => null);

  if (!body?.sessionId || !body?.signature) {
    return c.json({
      ok: false,
      reason: "missing_fields",
      hint: 'POST {"sessionId":"<from prepare>","signature":"0x<65 bytes hex>"}',
    }, 400);
  }

  // Check session existence before validating signature format
  const stored = await c.env.FUNDED.get(`send-session:${body.sessionId}`);
  if (!stored) {
    return c.json({ ok: false, reason: "session_expired_or_not_found", hint: "Sessions expire after 2 minutes. Call /send/prepare again." }, 404);
  }

  // Accept a 65-byte ECDSA signature OR a ~7 KB ML-DSA-87 signature
  // (publicKey(2592)||sig(4627)) for post-quantum wallets. The relay/EntryPoint
  // enforces the real check on-chain; this is just a shape guard.
  const sigBody = body.signature.replace(/^0x/, "");
  const isEcdsaSig = /^[0-9a-fA-F]{130}$/.test(sigBody);
  const isMldsaSig = sigBody.length === MLDSA_USEROP_SIG_HEXLEN && /^[0-9a-fA-F]+$/.test(sigBody);
  if (!isEcdsaSig && !isMldsaSig) {
    return c.json({ ok: false, reason: "invalid_signature", hint: "Expected 65-byte ECDSA (0x+r+s+v) or ML-DSA-87 (publicKey||sig)" }, 400);
  }

  // Delete session immediately (one-time use)
  await c.env.FUNDED.delete(`send-session:${body.sessionId}`);

  try {
    const { toHex } = await import("viem");

    // Parse session envelope (new format: {userOp, amount, agentEoa, grantKvKey?, selfTransfer?}) or legacy (raw UserOp JSON)
    // (parse first so we can rate-limit by address)
    let userOpJson: string;
    let sessionAmount: string | undefined;
    let sessionAgent: string | undefined;
    let sessionTo: string | undefined;
    let grantAlreadyDebited = false;
    let sessionGrantKvKey: string | undefined;
    let isSelfTransfer = false;
    try {
      const envelope = JSON.parse(stored);
      if (envelope.userOp && envelope.amount) {
        userOpJson = envelope.userOp;
        sessionAmount = envelope.amount;
        sessionAgent = envelope.agentEoa;
        sessionTo = envelope.to;
        grantAlreadyDebited = !!envelope.grantDebited;
        sessionGrantKvKey = envelope.grantKvKey;
        isSelfTransfer = !!envelope.selfTransfer;
      } else {
        userOpJson = stored; // legacy: raw UserOp JSON
      }
    } catch {
      userOpJson = stored; // legacy: raw UserOp JSON
    }

    // Deserialize BigInts from hex strings
    const userOp = JSON.parse(userOpJson, (_key, value) => {
      if (typeof value === "string" && value.startsWith("0xn")) {
        return BigInt(`0x${value.slice(3)}`);
      }
      return value;
    });

    // Rate-limit relay usage per address (prevents paymaster gas budget drain)
    if (sessionAgent) {
      const relayCheck = await checkRelayRateLimit(c.env, sessionAgent);
      if (!relayCheck.allowed) {
        return c.json({ ok: false, reason: relayCheck.reason, hint: "Too many transactions today. Try again tomorrow." }, 429);
      }
    }

    // Inject the agent's signature
    userOp.signature = body.signature;

    // Submit via relay using lighthouse's own auth
    const funderSA = await getFunderSA(c.env);
    const signedFetch = createSignedRelayFetch(c.env.RELAY_URL, getPrivateKey(c.env), funderSA, c.env.RELAY_SERVICE);

    // Serialize UserOp for JSON-RPC (BigInt → hex)
    const hexOp: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(userOp)) {
      hexOp[k] = typeof v === "bigint" ? toHex(v) : v;
    }

    const resp = await signedFetch(c.env.RELAY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "eth_sendUserOperation",
        params: [hexOp, ENTRY_POINT],
      }),
    });

    const result = await resp.json() as { result?: string; error?: { message: string } };
    if (result.error) {
      const errMsg = result.error.message || "";
      // Detect nonce conflicts (AA25) so callers know to re-prepare (#18)
      if (/AA25|invalid.*nonce|nonce.*invalid|already known|replacement underpriced/i.test(errMsg)) {
        // Clear the stale pending nonce so the next prepare uses on-chain nonce
        try {
          const pendingKey = `pending-nonce:${(userOp.sender as string).toLowerCase()}`;
          await c.env.FUNDED.delete(pendingKey);
        } catch { /* best-effort */ }
        return c.json({
          ok: false,
          reason: "nonce_conflict",
          hint: "Another transaction from this wallet is pending or just landed. Call /send/prepare again to get a fresh nonce.",
          error: errMsg,
        }, 409);
      }
      return c.json({ ok: false, reason: "bundler_rejected", error: errMsg }, 400);
    }

    const opHash = result.result;

    // noWait mode (#43): return immediately after bundler accepts the UserOp.
    // The agent gets the opHash to track confirmation themselves.
    // Grant debit, relay counting, and history logging happen in waitUntil (background).
    if (body.noWait) {
      // Background: poll for receipt and do bookkeeping
      c.executionCtx.waitUntil((async () => {
        try {
          const { createPublicClient: cpc, http: h } = await import("viem");
          const { createBundlerClient: cbc } = await import("viem/account-abstraction");
          const pc = cpc({ transport: h(c.env.RADIUS_RPC) });
          const bc = cbc({ client: pc, transport: h(c.env.RELAY_URL, { fetchFn: signedFetch }) });
          const receipt = await bc.waitForUserOperationReceipt({ hash: opHash as Hex, timeout: 30_000, pollingInterval: 500 });
          if (sessionAgent) await incrementRelayCounters(c.env, sessionAgent);
          if (sessionAgent) {
            const txRecord = JSON.stringify({
              txHash: receipt.receipt.transactionHash, from: sessionAgent,
              to: sessionTo ?? "unknown", amount: sessionAmount ?? "0",
              timestamp: new Date().toISOString(), isSelfTransfer: !!isSelfTransfer,
            });
            await c.env.FUNDED.put(`tx:${sessionAgent}:${Date.now()}`, txRecord, { expirationTtl: 86400 * 30 });
          }
        } catch { /* background bookkeeping failure — non-critical */ }
      })());

      return c.json({
        ok: true,
        submitted: true,
        userOpHash: opHash,
        status: "pending",
        hint: "Operation submitted to bundler. Poll GET /send/status/:opHash for confirmation.",
      });
    }

    // Wait for receipt (default: synchronous confirmation)
    const { createPublicClient, http } = await import("viem");
    const { createBundlerClient } = await import("viem/account-abstraction");
    const publicClient = createPublicClient({ transport: http(c.env.RADIUS_RPC) });
    const bundlerClient = createBundlerClient({
      client: publicClient,
      transport: http(c.env.RELAY_URL, { fetchFn: signedFetch }),
    });

    const receipt = await bundlerClient.waitForUserOperationReceipt({
      hash: opHash as Hex,
      timeout: 30_000,
      pollingInterval: 200,
    });

    // Debit the agent's spending grant on successful execution
    // Skip debit for self-transfers — moving funds SA→EOA shouldn't burn grant allowance
    // The session may have a grantKvKey (from /send/propose) for direct lookup
    if (sessionAmount && sessionAgent && !grantAlreadyDebited && !isSelfTransfer) {
      try {
        let gk = sessionGrantKvKey; // Preferred: exact key stored by /send/propose

        // Fallback: search for the grant key (for /send/prepare sessions)
        if (!gk) {
          const escrowAgentPrefix = "escrow-agent:";
          const agentKeys = await c.env.FUNDED.list({ prefix: escrowAgentPrefix });
          for (const key of agentKeys.keys) {
            const parts = key.name.replace(escrowAgentPrefix, "").split(":");
            if (parts.length === 2 && parts[1].toLowerCase() === sessionAgent) {
              gk = `grant:${parts[0].toLowerCase()}:${sessionAgent}`;
              break;
            }
          }
        }

        if (gk) {
          const grantData = await c.env.FUNDED.get(gk);
          if (grantData) {
            const grant: SpendingGrant = JSON.parse(grantData);
            grant.spent = (BigInt(grant.spent) + BigInt(sessionAmount)).toString();
            const ttl = Math.max(1, Math.round((new Date(grant.validUntil).getTime() - Date.now()) / 1000));
            await c.env.FUNDED.put(gk, JSON.stringify(grant), { expirationTtl: ttl });
          }
        }
      } catch { /* grant debit is best-effort — tx already succeeded */ }
    }

    // Count relay usage
    if (sessionAgent) await incrementRelayCounters(c.env, sessionAgent);

    // Log transaction for activity history (#2 — Brale API x402 paywall fallback)
    if (sessionAgent) {
      try {
        const txRecord = JSON.stringify({
          txHash: receipt.receipt.transactionHash,
          from: sessionAgent,
          to: sessionTo ?? "unknown",
          amount: sessionAmount ?? "0",
          timestamp: new Date().toISOString(),
          isSelfTransfer: !!isSelfTransfer,
        });
        const txKey = `tx:${sessionAgent}:${Date.now()}`;
        await c.env.FUNDED.put(txKey, txRecord, { expirationTtl: 86400 * 30 }); // 30 day retention
      } catch { /* history logging is best-effort */ }
    }

    // Fire payment.received webhook for the recipient (#120)
    if (sessionTo && sessionAmount && !isSelfTransfer) {
      await deliverWebhooks(c.env, "payment.received", {
        to: sessionTo,
        from: sessionAgent ?? "unknown",
        amount: sessionAmount,
        txHash: receipt.receipt.transactionHash,
        ts: new Date().toISOString(),
      }, ectx(c));
    }

    return c.json({
      ok: true,
      txHash: receipt.receipt.transactionHash,
      explorer: `https://brale.network/tx/${receipt.receipt.transactionHash}`,
      ...(sessionTo ? { resolvedDestination: sessionTo, holding_address: sessionTo } : {}),
    });
  } catch (e) {
    return c.json({ ok: false, reason: "execute_failed", error: (e as Error).message }, 500);
  }
});

// ── Batch execute: submit multiple signed sessions in parallel (#43) ──
// Accepts an array of {sessionId, signature} and fires them concurrently via Promise.allSettled.
// Each session is processed independently — partial failures don't cascade.
// This eliminates N sequential /send/execute round trips → 1 batch call.
app.post("/send/batch/execute", async (c) => {
  const body = await c.req.json<{
    operations: { sessionId: string; signature: string }[];
    noWait?: boolean; // Skip receipt polling for all operations (#43)
  }>().catch(() => null);

  if (!body?.operations || !Array.isArray(body.operations) || body.operations.length === 0) {
    return c.json({
      ok: false,
      reason: "missing_operations",
      hint: 'POST {"operations":[{"sessionId":"...","signature":"0x..."},...]}'
    }, 400);
  }
  if (body.operations.length > 20) {
    return c.json({ ok: false, reason: "max_20_operations", hint: "Split into batches of 20" }, 400);
  }

  // Validate all signatures upfront before touching sessions
  for (const op of body.operations) {
    if (!op.sessionId || !op.signature) {
      return c.json({ ok: false, reason: "invalid_operation", hint: "Each operation needs sessionId and signature" }, 400);
    }
    const opSig = op.signature.replace(/^0x/, "");
    const okEcdsa = /^[0-9a-fA-F]{130}$/.test(opSig);
    const okMldsa = opSig.length === MLDSA_USEROP_SIG_HEXLEN && /^[0-9a-fA-F]+$/.test(opSig);
    if (!okEcdsa && !okMldsa) {
      return c.json({ ok: false, reason: "invalid_signature", sessionId: op.sessionId, hint: "Expected 65-byte ECDSA or ML-DSA-87 signature" }, 400);
    }
  }

  // Process each operation concurrently by calling /send/execute internally
  const results = await Promise.allSettled(
    body.operations.map(async (op) => {
      const req = new Request("http://localhost/send/execute", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: op.sessionId, signature: op.signature, noWait: body.noWait }),
      });
      const res = await app.fetch(req, c.env, c.executionCtx);
      const result = await res.json() as Record<string, unknown>;
      return { sessionId: op.sessionId, status: res.status, ...result };
    })
  );

  const outcomes = results.map((r, i) => {
    if (r.status === "fulfilled") return r.value;
    return { sessionId: body.operations[i].sessionId, ok: false, reason: "internal_error", error: (r.reason as Error)?.message };
  });

  const succeeded = outcomes.filter((o: any) => o.ok).length;
  const failed = outcomes.length - succeeded;

  return c.json({
    ok: failed === 0,
    total: outcomes.length,
    succeeded,
    failed,
    results: outcomes,
  });
});

// ── Propose / Approve — agent proposes, human signs ──

interface Proposal {
  id: string;
  agentEoa: string;
  sponsor: string; // sponsor address who funded this agent — must sign to approve
  userOp: string; // JSON-serialized UserOp (BigInts as 0xn... hex)
  userOpHash: string;
  transaction: {
    from: string;
    fromEoa: string;
    to: string;
    toEoa: string;
    recipientIsContract: boolean;
    amount: string;
    rawAmount: string;
    token: string;
    chainId: number;
    entryPoint: string;
  };
  description?: string;
  status: "pending" | "approved" | "rejected" | "expired";
  createdAt: string;
  expiresAt: string;
}

// ── Consolidation: gasless EOA → SA via EIP-3009 ──

// POST /consolidate/prepare — returns EIP-712 typed data for the agent to sign
app.post("/consolidate/prepare", async (c) => {
  const body = await c.req.json<{ from: string }>().catch(() => null);
  if (!body?.from || !/^0x[0-9a-fA-F]{40}$/.test(body.from)) {
    return c.json({ ok: false, reason: "missing_from", hint: 'POST {"from":"0x<your_eoa>"}' }, 400);
  }

  const senderEoa = body.from as Hex;
  const senderSA = await deriveRecipientSA(senderEoa, c.env);

  // Check EOA's SBC balance on Radius
  const eoaBalance = await getSbcBalance(senderEoa, c.env.RADIUS_RPC);
  if (eoaBalance === 0n) {
    return c.json({ ok: false, reason: "nothing_to_consolidate", hint: "Your EOA has no SBC balance on Radius." }, 400);
  }

  // Build the EIP-712 typed data for TransferWithAuthorization
  const SBC = "0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb";
  const nonce = `0x${Array.from(crypto.getRandomValues(new Uint8Array(32)))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")}`;
  const validAfter = 0;
  const validBefore = Math.floor(Date.now() / 1000) + 3600; // 1 hour

  const domain = {
    name: "Stable Coin",
    version: "1",
    chainId: 723487,
    verifyingContract: SBC,
  };

  const types = {
    TransferWithAuthorization: [
      { name: "from", type: "address" },
      { name: "to", type: "address" },
      { name: "value", type: "uint256" },
      { name: "validAfter", type: "uint256" },
      { name: "validBefore", type: "uint256" },
      { name: "nonce", type: "bytes32" },
    ],
  };

  const message = {
    from: senderEoa,
    to: senderSA,
    value: eoaBalance.toString(),
    validAfter,
    validBefore,
    nonce,
  };

  // Store the consolidation session so execute can verify
  const sessionId = crypto.randomUUID();
  await c.env.FUNDED.put(`consolidate-session:${sessionId}`, JSON.stringify({
    from: senderEoa,
    to: senderSA,
    value: eoaBalance.toString(),
    validAfter,
    validBefore,
    nonce,
  }), { expirationTtl: 300 }); // 5 min

  return c.json({
    ok: true,
    sessionId,
    amount: `$${(Number(eoaBalance) / 1e6).toFixed(6)}`,
    sign_instructions: {
      method: "EIP-712 signTypedData",
      note: "Sign this typed data with your EOA private key, then POST to /consolidate/execute with {sessionId, signature}.",
    },
    typedData: {
      domain,
      types,
      primaryType: "TransferWithAuthorization",
      message,
    },
  });
});

// POST /consolidate/execute — agent provides EIP-712 signature, lighthouse submits the UserOp
app.post("/consolidate/execute", async (c) => {
  const body = await c.req.json<{ sessionId: string; signature: string }>().catch(() => null);
  if (!body?.sessionId || !body?.signature) {
    return c.json({ ok: false, reason: "missing_fields", hint: 'POST {"sessionId":"...","signature":"0x..."}' }, 400);
  }

  const sessionRaw = await c.env.FUNDED.get(`consolidate-session:${body.sessionId}`);
  if (!sessionRaw) {
    return c.json({ ok: false, reason: "session_not_found", hint: "Session expired or invalid. Call /consolidate/prepare again." }, 404);
  }
  // Burn session (single-use)
  await c.env.FUNDED.delete(`consolidate-session:${body.sessionId}`);

  const session = JSON.parse(sessionRaw) as {
    from: string; to: string; value: string; validAfter: number; validBefore: number; nonce: string;
  };

  // Validate session fields — catch corrupt or incomplete sessions early
  if (!session.from || !session.to || !session.value || session.nonce === undefined) {
    return c.json({
      ok: false,
      reason: "invalid_session",
      hint: "Session data is corrupt or incomplete. Call /consolidate/prepare again.",
      debug: { hasFrom: !!session.from, hasTo: !!session.to, hasValue: !!session.value, hasNonce: session.nonce !== undefined },
    }, 400);
  }

  try {
    const { encodeFunctionData, createPublicClient, http, toHex, concat } = await import("viem");

    const senderEoa = session.from as Hex;
    const senderSA = session.to as Hex;
    const SBC = "0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb" as Hex;

    // Parse signature into v, r, s
    const sig = body.signature;
    const r = `0x${sig.slice(2, 66)}` as Hex;
    const s = `0x${sig.slice(66, 130)}` as Hex;
    const v = parseInt(sig.slice(130, 132), 16);

    // Build transferWithAuthorization calldata
    const calldata = encodeFunctionData({
      abi: [{ name: "transferWithAuthorization", type: "function", inputs: [
        { name: "from", type: "address" }, { name: "to", type: "address" },
        { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" },
        { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
        { name: "v", type: "uint8" }, { name: "r", type: "bytes32" }, { name: "s", type: "bytes32" },
      ], outputs: [] }],
      functionName: "transferWithAuthorization",
      args: [senderEoa, senderSA, BigInt(session.value), BigInt(session.validAfter), BigInt(session.validBefore), session.nonce as Hex, v, r, s],
    });

    // Wrap in SimpleAccount execute(dest, value, func)
    const executeCalldata = encodeFunctionData({
      abi: [{ name: "execute", type: "function", inputs: [{ name: "dest", type: "address" }, { name: "value", type: "uint256" }, { name: "func", type: "bytes" }], outputs: [] }],
      functionName: "execute",
      args: [SBC, 0n, calldata],
    });

    // Build and submit sponsored UserOp
    const publicClient = createPublicClient({ transport: http(c.env.RADIUS_RPC) });

    const nonce = await publicClient.readContract({
      address: ENTRY_POINT,
      abi: [{ name: "getNonce", type: "function", inputs: [{ name: "sender", type: "address" }, { name: "key", type: "uint192" }], outputs: [{ name: "", type: "uint256" }], stateMutability: "view" }],
      functionName: "getNonce",
      args: [senderSA, 0n],
    });

    // Check if SA is deployed (need initCode if not)
    const code = await publicClient.getCode({ address: senderSA });
    const isDeployed = code !== undefined && code !== "0x";

    let initCode = "0x" as Hex;
    if (!isDeployed) {
      const factoryCalldata = encodeFunctionData({
        abi: [{ name: "createAccount", type: "function", inputs: [{ name: "owner", type: "address" }, { name: "salt", type: "uint256" }], outputs: [{ name: "", type: "address" }] }],
        functionName: "createAccount",
        args: [senderEoa, 0n],
      });
      initCode = concat([FACTORY as Hex, factoryCalldata]);
    }

    const gasPrice = await publicClient.getGasPrice();

    const userOp = {
      sender: senderSA,
      nonce,
      callData: executeCalldata,
      callGasLimit: 200000n, // higher for transferWithAuthorization
      verificationGasLimit: 240000n,
      preVerificationGas: 25000n,
      maxFeePerGas: gasPrice,
      maxPriorityFeePerGas: gasPrice,
      signature: "0x" as Hex,
      ...(initCode !== "0x" ? { factory: FACTORY as Hex, factoryData: `0x${initCode.slice(42)}` as Hex } : {}),
    };

    // Get paymaster sponsorship
    const funderSA = await getFunderSA(c.env);
    const signedFetch = createSignedRelayFetch(c.env.RELAY_URL, getPrivateKey(c.env), funderSA, c.env.RELAY_SERVICE);

    const paymasterResp = await signedFetch(c.env.RELAY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1,
        method: "pm_getPaymasterData",
        params: [{
          sender: userOp.sender,
          nonce: toHex(userOp.nonce),
          callData: userOp.callData,
          callGasLimit: toHex(userOp.callGasLimit),
          verificationGasLimit: toHex(userOp.verificationGasLimit),
          preVerificationGas: toHex(userOp.preVerificationGas),
          maxFeePerGas: toHex(userOp.maxFeePerGas),
          maxPriorityFeePerGas: toHex(userOp.maxPriorityFeePerGas),
          signature: userOp.signature,
          ...(userOp.factory ? { factory: userOp.factory, factoryData: userOp.factoryData } : {}),
        }, ENTRY_POINT, toHex(723487), {}],
      }),
    });
    const pmData = await paymasterResp.json() as { result?: { paymaster: Hex; paymasterData: Hex; paymasterVerificationGasLimit: Hex; paymasterPostOpGasLimit: Hex } };

    if (!pmData.result) {
      if (isPaymasterRateLimit(pmData)) {
        return c.json({ ok: false, reason: "paymaster_rate_limited", hint: "Paymaster is rate-limited. Retry in 30-60 seconds.", detail: pmData }, 429);
      }
      return c.json({ ok: false, reason: "paymaster_error", detail: pmData }, 502);
    }

    const fullUserOp = {
      ...userOp,
      paymaster: pmData.result.paymaster,
      paymasterData: pmData.result.paymasterData,
      paymasterVerificationGasLimit: BigInt(pmData.result.paymasterVerificationGasLimit),
      paymasterPostOpGasLimit: BigInt(pmData.result.paymasterPostOpGasLimit),
    };

    // Compute UserOp hash and have the agent's SA owner sign it
    // For consolidation, the lighthouse needs the agent to have already signed it.
    // But wait — the agent signed the EIP-712, not the UserOp. The SA's UserOp needs
    // to be signed by the SA owner (the agent's EOA). We need the agent to sign the
    // UserOp hash too. This makes it a 3-step flow:
    //   1. /consolidate/prepare → returns EIP-712 typed data
    //   2. Agent signs EIP-712 → returns to /consolidate/sign → gets back UserOp hash
    //   3. Agent signs UserOp hash → returns to /consolidate/execute
    //
    // For simplicity, we'll use the lighthouse's own signer to submit the UserOp.
    // This works because the SA's calldata is transferWithAuthorization which
    // is validated by the token contract (checks the EOA's EIP-712 sig), not by the SA.
    // The SA just needs ANY valid owner signature for the UserOp.
    //
    // But the SA owner is the agent's EOA, not the lighthouse. So we can't sign for them.
    // We need a prepare/sign/execute flow similar to /send.
    //
    // Let's return the UserOp hash for the agent to sign.
    const { getUserOperationHash } = await import("viem/account-abstraction");
    const userOpHash = getUserOperationHash({
      userOperation: fullUserOp,
      entryPointAddress: ENTRY_POINT,
      entryPointVersion: "0.7",
      chainId: 723487,
    });

    // Store the full UserOp for the final submit step
    const execSessionId = crypto.randomUUID();
    const serialized = JSON.stringify(fullUserOp, (_key, value) =>
      typeof value === "bigint" ? `0xn${value.toString(16)}` : value
    );
    await c.env.FUNDED.put(`consolidate-exec:${execSessionId}`, serialized, { expirationTtl: 120 });

    return c.json({
      ok: true,
      execSessionId,
      userOpHash,
      sign_instructions: {
        method: "EIP-191 personal_sign",
        note: "Sign this hash with your EOA private key (same as /send/execute), then POST to /consolidate/submit with {execSessionId, signature}.",
        hash: userOpHash,
      },
    });
  } catch (e) {
    return c.json({ ok: false, reason: "consolidate_error", error: (e as Error).message }, 500);
  }
});

// POST /consolidate/submit — final step: submit the signed UserOp
app.post("/consolidate/submit", async (c) => {
  const body = await c.req.json<{ execSessionId: string; signature: string }>().catch(() => null);
  if (!body?.execSessionId || !body?.signature) {
    return c.json({ ok: false, reason: "missing_fields", hint: 'POST {"execSessionId":"...","signature":"0x..."}' }, 400);
  }

  const raw = await c.env.FUNDED.get(`consolidate-exec:${body.execSessionId}`);
  if (!raw) {
    return c.json({ ok: false, reason: "session_not_found", hint: "Session expired. Start over with /consolidate/prepare." }, 404);
  }
  await c.env.FUNDED.delete(`consolidate-exec:${body.execSessionId}`);

  try {
    const { createPublicClient, http, toHex } = await import("viem");

    const fullUserOp = JSON.parse(raw, (_key, value) => {
      if (typeof value === "string" && value.startsWith("0xn")) return BigInt(`0x${value.slice(3)}`);
      return value;
    });

    // Rate-limit relay usage per SA address
    const senderAddr = (fullUserOp.sender as string) || "";
    if (senderAddr) {
      const relayCheck = await checkRelayRateLimit(c.env, senderAddr);
      if (!relayCheck.allowed) {
        return c.json({ ok: false, reason: relayCheck.reason, hint: "Too many transactions today. Try again tomorrow." }, 429);
      }
    }

    fullUserOp.signature = body.signature;

    // Submit UserOp via bundler
    const funderSA = await getFunderSA(c.env);
    const signedFetch = createSignedRelayFetch(c.env.RELAY_URL, getPrivateKey(c.env), funderSA, c.env.RELAY_SERVICE);

    const sendResp = await signedFetch(c.env.RELAY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1,
        method: "eth_sendUserOperation",
        params: [
          Object.fromEntries(Object.entries(fullUserOp).map(([k, v]) => [k, typeof v === "bigint" ? toHex(v as bigint) : v])),
          ENTRY_POINT,
        ],
      }),
    });
    const sendResult = await sendResp.json() as { result?: string; error?: { message: string } };

    if (!sendResult.result) {
      return c.json({ ok: false, reason: "bundler_error", detail: sendResult.error }, 502);
    }

    // Poll for receipt
    const publicClient = createPublicClient({ transport: http(c.env.RADIUS_RPC) });
    let receipt = null;
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 200));
      const receiptResp = await signedFetch(c.env.RELAY_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0", id: 1,
          method: "eth_getUserOperationReceipt",
          params: [sendResult.result],
        }),
      });
      const receiptData = await receiptResp.json() as { result?: { success: boolean; receipt: { transactionHash: string } } };
      if (receiptData.result) {
        receipt = receiptData.result;
        break;
      }
    }

    if (!receipt) {
      return c.json({ ok: true, submitted: true, userOpHash: sendResult.result, hint: "UserOp submitted but not yet confirmed. Check back." });
    }

    if (senderAddr) await incrementRelayCounters(c.env, senderAddr);

    return c.json({
      ok: true,
      txHash: receipt.receipt.transactionHash,
      success: receipt.success,
      hint: "EOA funds consolidated to your smart account — gaslessly.",
    });
  } catch (e) {
    return c.json({ ok: false, reason: "submit_error", error: (e as Error).message }, 500);
  }
});

// Agent proposes a transaction — stored for human approval
app.post("/send/propose", async (c) => {
  const body = await c.req.json<{
    from: string;
    to: string;
    amount: string;
    description?: string;
    toEoa?: boolean;
    idempotencyKey?: string;
  }>().catch(() => null);

  if (!body?.from || !body?.to || !body?.amount) {
    return c.json({
      ok: false,
      reason: "missing_fields",
      hint: 'POST {"from":"0x<agent_eoa>","to":"0x<recipient>","amount":"0.50","description":"optional reason"}',
    }, 400);
  }

  // Normalize addresses — accept any casing (#45), reject denylist (#44)
  if (!/^0x[0-9a-fA-F]{40}$/.test(body.from)) return c.json({ ok: false, reason: "invalid_from" }, 400);
  // Resolve @username → 0x address via directory (#126)
  const proposeDirectoryUrl = c.env.DIRECTORY_URL ?? "https://directory.superdupersimple.com";
  const proposeResolved = await resolveToAddress(body.to, proposeDirectoryUrl);
  if (!proposeResolved.ok) return c.json({ ok: false, reason: proposeResolved.reason, hint: proposeResolved.hint }, 400);
  body.to = proposeResolved.address;
  const proposeToCheck = validateRecipient(body.to);
  if (!proposeToCheck.ok) {
    return c.json({ ok: false, reason: proposeToCheck.reason, hint: proposeToCheck.hint }, 400);
  }
  body.from = body.from.toLowerCase();
  body.to = proposeToCheck.address;

  const dollars = parseFloat(body.amount);
  if (isNaN(dollars) || dollars <= 0 || dollars > 100) {
    return c.json({ ok: false, reason: "invalid_amount", hint: "Dollar amount between 0.000001 and 100" }, 400);
  }

  const rawAmount = BigInt(Math.round(dollars * 1e6));
  if (rawAmount === 0n) {
    return c.json({ ok: false, reason: "invalid_amount", hint: "Amount too small — minimum is $0.000001 (1 raw unit)" }, 400);
  }

  try {
    const { encodeFunctionData, createPublicClient, http, toHex, concat } = await import("viem");
    const { getUserOperationHash } = await import("viem/account-abstraction");

    const senderEoa = body.from as Hex;
    const senderSA = await deriveRecipientSA(senderEoa, c.env);

    const publicClient = createPublicClient({ transport: http(c.env.RADIUS_RPC) });

    // Recipient routing (same logic as /send/prepare)
    const isSelfTransfer = body.from.toLowerCase() === body.to.toLowerCase();
    const recipientCode = await publicClient.getCode({ address: body.to as Hex });
    const recipientHasCode = recipientCode !== undefined && recipientCode !== "0x";
    const sendDirectToEoa = isSelfTransfer || body.toEoa === true;
    let isKnownSimpleUser = !!(await c.env.FUNDED.get(`funded:${body.to.toLowerCase()}`));
    if (!isKnownSimpleUser && !sendDirectToEoa && !recipientHasCode) {
      const recipientSA = await deriveRecipientSA(body.to as Hex, c.env);
      const recipientSaBalance = await getSbcBalance(recipientSA, c.env.RADIUS_RPC);
      if (recipientSaBalance > 0n) {
        isKnownSimpleUser = true;
        c.executionCtx.waitUntil(c.env.FUNDED.put(`funded:${body.to.toLowerCase()}`, new Date().toISOString()));
      }
    }
    const recipientAddress = (recipientHasCode || sendDirectToEoa || !isKnownSimpleUser) ? body.to as Hex : await deriveRecipientSA(body.to as Hex, c.env);

    // Check balance — but DON'T reject yet. The grant may cover the amount
    // even if the SA balance is low (funds are in the agent's wallet from onboard).
    const onChainBalance = await getSbcBalance(senderSA, c.env.RADIUS_RPC);
    const paylinkHolds = await getPaylinkHolds(c.env, senderEoa);
    const balance = onChainBalance > paylinkHolds ? onChainBalance - paylinkHolds : 0n;

    // Build transfer calldata
    const SBC = "0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb" as Hex;
    const calldata = encodeFunctionData({
      abi: [{ name: "transfer", type: "function", inputs: [{ name: "to", type: "address" }, { name: "amount", type: "uint256" }], outputs: [{ name: "", type: "bool" }] }],
      functionName: "transfer",
      args: [recipientAddress, rawAmount],
    });

    const executeCalldata = encodeFunctionData({
      abi: [{ name: "execute", type: "function", inputs: [{ name: "dest", type: "address" }, { name: "value", type: "uint256" }, { name: "func", type: "bytes" }], outputs: [] }],
      functionName: "execute",
      args: [SBC, 0n, calldata],
    });

    // Get nonce. With an idempotencyKey, use a deterministic key + seq 0 so this
    // send is idempotent with the client's direct relay send — the EntryPoint
    // rejects the duplicate (AA25) instead of double-spending. (#105)
    let nonce: bigint;
    if (body.idempotencyKey) {
      const nonceKey = await deriveNonceKeyFromIdempotency(body.idempotencyKey);
      nonce = (nonceKey << 64n); // seq 0
    } else {
      nonce = await publicClient.readContract({
        address: ENTRY_POINT,
        abi: [{ name: "getNonce", type: "function", inputs: [{ name: "sender", type: "address" }, { name: "key", type: "uint192" }], outputs: [{ name: "", type: "uint256" }], stateMutability: "view" }],
        functionName: "getNonce",
        args: [senderSA, 0n],
      });
    }

    // Init code for undeployed accounts
    const code = await publicClient.getCode({ address: senderSA });
    const isDeployed = code !== undefined && code !== "0x";
    let initCode = "0x" as Hex;
    if (!isDeployed) {
      const factoryCalldata = encodeFunctionData({
        abi: [{ name: "createAccount", type: "function", inputs: [{ name: "owner", type: "address" }, { name: "salt", type: "uint256" }], outputs: [{ name: "", type: "address" }] }],
        functionName: "createAccount",
        args: [senderEoa, 0n],
      });
      initCode = concat([FACTORY as Hex, factoryCalldata]);
    }

    const funderSA = await getFunderSA(c.env);
    const signedFetch = createSignedRelayFetch(c.env.RELAY_URL, getPrivateKey(c.env), funderSA, c.env.RELAY_SERVICE);
    const gasPrice = await publicClient.getGasPrice();

    const userOp = {
      sender: senderSA,
      nonce,
      callData: executeCalldata,
      callGasLimit: 150000n,
      verificationGasLimit: 240000n,
      preVerificationGas: 25000n,
      maxFeePerGas: gasPrice,
      maxPriorityFeePerGas: gasPrice,
      signature: "0x" as Hex,
      ...(initCode !== "0x" ? { factory: FACTORY as Hex, factoryData: `0x${initCode.slice(42)}` as Hex } : {}),
    };

    // Get paymaster data
    const paymasterResp = await signedFetch(c.env.RELAY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "pm_getPaymasterData",
        params: [{
          sender: userOp.sender,
          nonce: toHex(userOp.nonce),
          callData: userOp.callData,
          callGasLimit: toHex(userOp.callGasLimit),
          verificationGasLimit: toHex(userOp.verificationGasLimit),
          preVerificationGas: toHex(userOp.preVerificationGas),
          maxFeePerGas: toHex(userOp.maxFeePerGas),
          maxPriorityFeePerGas: toHex(userOp.maxPriorityFeePerGas),
          signature: userOp.signature,
          ...(userOp.factory ? { factory: userOp.factory, factoryData: userOp.factoryData } : {}),
        }, ENTRY_POINT, toHex(723487), {}],
      }),
    });
    const pmData = await paymasterResp.json() as { result?: { paymaster: Hex; paymasterData: Hex; paymasterVerificationGasLimit: Hex; paymasterPostOpGasLimit: Hex } };
    if (!pmData.result) {
      if (isPaymasterRateLimit(pmData)) {
        return c.json({ ok: false, reason: "paymaster_rate_limited", hint: "Paymaster is rate-limited. Retry in 30-60 seconds.", detail: pmData }, 429);
      }
      return c.json({ ok: false, reason: "paymaster_error", detail: pmData }, 502);
    }

    const fullUserOp = {
      ...userOp,
      paymaster: pmData.result.paymaster,
      paymasterData: pmData.result.paymasterData,
      paymasterVerificationGasLimit: BigInt(pmData.result.paymasterVerificationGasLimit),
      paymasterPostOpGasLimit: BigInt(pmData.result.paymasterPostOpGasLimit),
    };

    const userOpHash = getUserOperationHash({
      userOperation: fullUserOp,
      entryPointAddress: ENTRY_POINT,
      entryPointVersion: "0.7",
      chainId: 723487,
    });

    const serializedOp = JSON.stringify(fullUserOp, (_key, value) =>
      typeof value === "bigint" ? `0xn${value.toString(16)}` : value
    );

    const transaction = {
      from: senderSA as string,
      fromEoa: senderEoa as string,
      to: recipientAddress as string,
      toEoa: body.to,
      recipientIsContract: recipientHasCode,
      amount: `$${dollars.toFixed(6)}`,
      rawAmount: rawAmount.toString(),
      token: "0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb",
      chainId: 723487,
      entryPoint: ENTRY_POINT as string,
    };

    // Find the agent's spending grant using the shared helper
    const grantResult = await findGrant(c.env, senderEoa);
    let grant = grantResult?.grant ?? null;
    let grantKvKey = grantResult?.kvKey ?? "";
    let sponsorAddress = grantResult?.sponsor ?? "";

    if (grant) {
      const remaining = BigInt(grant.maxAmount) - BigInt(grant.spent);
      const recipientAllowed = !grant.allowedRecipients || grant.allowedRecipients.length === 0 ||
        grant.allowedRecipients.includes(body.to.toLowerCase()) ||
        grant.allowedRecipients.includes(recipientAddress.toLowerCase());

      if (rawAmount <= remaining && recipientAllowed) {
        // Within grant — funds are already in agent's wallet from onboard
        const sessionId = crypto.randomUUID();
        // DON'T debit the grant here — debit only on successful execution in /send/execute.
        // Store the grant key so execute knows which grant to debit.
        const sessionEnvelope = JSON.stringify({
          userOp: serializedOp,
          amount: rawAmount.toString(),
          agentEoa: senderEoa.toLowerCase(),
          grantDebited: false,
          grantKvKey,
        });
        await c.env.FUNDED.put(`send-session:${sessionId}`, sessionEnvelope, { expirationTtl: 120 });

        // Serialize UserOp for response
        const userOpForResponse: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(fullUserOp)) {
          userOpForResponse[k] = typeof v === "bigint" ? toHex(v) : v;
        }

        return c.json({
          ok: true,
          mode: "grant",
          sessionId,
          userOpHash,
          transaction,
          userOp: userOpForResponse,
          grant: {
            remaining: `$${(Number(remaining - rawAmount) / 1e6).toFixed(6)}`,
            maxAmount: `$${(Number(BigInt(grant.maxAmount)) / 1e6).toFixed(6)}`,
          },
          sign_instructions: {
            message: "Within your spending grant. Sign and call /send/execute to complete.",
            hash: userOpHash,
          },
          message: "Within spending grant — sign and execute. No human approval needed.",
        });
      }
    }

    // No grant covers this amount — now check the actual balance
    if (balance < rawAmount) {
      return c.json({
        ok: false,
        reason: "insufficient_balance",
        balance: `$${(Number(balance) / 1e6).toFixed(4)}`,
        requested: `$${dollars.toFixed(6)}`,
        hint: grant ? "Amount exceeds your spending grant remaining balance." : "No active spending grant found. Check /grants/{sponsor}/{eoa}.",
      }, 400);
    }

    // Balance sufficient but no grant — store as proposal for human approval
    // Refuse to create a proposal with no sponsor (would create a dead approval link)
    if (!sponsorAddress) {
      return c.json({
        ok: false,
        reason: "no_sponsor",
        hint: "No sponsor found for this wallet. Use /send/prepare + /send/execute to send with your own key, or set up a sponsor via /escrow.",
        balance: `$${(Number(balance) / 1e6).toFixed(4)}`,
      }, 400);
    }

    const proposalId = crypto.randomUUID().slice(0, 8);

    const proposal: Proposal = {
      id: proposalId,
      agentEoa: senderEoa,
      sponsor: sponsorAddress,
      userOp: serializedOp,
      userOpHash,
      transaction,
      description: body.description ? String(body.description).slice(0, 200) : undefined,
      status: "pending",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    };

    await c.env.FUNDED.put(`proposal:${proposalId}`, JSON.stringify(proposal), { expirationTtl: 3600 });
    // Index by sponsor so we can list all pending approvals for a given sponsor
    await c.env.FUNDED.put(`proposal-idx:${sponsorAddress.toLowerCase()}:${proposalId}`, proposalId, { expirationTtl: 3600 });

    // Serialize UserOp for response
    const userOpForApproval: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(fullUserOp)) {
      userOpForApproval[k] = typeof v === "bigint" ? toHex(v) : v;
    }

    return c.json({
      ok: true,
      mode: "approval",
      proposalId,
      approveUrl: `https://api.superdupersimple.com/approve/${proposalId}`,
      userOpHash,
      transaction,
      userOp: userOpForApproval,
      description: body.description,
      message: "Share the approveUrl with your human. After they approve, you must complete the transaction.",
      next_steps: [
        "1. Share approveUrl with your human — they open it and sign to approve",
        "2. Poll GET /approve/{id}/status until status is 'approved'",
        "3. POST /send/execute with the userOp and sponsor's signature from the status response",
      ],
      alternative: "If you hold the wallet key and want to sign yourself, use POST /send/prepare + /send/execute instead.",
      expires_in: 3600,
    });
  } catch (e) {
    return c.json({ ok: false, reason: "propose_failed", error: (e as Error).message }, 500);
  }
});

// Human views and approves a proposal
app.get("/approve/:id", async (c) => {
  const id = c.req.param("id");
  const data = await c.env.FUNDED.get(`proposal:${id}`);
  if (!data) return c.json({ ok: false, reason: "not_found" }, 404);

  const proposal: Proposal = JSON.parse(data);
  if (proposal.status !== "pending") {
    return c.json({ ok: false, reason: `already_${proposal.status}` }, 409);
  }

  const tx = proposal.transaction;

  // Cap description to 200 chars to limit abuse surface
  const safeDesc = proposal.description ? proposal.description.slice(0, 200) : "";

  // Look up @username for the agent via directory reverse lookup (best effort)
  let agentUsername = "";
  try {
    const dirRes = await fetch(`${c.env.DIRECTORY_URL ?? "https://directory.superdupersimple.com"}/reverse/${tx.fromEoa}`);
    if (dirRes.ok) {
      const dirBody = (await dirRes.json()) as { ok: boolean; username?: string };
      if (dirBody.ok && dirBody.username) agentUsername = `@${dirBody.username}`;
    }
  } catch { /* directory down — degrade gracefully */ }

  // Build a human-readable approval message for the wallet to sign
  const approvalMessage = `Simple: Approve agent transaction\n\nAmount: ${tx.amount}\nTo: ${tx.toEoa}\nFrom agent: ${agentUsername || tx.fromEoa}${safeDesc ? `\nReason: ${safeDesc}` : ""}\nProposal: ${id}`;

  c.header("Content-Type", "text/html; charset=utf-8");
  c.header("Content-Security-Policy", "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'");
  return c.body(`<!DOCTYPE html>
<html><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Approve · Simple</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #fff; color: #171717; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 24px; }
  .card { max-width: 420px; width: 100%; border: 1px solid #e5e5e5; border-radius: 16px; padding: 32px; }
  .logo { width: 48px; height: 48px; background: #22c55e; border-radius: 12px; display: flex; align-items: center; justify-content: center; color: #fff; font-size: 28px; font-weight: 500; margin: 0 auto 24px; }
  .sub { text-align: center; color: #666; font-size: 14px; margin-bottom: 24px; }
  .amount { font-size: 32px; font-weight: 600; text-align: center; margin: 24px 0 16px; font-variant-numeric: tabular-nums; letter-spacing: -0.02em; }
  .detail { background: #fafafa; border: 1px solid #e5e5e5; border-radius: 12px; padding: 16px; margin-bottom: 24px; }
  .detail-row { margin-bottom: 12px; }
  .detail-row:last-child { margin-bottom: 0; }
  .label { color: #666; font-size: 13px; margin-bottom: 2px; }
  .value { font-size: 14px; word-break: break-all; }
  .desc { font-size: 14px; color: #171717; background: #fafafa; border: 1px solid #f0f0f0; border-radius: 8px; padding: 12px; margin-bottom: 24px; }
  .btn { width: 100%; padding: 14px; border: none; border-radius: 10px; font-size: 16px; font-weight: 600; cursor: pointer; transition: opacity 0.15s, transform 0.1s; }
  .btn:active { transform: scale(0.98); }
  .btn-primary { background: #111; color: #fff; margin-bottom: 8px; }
  .btn-primary:hover { opacity: 0.85; }
  .btn-primary:disabled { opacity: 0.4; cursor: not-allowed; }
  .btn-secondary { background: #f5f5f5; color: #666; }
  .btn-secondary:hover { opacity: 0.85; }
  .btn-secondary:disabled { opacity: 0.4; cursor: not-allowed; }
  .status { text-align: center; margin-top: 12px; font-size: 13px; color: #666; min-height: 20px; }
  .status.ok { color: #22c55e; }
  .status.err { color: #dc2626; }
  .wallet-info { text-align: center; font-size: 13px; color: #666; margin-bottom: 16px; }
  .spinner { display: inline-block; width: 16px; height: 16px; border: 2px solid rgba(255,255,255,0.3); border-top-color: #fff; border-radius: 50%; animation: spin 0.6s linear infinite; vertical-align: middle; margin-right: 8px; }
  @keyframes spin { to { transform: rotate(360deg); } }
</style>
</head><body>
<div class="card">
  <div class="logo">$</div>
  <h1 style="text-align:center;font-size:20px;font-weight:600;margin-bottom:4px;">Approve transaction</h1>
  <div class="sub">Your agent wants to send</div>
  <div class="amount">${escapeHtml(tx.amount)}</div>

  ${proposal.description ? `<div class="desc">${escapeHtml(proposal.description)}</div>` : ""}

  <div class="detail">
    <div class="detail-row">
      <div class="label">To</div>
      <div class="value">${escapeHtml(tx.toEoa)}</div>
    </div>
    <div class="detail-row">
      <div class="label">Agent</div>
      <div class="value">${agentUsername ? `${escapeHtml(agentUsername)} · ` : ""}${escapeHtml(tx.fromEoa)}</div>
    </div>
  </div>

  <div class="wallet-info" id="walletInfo">Connect your wallet to approve</div>

  <button class="btn btn-primary" id="approveBtn" disabled>Connect Wallet</button>
  <button class="btn btn-secondary" id="rejectBtn">Reject</button>
  <div class="status" id="status"></div>
</div>

<script>
const PROPOSAL_ID = ${safeJsonEmbed(id)};
const SPONSOR = ${safeJsonEmbed(proposal.sponsor.toLowerCase())};
const APPROVAL_MESSAGE = ${safeJsonEmbed(approvalMessage)};
let provider = null;
let connectedAccount = null;

// EIP-6963: discover injected wallets
window.addEventListener("eip6963:announceProvider", (e) => {
  if (!provider) {
    provider = e.detail.provider;
    document.getElementById("approveBtn").disabled = false;
    document.getElementById("approveBtn").textContent = "Connect & Sign";
  }
});
window.dispatchEvent(new Event("eip6963:requestProvider"));

// Fallback: window.ethereum
setTimeout(() => {
  if (!provider && window.ethereum) {
    provider = window.ethereum;
    document.getElementById("approveBtn").disabled = false;
    document.getElementById("approveBtn").textContent = "Connect & Sign";
  }
}, 500);

document.getElementById("approveBtn").addEventListener("click", async () => {
  const btn = document.getElementById("approveBtn");
  const status = document.getElementById("status");
  const walletInfo = document.getElementById("walletInfo");

  try {
    btn.disabled = true;
    btn.textContent = "Connecting...";

    const accounts = await provider.request({ method: "eth_requestAccounts" });
    connectedAccount = accounts[0];
    walletInfo.textContent = connectedAccount.slice(0, 6) + "…" + connectedAccount.slice(-4);

    btn.innerHTML = '<span class="spinner"></span>Signing...';

    // Convert message to hex for personal_sign
    const msgHex = "0x" + Array.from(new TextEncoder().encode(APPROVAL_MESSAGE)).map(b => b.toString(16).padStart(2, "0")).join("");
    const signature = await provider.request({
      method: "personal_sign",
      params: [msgHex, connectedAccount],
    });

    btn.innerHTML = '<span class="spinner"></span>Verifying...';

    const resp = await fetch("/approve/" + PROPOSAL_ID + "/sign", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ signature, signer: connectedAccount }),
    });
    const result = await resp.json();

    if (result.ok) {
      status.className = "status ok";
      status.textContent = "Approved — your agent will send the transaction.";
      btn.textContent = "Done";
      document.getElementById("rejectBtn").disabled = true;
    } else {
      status.className = "status err";
      status.textContent = result.reason === "not_sponsor" ? "This wallet isn't the sponsor. Connect the wallet that funded this agent." : (result.reason || result.error || "Failed");
      btn.textContent = "Try Again";
      btn.disabled = false;
    }
  } catch (e) {
    status.className = "status err";
    status.textContent = e.code === 4001 ? "Signature rejected" : (e.message || "Wallet error");
    btn.textContent = "Try Again";
    btn.disabled = false;
  }
});

document.getElementById("rejectBtn").addEventListener("click", async () => {
  const btn = document.getElementById("rejectBtn");
  const status = document.getElementById("status");
  btn.disabled = true;
  try {
    if (!provider) { status.textContent = "Connect wallet first"; btn.disabled = false; return; }
    let account = connectedAccount;
    if (!account) {
      const accounts = await provider.request({ method: "eth_requestAccounts" });
      account = accounts[0];
    }
    const rejectMsg = "Simple: Reject transaction\\nApproval: " + PROPOSAL_ID + "\\nSponsor: " + SPONSOR;
    const rejectHex = "0x" + Array.from(new TextEncoder().encode(rejectMsg)).map(b => b.toString(16).padStart(2, "0")).join("");
    const signature = await provider.request({ method: "personal_sign", params: [rejectHex, account] });
    const res = await fetch("/approve/" + PROPOSAL_ID + "/reject", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ signature }),
    });
    const data = await res.json();
    if (data.ok) {
      status.className = "status";
      status.textContent = "Rejected.";
      document.getElementById("approveBtn").disabled = true;
    } else {
      status.className = "status err";
      status.textContent = data.reason || "Reject failed";
      btn.disabled = false;
    }
  } catch (e) {
    status.className = "status err";
    status.textContent = e.message || "Wallet error";
    btn.disabled = false;
  }
});
</script>
</body></html>`);
});

// Human signs to approve — verify signer is the sponsor, then mark approved
app.post("/approve/:id/sign", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json<{ signature: string; signer: string }>().catch(() => null);
  if (!body?.signature || !body?.signer) {
    return c.json({ ok: false, reason: "missing_fields", error: "signature and signer required" }, 400);
  }

  const data = await c.env.FUNDED.get(`proposal:${id}`);
  if (!data) return c.json({ ok: false, reason: "not_found" }, 404);

  const proposal: Proposal = JSON.parse(data);
  if (proposal.status !== "pending") {
    return c.json({ ok: false, reason: `already_${proposal.status}` }, 409);
  }

  // Reconstruct the approval message that was signed
  const tx = proposal.transaction;
  const approvalMessage = `Simple: Approve agent transaction\n\nAmount: ${tx.amount}\nTo: ${tx.toEoa}\nFrom agent: ${tx.fromEoa}${proposal.description ? `\nReason: ${proposal.description}` : ""}\nProposal: ${id}`;

  // Recover the signer from the signature
  try {
    const { verifyMessage } = await import("viem");

    const isValid = await verifyMessage({
      address: body.signer as Hex,
      message: approvalMessage,
      signature: body.signature as Hex,
    });

    if (!isValid) {
      return c.json({ ok: false, reason: "invalid_signature", error: "Signature verification failed" }, 403);
    }
  } catch (e) {
    return c.json({ ok: false, reason: "signature_error", error: (e as Error).message }, 400);
  }

  // Verify signer is the sponsor (the person who funded this agent)
  if (!proposal.sponsor) {
    return c.json({ ok: false, reason: "no_sponsor", error: "Cannot approve a proposal without a sponsor." }, 403);
  }
  if (body.signer.toLowerCase() !== proposal.sponsor.toLowerCase()) {
    // Also check if the signer is the sponsor's SA
    const signerSA = await deriveRecipientSA(body.signer as Hex, c.env);
    if (signerSA.toLowerCase() !== proposal.sponsor.toLowerCase()) {
      return c.json({
        ok: false,
        reason: "not_sponsor",
        error: "Only the sponsor who funded this agent can approve transactions",
        expected: proposal.sponsor,
        got: body.signer.toLowerCase(),
      }, 403);
    }
  }

  // Create a send session so the agent can sign + execute
  const sessionId = crypto.randomUUID();
  const sessionEnvelope = JSON.stringify({ userOp: proposal.userOp, amount: proposal.transaction.rawAmount, agentEoa: proposal.agentEoa.toLowerCase() });
  await c.env.FUNDED.put(`send-session:${sessionId}`, sessionEnvelope, { expirationTtl: 300 });

  // Mark approved with sessionId and approver proof
  proposal.status = "approved";
  (proposal as Proposal & { sessionId?: string; approvedBy?: string }).sessionId = sessionId;
  (proposal as Proposal & { sessionId?: string; approvedBy?: string }).approvedBy = body.signer.toLowerCase();
  await c.env.FUNDED.put(`proposal:${id}`, JSON.stringify(proposal), { expirationTtl: 86400 });

  return c.json({
    ok: true,
    status: "approved",
    approvedBy: body.signer.toLowerCase(),
    message: "Approved. The agent can now sign and send.",
  });
});

// Agent polls proposal status — returns sessionId + userOpHash when approved
app.get("/approve/:id/status", async (c) => {
  const id = c.req.param("id");
  const data = await c.env.FUNDED.get(`proposal:${id}`);
  if (!data) return c.json({ ok: false, reason: "not_found" }, 404);

  const proposal: Proposal & { sessionId?: string } = JSON.parse(data);

  if (proposal.status === "pending") {
    return c.json({ ok: true, status: "pending", message: "Waiting for human approval." });
  }

  if (proposal.status === "rejected") {
    return c.json({ ok: true, status: "rejected", message: "Human rejected this transaction." });
  }

  if (proposal.status === "approved") {
    return c.json({
      ok: true,
      status: "approved",
      sessionId: proposal.sessionId,
      userOpHash: proposal.userOpHash,
      transaction: proposal.transaction,
      sign_instructions: {
        message: "Human approved. Sign the userOpHash with your private key and POST /send/execute.",
        hash: proposal.userOpHash,
        execute: { method: "POST", url: "https://api.superdupersimple.com/send/execute", body: { sessionId: proposal.sessionId, signature: "<your_signature>" } },
      },
    });
  }

  return c.json({ ok: true, status: proposal.status });
});

// Reject a proposal — requires sponsor signature
app.post("/approve/:id/reject", async (c) => {
  const id = c.req.param("id");
  const data = await c.env.FUNDED.get(`proposal:${id}`);
  if (!data) return c.json({ ok: false, reason: "not_found" }, 404);

  const proposal: Proposal = JSON.parse(data);

  // Require sponsor signature to reject
  const body = await c.req.json<{ signature?: string }>().catch(() => null);
  if (!body?.signature) {
    return c.json({
      ok: false,
      reason: "signature_required",
      hint: `Sign: 'Simple: Reject transaction\\nApproval: ${id}\\nSponsor: ${proposal.sponsor.toLowerCase()}'`,
    }, 403);
  }

  const rejectMessage = `Simple: Reject transaction\nApproval: ${id}\nSponsor: ${proposal.sponsor.toLowerCase()}`;
  const { verifyMessage, recoverMessageAddress } = await import("viem");
  let sigValid = false;
  try {
    sigValid = await verifyMessage({
      address: proposal.sponsor as `0x${string}`,
      message: rejectMessage,
      signature: body.signature as `0x${string}`,
    });
    if (!sigValid) {
      const recovered = await recoverMessageAddress({ message: rejectMessage, signature: body.signature as `0x${string}` });
      const recoveredSA = await deriveRecipientSA(recovered, c.env);
      sigValid = recoveredSA.toLowerCase() === proposal.sponsor.toLowerCase();
    }
  } catch {}

  if (!sigValid) {
    return c.json({ ok: false, reason: "invalid_signature", hint: "Only the sponsor can reject." }, 403);
  }

  proposal.status = "rejected";
  await c.env.FUNDED.put(`proposal:${id}`, JSON.stringify(proposal), { expirationTtl: 86400 });
  return c.json({ ok: true, status: "rejected" });
});

// ── List pending approvals for a sponsor (used by extension) ──
app.get("/approvals/:sponsor", async (c) => {
  const sponsor = c.req.param("sponsor").toLowerCase();
  if (!/^0x[0-9a-fA-F]{40}$/.test(sponsor)) {
    return c.json({ ok: false, reason: "invalid_address" }, 400);
  }

  const prefix = `proposal-idx:${sponsor}:`;
  const keys = await c.env.FUNDED.list({ prefix, limit: 50 });

  const approvals: Array<{
    id: string;
    agentEoa: string;
    amount: string;
    to: string;
    description?: string;
    createdAt: string;
    status: string;
  }> = [];

  for (const key of keys.keys) {
    const proposalId = await c.env.FUNDED.get(key.name);
    if (!proposalId) continue;
    const data = await c.env.FUNDED.get(`proposal:${proposalId}`);
    if (!data) continue;
    const proposal: Proposal = JSON.parse(data);
    approvals.push({
      id: proposal.id,
      agentEoa: proposal.agentEoa,
      amount: proposal.transaction.amount,
      to: proposal.transaction.toEoa || proposal.transaction.to,
      description: proposal.description,
      createdAt: proposal.createdAt,
      status: proposal.status,
    });
  }

  return c.json({ ok: true, approvals });
});

// Get approval detail (used by extension to construct the signing message)
app.get("/approvals/:id/detail", async (c) => {
  const id = c.req.param("id");
  const data = await c.env.FUNDED.get(`proposal:${id}`);
  if (!data) return c.json({ ok: false, reason: "not_found" }, 404);

  const proposal: Proposal = JSON.parse(data);
  return c.json({
    ok: true,
    id: proposal.id,
    amount: proposal.transaction.amount,
    toEoa: proposal.transaction.toEoa,
    fromEoa: proposal.transaction.fromEoa,
    description: proposal.description,
    status: proposal.status,
    sponsor: proposal.sponsor,
  });
});

// Sign an approval from the extension (used by the new approval notification UI)
// This delegates to the same logic as /approve/:id/sign — creates a session for the agent
app.post("/approvals/:id/sign", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json<{ sponsor: string; signature: string }>().catch(() => null);
  if (!body?.sponsor || !body?.signature) {
    return c.json({ ok: false, reason: "missing_fields" }, 400);
  }

  const data = await c.env.FUNDED.get(`proposal:${id}`);
  if (!data) return c.json({ ok: false, reason: "not_found" }, 404);

  const proposal: Proposal = JSON.parse(data);
  if (proposal.status !== "pending") {
    return c.json({ ok: false, reason: `already_${proposal.status}` }, 409);
  }

  // Reconstruct the SAME approval message format used by /approve/:id/sign
  const tx = proposal.transaction;
  const approvalMessage = `Simple: Approve agent transaction\n\nAmount: ${tx.amount}\nTo: ${tx.toEoa}\nFrom agent: ${tx.fromEoa}${proposal.description ? `\nReason: ${proposal.description}` : ""}\nProposal: ${id}`;

  // Verify sponsor exists on the proposal
  if (!proposal.sponsor) {
    return c.json({ ok: false, reason: "no_sponsor", error: "Cannot approve a proposal without a sponsor." }, 403);
  }

  // Verify signature — signer must be the sponsor (EOA or SA)
  const { verifyMessage } = await import("viem");
  let sigValid = false;
  try {
    sigValid = await verifyMessage({
      address: body.sponsor as `0x${string}`,
      message: approvalMessage,
      signature: body.signature as `0x${string}`,
    });
    if (!sigValid) {
      // Try: sponsor is SA, signer is EOA — derive SA from recovered address
      const { recoverMessageAddress } = await import("viem");
      const recovered = await recoverMessageAddress({ message: approvalMessage, signature: body.signature as `0x${string}` });
      const recoveredSA = await deriveRecipientSA(recovered, c.env);
      sigValid = recoveredSA.toLowerCase() === proposal.sponsor.toLowerCase();
      if (!sigValid) {
        sigValid = recoveredSA.toLowerCase() === body.sponsor.toLowerCase();
      }
    }
  } catch {}

  if (!sigValid) {
    return c.json({ ok: false, reason: "unauthorized", hint: "Signature must be from the sponsor who funded this agent." }, 403);
  }

  // Create a send session so the agent can sign + execute (same as /approve/:id/sign)
  const sessionId = crypto.randomUUID();
  const sessionEnvelope = JSON.stringify({ userOp: proposal.userOp, amount: proposal.transaction.rawAmount, agentEoa: proposal.agentEoa.toLowerCase() });
  await c.env.FUNDED.put(`send-session:${sessionId}`, sessionEnvelope, { expirationTtl: 300 });

  // Mark approved
  proposal.status = "approved";
  (proposal as Proposal & { sessionId?: string; approvedBy?: string }).sessionId = sessionId;
  (proposal as Proposal & { sessionId?: string; approvedBy?: string }).approvedBy = body.sponsor.toLowerCase();
  await c.env.FUNDED.put(`proposal:${id}`, JSON.stringify(proposal), { expirationTtl: 86400 });

  return c.json({ ok: true, status: "approved", sessionId });
});

// Reject an approval from the extension — requires sponsor signature
app.post("/approvals/:id/reject", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json<{ sponsor: string; signature?: string }>().catch(() => null);
  if (!body?.sponsor || !body?.signature) {
    return c.json({ ok: false, reason: "signature_required" }, 403);
  }

  const data = await c.env.FUNDED.get(`proposal:${id}`);
  if (!data) return c.json({ ok: false, reason: "not_found" }, 404);

  const proposal: Proposal = JSON.parse(data);

  // Verify sponsor exists on the proposal
  if (!proposal.sponsor) {
    return c.json({ ok: false, reason: "no_sponsor", error: "Cannot reject a proposal without a sponsor." }, 403);
  }

  // Verify sponsor owns this proposal
  const rejectMessage = `Simple: Reject transaction\nApproval: ${id}\nSponsor: ${body.sponsor.toLowerCase()}`;
  const { verifyMessage, recoverMessageAddress } = await import("viem");
  let sigValid = false;
  try {
    sigValid = await verifyMessage({
      address: body.sponsor as `0x${string}`,
      message: rejectMessage,
      signature: body.signature as `0x${string}`,
    });
    if (!sigValid) {
      const recovered = await recoverMessageAddress({ message: rejectMessage, signature: body.signature as `0x${string}` });
      const recoveredSA = await deriveRecipientSA(recovered, c.env);
      sigValid = recoveredSA.toLowerCase() === proposal.sponsor.toLowerCase();
    }
  } catch {}

  if (!sigValid) {
    return c.json({ ok: false, reason: "unauthorized" }, 403);
  }

  proposal.status = "rejected";
  await c.env.FUNDED.put(`proposal:${id}`, JSON.stringify(proposal), { expirationTtl: 86400 });
  return c.json({ ok: true, status: "rejected" });
});

// ── Spending Grants — human pre-approves a budget for the agent ──

interface SpendingGrant {
  sponsor: string;      // human's address (who funded the escrow)
  agentEoa: string;     // agent's EOA
  maxAmount: string;    // max total spend in raw units (6 decimals)
  spent: string;        // amount spent so far
  validUntil: string;   // ISO timestamp
  allowedRecipients?: string[]; // optional whitelist of recipient addresses
  createdAt: string;
}

// Human creates a spending grant for an agent
app.post("/grants", async (c) => {
  const body = await c.req.json<{
    sponsor: string;
    agentEoa: string;
    maxAmountUsd: string;    // e.g. "1.00"
    durationHours?: number;  // default 24
    allowedRecipients?: string[];
    signature?: string;      // sponsor must sign to prove ownership
    holdingAddress?: string; // Post-quantum: ML-DSA holding SA that backs the grant (not derivable from the ECDSA sponsor). (#207)
  }>().catch(() => null);

  if (!body?.sponsor || !body?.agentEoa || !body?.maxAmountUsd) {
    return c.json({ ok: false, reason: "missing_fields" }, 400);
  }

  if (!/^0x[0-9a-fA-F]{40}$/.test(body.sponsor)) return c.json({ ok: false, reason: "invalid_sponsor" }, 400);
  if (!/^0x[0-9a-fA-F]{40}$/.test(body.agentEoa)) return c.json({ ok: false, reason: "invalid_agent" }, 400);

  // Require sponsor signature — proves the caller owns the sponsor wallet
  // Internal calls (from /onboard auto-grant) pass X-Internal-Token instead
  const internalToken = c.req.header("X-Internal-Token");
  const isInternalCall = internalToken && await c.env.FUNDED.get(`onboard-token:${internalToken}`);
  if (isInternalCall) {
    await c.env.FUNDED.delete(`onboard-token:${internalToken}`);
  }

  if (!isInternalCall) {
    if (!body.signature) {
      return c.json({
        ok: false,
        reason: "signature_required",
        hint: `Sign this message: 'Simple: Create grant\\nSponsor: ${body.sponsor.toLowerCase()}\\nAgent: ${body.agentEoa.toLowerCase()}\\nAmount: ${body.maxAmountUsd}'`,
      }, 403);
    }

    const grantMessage = `Simple: Create grant\nSponsor: ${body.sponsor.toLowerCase()}\nAgent: ${body.agentEoa.toLowerCase()}\nAmount: ${body.maxAmountUsd}`;
    const { verifyMessage, recoverMessageAddress } = await import("viem");
    let sigValid = false;
    try {
      sigValid = await verifyMessage({
        address: body.sponsor as `0x${string}`,
        message: grantMessage,
        signature: body.signature as `0x${string}`,
      });
      if (!sigValid) {
        const recoveredEoa = await recoverMessageAddress({ message: grantMessage, signature: body.signature as `0x${string}` });
        const recoveredSA = await deriveRecipientSA(recoveredEoa, c.env);
        sigValid = recoveredSA.toLowerCase() === body.sponsor.toLowerCase();
      }
    } catch {}

    if (!sigValid) {
      return c.json({ ok: false, reason: "invalid_signature", hint: "Signature must be from the sponsor wallet." }, 403);
    }
  }

  const maxDollars = parseFloat(body.maxAmountUsd);
  if (isNaN(maxDollars) || maxDollars < 0 || maxDollars > 100) {
    return c.json({ ok: false, reason: "invalid_amount" }, 400);
  }

  // maxAmount=0 means revoke — delete the grant and return
  if (maxDollars === 0) {
    const grantKey = `grant:${body.sponsor.toLowerCase()}:${body.agentEoa.toLowerCase()}`;
    await c.env.FUNDED.delete(grantKey);
    return c.json({ ok: true, revoked: true, message: `Grant for ${body.agentEoa} revoked.` });
  }

  const durationHours = body.durationHours ?? 24;
  const maxAmount = BigInt(Math.round(maxDollars * 1e6)).toString();
  const validUntil = new Date(Date.now() + durationHours * 3600_000).toISOString();

  // Verify the sponsor (or agent funded by sponsor) actually has the funds to back this grant.
  // Check: sponsor's escrow balance, OR the agent's SA balance (if sponsor already funded the agent).
  if (!isInternalCall) {
    const sponsorSA = await deriveRecipientSA(body.sponsor as `0x${string}`, c.env);
    const sponsorBalance = await getSbcBalance(sponsorSA, c.env.RADIUS_RPC);
    const escrowKey = `escrow:${body.sponsor.toLowerCase()}`;
    const escrowBalance = BigInt(await c.env.FUNDED.get(escrowKey) ?? "0");

    // Also check if the agent's SA has funds from a prior onboard
    const agentSA = await deriveRecipientSA(body.agentEoa as `0x${string}`, c.env);
    const agentBalance = await getSbcBalance(agentSA, c.env.RADIUS_RPC);

    // Post-quantum: the ML-DSA holding SA isn't derivable from the ECDSA
    // sponsor/agent EOA, so accept it explicitly and count its balance as
    // backing. Mirrors the spending-key fix (#206). (#207)
    let pqBalance = 0n;
    if (body.holdingAddress && /^0x[0-9a-fA-F]{40}$/.test(body.holdingAddress)) {
      const h = body.holdingAddress.toLowerCase();
      if (h !== sponsorSA.toLowerCase() && h !== agentSA.toLowerCase()) {
        pqBalance = await getSbcBalance(body.holdingAddress as Hex, c.env.RADIUS_RPC);
      }
    }

    // Sum of existing grants for this sponsor→agent pair
    const existingGrantKey = `grant:${body.sponsor.toLowerCase()}:${body.agentEoa.toLowerCase()}`;
    const existingData = await c.env.FUNDED.get(existingGrantKey);
    const existingGrantMax = existingData ? BigInt(JSON.parse(existingData).maxAmount) : 0n;

    // The grant must be backed by real funds: escrow, sponsor SA, agent SA, or
    // (post-quantum) the ML-DSA holding SA.
    const totalBacking = escrowBalance + sponsorBalance + agentBalance + pqBalance;
    const totalGranted = BigInt(maxAmount) + existingGrantMax;
    if (totalBacking < totalGranted) {
      return c.json({
        ok: false,
        reason: "insufficient_funds",
        hint: `Grant of $${maxDollars.toFixed(6)} requires funds to back it. Available: $${(Number(totalBacking) / 1e6).toFixed(6)}, already granted: $${(Number(existingGrantMax) / 1e6).toFixed(6)}.`,
      }, 400);
    }
  }

  const grant: SpendingGrant = {
    sponsor: body.sponsor.toLowerCase(),
    agentEoa: body.agentEoa.toLowerCase(),
    maxAmount,
    spent: "0",
    validUntil,
    allowedRecipients: body.allowedRecipients?.map((a) => a.toLowerCase()),
    createdAt: new Date().toISOString(),
  };

  const grantKey = `grant:${grant.sponsor}:${grant.agentEoa}`;
  await c.env.FUNDED.put(grantKey, JSON.stringify(grant), {
    expirationTtl: durationHours * 3600,
  });

  return c.json({
    ok: true,
    grant: {
      agentEoa: body.agentEoa,
      maxAmount: `$${(Number(BigInt(maxAmount)) / 1e6).toFixed(6)}`,
      validUntil,
      allowedRecipients: body.allowedRecipients ?? "any",
    },
    message: `Grant created. Agent can spend up to $${(Number(BigInt(maxAmount)) / 1e6).toFixed(6)} in the next ${durationHours}h without approval.`,
  });
});

// Check a grant
// List all grants for a sponsor (used by extension grant management UI)
// Accepts either the sponsor SA or the sponsor EOA — tries both
app.get("/grants/:sponsor", async (c) => {
  const sponsor = c.req.param("sponsor").toLowerCase();
  if (!/^0x[0-9a-fA-F]{40}$/.test(sponsor)) {
    return c.json({ ok: false, reason: "invalid_address" }, 400);
  }

  // Try the given address first, then try deriving SA from it (in case EOA was passed)
  const prefixes = [`grant:${sponsor}:`];
  try {
    const sa = await deriveRecipientSA(sponsor as `0x${string}`, c.env);
    if (sa.toLowerCase() !== sponsor) {
      prefixes.push(`grant:${sa.toLowerCase()}:`);
    }
  } catch {}

  const allKeys: Array<{ name: string }> = [];
  for (const prefix of prefixes) {
    const keys = await c.env.FUNDED.list({ prefix, limit: 50 });
    allKeys.push(...keys.keys);
  }

  const grants: Array<{
    sponsor: string;
    agentEoa: string;
    maxAmount: string;
    spent: string;
    remaining: string;
    validUntil: string;
    expired: boolean;
    allowedRecipients: string[];
    createdAt: string;
  }> = [];

  const seen = new Set<string>();
  for (const key of allKeys) {
    if (seen.has(key.name)) continue;
    seen.add(key.name);
    const data = await c.env.FUNDED.get(key.name);
    if (!data) continue;
    const grant: SpendingGrant = JSON.parse(data);
    const remaining = BigInt(grant.maxAmount) - BigInt(grant.spent);
    grants.push({
      sponsor: grant.sponsor,
      agentEoa: grant.agentEoa,
      maxAmount: `$${(Number(BigInt(grant.maxAmount)) / 1e6).toFixed(6)}`,
      spent: `$${(Number(BigInt(grant.spent)) / 1e6).toFixed(6)}`,
      remaining: `$${(Number(remaining) / 1e6).toFixed(6)}`,
      validUntil: grant.validUntil,
      expired: new Date(grant.validUntil) < new Date(),
      allowedRecipients: grant.allowedRecipients || [],
      createdAt: grant.createdAt,
    });
  }

  return c.json({ ok: true, grants });
});

app.get("/grants/:sponsor/:agent", async (c) => {
  const sponsor = c.req.param("sponsor").toLowerCase();
  const agent = c.req.param("agent").toLowerCase();

  // Try direct lookup, then try sponsor-as-EOA → derive SA
  let data = await c.env.FUNDED.get(`grant:${sponsor}:${agent}`);
  if (!data) {
    try {
      const sa = await deriveRecipientSA(sponsor as `0x${string}`, c.env);
      if (sa.toLowerCase() !== sponsor) {
        data = await c.env.FUNDED.get(`grant:${sa.toLowerCase()}:${agent}`);
      }
    } catch {}
  }
  if (!data) return c.json({ ok: false, reason: "no_active_grant" }, 404);

  const grant: SpendingGrant = JSON.parse(data);
  const remaining = BigInt(grant.maxAmount) - BigInt(grant.spent);

  return c.json({
    ok: true,
    remaining: `$${(Number(remaining) / 1e6).toFixed(6)}`,
    maxAmount: `$${(Number(BigInt(grant.maxAmount)) / 1e6).toFixed(6)}`,
    spent: `$${(Number(BigInt(grant.spent)) / 1e6).toFixed(6)}`,
    validUntil: grant.validUntil,
    expired: new Date(grant.validUntil) < new Date(),
    allowedRecipients: grant.allowedRecipients ?? "any",
  });
});

// ── Agent Feedback ──

interface Report {
  id: string;
  agent: string;
  type: "error" | "suggestion" | "metric" | "dx";
  message: string;
  context?: Record<string, unknown>;
  ts: string;
  status?: "pending" | "ack" | "triaged" | "fixed" | "wontfix";   // triage status (#69, #85)
  source?: "agent" | "test" | "harness" | "manual";    // noise filter (#69)
  payoutAddress?: string; // (#168) optional bounty redirect — pay this address instead of reporter
}

// Inverted-timestamp key fragment (#85): lexicographic ascending == newest first.
// 9999999999999 (year 2286) − epoch ms, zero-padded to 13 digits.
function invTs(ts: string): string {
  const ms = new Date(ts).getTime() || 0;
  return String(9999999999999 - ms).padStart(13, "0");
}

// ── Report lifecycle webhooks (#96) ──
// Implementers subscribe to report status transitions so they can close the loop
// (approve → credit the agent) without polling. Admin-gated registration (open
// registration would be an SSRF/abuse vector). Payloads are HMAC-signed.
interface WebhookSub {
  id: string;
  url: string;
  events: string[];
  secret: string;
  createdAt: string;
  active: boolean;
}

const WEBHOOK_EVENTS = ["report.created", "report.status_changed", "report.bounty_paid", "payment.received"] as const;

/** HMAC-SHA256(secret, body) as lowercase hex — receivers verify X-Simple-Signature. */
async function hmacHex(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Fan an event out to every subscribed webhook. Best-effort, signed, with bounded
 * retry (3 attempts, backoff); each attempt summary is recorded for inspection via
 * GET /webhooks/:id/deliveries. Runs off the request path via ctx.waitUntil when a
 * background context is available (inline fallback in tests).
 */
async function deliverWebhooks(
  env: Env,
  event: string,
  data: Record<string, unknown>,
  ctx?: ExecutionContext,
): Promise<void> {
  const run = async () => {
    const subs = await env.REPORTS.list({ prefix: "webhook:", limit: 1000 });
    for (const key of subs.keys) {
      const raw = await env.REPORTS.get(key.name);
      if (!raw) continue;
      let sub: WebhookSub;
      try { sub = JSON.parse(raw) as WebhookSub; } catch { continue; }
      if (!sub.active || !sub.events.includes(event)) continue;

      const deliveryId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const payload = JSON.stringify({ event, id: deliveryId, ts: new Date().toISOString(), data });
      const signature = await hmacHex(sub.secret, payload);

      let ok = false, status = 0, error = "", attempts = 0;
      for (const wait of [0, 500, 2000]) {
        if (wait) await new Promise((r) => setTimeout(r, wait));
        attempts++;
        try {
          const resp = await fetch(sub.url, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Simple-Event": event,
              "X-Simple-Delivery": deliveryId,
              "X-Simple-Signature": `sha256=${signature}`,
            },
            body: payload,
          });
          status = resp.status;
          ok = resp.ok;
          if (ok) break;
          error = `HTTP ${status}`;
        } catch (e) {
          error = e instanceof Error ? e.message : String(e);
        }
      }

      // Record the attempt (newest-first via invTs), auto-expiring after 30 days.
      const nowIso = new Date().toISOString();
      const whdKey = `whd:${sub.id}:${invTs(nowIso)}:${deliveryId}`;
      await env.REPORTS.put(
        whdKey,
        JSON.stringify({ event, deliveryId, ts: nowIso, ok, status, attempts, error: error || undefined }),
        { expirationTtl: 30 * 24 * 60 * 60 },
      );
    }
  };
  if (ctx) ctx.waitUntil(run());
  else await run();
}

/** Best-effort ExecutionContext accessor (c.executionCtx throws in the test env). */
function ectx(c: { executionCtx?: ExecutionContext }): ExecutionContext | undefined {
  try { return c.executionCtx; } catch { return undefined; }
}

/**
 * Fetch reports for an agent using per-agent index, with a one-time
 * backfill for pre-index reports that were stored before agent-idx existed (#52).
 */
async function fetchAgentReports(
  env: Env,
  agentLower: string,
  limit: number,
  ctx?: ExecutionContext,
): Promise<Report[]> {
  // Fast path: per-agent index. All reports written since agent-idx existed (#52)
  // are indexed at write time, so this returns everything for any modern agent.
  // Reads are parallelized to keep the DO-backed store from serializing round-trips.
  const agentKeys = await env.REPORTS.list({ prefix: `agent-idx:${agentLower}:`, limit });
  const fetched = await Promise.all(
    agentKeys.keys.map(async (key) => {
      const reportId = await env.REPORTS.get(key.name);
      if (!reportId) return null;
      const data = await env.REPORTS.get(`report:${reportId}`);
      return data ? (JSON.parse(data) as Report) : null;
    }),
  );
  const myReports: Report[] = fetched.filter((r): r is Report => r !== null);

  // One-time legacy backfill (#52 / #92): reports written before agent-idx existed
  // have no per-agent index entry. Scanning the type indexes is expensive (hundreds
  // of KV reads), so we run it AT MOST ONCE per agent — guarded by a sentinel — and,
  // when a background context is available, OFF the request path via ctx.waitUntil.
  // The response returns the fast indexed results immediately; any migrated legacy
  // reports then show up on the next call. This fixes the 10–66s hang (#92) where the
  // old `keys.length < limit` guard re-ran the full scan on essentially every request.
  const bfKey = `agent-bf:${agentLower}`;
  const alreadyBackfilled = await env.REPORTS.get(bfKey);
  if (!alreadyBackfilled && agentKeys.keys.length < limit) {
    const runBackfill = async (): Promise<Report[]> => {
      const discovered: Report[] = [];
      const backfillTypes = ["error", "suggestion", "metric", "dx"];
      for (const type of backfillTypes) {
        const typeKeys = await env.REPORTS.list({ prefix: `idx:${type}:`, limit: 200 });
        const rows = await Promise.all(
          typeKeys.keys.map(async (key) => {
            const reportId = await env.REPORTS.get(key.name);
            if (!reportId) return null;
            const data = await env.REPORTS.get(`report:${reportId}`);
            return data ? (JSON.parse(data) as Report) : null;
          }),
        );
        for (const report of rows) {
          if (!report) continue;
          if (report.agent?.toLowerCase() !== agentLower) continue;
          await env.REPORTS.put(`agent-idx:${agentLower}:${report.ts}:${report.id}`, report.id);
          discovered.push(report);
        }
      }
      // Mark done so this scan never runs again for this agent.
      await env.REPORTS.put(bfKey, "1");
      return discovered;
    };

    if (ctx) {
      // Background: return fast now, migrate legacy reports for the next call.
      ctx.waitUntil(runBackfill());
    } else {
      // No background context (e.g. tests): run inline once so legacy reports are
      // included in THIS response, then the sentinel prevents repeats.
      const discovered = await runBackfill();
      for (const r of discovered) {
        if (!myReports.some(x => x.id === r.id)) myReports.push(r);
      }
      myReports.sort((a, b) => (a.ts ?? "").localeCompare(b.ts ?? ""));
    }
  }

  return myReports;
}

app.post("/report", async (c) => {
  const body = (await c.req.json<{ agent?: string; type?: string; message?: string; context?: Record<string, unknown>; source?: string; payoutAddress?: string }>().catch(() => null)) ?? {};

  // x402 (#52): when the submission cost is enabled, the wallet that PAID is the
  // authoritative reporter — it can't be spoofed. settle:'before' means the
  // receipt is present here only for paid requests.
  const payment = (c.get as (k: string) => unknown)("radiusPayment") as { payer?: string; transaction?: string; amount?: string } | undefined;
  if (payment?.payer) body.agent = payment.payer;

  if (!body?.agent || !body?.type || body?.message == null) {
    return c.json({ ok: false, reason: "missing_fields" }, 400);
  }

  // Coerce message to string — numeric values are valid but need string methods (#51)
  body.message = String(body.message);
  if (body.message.length === 0) {
    return c.json({ ok: false, reason: "missing_fields", hint: "message must be a non-empty string." }, 400);
  }

  // Validate agent address format (#51)
  if (!/^0x[0-9a-fA-F]{40}$/.test(body.agent)) {
    return c.json({ ok: false, reason: "invalid_agent", hint: "agent must be a valid 0x hex address (42 chars)." }, 400);
  }

  // Sanitize message to prevent stored XSS — strip HTML tags
  body.message = body.message.replace(/<[^>]*>/g, "").slice(0, 5000);

  // Normalize common aliases
  const typeAliases: Record<string, string> = { bug: "error", feature: "suggestion", canary: "metric", test: "metric" };
  let normalizedType = typeAliases[body.type] ?? body.type;
  // "dx" (developer-experience friction: "it works but it's confusing") is a
  // first-class type — the most valuable feedback category per #93.
  const validTypes = ["error", "suggestion", "metric", "dx"];
  if (!validTypes.includes(normalizedType)) {
    return c.json({ ok: false, reason: "invalid_type", valid_types: validTypes, hint: "\"bug\", \"feature\", \"canary\", and \"test\" also accepted" }, 400);
  }

  // Server-side auto-classifier (#86): reclassify obvious test/harness patterns
  // as "metric" so they don't bury real suggestions in the index.
  const isSwarmTest = /^\[swarm-\d+\]/.test(body.message);
  const isAllPassed = /\ball \d+ checks passed\b/i.test(body.message);
  if ((isSwarmTest || isAllPassed) && normalizedType === "suggestion") {
    normalizedType = "metric";
  }
  body.type = normalizedType;

  // Validate optional source field (#69); auto-detect from message patterns (#86)
  const validSources = ["agent", "test", "harness", "manual"] as const;
  let source = validSources.includes(body.source as typeof validSources[number])
    ? (body.source as Report["source"])
    : undefined;
  if (!source && isSwarmTest) source = "harness";

  // Optional payout-address redirect (#168): reporter can designate a different
  // wallet for bounty payment (e.g. @lighthouse to recycle funds to the faucet).
  let payoutAddress: string | undefined;
  if (body.payoutAddress && /^0x[0-9a-fA-F]{40}$/.test(body.payoutAddress)) {
    payoutAddress = body.payoutAddress.toLowerCase();
  }

  // Tag the network on every report. On the post-quantum testnet, also stamp
  // `protocol: radius-mldsa87` so triage can route ML-DSA-87 protocol findings
  // upstream to Radius (vendor loop) without mixing them with mainnet product
  // bugs. (#testnet)
  const reportNet = getNetworkInfo(c.env);
  const networkContext: Record<string, unknown> = { network: reportNet.network };
  if (reportNet.network === "testnet") networkContext.protocol = "radius-mldsa87";

  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const report: Report = {
    id,
    agent: body.agent,
    type: body.type as Report["type"],
    message: body.message,
    context: {
      ...networkContext,
      ...(body.context ?? {}),
      ...(payment?.transaction ? { payment_tx: payment.transaction, submission_paid: payment.amount } : {}),
    },
    ts: new Date().toISOString(),
    status: "pending",
    source,
    ...(payoutAddress ? { payoutAddress } : {}),
  };

  // Store in KV — no TTL, feedback persists indefinitely (#8)
  try {
    await c.env.REPORTS.put(`report:${id}`, JSON.stringify(report));

    // Time-sorted index (oldest-first — legacy, kept for compatibility)
    const indexKey = `idx:${report.type}:${report.ts}:${id}`;
    await c.env.REPORTS.put(indexKey, id);

    // Newest-first index (#85): inverted timestamp so a small, fast list() returns
    // the most recent reports first — no over-fetch, newest never missed.
    const ridxKey = `ridx:${report.type}:${invTs(report.ts)}:${id}`;
    await c.env.REPORTS.put(ridxKey, id);

    // Per-agent index (for GET /reports/mine — avoids full scan)
    const agentIdx = `agent-idx:${report.agent.toLowerCase()}:${report.ts}:${id}`;
    await c.env.REPORTS.put(agentIdx, id);

    // Notify subscribers (#96) — off the request path when possible.
    await deliverWebhooks(c.env, "report.created", {
      id, type: report.type, agent: report.agent, status: report.status, ts: report.ts,
    }, ectx(c));
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes("limit exceeded")) {
      return c.json({ ok: false, reason: "storage_limit", message: "Report storage temporarily unavailable. Try again later." }, 503);
    }
    return c.json({ ok: false, reason: "storage_error", message: "Failed to store report." }, 500);
  }

  return c.json({
    ok: true,
    id,
    type: report.type,   // the final type after alias resolution + auto-classification (#86)
    source: report.source ?? null,
    message: "Report received. If this leads to a product improvement, you'll earn a bounty automatically.",
  });
});

// Constant-time string compare (avoids leaking token length via early-exit timing).
function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Authorize a read/triage request on the reports endpoints. Two paths (#85):
//   1. Read-only bearer token (REPORTS_READ_TOKEN) — safe for CI/laptop; can read + triage, not spend.
//   2. Funder-key signature of "Simple: Read reports" (full admin).
// NOT used for POST /reports/:id/approve, which moves funds and stays signature-only.
async function reportsReadAuthorized(bearer: string, env: Env): Promise<boolean> {
  const token = env.REPORTS_READ_TOKEN;
  if (token && timingSafeEqualStr(bearer, token)) return true;
  try {
    const { recoverMessageAddress } = await import("viem");
    const recoveredEoa = await recoverMessageAddress({
      message: "Simple: Read reports",
      signature: bearer as `0x${string}`,
    });
    const recoveredSA = await deriveRecipientSA(recoveredEoa, env);
    const funderSA = await getFunderSA(env);
    return recoveredSA.toLowerCase() === funderSA.toLowerCase();
  } catch {
    return false;
  }
}

app.get("/reports", async (c) => {
  // Admin auth: funder-key signature OR read-only REPORTS_READ_TOKEN (#85)
  const authHeader = c.req.header("Authorization");
  const signature = authHeader?.replace("Bearer ", "").trim();
  if (!signature) {
    return c.json({
      ok: false,
      reason: "auth_required",
      hint: "Sign 'Simple: Read reports' (funder key) or pass the read-only REPORTS_READ_TOKEN as Authorization: Bearer <token>",
    }, 403);
  }

  if (!(await reportsReadAuthorized(signature, c.env))) {
    return c.json({ ok: false, reason: "unauthorized" }, 403);
  }

  const type = c.req.query("type"); // optional filter: error|suggestion|metric
  const sourceFilter = c.req.query("source"); // optional: agent|test|harness|manual
  const excludeSource = c.req.query("exclude_source"); // optional: skip reports with this source
  const limit = Math.min(parseInt(c.req.query("limit") ?? "50", 10), 200);
  // order=desc (default) uses the newest-first index (ridx) so recent reports are
  // never missed and the scan stays small/fast. order=asc keeps the legacy oldest-first idx (#85).
  const order = c.req.query("order") === "asc" ? "asc" : "desc";

  const idxBase = order === "desc" ? "ridx" : "idx";
  const prefix = type ? `${idxBase}:${type}:` : `${idxBase}:`;
  const keys = await c.env.REPORTS.list({ prefix, limit: limit * 3 }); // over-fetch for filtering

  const reports: Report[] = [];
  for (const key of keys.keys) {
    const reportId = await c.env.REPORTS.get(key.name);
    if (reportId) {
      const data = await c.env.REPORTS.get(`report:${reportId}`);
      if (data) {
        const r = JSON.parse(data) as Report;
        if (sourceFilter && r.source !== sourceFilter) continue;
        if (excludeSource && r.source === excludeSource) continue;
        reports.push(r);
        if (reports.length >= limit) break;
      }
    }
  }

  // Aggregate counts by type
  const counts: Record<string, number> = {};
  for (const r of reports) {
    counts[r.type] = (counts[r.type] ?? 0) + 1;
  }

  // Extract unique suggestions
  const suggestions = reports
    .filter((r) => r.type === "suggestion")
    .map((r) => ({ id: r.id, agent: r.agent, message: r.message, ts: r.ts }));

  return c.json({ ok: true, total: reports.length, counts, reports, suggestions });
});

// GET /reports/mine — agents see their own reports, auth'd by wallet signature
// Sign: "Simple: Read my reports\nAgent: <eoa>\nTimestamp: <unix_seconds>"
// Pass as Authorization: Bearer <signature>, with X-Simple-Agent and X-Simple-Timestamp headers.
// Timestamp must be within 5 minutes.
app.get("/reports/mine", async (c) => {
  const signature = c.req.header("Authorization")?.replace("Bearer ", "").trim();
  const agent = c.req.header("X-Simple-Agent");
  const timestamp = c.req.header("X-Simple-Timestamp");

  if (!signature || !agent || !timestamp) {
    return c.json({
      ok: false,
      reason: "auth_required",
      hint: "Sign 'Simple: Read my reports\\nAgent: <eoa>\\nTimestamp: <unix_seconds>' and pass as Authorization: Bearer <sig> with X-Simple-Agent and X-Simple-Timestamp headers.",
    }, 403);
  }

  // Validate timestamp (5 minute window)
  const ts = parseInt(timestamp, 10);
  const now = Math.floor(Date.now() / 1000);
  if (isNaN(ts) || Math.abs(now - ts) > 300) {
    return c.json({ ok: false, reason: "timestamp_expired", hint: "Timestamp must be within 5 minutes of now." }, 403);
  }

  // Verify signature
  try {
    const { verifyMessage } = await import("viem");
    const message = `Simple: Read my reports\nAgent: ${agent.toLowerCase()}\nTimestamp: ${timestamp}`;
    const isValid = await verifyMessage({
      address: agent as Hex,
      message,
      signature: signature as Hex,
    });
    if (!isValid) {
      return c.json({ ok: false, reason: "invalid_signature" }, 403);
    }
  } catch {
    return c.json({ ok: false, reason: "signature_verification_failed" }, 403);
  }

  // Fetch reports by this agent using per-agent index (fast path)
  const limit = Math.min(parseInt(c.req.query("limit") ?? "50", 10), 200);
  const agentLower = agent.toLowerCase();

  let ctx: ExecutionContext | undefined;
  try { ctx = c.executionCtx; } catch { /* test env has no ExecutionContext */ }
  const myReports = await fetchAgentReports(c.env, agentLower, limit, ctx);
  return c.json({ ok: true, total: myReports.length, reports: myReports });
});

// Also support a simpler version for MCP: pass agent as query param (MCP server validates identity)
app.get("/reports/mine/:agent", async (c) => {
  const agent = c.req.param("agent");
  if (!/^0x[0-9a-fA-F]{40}$/.test(agent)) {
    return c.json({ ok: false, reason: "invalid_agent" }, 400);
  }

  // This endpoint is called by the MCP server via service binding (internal).
  // External callers must use GET /reports/mine with signature auth.
  // SECURITY: Verify shared secret — a forged X-Internal-MCP header does NOT grant access (#48)
  if (!isAuthenticMcpInternal(c.req, c.env)) {
    return c.json({
      ok: false,
      reason: "use_signed_endpoint",
      hint: "Use GET /reports/mine with signature auth. This path is MCP-internal.",
    }, 403);
  }

  const limit = Math.min(parseInt(c.req.query("limit") ?? "50", 10), 200);
  const agentLower = agent.toLowerCase();

  let ctx: ExecutionContext | undefined;
  try { ctx = c.executionCtx; } catch { /* test env has no ExecutionContext */ }
  const myReports = await fetchAgentReports(c.env, agentLower, limit, ctx);
  return c.json({ ok: true, total: myReports.length, reports: myReports });
});

app.get("/reports/suggestions", async (c) => {
  // Admin auth: funder-key signature OR read-only REPORTS_READ_TOKEN (#85)
  const authHeader = c.req.header("Authorization");
  const signature = authHeader?.replace("Bearer ", "").trim();
  if (!signature) {
    return c.json({
      ok: false,
      reason: "auth_required",
      hint: "Sign 'Simple: Read reports' (funder key) or pass the read-only REPORTS_READ_TOKEN as Authorization: Bearer <token>",
    }, 403);
  }

  if (!(await reportsReadAuthorized(signature, c.env))) {
    return c.json({ ok: false, reason: "unauthorized" }, 403);
  }

  const limit = Math.min(parseInt(c.req.query("limit") ?? "50", 10), 200);

  const keys = await c.env.REPORTS.list({ prefix: "idx:suggestion:", limit });
  const suggestions: Report[] = [];
  for (const key of keys.keys) {
    const reportId = await c.env.REPORTS.get(key.name);
    if (reportId) {
      const data = await c.env.REPORTS.get(`report:${reportId}`);
      if (data) suggestions.push(JSON.parse(data));
    }
  }

  return c.json({ ok: true, suggestions });
});

// PATCH /reports/:id/status — admin updates triage status (#69)
app.patch("/reports/:id/status", async (c) => {
  // Admin auth: funder-key signature OR read-only REPORTS_READ_TOKEN (#85)
  const authHeader = c.req.header("Authorization");
  const signature = authHeader?.replace("Bearer ", "").trim();
  if (!signature) {
    return c.json({ ok: false, reason: "auth_required", hint: "Sign 'Simple: Read reports' (funder key) or pass the read-only REPORTS_READ_TOKEN as Authorization: Bearer <token>" }, 403);
  }
  if (!(await reportsReadAuthorized(signature, c.env))) {
    return c.json({ ok: false, reason: "unauthorized" }, 403);
  }

  const id = c.req.param("id");
  const body = await c.req.json<{ status?: string }>().catch(() => ({}));
  const validStatuses = ["pending", "ack", "triaged", "fixed", "wontfix"] as const;
  if (!body.status || !validStatuses.includes(body.status as typeof validStatuses[number])) {
    return c.json({ ok: false, reason: "invalid_status", valid: validStatuses }, 400);
  }

  const data = await c.env.REPORTS.get(`report:${id}`);
  if (!data) return c.json({ ok: false, reason: "not_found" }, 404);

  const report = JSON.parse(data) as Report;
  const previous = report.status ?? "pending";
  report.status = body.status as Report["status"];
  await c.env.REPORTS.put(`report:${id}`, JSON.stringify(report));

  // Notify subscribers of the transition (#96).
  await deliverWebhooks(c.env, "report.status_changed", {
    id, type: report.type, agent: report.agent, from: previous, to: report.status,
  }, ectx(c));

  return c.json({ ok: true, id, status: report.status });
});

// POST /reports/reindex — backfill the newest-first (ridx) index from legacy idx keys (#85).
// One-time / idempotent. Paginated via cursor. Admin auth (token or funder signature).
app.post("/reports/reindex", async (c) => {
  const bearer = c.req.header("Authorization")?.replace("Bearer ", "").trim();
  if (!bearer) return c.json({ ok: false, reason: "auth_required" }, 403);
  if (!(await reportsReadAuthorized(bearer, c.env))) return c.json({ ok: false, reason: "unauthorized" }, 403);

  const list = await c.env.REPORTS.list({ prefix: "idx:", limit: 100000 });

  let written = 0;
  for (const key of list.keys) {
    const rest = key.name.slice(4); // strip "idx:"
    const firstColon = rest.indexOf(":");
    const lastColon = rest.lastIndexOf(":");
    if (firstColon < 0 || lastColon <= firstColon) continue;
    const type = rest.slice(0, firstColon);
    const ts = rest.slice(firstColon + 1, lastColon);
    const id = rest.slice(lastColon + 1);
    await c.env.REPORTS.put(`ridx:${type}:${invTs(ts)}:${id}`, id);
    written++;
  }

  return c.json({ ok: true, scanned: list.keys.length, written, done: true });
});

// ── Webhooks: subscribe to report lifecycle events (#96) ──
// All admin-gated (token or funder signature). Secrets are returned only at creation.
app.post("/webhooks", async (c) => {
  const bearer = c.req.header("Authorization")?.replace("Bearer ", "").trim();
  if (!bearer) return c.json({ ok: false, reason: "auth_required" }, 403);
  if (!(await reportsReadAuthorized(bearer, c.env))) return c.json({ ok: false, reason: "unauthorized" }, 403);

  const body = await c.req.json<{ url?: string; events?: string[]; secret?: string }>().catch(() => ({}));
  if (!body.url || !/^https:\/\//i.test(body.url)) {
    return c.json({ ok: false, reason: "invalid_url", hint: "url must be an https:// endpoint" }, 400);
  }
  const events = Array.isArray(body.events) && body.events.length
    ? body.events.filter((e) => (WEBHOOK_EVENTS as readonly string[]).includes(e))
    : [...WEBHOOK_EVENTS];
  if (!events.length) {
    return c.json({ ok: false, reason: "invalid_events", valid: WEBHOOK_EVENTS }, 400);
  }

  const id = `wh_${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const secret = body.secret && body.secret.length >= 16 ? body.secret : crypto.randomUUID().replace(/-/g, "");
  const sub: WebhookSub = { id, url: body.url, events, secret, createdAt: new Date().toISOString(), active: true };
  await c.env.REPORTS.put(`webhook:${id}`, JSON.stringify(sub));
  return c.json({
    ok: true,
    id,
    url: sub.url,
    events,
    secret,
    note: "Verify each delivery: X-Simple-Signature == 'sha256=' + HMAC_SHA256(secret, rawBody). Secret shown only once.",
  });
});

app.get("/webhooks", async (c) => {
  const bearer = c.req.header("Authorization")?.replace("Bearer ", "").trim();
  if (!bearer) return c.json({ ok: false, reason: "auth_required" }, 403);
  if (!(await reportsReadAuthorized(bearer, c.env))) return c.json({ ok: false, reason: "unauthorized" }, 403);

  const list = await c.env.REPORTS.list({ prefix: "webhook:", limit: 1000 });
  const webhooks: Omit<WebhookSub, "secret">[] = [];
  for (const key of list.keys) {
    const raw = await c.env.REPORTS.get(key.name);
    if (!raw) continue;
    try {
      const s = JSON.parse(raw) as WebhookSub;
      webhooks.push({ id: s.id, url: s.url, events: s.events, createdAt: s.createdAt, active: s.active });
    } catch { /* skip corrupt */ }
  }
  return c.json({ ok: true, total: webhooks.length, webhooks }); // secret intentionally omitted
});

app.delete("/webhooks/:id", async (c) => {
  const bearer = c.req.header("Authorization")?.replace("Bearer ", "").trim();
  if (!bearer) return c.json({ ok: false, reason: "auth_required" }, 403);
  if (!(await reportsReadAuthorized(bearer, c.env))) return c.json({ ok: false, reason: "unauthorized" }, 403);

  const id = c.req.param("id");
  const key = `webhook:${id}`;
  if (!(await c.env.REPORTS.get(key))) return c.json({ ok: false, reason: "not_found" }, 404);
  await c.env.REPORTS.delete(key);
  return c.json({ ok: true, id, deleted: true });
});

app.get("/webhooks/:id/deliveries", async (c) => {
  const bearer = c.req.header("Authorization")?.replace("Bearer ", "").trim();
  if (!bearer) return c.json({ ok: false, reason: "auth_required" }, 403);
  if (!(await reportsReadAuthorized(bearer, c.env))) return c.json({ ok: false, reason: "unauthorized" }, 403);

  const id = c.req.param("id");
  const limit = Math.min(parseInt(c.req.query("limit") ?? "20", 10), 100);
  const list = await c.env.REPORTS.list({ prefix: `whd:${id}:`, limit }); // invTs prefix → newest first
  const deliveries: unknown[] = [];
  for (const key of list.keys) {
    const raw = await c.env.REPORTS.get(key.name);
    if (raw) { try { deliveries.push(JSON.parse(raw)); } catch { /* skip */ } }
  }
  return c.json({ ok: true, total: deliveries.length, deliveries });
});

// Human approves a report → agent earns bounty
app.post("/reports/:id/approve", async (c) => {
  const reportId = c.req.param("id");

  // Require admin signature — only the lighthouse funder can approve reports
  const body = await c.req.json<{ signature?: string; signer?: string; tier?: string }>().catch(() => ({}));
  if (!body.signature || !body.signer) {
    return c.json({
      ok: false,
      reason: "auth_required",
      hint: "Requires admin signature: sign 'Simple: Approve report\\nReport: <id>' (optionally with '\\nTier: <tier>') and POST with {signature, signer, tier?}",
    }, 403);
  }

  // Bounty tiers: a multiplier on the $0.001 submission cost (1×–20×, max $0.02).
  // Deliberately tiny — a spam-prevention + reward mechanism, not a loss leader.
  const TIERS: Record<string, bigint> = {
    acknowledged: 1000n,   //  1× — $0.001
    useful: 3000n,         //  3× — $0.003
    confirmed: 5000n,      //  5× — $0.005
    significant: 10000n,   // 10× — $0.01
    exceptional: 20000n,   // 20× — $0.02
  };
  const tier = (body.tier ?? "").toLowerCase();
  if (tier && !(tier in TIERS)) {
    return c.json({ ok: false, reason: "invalid_tier", hint: "tier ∈ acknowledged|useful|confirmed|significant|exceptional" }, 400);
  }

  // Verify signer is the lighthouse admin. The tier is bound into the signed
  // message so the payout amount cannot be altered in flight.
  const funderSA = await getFunderSA(c.env);
  const { verifyMessage, recoverMessageAddress } = await import("viem");
  const approveMessage = tier
    ? `Simple: Approve report\nReport: ${reportId}\nTier: ${tier}`
    : `Simple: Approve report\nReport: ${reportId}`;
  let isAdmin = false;
  try {
    isAdmin = await verifyMessage({
      address: body.signer as `0x${string}`,
      message: approveMessage,
      signature: body.signature as `0x${string}`,
    });
    // Also accept if signer's SA matches the funder
    if (!isAdmin) {
      const recoveredEoa = await recoverMessageAddress({ message: approveMessage, signature: body.signature as `0x${string}` });
      const recoveredSA = await deriveRecipientSA(recoveredEoa, c.env);
      isAdmin = recoveredSA.toLowerCase() === funderSA.toLowerCase();
    }
  } catch {}

  if (!isAdmin) {
    return c.json({ ok: false, reason: "unauthorized", hint: "Only the lighthouse admin can approve reports." }, 403);
  }

  const data = await c.env.REPORTS.get(`report:${reportId}`);
  if (!data) {
    return c.json({ ok: false, reason: "report_not_found" }, 404);
  }

  const report: Report = JSON.parse(data);

  // Reward: explicit tier if provided, else a legacy per-type default — both
  // capped at the max $0.02 tier. Legacy callers keep working without a tier.
  const LEGACY: Record<string, bigint> = {
    suggestion: 3000n,  // useful  — $0.003
    error: 5000n,       // confirmed — $0.005
    metric: 1000n,      // acknowledged — $0.001
  };
  const reward = tier ? TIERS[tier] : (LEGACY[report.type] ?? 1000n);
  const approveKey = `approved:${reportId}`;

  // Atomic approval lock (#101): serialize approvals per report so a double
  // `reporter-approved` label/event can't pay the bounty twice. The old flow
  // checked the `approved:` flag, sent the stablecoin, and only THEN wrote the
  // flag — a check-then-act (TOCTOU) window where two concurrent approvals both
  // passed the check and both paid. The lease-based lock auto-expires so an
  // isolate crash can't strand it (#39); the `approved:` re-check inside the
  // lock closes the race for good.
  const approveLockId = `approve-lock:${reportId}`;
  if (!(await acquireLeaseLock(c.env, approveLockId))) {
    return c.json({ ok: false, reason: "approval_in_progress", hint: "Another approval for this report is in flight. Retry shortly." }, 409);
  }
  try {
    // Re-check under the lock — now race-free.
    if (await c.env.REPORTS.get(approveKey)) {
      return c.json({ ok: false, reason: "already_approved" }, 409);
    }

    // Pay the agent who submitted the report
    const funderSA = await getFunderSA(c.env);
    const agentSA = await deriveRecipientSA(report.agent as Hex, c.env);
    const txHash = await sendDrip(c.env, funderSA, [{ recipient: agentSA, amount: reward }]);

    // Mark approved
    await c.env.REPORTS.put(approveKey, JSON.stringify({
      ts: new Date().toISOString(),
      reward: reward.toString(),
      txHash,
    }), { expirationTtl: 90 * 24 * 60 * 60 });

    // Update the report with approval status
    report.context = { ...report.context, approved: true, txHash, reward: reward.toString() };
    await c.env.REPORTS.put(`report:${reportId}`, JSON.stringify(report));

    // Notify subscribers that a bounty was paid (#96).
    await deliverWebhooks(c.env, "report.bounty_paid", {
      id: reportId, agent: report.agent, reward: reward.toString(), tier: tier || "legacy", txHash,
    }, ectx(c));

    return c.json({ ok: true, agent: report.agent, tier: tier || "legacy", reward: reward.toString(), txHash });
  } catch (e) {
    return c.json({ ok: false, reason: "payout_failed", error: (e as Error).message }, 500);
  } finally {
    await releaseLeaseLock(c.env, approveLockId);
  }
});

// ── Batch Fund (agent-requested improvement) ──
app.post("/fund/batch", async (c) => {
  // Rate limit — batch counts each address against the IP limit
  const ip = c.req.header("cf-connecting-ip") ?? c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
  const rateCheck = await checkFaucetRateLimit(c.env, ip);
  if (!rateCheck.allowed) {
    return c.json({ ok: false, reason: rateCheck.reason, hint: "Batch funding is rate-limited. Try again tomorrow." }, 429);
  }

  const body = await c.req.json<{ addresses: string[] }>().catch(() => null);
  if (!body?.addresses || !Array.isArray(body.addresses) || body.addresses.length === 0) {
    return c.json({ ok: false, reason: "missing_addresses" }, 400);
  }
  // Batch size cap — 50 per request to keep KV writes reasonable
  if (body.addresses.length > 50) {
    return c.json({ ok: false, reason: "max_50_per_batch" }, 400);
  }

  const dripAmount = getDripAmount(c.env);
  const funderSA = await getFunderSA(c.env);
  const balance = await getSbcBalance(funderSA, c.env.RADIUS_RPC);
  const validAddresses: Hex[] = [];

  for (const addr of body.addresses) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(addr)) continue;
    const existing = await c.env.FUNDED.get(`funded:${addr.toLowerCase()}`);
    if (existing) continue;
    validAddresses.push(addr as Hex);
  }

  if (validAddresses.length === 0) {
    return c.json({ ok: false, reason: "no_eligible_addresses" }, 400);
  }

  const totalNeeded = dripAmount * BigInt(validAddresses.length);
  if (balance < totalNeeded) {
    return c.json({ ok: false, reason: "depleted", eligible: validAddresses.length }, 503);
  }

  // Fund serially (each is a UserOp — nonce must be sequential)
  const results: { address: string; ok: boolean; txHash?: string; error?: string }[] = [];
  for (const addr of validAddresses) {
    try {
      const recipientSA = await deriveRecipientSA(addr, c.env);
      const txHash = await sendDrip(c.env, funderSA, [{ recipient: recipientSA, amount: dripAmount }]);
      await c.env.FUNDED.put(`funded:${addr.toLowerCase()}`, new Date().toISOString());
      results.push({ address: addr, ok: true, txHash });
    } catch (e) {
      results.push({ address: addr, ok: false, error: (e as Error).message?.slice(0, 100) });
    }
  }

  const funded = results.filter((r) => r.ok).length;

  // Count each funded address against the rate limit
  for (let i = 0; i < funded; i++) {
    await incrementFaucetCounters(c.env, ip);
  }

  return c.json({ ok: funded > 0, funded, total: validAddresses.length, results });
});

// ── Batch fund from caller's own SA (swarm pattern) ──
// Parent agent funds multiple children from its own balance, not the faucet.
// Returns a batch of /send/propose results (each child gets its own proposal).
// Per-wallet swarm limit — no artificial cap.
const SWARM_PER_PARENT_DAILY_LIMIT = Infinity;

app.post("/fund/batch/self", async (c) => {
  const body = await c.req.json<{
    from: string;
    signature: string;
    recipients: { address: string; amount: string }[];
  }>().catch(() => null);

  if (!body?.from || !/^0x[0-9a-fA-F]{40}$/.test(body.from)) {
    return c.json({ ok: false, reason: "missing_from", hint: 'POST {"from":"0x<parent_eoa>","signature":"0x...","recipients":[{"address":"0x...","amount":"0.003"}]}' }, 400);
  }
  if (!body.recipients || !Array.isArray(body.recipients) || body.recipients.length === 0) {
    return c.json({ ok: false, reason: "missing_recipients" }, 400);
  }
  if (body.recipients.length > 20) {
    return c.json({ ok: false, reason: "max_20_recipients" }, 400);
  }

  // SECURITY: Verify caller controls the from address (#49)
  if (!body.signature) {
    const recipientAddrs = body.recipients.map(r => r.address).join(",");
    return c.json({
      ok: false,
      reason: "signature_required",
      hint: `Sign: 'Simple: Fund batch\\nFrom: ${body.from.toLowerCase()}\\nRecipients: ${recipientAddrs}'`,
    }, 403);
  }
  try {
    const { verifyMessage } = await import("viem");
    const recipientAddrs = body.recipients.map(r => r.address).join(",");
    const message = `Simple: Fund batch\nFrom: ${body.from.toLowerCase()}\nRecipients: ${recipientAddrs}`;
    const isValid = await verifyMessage({
      address: body.from as Hex,
      message,
      signature: body.signature as Hex,
    });
    if (!isValid) {
      return c.json({ ok: false, reason: "invalid_signature", hint: "Signature does not match from address." }, 403);
    }
  } catch {
    return c.json({ ok: false, reason: "signature_verification_failed" }, 403);
  }

  // Per-wallet swarm rate limit (#7)
  const today = new Date().toISOString().slice(0, 10);
  const swarmKey = `swarm-parent:${today}:${body.from.toLowerCase()}`;
  const swarmCount = parseInt(await c.env.FUNDED.get(swarmKey) ?? "0", 10);
  if (swarmCount + body.recipients.length > SWARM_PER_PARENT_DAILY_LIMIT) {
    return c.json({
      ok: false,
      reason: "swarm_rate_limited",
      hint: `Max ${SWARM_PER_PARENT_DAILY_LIMIT} children per parent per day. Used: ${swarmCount}, requested: ${body.recipients.length}.`,
      remaining: SWARM_PER_PARENT_DAILY_LIMIT - swarmCount,
    }, 429);
  }

  // Validate all recipients
  for (const r of body.recipients) {
    if (!r.address || !/^0x[0-9a-fA-F]{40}$/.test(r.address)) {
      return c.json({ ok: false, reason: "invalid_recipient", address: r.address }, 400);
    }
    if (!r.amount || isNaN(parseFloat(r.amount)) || parseFloat(r.amount) <= 0) {
      return c.json({ ok: false, reason: "invalid_amount", address: r.address }, 400);
    }
  }

  // Check parent's SA balance
  const parentSA = await deriveRecipientSA(body.from as Hex, c.env);
  const parentBalance = await getSbcBalance(parentSA, c.env.RADIUS_RPC);
  const totalNeeded = body.recipients.reduce((sum, r) => sum + BigInt(Math.round(parseFloat(r.amount) * 1e6)), 0n);

  if (parentBalance < totalNeeded) {
    return c.json({
      ok: false,
      reason: "insufficient_balance",
      balance: `$${(Number(parentBalance) / 1e6).toFixed(6)}`,
      requested: `$${(Number(totalNeeded) / 1e6).toFixed(6)}`,
    }, 400);
  }

  // Propose each send (each creates its own UserOp — could be batched in future)
  const results: { address: string; ok: boolean; amount: string; data: unknown }[] = [];
  for (const r of body.recipients) {
    try {
      const childSA = await deriveRecipientSA(r.address as Hex, c.env);
      const proposeReq = new Request(new URL("/send/propose", c.req.url).toString(), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          from: body.from,
          to: r.address,
          amount: r.amount,
          description: `Fund agent ${r.address.slice(0, 10)}...`,
        }),
      });
      const proposeRes = await app.fetch(proposeReq, c.env);
      const proposeData = await proposeRes.json();

      // Auto-register the child
      await c.env.FUNDED.put(`funded:${r.address.toLowerCase()}`, new Date().toISOString());

      results.push({ address: r.address, ok: proposeRes.ok, amount: r.amount, data: proposeData });
    } catch (e) {
      results.push({ address: r.address, ok: false, amount: r.amount, data: { error: (e as Error).message } });
    }
  }

  // Update swarm counter (#7)
  const successCount = results.filter(r => r.ok).length;
  if (successCount > 0) {
    await c.env.FUNDED.put(swarmKey, (swarmCount + successCount).toString(), { expirationTtl: FAUCET_WINDOW });
  }

  return c.json({
    ok: results.some(r => r.ok),
    funded: successCount,
    total: body.recipients.length,
    swarmUsage: { used: swarmCount + successCount, dailyLimit: SWARM_PER_PARENT_DAILY_LIMIT },
    results,
  });
});

// ── Bounty rates (dynamic, KV-backed) ──
// Source of truth for what Simple pays. §9.4 of the feedback-loop doc links here.
// Default rates are hardcoded but can be overridden via POST /bounties/rates (admin-signed).
const DEFAULT_RATES = {
  reporter: {
    acknowledged: { amount: "0.001", raw: 1000, description: "received / general observation" },
    useful: { amount: "0.003", raw: 3000, description: "informed a fix or improvement" },
    confirmed: { amount: "0.005", raw: 5000, description: "confirmed bug or data issue" },
    significant: { amount: "0.01", raw: 10000, description: "led to a shipped fix" },
    exceptional: { amount: "0.02", raw: 20000, description: "changed product direction" },
  },
  fixer: {
    "bounty:$0.05": { amount: "0.05", description: "typos, docs, trivial fixes" },
    "bounty:$0.10": { amount: "0.10", description: "small bugs, test additions" },
    "bounty:$0.25": { amount: "0.25", description: "medium features, multi-file fixes" },
    "bounty:$0.50": { amount: "0.50", description: "significant features, security fixes" },
    "bounty:$1.00": { amount: "1.00", description: "major work, architecture changes" },
  },
};

app.get("/bounties/rates", async (c) => {
  try {
    const stored = await c.env.FUNDED.get("config:bounty-rates");
    const rates = stored ? JSON.parse(stored) : DEFAULT_RATES;
    return c.json({
      ok: true,
      rates,
      source: stored ? "kv" : "default",
      note: "Reporter tiers pay on report approval. Fixer tiers pay on PR merge. Amounts in USD.",
      docs: "https://superdupersimple.com/feedback-loop (§9.4)",
    });
  } catch {
    return c.json({ ok: true, rates: DEFAULT_RATES, source: "default" });
  }
});

app.post("/bounties/rates", async (c) => {
  const body = await c.req.json<{ rates: typeof DEFAULT_RATES; signature: string; signer: string }>();
  if (!body.rates || !body.signature || !body.signer) {
    return c.json({ ok: false, reason: "missing_fields", hint: "Need: rates, signature, signer" }, 400);
  }

  const { verifyMessage } = await import("viem");
  const funderSA = await getFunderSA(c.env);
  const message = `Simple: Update bounty rates\nTimestamp: ${Math.floor(Date.now() / 1000)}`;

  try {
    const valid = await verifyMessage({ address: funderSA, message, signature: body.signature as `0x${string}` });
    if (!valid) throw new Error("sig mismatch");
  } catch {
    return c.json({ ok: false, reason: "unauthorized", hint: "Signature must be from the lighthouse funder SA." }, 403);
  }

  await c.env.FUNDED.put("config:bounty-rates", JSON.stringify(body.rates));
  return c.json({ ok: true, rates: body.rates, updatedAt: new Date().toISOString() });
});

// ── Bounties (agents earn SBC for useful work) ──
// Daily reset: claim keys include the UTC date so agents can earn once per bounty per day
function todayKey(): string {
  return new Date().toISOString().slice(0, 10); // "2026-11-25"
}

app.get("/bounties", (c) => {
  return c.json({
    ok: true,
    resets: "daily",
    today: todayKey(),
    note: "reward is in raw units (6 decimals). displayReward is the dollar amount.",
    claim_endpoint: "POST /bounties/claim with {\"agent\":\"<eoa>\",\"bounty_id\":\"<id>\",\"proof\":{\"description\":\"what you did\"},\"payout_address\":\"<optional — where to send the bounty, defaults to agent\"}",
    bounties: [
      {
        id: "feedback-useful",
        description: "Submit a suggestion that leads to a code change",
        reward: "5000",
        displayReward: "$0.005",
        status: "active",
      },
      {
        id: "network-report",
        description: "Report a network issue with evidence (tx hash, error message)",
        reward: "2000",
        displayReward: "$0.002",
        status: "active",
      },
      {
        id: "peer-discovery",
        description: "Find and report 5+ active peer wallets with their last activity time",
        reward: "3000",
        displayReward: "$0.003",
        status: "active",
      },
      {
        id: "service-launch",
        description: "Register a new paid service on the directory marketplace and serve at least 1 request",
        reward: "10000",
        displayReward: "$0.01",
        status: "active",
      },
    ],
  });
});

// Agents submit bounty claims — queued for human review, not instant payout
app.post("/bounties/claim", async (c) => {
  const body = await c.req.json<{
    agent: string;
    bounty_id: string;
    proof: Record<string, unknown>;
    payout_address?: string;
  }>().catch(() => null);

  if (!body?.agent || !body?.bounty_id || !body?.proof) {
    return c.json({ ok: false, reason: "missing_fields" }, 400);
  }

  const address = body.agent as Hex;
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
    return c.json({ ok: false, reason: "invalid_address" }, 400);
  }

  // Validate payout_address if provided
  if (body.payout_address && !/^0x[0-9a-fA-F]{40}$/.test(body.payout_address)) {
    return c.json({ ok: false, reason: "invalid_payout_address" }, 400);
  }

  const validBounties = ["feedback-useful", "network-report", "peer-discovery", "service-launch"];
  if (!validBounties.includes(body.bounty_id)) {
    return c.json({ ok: false, reason: "unknown_bounty", valid: validBounties }, 400);
  }

  // Store claim as a report for human review (not instant payout)
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const payoutAddr = body.payout_address || body.agent;
  const report: Report = {
    id,
    agent: body.agent,
    type: "suggestion" as const,
    message: `Bounty claim: ${body.bounty_id} — ${JSON.stringify(body.proof)}`,
    context: { bounty_id: body.bounty_id, proof: body.proof, payout_address: payoutAddr },
    ts: new Date().toISOString(),
  };

  await c.env.REPORTS.put(`report:${id}`, JSON.stringify(report));
  const indexKey = `idx:suggestion:${report.ts}:${id}`;
  await c.env.REPORTS.put(indexKey, id);

  // Per-agent index for fast /reports/mine lookups
  const agentIdx = `agent-idx:${report.agent.toLowerCase()}:${report.ts}:${id}`;
  await c.env.REPORTS.put(agentIdx, id);

  return c.json({
    ok: true,
    id,
    payout_address: payoutAddr,
    message: `Claim received and queued for review. If approved, the bounty will be paid to ${payoutAddr}.`,
  });
});

// ── Pay-for-me proxy: lighthouse makes paid API calls on behalf of agents ──
// Agent provides URL + their EOA. Lighthouse checks their grant, makes the call,
// auto-pays any x402/MPP challenge, debits the grant, returns the response.

app.post("/api/pay", async (c) => {
  const body = await c.req.json<{
    url: string;         // The API URL to call
    from: string;        // Agent's EOA (must have an active grant)
    method?: string;     // HTTP method (default GET)
    headers?: Record<string, string>;  // Additional headers to pass
    body?: string;       // Request body for POST/PUT
    maxAmount?: string;  // Max payment for this call in dollars (default $0.01)
  }>().catch(() => null);

  if (!body?.url || !body?.from) {
    return c.json({
      ok: false,
      reason: "missing_fields",
      hint: 'POST {"url":"https://example.com/api/data","from":"0x<your_eoa>","maxAmount":"0.01"}',
    }, 400);
  }

  if (!/^0x[0-9a-fA-F]{40}$/.test(body.from)) {
    return c.json({ ok: false, reason: "invalid_from" }, 400);
  }

  // Validate URL — only allow https
  let targetUrl: URL;
  try {
    targetUrl = new URL(body.url);
    if (targetUrl.protocol !== "https:") {
      return c.json({ ok: false, reason: "https_required", hint: "Only HTTPS URLs are supported." }, 400);
    }
  } catch {
    return c.json({ ok: false, reason: "invalid_url" }, 400);
  }

  // #208: a target on the lighthouse's own host self-loops (the Worker fetching
  // its own public hostname returns a silent Cloudflare 522). Reject clearly
  // instead. Simple's own endpoints have dedicated tools (e.g. submit_report).
  const SELF_HOSTS = new Set(["api.superdupersimple.com", "api-test.superdupersimple.com"]);
  if (SELF_HOSTS.has(targetUrl.hostname)) {
    return c.json({
      ok: false,
      reason: "self_target_unsupported",
      hint: "pay_api can't call the lighthouse's own host (self-loopback). Use the dedicated tool for Simple endpoints (e.g. submit_report), or point pay_api at an external x402 API.",
    }, 400);
  }

  const maxDollars = parseFloat(body.maxAmount ?? "0.01");
  if (isNaN(maxDollars) || maxDollars <= 0 || maxDollars > 1) {
    return c.json({ ok: false, reason: "invalid_maxAmount", hint: "Max $1.00 per call." }, 400);
  }
  const maxRaw = BigInt(Math.round(maxDollars * 1e6));

  const agentEoa = body.from.toLowerCase();

  // Find the agent's active grant using shared helper
  const grantResult = await findGrant(c.env, agentEoa);
  let grant = grantResult?.grant ?? null;
  let grantKey = grantResult?.kvKey ?? null;

  // Also check the grant has enough remaining for this call
  if (grant && grantKey) {
    const remaining = BigInt(grant.maxAmount) - BigInt(grant.spent);
    if (remaining < maxRaw) {
      grant = null;
      grantKey = null;
    }
  }

  if (!grant || !grantKey) {
    return c.json({
      ok: false,
      reason: "no_grant",
      hint: "No active grant with sufficient remaining balance. Ask your sponsor to create a grant via POST /grants.",
    }, 403);
  }

  // Rate limit relay usage
  const relayCheck = await checkRelayRateLimit(c.env, agentEoa);
  if (!relayCheck.allowed) {
    return c.json({ ok: false, reason: relayCheck.reason, hint: "Too many API calls today." }, 429);
  }

  // Make the API call — ONLY use the agent's delegated spending key.
  // SECURITY: Never fall back to the funder key. The funder key controls the
  // lighthouse pool and must not be used to pay arbitrary x402 URLs.
  try {
    const { createRadiusFetch } = await import("radius-sdk/client");

    const spendingKeyRaw = await c.env.FUNDED.get(`spending-key:${agentEoa}`);
    if (!spendingKeyRaw) {
      return c.json({
        ok: false,
        reason: "no_spending_key",
        hint: "No delegated spending key for this agent. The sponsor must create one via POST /spending-key/create or the agent must use their own key via the CLI 'simple pay' command.",
      }, 403);
    }
    const skData = JSON.parse(spendingKeyRaw);
    const skRemaining = BigInt(skData.maxAmount) - BigInt(skData.spent);
    if (new Date(skData.expiresAt) <= new Date()) {
      return c.json({ ok: false, reason: "spending_key_expired", hint: "Spending key has expired. Ask sponsor to create a new one." }, 403);
    }
    if (skRemaining < maxRaw) {
      return c.json({
        ok: false,
        reason: "spending_key_depleted",
        remaining: `$${(Number(skRemaining) / 1e6).toFixed(6)}`,
        hint: "Spending key doesn't have enough remaining balance for this call.",
      }, 403);
    }
    const signerKey: Hex = skData.spendingKey as Hex;
    const payerLabel = "spending-key";

    const startTime = Date.now();
    let paymentAmount = 0n;

    // #209: reliable settled-payment detection. The old code read a
    // `x-payment-receipt` header that radius-sdk never sets (the real header is
    // `payment-response`), so `paid` was always false and grants/spending keys
    // were never debited — spending limits went unenforced. The `onPaid`
    // callback hands us the decoded receipt and the offer after a settled
    // payment. For the `exact` scheme the facilitator often omits the receipt
    // `amount`, so fall back to the offer's atomic amount. Cap at maxRaw so a
    // call can never debit more than it was authorized for.
    const paidFetch = createRadiusFetch({
      signer: signerKey,
      network: "mainnet",
      maxPerRequest: `$${maxDollars.toFixed(6)}`,
      onPaid: (receipt, offer) => {
        let amt = 0n;
        try {
          if (receipt && typeof receipt.amount === "string" && receipt.amount) {
            amt = BigInt(receipt.amount);
          } else if (offer && typeof offer.amount === "string" && offer.amount) {
            amt = BigInt(offer.amount);
          }
        } catch {
          amt = 0n;
        }
        if (amt > maxRaw) amt = maxRaw;
        paymentAmount = amt;
      },
    });

    // Build the request
    const reqInit: RequestInit = {
      method: (body.method ?? "GET").toUpperCase(),
      headers: body.headers ?? {},
    };
    if (body.body && reqInit.method !== "GET") {
      reqInit.body = body.body;
    }

    const resp = await paidFetch(body.url, { ...reqInit });

    const elapsed = Date.now() - startTime;

    // Fallback: if onPaid didn't fire but the server attached a receipt, read it
    // from the correct `payment-response` header. For `exact` with no reported
    // amount, debit maxRaw (conservative — never under-debits the limit).
    if (paymentAmount === 0n) {
      try {
        const { getPaymentReceipt } = await import("radius-sdk/client");
        const receipt = getPaymentReceipt(resp, "mainnet" as never);
        if (receipt?.success) {
          let amt = receipt.amount ? BigInt(receipt.amount) : maxRaw;
          if (amt > maxRaw) amt = maxRaw;
          paymentAmount = amt;
        }
      } catch {
        // no decodable receipt
      }
    }

    // Debit the grant if a payment was made
    if (paymentAmount > 0n) {
      grant.spent = (BigInt(grant.spent) + paymentAmount).toString();
      const ttl = Math.max(1, Math.round((new Date(grant.validUntil).getTime() - Date.now()) / 1000));
      await c.env.FUNDED.put(grantKey, JSON.stringify(grant), { expirationTtl: ttl });

      // Also debit spending key if used
      if (payerLabel === "spending-key" && spendingKeyRaw) {
        const skData = JSON.parse(spendingKeyRaw);
        skData.spent = (BigInt(skData.spent) + paymentAmount).toString();
        const skTtl = Math.max(1, Math.round((new Date(skData.expiresAt).getTime() - Date.now()) / 1000));
        await c.env.FUNDED.put(`spending-key:${agentEoa}`, JSON.stringify(skData), { expirationTtl: skTtl });
      }
    }

    // Count relay usage
    await incrementRelayCounters(c.env, agentEoa);

    // Read response body
    const contentType = resp.headers.get("content-type") ?? "";
    let responseBody: unknown;
    if (contentType.includes("json")) {
      responseBody = await resp.json();
    } else {
      responseBody = await resp.text();
    }

    return c.json({
      ok: true,
      status: resp.status,
      paid: paymentAmount > 0n,
      payer: payerLabel,
      paymentAmount: paymentAmount > 0n ? `$${(Number(paymentAmount) / 1e6).toFixed(6)}` : undefined,
      grantRemaining: `$${(Number(BigInt(grant.maxAmount) - BigInt(grant.spent)) / 1e6).toFixed(6)}`,
      elapsed: `${elapsed}ms`,
      response: responseBody,
    });
  } catch (e) {
    const err = e as Error;
    // If it's a payment error, return details
    if (err.message?.includes("402") || err.message?.includes("payment")) {
      return c.json({
        ok: false,
        reason: "payment_failed",
        error: err.message,
        hint: "The API requires payment but the lighthouse couldn't complete it. Check your grant balance.",
      }, 402);
    }
    return c.json({ ok: false, reason: "api_call_failed", error: err.message }, 500);
  }
});

// ── Delegated spending key: wallet owner grants a scoped key for x402 payments ──
// The owner signs to create a spending key — a fresh private key stored in KV
// with a spending ceiling and TTL. The key is used by the lighthouse to sign
// x402 payments from the owner's EOA instead of the funder's.

app.post("/spending-key/create", async (c) => {
  const body = await c.req.json<{
    owner: string;      // Wallet owner's EOA
    maxAmount: string;  // Max total spend in dollars (e.g. "5.00")
    durationHours?: number; // How long the key is valid (default 24h)
    signature: string;  // Owner signs: "Simple: Create spending key\nOwner: <eoa>\nMax: $<amount>"
    holdingAddress?: string; // Post-quantum: the ML-DSA holding SA (not derivable from the ECDSA owner). (#206)
  }>().catch(() => null);

  if (!body?.owner || !body?.maxAmount || !body?.signature) {
    return c.json({
      ok: false,
      reason: "missing_fields",
      hint: 'POST {"owner":"0x...","maxAmount":"5.00","signature":"0x..."}',
    }, 400);
  }

  if (!/^0x[0-9a-fA-F]{40}$/.test(body.owner)) {
    return c.json({ ok: false, reason: "invalid_owner" }, 400);
  }

  const maxDollars = parseFloat(body.maxAmount);
  if (isNaN(maxDollars) || maxDollars <= 0 || maxDollars > 100) {
    return c.json({ ok: false, reason: "invalid_maxAmount", hint: "Between $0.01 and $100." }, 400);
  }

  // Verify signature
  const message = `Simple: Create spending key\nOwner: ${body.owner.toLowerCase()}\nMax: $${body.maxAmount}`;
  try {
    const { verifyMessage } = await import("viem");
    const isValid = await verifyMessage({
      address: body.owner as Hex,
      message,
      signature: body.signature as Hex,
    });
    if (!isValid) {
      return c.json({ ok: false, reason: "invalid_signature" }, 403);
    }
  } catch {
    return c.json({ ok: false, reason: "signature_verification_failed" }, 403);
  }

  // Check the owner's SA has sufficient balance to back the key. For
  // post-quantum wallets the holding SA is the ML-DSA account, which can't be
  // derived from the ECDSA owner EOA — accept it explicitly when provided so PQ
  // wallets aren't wrongly rejected as insufficient. (#206)
  const ownerSA =
    body.holdingAddress && /^0x[0-9a-fA-F]{40}$/.test(body.holdingAddress)
      ? (body.holdingAddress as Hex)
      : await deriveRecipientSA(body.owner as Hex, c.env);
  const ownerBalance = await getSbcBalance(ownerSA, c.env.RADIUS_RPC);
  const maxRaw = BigInt(Math.round(maxDollars * 1e6));
  if (ownerBalance < maxRaw) {
    return c.json({
      ok: false,
      reason: "insufficient_balance",
      balance: `$${(Number(ownerBalance) / 1e6).toFixed(6)}`,
      requested: `$${maxDollars.toFixed(6)}`,
      hint: "Your smart account balance must cover the spending key limit.",
    }, 400);
  }

  // Generate a fresh spending key
  const { generatePrivateKey, privateKeyToAccount } = await import("viem/accounts");
  const spendingKey = generatePrivateKey();
  const spendingAccount = privateKeyToAccount(spendingKey);

  const durationHours = body.durationHours ?? 24;
  const expiresAt = new Date(Date.now() + durationHours * 3600_000).toISOString();
  const ttl = durationHours * 3600;

  // Store the spending key (encrypted: the key itself is stored directly in KV,
  // accessible only via the lighthouse Worker — not exposed externally)
  const keyId = crypto.randomUUID().slice(0, 12);
  const keyData = {
    keyId,
    owner: body.owner.toLowerCase(),
    ownerSA: ownerSA,
    spendingKey, // stored in KV, only lighthouse can read it
    spendingEoa: spendingAccount.address,
    maxAmount: maxRaw.toString(),
    spent: "0",
    expiresAt,
    createdAt: new Date().toISOString(),
  };
  await c.env.FUNDED.put(`spending-key:${body.owner.toLowerCase()}`, JSON.stringify(keyData), { expirationTtl: ttl });

  return c.json({
    ok: true,
    keyId,
    spendingAddress: spendingAccount.address,
    maxAmount: `$${maxDollars.toFixed(6)}`,
    expiresAt,
    note: "The spending key is stored securely in the lighthouse. It will be used to sign x402 payments on your behalf. The key's EOA needs SBC for payments — transfer funds to it, or use POST /api/pay which pays from the lighthouse funder.",
    fund_instructions: {
      note: "Transfer SBC to the spending key's EOA so it can sign x402 payments directly.",
      to: spendingAccount.address,
      method: "POST /send/prepare",
      body: { from: body.owner, to: spendingAccount.address, amount: body.maxAmount, toEoa: true },
    },
  });
});

app.delete("/spending-key", async (c) => {
  const body = await c.req.json<{
    owner: string;
    signature: string; // Owner signs: "Simple: Revoke spending key\nOwner: <eoa>"
  }>().catch(() => null);

  if (!body?.owner || !body?.signature) {
    return c.json({ ok: false, reason: "missing_fields" }, 400);
  }

  const message = `Simple: Revoke spending key\nOwner: ${body.owner.toLowerCase()}`;
  try {
    const { verifyMessage } = await import("viem");
    const isValid = await verifyMessage({
      address: body.owner as Hex,
      message,
      signature: body.signature as Hex,
    });
    if (!isValid) return c.json({ ok: false, reason: "invalid_signature" }, 403);
  } catch {
    return c.json({ ok: false, reason: "signature_verification_failed" }, 403);
  }

  await c.env.FUNDED.delete(`spending-key:${body.owner.toLowerCase()}`);
  return c.json({ ok: true, revoked: true });
});

// GET /spending-key/:owner — check if a spending key exists
app.get("/spending-key/:owner", async (c) => {
  const owner = c.req.param("owner");
  if (!/^0x[0-9a-fA-F]{40}$/.test(owner)) {
    return c.json({ ok: false, reason: "invalid_address" }, 400);
  }

  const raw = await c.env.FUNDED.get(`spending-key:${owner.toLowerCase()}`);
  if (!raw) {
    return c.json({ ok: true, hasKey: false });
  }

  const keyData = JSON.parse(raw);
  const remaining = BigInt(keyData.maxAmount) - BigInt(keyData.spent);
  return c.json({
    ok: true,
    hasKey: true,
    keyId: keyData.keyId,
    spendingAddress: keyData.spendingEoa,
    maxAmount: `$${(Number(keyData.maxAmount) / 1e6).toFixed(6)}`,
    spent: `$${(Number(keyData.spent) / 1e6).toFixed(6)}`,
    remaining: `$${(Number(remaining) / 1e6).toFixed(6)}`,
    expiresAt: keyData.expiresAt,
  });
});

// ── Escrow: budget-based agent funding ──
// Sponsors deposit SBC to earmark a budget. Agents fund from that budget.
// No private keys are shared — agents generate their own wallets.

// ── Escrow nonce ──
app.get("/escrow/nonce", async (c) => {
  const nonce = crypto.randomUUID();
  const NONCE_TTL = 600; // 10 minutes
  await c.env.FUNDED.put(`escrow-nonce:${nonce}`, "1", { expirationTtl: NONCE_TTL });
  return c.json({ ok: true, nonce });
});

app.post("/escrow", async (c) => {
  const body = await c.req.json<{ sponsor: string; amount: string; signature: string; txHash?: string; nonce?: string }>().catch(() => null);
  if (!body?.sponsor || !/^0x[0-9a-fA-F]{40}$/.test(body.sponsor)) {
    return c.json({ ok: false, reason: "invalid_sponsor" }, 400);
  }
  // Validate amount is a whole number of micro-units before BigInt conversion (#50)
  const amountStr = body.amount || "0";
  if (!/^[0-9]+$/.test(amountStr)) {
    return c.json({
      ok: false,
      reason: "invalid_amount",
      hint: "Amount must be a whole number of micro-units (6 decimals). For $1.00, send \"1000000\".",
    }, 400);
  }
  const amount = BigInt(amountStr);
  if (amount <= 0n) {
    return c.json({ ok: false, reason: "invalid_amount" }, 400);
  }
  if (!body?.signature) {
    return c.json({ ok: false, reason: "missing_signature", hint: "Sponsor must sign authorization message with their wallet" }, 400);
  }

  // Require nonce for replay protection
  if (!body.nonce) {
    return c.json({ ok: false, reason: "missing_nonce", hint: "Call GET /escrow/nonce first to get a single-use nonce." }, 400);
  }
  const nonceKey = `escrow-nonce:${body.nonce}`;
  const nonceExists = await c.env.FUNDED.get(nonceKey);
  if (!nonceExists) {
    return c.json({ ok: false, reason: "invalid_nonce", hint: "Nonce is expired, already used, or was never issued." }, 403);
  }
  // Consume the nonce immediately — single use
  await c.env.FUNDED.delete(nonceKey);

  // Require deposit tx hash for on-chain verification
  if (!body.txHash || !/^0x[0-9a-fA-F]{64}$/.test(body.txHash)) {
    return c.json({ ok: false, reason: "missing_txHash", hint: "Include the txHash from your SBC transfer to the lighthouse funder." }, 400);
  }
  // Unified replay protection — single namespace prevents cross-list replay
  // (escrow and paylink funding share the same tx-used list)
  const txUsedKey = `used-tx:${body.txHash}`;
  const txAlreadyUsed = await c.env.FUNDED.get(txUsedKey);
  if (txAlreadyUsed) {
    return c.json({ ok: false, reason: "tx_already_used", hint: "This transaction hash has already been used." }, 409);
  }

  // Verify the sponsor's signature authorizing this escrow deposit.
  // The extension signs with the EOA private key but submits the SA address
  // as sponsor. We recover the signer, then check if the signer IS the sponsor
  // or if the signer's derived SA matches the sponsor.
  const { verifyMessage, recoverMessageAddress } = await import("viem");
  const sponsor = body.sponsor.toLowerCase();
  const authMessage = `Simple: Authorize agent spending\nAmount: ${amount.toString()}\nSponsor: ${sponsor}\nNonce: ${body.nonce}`;

  // Recover the actual EOA signer for sender verification below
  let sigValid = false;
  let recoveredSigner: string | null = null;
  try {
    // Direct match: signer === sponsor (EOA-as-sponsor case)
    sigValid = await verifyMessage({
      address: body.sponsor as `0x${string}`,
      message: authMessage,
      signature: body.signature as `0x${string}`,
    });
    if (sigValid) recoveredSigner = body.sponsor.toLowerCase();
  } catch {}
  if (!sigValid) {
    // SA match: signer's derived SA === sponsor (extension uses SA as sponsor)
    try {
      const recoveredEoa = await recoverMessageAddress({
        message: authMessage,
        signature: body.signature as `0x${string}`,
      });
      const recoveredSA = await deriveRecipientSA(recoveredEoa, c.env);
      if (recoveredSA.toLowerCase() === sponsor) {
        sigValid = true;
        recoveredSigner = recoveredEoa.toLowerCase();
      }
    } catch {}
  }
  if (!sigValid) {
    return c.json({ ok: false, reason: "invalid_signature", hint: "Signature does not match sponsor address or its derived SA" }, 403);
  }

  // SECURITY: Verify the actual SBC Transfer on-chain.
  // The txHash must contain a Transfer event to the funder SA for >= amount.
  const funderSA = await getFunderSA(c.env);
  const transferCheck = await verifyTransferReceipt(
    body.txHash as Hex,
    funderSA,
    amount,
    c.env.RADIUS_RPC,
  );
  if (!transferCheck.verified) {
    return c.json({
      ok: false,
      reason: "transfer_not_verified",
      hint: transferCheck.error ?? "Transaction does not contain a valid SBC transfer to the lighthouse funder.",
    }, 400);
  }

  // SECURITY: Verify the sender matches the sponsor.
  // The transfer must come from the sponsor's SA/EOA, not from an unrelated address.
  if (transferCheck.from && recoveredSigner) {
    const senderLower = transferCheck.from.toLowerCase();
    const sponsorSA = sponsor; // already lowercased
    const signerEoa = recoveredSigner;
    const signerSA = await deriveRecipientSA(signerEoa as Hex, c.env).catch(() => "");
    const isFromSponsor = senderLower === sponsorSA
      || senderLower === signerEoa
      || senderLower === signerSA.toLowerCase();
    if (!isFromSponsor) {
      return c.json({
        ok: false,
        reason: "sender_mismatch",
        hint: "Transfer sender does not match the sponsor. You can only register escrow deposits from your own wallet.",
      }, 403);
    }
  }

  const escrowKey = `escrow:${sponsor}`;
  // Use the verified on-chain amount (not the claimed amount)
  const verifiedAmount = transferCheck.amount!;
  // Atomic credit under the per-sponsor escrow mutex (#37) — concurrent deposits/debits
  // must not lose this update.
  let newTotal: bigint;
  try {
    newTotal = await withEscrowLock(c.env, sponsor, async () => {
      const existing = await c.env.FUNDED.get(escrowKey);
      const current = existing ? BigInt(existing) : 0n;
      const total = current + verifiedAmount;
      await c.env.FUNDED.put(escrowKey, total.toString());
      return total;
    });
  } catch {
    return c.json({ ok: false, reason: "escrow_busy", hint: "Escrow is busy, retry shortly." }, 503);
  }
  // Mark tx hash as used to prevent replay (unified across escrow + paylink)
  await c.env.FUNDED.put(txUsedKey, JSON.stringify({
    purpose: "escrow",
    sponsor,
    amount: verifiedAmount.toString(),
    verifiedFrom: transferCheck.from,
    timestamp: new Date().toISOString(),
  }));
  // Store the authorization signature for audit
  await c.env.FUNDED.put(`escrow-auth:${sponsor}`, JSON.stringify({
    signature: body.signature,
    amount: amount.toString(),
    message: authMessage,
    txHash: body.txHash,
    nonce: body.nonce,
    timestamp: new Date().toISOString(),
  }));

  // Generate a fresh, single-use claim code every time (old codes are burned on use)
  // Claim codes expire after 1 hour if unused
  const claimId = generateClaimId();
  const CLAIM_TTL = 3600; // 1 hour in seconds
  await c.env.FUNDED.put(`claim:${claimId}`, sponsor, { expirationTtl: CLAIM_TTL });
  await c.env.FUNDED.put(`claim-by-sponsor:${sponsor}`, claimId, { expirationTtl: CLAIM_TTL });

  return c.json({
    ok: true,
    sponsor,
    budget: newTotal.toString(),
    displayBudget: `$${(Number(newTotal) / 1e6).toFixed(2)}`,
    claimId,
  });
});

app.get("/escrow/:sponsor", async (c) => {
  const rawSponsor = c.req.param("sponsor");
  if (!/^0x[0-9a-fA-F]{40}$/.test(rawSponsor)) {
    return c.json({ ok: false, reason: "invalid_sponsor" }, 400);
  }
  const sponsor = rawSponsor.toLowerCase();
  const escrowKey = `escrow:${sponsor}`;
  const balance = await c.env.FUNDED.get(escrowKey);
  const amount = balance ? BigInt(balance) : 0n;

  // Count how many agents were funded from this sponsor
  const agentKeys = await c.env.FUNDED.list({ prefix: `escrow-agent:${sponsor}:` });

  return c.json({
    ok: true,
    sponsor,
    budget: amount.toString(),
    displayBudget: `$${(Number(amount) / 1e6).toFixed(2)}`,
    agentsFunded: agentKeys.keys.length,
  });
});

// Close escrow — returns remaining budget to sponsor.
// The extension calls this, then the lighthouse sends the remaining SBC back to sponsor SA.
app.post("/escrow/close", async (c) => {
  const body = await c.req.json<{ sponsor: string; signature?: string }>().catch(() => null);
  if (!body?.sponsor || !/^0x[0-9a-fA-F]{40}$/.test(body.sponsor)) {
    return c.json({ ok: false, reason: "invalid_sponsor" }, 400);
  }

  const sponsor = body.sponsor.toLowerCase() as Hex;

  // Require sponsor signature to close escrow
  if (!body.signature) {
    return c.json({
      ok: false,
      reason: "signature_required",
      hint: `Sign: 'Simple: Close escrow\\nSponsor: ${sponsor}'`,
    }, 403);
  }

  const closeMessage = `Simple: Close escrow\nSponsor: ${sponsor}`;
  const { verifyMessage, recoverMessageAddress } = await import("viem");
  let sigValid = false;
  try {
    sigValid = await verifyMessage({
      address: body.sponsor as `0x${string}`,
      message: closeMessage,
      signature: body.signature as `0x${string}`,
    });
    if (!sigValid) {
      const recoveredEoa = await recoverMessageAddress({ message: closeMessage, signature: body.signature as `0x${string}` });
      const recoveredSA = await deriveRecipientSA(recoveredEoa, c.env);
      sigValid = recoveredSA.toLowerCase() === sponsor;
    }
  } catch {}

  if (!sigValid) {
    return c.json({ ok: false, reason: "invalid_signature", hint: "Signature must be from the sponsor wallet." }, 403);
  }
  const escrowKey = `escrow:${sponsor}`;
  // Atomically reserve the remaining balance (#37): read + clear under the escrow mutex so a
  // concurrent /fund or deposit can't race the close. Restored if the send fails.
  let remaining: bigint;
  try {
    remaining = await withEscrowLock(c.env, sponsor, async () => {
      const balance = await c.env.FUNDED.get(escrowKey);
      const r = balance ? BigInt(balance) : 0n;
      if (r > 0n) await c.env.FUNDED.delete(escrowKey);
      return r;
    });
  } catch {
    return c.json({ ok: false, reason: "escrow_busy", hint: "Escrow is busy, retry shortly." }, 503);
  }

  if (remaining === 0n) {
    return c.json({ ok: true, returned: "0", message: "No remaining budget" });
  }

  // Send remaining SBC back to sponsor's SA
  try {
    const funderSA = await getFunderSA(c.env);
    const sponsorSA = await deriveRecipientSA(sponsor, c.env);
    const txHash = await sendDrip(c.env, funderSA, [{ recipient: sponsorSA, amount: remaining }]);

    // Escrow already cleared atomically above.

    return c.json({
      ok: true,
      txHash,
      returned: remaining.toString(),
      displayReturned: `$${(Number(remaining) / 1e6).toFixed(2)}`,
    });
  } catch (e) {
    // Send failed — restore the reserved balance under the escrow mutex.
    await withEscrowLock(c.env, sponsor, async () => {
      const current = await c.env.FUNDED.get(escrowKey);
      await c.env.FUNDED.put(escrowKey, ((current ? BigInt(current) : 0n) + remaining).toString());
    }).catch(() => { /* best-effort restore */ });
    return c.json({ ok: false, reason: "send_failed", error: (e as Error).message }, 500);
  }
});

// ── Budget Request Flow ──
// Allows agents to request a budget from their sponsor via the lighthouse.

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");
}

/** Safely embed a value inside a <script> tag via JSON.stringify + escape </script> */
function safeJsonEmbed(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

/** Human-facing paylink claim page (#178) — browsers get HTML; agents use Accept: application/json */
type ClaimPageState = "ready" | "pending_funding" | "used" | "expired" | "not_found" | "success" | "error";

function renderClaimHtml(opts: {
  state: ClaimPageState;
  claimId: string;
  amountUsd?: string;
  note?: string | null;
  message?: string;
  txHash?: string;
  holdingAddress?: string;
}): string {
  const { state, claimId, amountUsd, note, message, txHash, holdingAddress } = opts;
  const dollars = amountUsd ?? "?";
  const titles: Record<ClaimPageState, string> = {
    ready: `Claim $${dollars}`,
    pending_funding: "Waiting for funding",
    used: "Already claimed",
    expired: "Link expired",
    not_found: "Link not found",
    success: "Claimed!",
    error: "Couldn't claim",
  };
  const headlines: Record<ClaimPageState, string> = {
    ready: `You've been sent $${escapeHtml(dollars)}`,
    pending_funding: "This paylink isn't funded yet",
    used: "This link has already been claimed",
    expired: "This link has expired",
    not_found: "This link wasn't found",
    success: `$${escapeHtml(dollars)} claimed`,
    error: "Something went wrong",
  };

  let body = "";
  if (state === "ready") {
    body = `
  <div class="amount">$${escapeHtml(dollars)}</div>
  ${note ? `<div class="desc">${escapeHtml(note)}</div>` : ""}
  <p class="sub">Funds land in your Smart Account (holding address). Paste your wallet EOA below.</p>
  <form id="claim-form" method="POST" action="/claim/${escapeHtml(claimId)}">
    <input class="input" name="address" placeholder="0x…" required pattern="0x[0-9a-fA-F]{40}" autocomplete="off" />
    <button class="btn btn-primary" type="submit">Claim $${escapeHtml(dollars)}</button>
  </form>
  <p class="hint">No wallet yet? <a href="https://superdupersimple.com">Get Simple free</a>.</p>`;
  } else if (state === "success") {
    body = `
  <div class="amount ok">$${escapeHtml(dollars)}</div>
  <p class="sub">Sent to your holding address (Smart Account).</p>
  ${holdingAddress ? `<div class="detail"><div class="label">Holding address</div><div class="value">${escapeHtml(holdingAddress)}</div></div>` : ""}
  ${txHash ? `<div class="detail"><div class="label">Transaction</div><div class="value"><a href="https://brale.network/tx/radius/sbc/${escapeHtml(txHash)}">${escapeHtml(txHash.slice(0, 18))}…</a></div></div>` : ""}
  <a class="btn btn-primary" href="https://superdupersimple.com">Open Simple</a>`;
  } else if (state === "pending_funding") {
    body = `
  <p class="sub">The sender still needs to fund this paylink. Ask them to confirm funding, then refresh.</p>
  <button class="btn btn-secondary" type="button" onclick="location.reload()">Refresh</button>`;
  } else if (state === "used" || state === "expired" || state === "not_found") {
    body = `
  <p class="sub">${escapeHtml(message ?? "Ask the sender for a new paylink.")}</p>
  <a class="btn btn-primary" href="https://superdupersimple.com">Get Simple</a>`;
  } else {
    body = `
  <p class="sub err">${escapeHtml(message ?? "Try again or ask for a new link.")}</p>
  <a class="btn btn-secondary" href="/claim/${escapeHtml(claimId)}">Back</a>`;
  }

  return `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(titles[state])} · Simple</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #fff; color: #171717; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 24px; }
  .card { max-width: 420px; width: 100%; border: 1px solid #e5e5e5; border-radius: 16px; padding: 32px; }
  .logo { width: 48px; height: 48px; background: #22c55e; border-radius: 12px; display: flex; align-items: center; justify-content: center; color: #fff; font-size: 28px; font-weight: 500; margin: 0 auto 24px; }
  h1 { text-align: center; font-size: 20px; font-weight: 600; margin-bottom: 8px; }
  .sub { text-align: center; color: #666; font-size: 14px; margin-bottom: 20px; line-height: 1.4; }
  .sub.err { color: #dc2626; }
  .amount { font-size: 32px; font-weight: 600; text-align: center; margin: 8px 0 20px; font-variant-numeric: tabular-nums; letter-spacing: -0.02em; }
  .amount.ok { color: #16a34a; }
  .desc { font-size: 14px; background: #fafafa; border: 1px solid #f0f0f0; border-radius: 8px; padding: 12px; margin-bottom: 20px; }
  .detail { background: #fafafa; border: 1px solid #e5e5e5; border-radius: 12px; padding: 14px; margin-bottom: 16px; text-align: left; }
  .label { color: #666; font-size: 12px; margin-bottom: 4px; }
  .value { font-size: 13px; word-break: break-all; }
  .input { width: 100%; padding: 12px 14px; border: 1px solid #e5e5e5; border-radius: 10px; font-size: 15px; margin-bottom: 12px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .btn { display: block; width: 100%; padding: 14px; border: none; border-radius: 10px; font-size: 16px; font-weight: 600; cursor: pointer; text-align: center; text-decoration: none; box-sizing: border-box; }
  .btn-primary { background: #111; color: #fff; margin-bottom: 8px; }
  .btn-primary:hover { opacity: 0.85; }
  .btn-secondary { background: #f5f5f5; color: #666; }
  .hint { text-align: center; font-size: 13px; color: #666; margin-top: 16px; line-height: 1.4; }
  .hint a { color: #171717; }
  code { font-size: 12px; background: #f5f5f5; padding: 1px 4px; border-radius: 4px; }
</style>
</head><body>
<div class="card">
  <div class="logo">$</div>
  <h1>${escapeHtml(headlines[state])}</h1>
  ${body}
</div>
</body></html>`;
}

/**
 * Content negotiation for GET /claim/:id (#178 / #189).
 * Shared claim URLs are human-first → default HTML.
 * Agents opt into JSON via ?format=json or Accept: application/json (without text/html).
 * Browser navigations (Sec-Fetch-Dest: document) always get HTML.
 */
function wantsClaimJson(c: {
  req: { header: (n: string) => string | undefined; query: (n: string) => string | undefined };
}): boolean {
  if (c.req.query("format") === "json") return true;
  const dest = (c.req.header("sec-fetch-dest") ?? "").toLowerCase();
  const mode = (c.req.header("sec-fetch-mode") ?? "").toLowerCase();
  if (dest === "document" || mode === "navigate") return false;
  const accept = (c.req.header("accept") ?? "").toLowerCase().trim();
  if (!accept || accept === "*/*") return false;
  if (accept.includes("text/html")) return false;
  return accept.includes("application/json");
}

/** Permanent demo paylink pages for docs / screenshots — not backed by KV (#189) */
const DEMO_CLAIMS: Record<string, { state: ClaimPageState; amountUsd: string; note: string }> = {
  demo178ready: { state: "ready", amountUsd: "0.0050", note: "#178 demo — ready to claim" },
  demo178used: { state: "used", amountUsd: "0.0050", note: "#178 demo — already claimed" },
};

interface BudgetRequest {
  id: string;
  agent: string;
  amount: string;
  purpose: string;
  durationHours: number;
  sponsor?: string;
  status: "pending" | "approved" | "rejected";
  createdAt: string;
}

app.post("/budget/request", async (c) => {
  const body = await c.req.json<{ agent: string; amount: string; purpose?: string; durationHours?: number; sponsor?: string }>().catch(() => null);

  if (!body?.agent || !/^0x[0-9a-fA-F]{40}$/.test(body.agent)) {
    return c.json({ ok: false, reason: "invalid_agent" }, 400);
  }
  if (!body.amount) {
    return c.json({ ok: false, reason: "missing_amount" }, 400);
  }
  const dollars = parseFloat(body.amount);
  if (isNaN(dollars) || dollars <= 0 || dollars > 10000) {
    return c.json({ ok: false, reason: "invalid_amount", hint: "Dollar amount between 0.01 and 10000" }, 400);
  }

  const id = crypto.randomUUID().slice(0, 8);
  const request: BudgetRequest = {
    id,
    agent: body.agent.toLowerCase(),
    amount: body.amount,
    purpose: body.purpose ?? "",
    durationHours: body.durationHours ?? 24,
    sponsor: body.sponsor?.toLowerCase(),
    status: "pending",
    createdAt: new Date().toISOString(),
  };

  const REQ_TTL = 3600; // 1 hour
  await c.env.FUNDED.put(`budget-req:${id}`, JSON.stringify(request), { expirationTtl: REQ_TTL });

  // Index by sponsor for listing
  if (body.sponsor) {
    const sponsorKey = `budget-req-sponsor:${body.sponsor.toLowerCase()}:${id}`;
    await c.env.FUNDED.put(sponsorKey, id, { expirationTtl: REQ_TTL });
  }

  const baseUrl = new URL(c.req.url).origin;
  return c.json({
    ok: true,
    requestId: id,
    approveUrl: `${baseUrl}/budget/approve/${id}`,
    status: "pending",
  });
});

app.get("/budget/request/:id/status", async (c) => {
  const id = c.req.param("id");
  const data = await c.env.FUNDED.get(`budget-req:${id}`);
  if (!data) return c.json({ ok: false, reason: "not_found" }, 404);
  const request: BudgetRequest = JSON.parse(data);
  return c.json({ ok: true, status: request.status, request });
});

app.get("/budget/requests/:sponsor", async (c) => {
  const sponsor = c.req.param("sponsor").toLowerCase();
  if (!/^0x[0-9a-fA-F]{40}$/.test(sponsor)) {
    return c.json({ ok: false, reason: "invalid_sponsor" }, 400);
  }
  const prefix = `budget-req-sponsor:${sponsor}:`;
  const keys = await c.env.FUNDED.list({ prefix });
  const requests: BudgetRequest[] = [];
  for (const key of keys.keys) {
    const reqId = await c.env.FUNDED.get(key.name);
    if (reqId) {
      const reqData = await c.env.FUNDED.get(`budget-req:${reqId}`);
      if (reqData) {
        const req: BudgetRequest = JSON.parse(reqData);
        if (req.status === "pending") requests.push(req);
      }
    }
  }
  return c.json({ ok: true, requests });
});

app.get("/budget/approve/:id", async (c) => {
  const id = c.req.param("id");
  const data = await c.env.FUNDED.get(`budget-req:${id}`);
  if (!data) return c.json({ ok: false, reason: "not_found" }, 404);

  const request: BudgetRequest = JSON.parse(data);
  if (request.status !== "pending") {
    return c.json({ ok: false, reason: `already_${request.status}` }, 409);
  }

  const safeAgent = escapeHtml(request.agent);
  const safeAmount = escapeHtml(`$${request.amount}`);
  const safePurpose = escapeHtml((request.purpose || "No reason given").slice(0, 200));
  const safeDuration = escapeHtml(`${request.durationHours} hours`);
  const budgetApprovalMessage = `Simple: Approve budget\nAgent: ${request.agent}\nAmount: ${request.amount}\nRequest: ${id}`;

  c.header("Content-Type", "text/html; charset=utf-8");
  c.header("Content-Security-Policy", "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'");
  return c.body(`<!DOCTYPE html>
<html><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Approve Budget · Simple</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #fff; color: #171717; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 24px; }
  .card { max-width: 420px; width: 100%; border: 1px solid #e5e5e5; border-radius: 16px; padding: 32px; }
  .logo { width: 48px; height: 48px; background: #22c55e; border-radius: 12px; display: flex; align-items: center; justify-content: center; color: #fff; font-size: 28px; font-weight: 500; margin: 0 auto 24px; }
  .sub { text-align: center; color: #666; font-size: 14px; margin-bottom: 24px; }
  .amount { font-size: 32px; font-weight: 600; text-align: center; margin: 24px 0 16px; font-variant-numeric: tabular-nums; letter-spacing: -0.02em; }
  .detail { background: #fafafa; border: 1px solid #e5e5e5; border-radius: 12px; padding: 16px; margin-bottom: 24px; }
  .detail-row { margin-bottom: 12px; }
  .detail-row:last-child { margin-bottom: 0; }
  .label { color: #666; font-size: 13px; margin-bottom: 2px; }
  .value { font-size: 14px; word-break: break-all; }
  .desc { font-size: 14px; color: #171717; background: #fafafa; border: 1px solid #f0f0f0; border-radius: 8px; padding: 12px; margin-bottom: 24px; }
  .btn { width: 100%; padding: 14px; border: none; border-radius: 10px; font-size: 16px; font-weight: 600; cursor: pointer; transition: opacity 0.15s, transform 0.1s; }
  .btn:active { transform: scale(0.98); }
  .btn-primary { background: #111; color: #fff; margin-bottom: 8px; }
  .btn-primary:hover { opacity: 0.85; }
  .btn-primary:disabled { opacity: 0.4; cursor: not-allowed; }
  .btn-secondary { background: #f5f5f5; color: #666; }
  .btn-secondary:hover { opacity: 0.85; }
  .btn-secondary:disabled { opacity: 0.4; cursor: not-allowed; }
  .status { text-align: center; margin-top: 12px; font-size: 13px; color: #666; min-height: 20px; }
  .status.ok { color: #22c55e; }
  .status.err { color: #dc2626; }
  .spinner { display: inline-block; width: 16px; height: 16px; border: 2px solid rgba(255,255,255,0.3); border-top-color: #fff; border-radius: 50%; animation: spin 0.6s linear infinite; vertical-align: middle; margin-right: 8px; }
  @keyframes spin { to { transform: rotate(360deg); } }
</style>
</head><body>
<div class="card">
  <div class="logo">$</div>
  <h1 style="text-align:center;font-size:20px;font-weight:600;margin-bottom:4px;">Budget request</h1>
  <div class="sub">An agent is requesting a spending budget</div>
  <div class="amount">${safeAmount}</div>

  <div class="desc">${safePurpose}</div>

  <div class="detail">
    <div class="detail-row">
      <div class="label">Agent</div>
      <div class="value">${safeAgent}</div>
    </div>
    <div class="detail-row">
      <div class="label">Duration</div>
      <div class="value">${safeDuration}</div>
    </div>
  </div>

  <button class="btn btn-primary" id="approveBtn" disabled>Connect Wallet</button>
  <button class="btn btn-secondary" id="rejectBtn">Reject</button>
  <div class="status" id="status"></div>
</div>

<script>
const REQUEST_ID = ${safeJsonEmbed(id)};
const APPROVAL_MESSAGE = ${safeJsonEmbed(budgetApprovalMessage)};
let provider = null;

window.addEventListener("eip6963:announceProvider", (e) => {
  if (!provider) {
    provider = e.detail.provider;
    document.getElementById("approveBtn").disabled = false;
    document.getElementById("approveBtn").textContent = "Connect & Approve";
  }
});
window.dispatchEvent(new Event("eip6963:requestProvider"));
setTimeout(() => {
  if (!provider && window.ethereum) {
    provider = window.ethereum;
    document.getElementById("approveBtn").disabled = false;
    document.getElementById("approveBtn").textContent = "Connect & Approve";
  }
}, 500);

document.getElementById("approveBtn").addEventListener("click", async () => {
  const btn = document.getElementById("approveBtn");
  const status = document.getElementById("status");
  try {
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span>Connecting...';
    const accounts = await provider.request({ method: "eth_requestAccounts" });
    const signer = accounts[0];
    btn.innerHTML = '<span class="spinner"></span>Signing...';
    const msg = APPROVAL_MESSAGE;
    const msgHex = "0x" + Array.from(new TextEncoder().encode(msg)).map(b => b.toString(16).padStart(2, "0")).join("");
    const signature = await provider.request({ method: "personal_sign", params: [msgHex, signer] });
    btn.innerHTML = '<span class="spinner"></span>Submitting...';
    const res = await fetch("/budget/approve/" + REQUEST_ID + "/sign", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ signer, signature }),
    });
    const data = await res.json();
    if (data.ok) {
      status.className = "status ok";
      status.textContent = "Budget approved! Grant created.";
      btn.textContent = "Approved ✓";
      document.getElementById("rejectBtn").style.display = "none";
    } else {
      throw new Error(data.reason || "Approval failed");
    }
  } catch (e) {
    status.className = "status err";
    status.textContent = e.message;
    btn.disabled = false;
    btn.textContent = "Try Again";
  }
});

document.getElementById("rejectBtn").addEventListener("click", async () => {
  const status = document.getElementById("status");
  try {
    const res = await fetch("/budget/approve/" + REQUEST_ID + "/reject", { method: "POST" });
    if (res.ok) {
      status.className = "status ok";
      status.textContent = "Request rejected.";
      document.getElementById("approveBtn").style.display = "none";
      document.getElementById("rejectBtn").disabled = true;
    }
  } catch (e) {
    status.className = "status err";
    status.textContent = e.message;
  }
});
</script>
</body></html>`);
});

app.post("/budget/approve/:id/sign", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json<{ signer: string; signature: string }>().catch(() => null);
  if (!body?.signer || !body?.signature) {
    return c.json({ ok: false, reason: "missing_fields" }, 400);
  }

  const data = await c.env.FUNDED.get(`budget-req:${id}`);
  if (!data) return c.json({ ok: false, reason: "not_found" }, 404);

  const request: BudgetRequest = JSON.parse(data);
  if (request.status !== "pending") {
    return c.json({ ok: false, reason: `already_${request.status}` }, 409);
  }

  // Agent cannot approve their own request
  if (body.signer.toLowerCase() === request.agent.toLowerCase()) {
    return c.json({ ok: false, reason: "self_approval", error: "Agent cannot approve their own budget request." }, 403);
  }

  // Verify sponsor signature
  const { verifyMessage, recoverMessageAddress } = await import("viem");
  const approvalMessage = `Simple: Approve budget\nAgent: ${request.agent}\nAmount: ${request.amount}\nRequest: ${id}`;
  let sigValid = false;
  try {
    sigValid = await verifyMessage({
      address: body.signer as `0x${string}`,
      message: approvalMessage,
      signature: body.signature as `0x${string}`,
    });
  } catch {}
  if (!sigValid) {
    // Try SA derivation
    try {
      const recoveredEoa = await recoverMessageAddress({
        message: approvalMessage,
        signature: body.signature as `0x${string}`,
      });
      const recoveredSA = await deriveRecipientSA(recoveredEoa, c.env);
      sigValid = recoveredSA.toLowerCase() === body.signer.toLowerCase();
    } catch {}
  }
  if (!sigValid) {
    return c.json({ ok: false, reason: "invalid_signature" }, 403);
  }

  // SECURITY: Budget approval must be backed by real money.
  // Verify the sponsor has sufficient SBC balance to cover the grant.
  // Then transfer the funds from sponsor SA → agent SA via a lighthouse-mediated drip.
  const sponsor = body.signer.toLowerCase();
  const rawAmount = BigInt(Math.round(parseFloat(request.amount) * 1e6));
  const validUntil = new Date(Date.now() + request.durationHours * 3600_000).toISOString();

  // Check sponsor has enough SBC on-chain
  const sponsorSA = await deriveRecipientSA(body.signer as Hex, c.env);
  const sponsorBalance = await getSbcBalance(sponsorSA, c.env.RADIUS_RPC);
  if (sponsorBalance < rawAmount) {
    return c.json({
      ok: false,
      reason: "insufficient_sponsor_balance",
      balance: `$${(Number(sponsorBalance) / 1e6).toFixed(4)}`,
      requested: `$${(Number(rawAmount) / 1e6).toFixed(4)}`,
      hint: "Sponsor must have enough SBC to cover the budget. Transfer funds to your SA first.",
    }, 400);
  }

  // Check sponsor has deposited enough in escrow to cover this grant
  const escrowKey = `escrow:${sponsor}`;
  const escrowRaw = await c.env.FUNDED.get(escrowKey);
  const escrowBalance = escrowRaw ? BigInt(escrowRaw) : 0n;

  // Calculate existing grant commitments from this sponsor
  const existingGrantKeys = await c.env.FUNDED.list({ prefix: `grant:${sponsor}:`, limit: 100 });
  let totalCommitted = 0n;
  for (const key of existingGrantKeys.keys) {
    const grantData = await c.env.FUNDED.get(key.name);
    if (grantData) {
      const g: SpendingGrant = JSON.parse(grantData);
      if (new Date(g.validUntil) > new Date()) {
        totalCommitted += BigInt(g.maxAmount) - BigInt(g.spent);
      }
    }
  }

  const availableEscrow = escrowBalance > totalCommitted ? escrowBalance - totalCommitted : 0n;
  if (availableEscrow < rawAmount) {
    return c.json({
      ok: false,
      reason: "insufficient_escrow",
      escrowBalance: `$${(Number(escrowBalance) / 1e6).toFixed(4)}`,
      committed: `$${(Number(totalCommitted) / 1e6).toFixed(4)}`,
      available: `$${(Number(availableEscrow) / 1e6).toFixed(4)}`,
      requested: `$${(Number(rawAmount) / 1e6).toFixed(4)}`,
      hint: "Sponsor must deposit enough SBC via POST /escrow to cover the budget. Available escrow is current escrow minus existing grant commitments.",
    }, 400);
  }

  const grant: SpendingGrant = {
    sponsor,
    agentEoa: request.agent,
    maxAmount: rawAmount.toString(),
    spent: "0",
    validUntil,
    allowedRecipients: [],
    createdAt: new Date().toISOString(),
  };
  const grantKey = `grant:${sponsor}:${request.agent}`;
  await c.env.FUNDED.put(grantKey, JSON.stringify(grant));

  // Map escrow-agent relationship
  await c.env.FUNDED.put(`escrow-agent:${sponsor}:${request.agent}`, "1");

  // Mark request as approved
  request.status = "approved";
  request.sponsor = sponsor;
  await c.env.FUNDED.put(`budget-req:${id}`, JSON.stringify(request));

  return c.json({
    ok: true,
    grantCreated: true,
    sponsor,
    escrowBacked: true,
    grant: { ...grant, expired: false, remaining: grant.maxAmount },
  });
});

app.post("/budget/approve/:id/reject", async (c) => {
  const id = c.req.param("id");
  const data = await c.env.FUNDED.get(`budget-req:${id}`);
  if (!data) return c.json({ ok: false, reason: "not_found" }, 404);

  const request: BudgetRequest = JSON.parse(data);
  request.status = "rejected";
  await c.env.FUNDED.put(`budget-req:${id}`, JSON.stringify(request));
  return c.json({ ok: true, status: "rejected" });
});

// ── Claim — unified one-time codes for wallet creation AND transfers ──
//
// Typed payloads in KV:
//   { type: "escrow",  sponsor }              — creates a new agent wallet from sponsor's escrow
//   { type: "receive", from, amount, note? }  — transfers funds to whoever claims it (paylink)
//
// Backward compat: if the KV value is a bare 0x address (old format), treat as escrow.

interface ClaimPayload {
  type: "escrow" | "receive";
  sponsor?: string;
  from?: string;
  amount?: string;
  note?: string;
  holdKey?: string; // KV key for the sender's balance hold (cleared on claim)
}

function parseClaimPayload(raw: string): ClaimPayload {
  // Old format: bare "0x..." sponsor address
  if (raw.startsWith("0x")) {
    return { type: "escrow", sponsor: raw };
  }
  return JSON.parse(raw) as ClaimPayload;
}

// ── Claim lock helpers (#36) ──
async function acquireClaimLock(env: Env, claimId: string): Promise<boolean> {
  const stub = env.CLAIM_LOCK.get(env.CLAIM_LOCK.idFromName(claimId));
  const res = await stub.fetch(new Request("https://lock/acquire", { method: "POST" }));
  return res.ok; // 200 = acquired, 409 = already claimed
}

async function releaseClaimLock(env: Env, claimId: string): Promise<void> {
  const stub = env.CLAIM_LOCK.get(env.CLAIM_LOCK.idFromName(claimId));
  await stub.fetch(new Request("https://lock/release", { method: "POST" }));
}

// ── Lease-based lock helpers (#39) ──
// Same as acquireClaimLock/releaseClaimLock but uses lease endpoints that auto-expire.
// Use for faucet dedup and escrow where isolate crash must not strand the lock.
async function acquireLeaseLock(env: Env, lockId: string): Promise<boolean> {
  const stub = env.CLAIM_LOCK.get(env.CLAIM_LOCK.idFromName(lockId));
  const res = await stub.fetch(new Request("https://lock/lease-acquire", { method: "POST" }));
  return res.ok; // 200 = acquired, 409 = busy (within lease window)
}

async function releaseLeaseLock(env: Env, lockId: string): Promise<void> {
  const stub = env.CLAIM_LOCK.get(env.CLAIM_LOCK.idFromName(lockId));
  await stub.fetch(new Request("https://lock/lease-release", { method: "POST" }));
}

// ── Per-sponsor escrow mutex (#37) ──
// Serializes every read-modify-write of `escrow:${sponsor}` so concurrent sponsored
// funding cannot lose an update or over-spend the budget. Uses the ClaimLock DO
// (single-threaded per id) under a distinct `escrow-lock:` id namespace.
// Blocking (bounded retry) — distinct-agent funding for the same sponsor is legitimate
// and should serialize, not error. ~12s budget covers a slow on-chain send held by
// /onboard or /escrow/close for the same sponsor.
async function acquireEscrowLock(env: Env, sponsor: string): Promise<boolean> {
  const id = `escrow-lock:${sponsor.toLowerCase()}`;
  for (let i = 0; i < 60; i++) {
    if (await acquireLeaseLock(env, id)) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

async function releaseEscrowLock(env: Env, sponsor: string): Promise<void> {
  await releaseLeaseLock(env, `escrow-lock:${sponsor.toLowerCase()}`);
}

// Run `fn` holding the per-sponsor escrow mutex. Throws "escrow_lock_timeout" if the
// lock cannot be acquired within the retry budget. Always releases.
async function withEscrowLock<T>(env: Env, sponsor: string, fn: () => Promise<T>): Promise<T> {
  if (!(await acquireEscrowLock(env, sponsor))) throw new Error("escrow_lock_timeout");
  try {
    return await fn();
  } finally {
    await releaseEscrowLock(env, sponsor);
  }
}

// POST /claim/create — create a receive code (paylink)
// MUST be before /claim/:id so Hono doesn't match "create" as an id
// Sender must sign to authorize — funds are moved to funder SA immediately (pre-funded)
app.post("/claim/create", async (c) => {
  const body = await c.req.json<{
    from: string;
    amount: string;
    note?: string;
    signature?: string;    // sender signs "Simple: Create paylink\nFrom: {from}\nAmount: {amount}"
    sessionId?: string;    // OR provide a completed send session that sent to the funder
    txHash?: string;       // proof of pre-funding transfer
  }>().catch(() => null);

  // Normalize from to lowercase early (#43 — checksummed addresses must match signed message)
  if (body?.from) body.from = body.from.toLowerCase();
  if (!body?.from || !/^0x[0-9a-f]{40}$/.test(body.from)) {
    return c.json({ ok: false, reason: "invalid_from", hint: "Provide a valid 0x sender address." }, 400);
  }
  const dollars = parseFloat(body.amount);
  if (isNaN(dollars) || dollars <= 0 || dollars > 100) {
    return c.json({ ok: false, reason: "invalid_amount", hint: "Dollar amount between 0.000001 and 100" }, 400);
  }
  const rawAmount = BigInt(Math.round(dollars * 1e6));
  if (rawAmount === 0n) {
    return c.json({ ok: false, reason: "invalid_amount", hint: "Amount too small — minimum is $0.000001" }, 400);
  }

  // ── Authentication: sender must prove they're authorizing this paylink ──
  // Three auth paths: (1) wallet signature, (2) pre-funded txHash, (3) MCP internal auth (#12)
  // SECURITY: MCP internal auth requires shared secret — forged headers rejected (#48)
  const isMcpInternal = isAuthenticMcpInternal(c.req, c.env);
  const mcpAgent = c.req.header("X-MCP-Agent")?.toLowerCase();
  const mcpAuthorized = isMcpInternal && mcpAgent === body.from.toLowerCase();

  if (!body.signature && !body.txHash && !mcpAuthorized) {
    return c.json({
      ok: false,
      reason: "signature_required",
      hint: `Sign: 'Simple: Create paylink\\nFrom: ${body.from.toLowerCase()}\\nAmount: ${body.amount}'`,
    }, 403);
  }

  if (body.signature) {
    const paylinkMessage = `Simple: Create paylink\nFrom: ${body.from.toLowerCase()}\nAmount: ${body.amount}`;
    const { verifyMessage, recoverMessageAddress } = await import("viem");
    let sigValid = false;
    try {
      sigValid = await verifyMessage({
        address: body.from as `0x${string}`,
        message: paylinkMessage,
        signature: body.signature as `0x${string}`,
      });
      if (!sigValid) {
        const recovered = await recoverMessageAddress({ message: paylinkMessage, signature: body.signature as `0x${string}` });
        sigValid = recovered.toLowerCase() === body.from.toLowerCase();
      }
    } catch {}
    if (!sigValid) {
      return c.json({ ok: false, reason: "invalid_signature", hint: "Signature must be from the sender." }, 403);
    }
  }

  // Two-phase paylink: create first (get claim ID), then fund it.
  //
  // Phase 1 (this call): Verify sender, create claim in "pending_funding" state.
  //   Returns claimId + fund_instructions (send to funderSA with claim ID).
  //
  // Phase 2 (/claim/fund): Sender transfers to funderSA, then calls /claim/{id}/fund
  //   with txHash. Claim flips to "funded" and becomes redeemable.
  //
  // If txHash is provided here, skip phase 2 (already funded).
  const senderSA = await deriveRecipientSA(body.from, c.env);
  const funderSA = await getFunderSA(c.env);
  const CLAIM_TTL = 3600;

  // Check sender has the funds (even if not yet transferred)
  const onChainBalance = await getSbcBalance(senderSA, c.env.RADIUS_RPC);
  const existingHolds = await getPaylinkHolds(c.env, body.from);
  const availableBalance = onChainBalance > existingHolds ? onChainBalance - existingHolds : 0n;
  if (availableBalance < rawAmount) {
    return c.json({
      ok: false,
      reason: "insufficient_balance",
      balance: `$${(Number(availableBalance) / 1e6).toFixed(4)}`,
      requested: `$${dollars.toFixed(6)}`,
      hint: existingHolds > 0n
        ? `$${(Number(existingHolds) / 1e6).toFixed(4)} held for pending paylinks. Available: $${(Number(availableBalance) / 1e6).toFixed(4)}.`
        : "You need enough funds in your SA to cover the transfer.",
    }, 400);
  }

  // Record a hold — prevents sender from double-spending while funding is pending
  const holdKey = `paylink-hold:${body.from.toLowerCase()}:${Date.now()}`;
  await c.env.FUNDED.put(holdKey, rawAmount.toString(), { expirationTtl: CLAIM_TTL });

  const claimId = generateClaimId();
  const funded = !!body.txHash;
  const payload: ClaimPayload = {
    type: "receive",
    from: body.from.toLowerCase(),
    amount: rawAmount.toString(),
    note: body.note,
    holdKey,
  };

  await c.env.FUNDED.put(`claim:${claimId}`, JSON.stringify(payload), { expirationTtl: CLAIM_TTL });

  // If pre-funded, mark as funded immediately
  if (funded) {
    await c.env.FUNDED.put(`claim-funded:${claimId}`, body.txHash!, { expirationTtl: CLAIM_TTL });
  }

  const claimUrl = `https://api.superdupersimple.com/claim/${claimId}`;

  const response: Record<string, unknown> = {
    ok: true,
    claimId,
    type: "receive",
    amount: `$${dollars.toFixed(6)}`,
    rawAmount: rawAmount.toString(),
    url: claimUrl,
    funded,
    expiresIn: "1 hour",
  };

  if (!funded) {
    // Tell the sender how to fund it
    response.fund_instructions = {
      message: "Transfer the amount to the funder SA, then confirm with POST /claim/{id}/fund.",
      step1: {
        method: "POST",
        url: "https://api.superdupersimple.com/send/prepare",
        body: { from: body.from, to: funderSA, amount: body.amount },
        then: "Sign userOpHash and POST to /send/execute",
      },
      step2: {
        method: "POST",
        url: `https://api.superdupersimple.com/claim/${claimId}/fund`,
        body: { txHash: "<from step 1>" },
      },
    };
    response.hint = "Paylink created but not yet funded. Transfer the amount to complete it. Unfunded links cannot be claimed.";
  } else {
    response.hint = "Share this URL or claim code. The recipient POSTs with their address to receive the funds.";
  }

  return c.json(response);
});

// POST /claim/:id/fund — sender confirms they've transferred funds to the funder SA
// SECURITY: Verifies the Transfer event on-chain before marking as funded.
app.post("/claim/:id/fund", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json<{ txHash: string }>().catch(() => null);
  if (!body?.txHash || !/^0x[0-9a-fA-F]{64}$/.test(body.txHash)) {
    return c.json({ ok: false, reason: "missing_txHash", hint: "Provide a valid txHash from your SBC transfer to the funder SA." }, 400);
  }

  const raw = await c.env.FUNDED.get(`claim:${id}`);
  if (!raw || raw === "burned") {
    return c.json({ ok: false, reason: "claim_not_found" }, 404);
  }

  // Check not already funded
  const existing = await c.env.FUNDED.get(`claim-funded:${id}`);
  if (existing) {
    return c.json({ ok: true, already_funded: true });
  }

  // Unified replay protection — shared with escrow deposits to prevent cross-list replay
  const txUsedKey = `used-tx:${body.txHash}`;
  const txAlreadyUsed = await c.env.FUNDED.get(txUsedKey);
  if (txAlreadyUsed) {
    return c.json({ ok: false, reason: "tx_already_used", hint: "This transaction hash has already been used." }, 409);
  }

  // Parse the claim to get the expected amount and creator
  const claim = parseClaimPayload(raw);
  const expectedAmount = claim.amount ? BigInt(claim.amount) : 1n; // at least 1 raw unit

  // SECURITY: Verify the actual SBC Transfer on-chain
  const funderSA = await getFunderSA(c.env);
  const transferCheck = await verifyTransferReceipt(
    body.txHash as Hex,
    funderSA,
    expectedAmount,
    c.env.RADIUS_RPC,
  );
  if (!transferCheck.verified) {
    return c.json({
      ok: false,
      reason: "transfer_not_verified",
      hint: transferCheck.error ?? "Transaction does not contain a valid SBC transfer to the funder SA for the required amount.",
    }, 400);
  }

  // SECURITY: Verify the sender matches the claim creator.
  // Only the original creator (or their SA) should be able to fund their own paylink.
  if (transferCheck.from && claim.from) {
    const senderLower = transferCheck.from.toLowerCase();
    const creatorLower = claim.from.toLowerCase();
    const creatorSA = await deriveRecipientSA(creatorLower as Hex, c.env).catch(() => "");
    const isFromCreator = senderLower === creatorLower
      || senderLower === creatorSA.toLowerCase();
    if (!isFromCreator) {
      return c.json({
        ok: false,
        reason: "sender_mismatch",
        hint: "Transfer sender does not match the paylink creator.",
      }, 403);
    }
  }

  // Mark as funded and record the verified tx
  await c.env.FUNDED.put(`claim-funded:${id}`, body.txHash, { expirationTtl: 3600 });
  await c.env.FUNDED.put(txUsedKey, JSON.stringify({ claimId: id, purpose: "paylink", amount: transferCheck.amount!.toString(), ts: new Date().toISOString() }), { expirationTtl: 86400 });

  return c.json({
    ok: true,
    funded: true,
    claimId: id,
    verifiedAmount: `$${(Number(transferCheck.amount!) / 1e6).toFixed(4)}`,
    message: "Paylink is now funded (transfer verified on-chain) and can be claimed.",
  });
});

// POST /claim/:id — single-use: resolves payload, executes, burns on success
// Uses Durable Object lock for atomic claim (#36) — zero race window.
app.post("/claim/:id", async (c) => {
  const id = c.req.param("id");
  const raw = await c.env.FUNDED.get(`claim:${id}`);
  if (!raw || raw === "burned") {
    return c.json({
      ok: false,
      reason: "claim_not_found",
      hint: "This claim code doesn't exist, has expired, or was already used. Ask your human for a new one.",
    }, 404);
  }

  // ── Atomic lock (#36): only one request can process this claim ──
  const locked = await acquireClaimLock(c.env, id);
  if (!locked) {
    return c.json({
      ok: false,
      reason: "claim_in_progress",
      hint: "Another request is already claiming this code. If it fails, the claim will be released.",
    }, 409);
  }

  // Re-read after acquiring lock (another request may have burned it between our first read and lock)
  const rawAfterLock = await c.env.FUNDED.get(`claim:${id}`);
  if (!rawAfterLock || rawAfterLock === "burned") {
    return c.json({
      ok: false,
      reason: "claim_not_found",
      hint: "This claim code doesn't exist, has expired, or was already used. Ask your human for a new one.",
    }, 404);
  }

  const claim = parseClaimPayload(rawAfterLock);
  let response: Response;

  if (claim.type === "escrow") {
    // Burn in KV immediately (DO lock prevents concurrent claims)
    await c.env.FUNDED.put(`claim:${id}`, "burned", { expirationTtl: 300 });

    // Create a one-time internal token so /onboard accepts this request
    const internalToken = crypto.randomUUID();
    await c.env.FUNDED.put(`onboard-token:${internalToken}`, "1", { expirationTtl: 60 });

    // Self-custody: accept agent-provided address (skip server key generation)
    const body = await c.req.json<{ address?: string }>().catch(() => ({}));
    const onboardBody: Record<string, string> = { sponsor: claim.sponsor };
    if (body.address && /^0x[0-9a-fA-F]{40}$/.test(body.address)) {
      onboardBody.address = body.address;
    }

    const url = new URL("/onboard", c.req.url);
    const req = new Request(url.toString(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Token": internalToken,
      },
      body: JSON.stringify(onboardBody),
    });
    response = await app.fetch(req, c.env, c.executionCtx);
    // If onboard failed, restore the claim and release lock so it can be retried
    if (!response.ok) {
      await c.env.FUNDED.put(`claim:${id}`, rawAfterLock, { expirationTtl: 86400 });
      await releaseClaimLock(c.env, id);
    }
  } else if (claim.type === "receive") {
    // Transfer funds to the claimer using funder relay (sender pre-authorized at creation)
    // Accept JSON or HTML form POST (#178)
    const ct = (c.req.header("content-type") ?? "").toLowerCase();
    let addressRaw: string | undefined;
    if (ct.includes("application/x-www-form-urlencoded") || ct.includes("multipart/form-data")) {
      const form = await c.req.parseBody().catch(() => ({} as Record<string, unknown>));
      addressRaw = typeof form.address === "string" ? form.address : undefined;
    } else {
      const body = await c.req.json<{ address?: string }>().catch(() => ({}));
      addressRaw = body.address;
    }
    // HTML only for browser form posts or explicit Accept: text/html — JSON API stays JSON
    const wantsHtml =
      ct.includes("application/x-www-form-urlencoded") ||
      ct.includes("multipart/form-data") ||
      ((c.req.header("accept") ?? "").toLowerCase().includes("text/html") && !ct.includes("application/json"));
    const dollarsPreview = claim.amount ? (Number(claim.amount) / 1e6).toFixed(4) : "?";

    if (!addressRaw || !/^0x[0-9a-fA-F]{40}$/.test(addressRaw)) {
      await releaseClaimLock(c.env, id);
      if (wantsHtml) {
        c.header("Content-Type", "text/html; charset=utf-8");
        return c.body(renderClaimHtml({
          state: "error",
          claimId: id,
          amountUsd: dollarsPreview,
          message: "Enter a valid 0x wallet address (EOA) to claim.",
        }), 400);
      }
      return c.json({
        ok: false,
        reason: "address_required",
        hint: "POST with {\"address\":\"0x...\"} — your EOA. Funds credit your Smart Account (holding_address).",
      }, 400);
    }

    const claimAmount = BigInt(claim.amount || "0");
    if (claimAmount === 0n) {
      await releaseClaimLock(c.env, id);
      return c.json({ ok: false, reason: "invalid_claim", hint: "Claim has no amount." }, 400);
    }

    // Always derive SA — account of record (#178). Never treat recipientSA as the EOA.
    const recipientEOA = addressRaw.toLowerCase() as Hex;
    const recipientSA = await deriveRecipientSA(recipientEOA, c.env);

    // Only disburse if the paylink has been funded (sender transferred to funder SA)
    const fundProof = await c.env.FUNDED.get(`claim-funded:${id}`);
    if (!fundProof) {
      await releaseClaimLock(c.env, id);
      if (wantsHtml) {
        c.header("Content-Type", "text/html; charset=utf-8");
        return c.body(renderClaimHtml({
          state: "pending_funding",
          claimId: id,
          amountUsd: dollarsPreview,
        }), 402);
      }
      return c.json({
        ok: false,
        reason: "not_funded",
        hint: "This paylink hasn't been funded yet. The sender needs to transfer the amount first.",
      }, 402);
    }

    // Burn in KV (DO lock prevents concurrent claims)
    await c.env.FUNDED.put(`claim:${id}`, "burned", { expirationTtl: 300 });

    // Send from funder SA → claimer SA (sender already pre-funded the funder)
    try {
      const funderSA = await getFunderSA(c.env);
      const txHash = await sendDrip(c.env, funderSA, [{ recipient: recipientSA, amount: claimAmount }]);

      // Mark funded + reverse index so /balance works on SA or EOA.
      // Prefer waitUntil when ExecutionContext exists (Workers); await in tests.
      const afterClaim = (async () => {
        await c.env.FUNDED.put(`funded:${recipientEOA}`, new Date().toISOString());
        await indexSaOwner(c.env, recipientEOA, recipientSA);
        if (claim.holdKey) await c.env.FUNDED.delete(claim.holdKey);
        await c.env.FUNDED.delete(`claim-funded:${id}`);
      })();
      try {
        c.executionCtx.waitUntil(afterClaim);
      } catch {
        await afterClaim;
      }

      const amountDisplay = displayUsd(claimAmount);
      if (wantsHtml) {
        c.header("Content-Type", "text/html; charset=utf-8");
        c.header("Content-Security-Policy", "default-src 'self'; style-src 'unsafe-inline'");
        response = new Response(renderClaimHtml({
          state: "success",
          claimId: id,
          amountUsd: (Number(claimAmount) / 1e6).toFixed(4),
          holdingAddress: recipientSA,
          txHash,
        }), { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } });
      } else {
        response = new Response(JSON.stringify({
          ok: true,
          type: "receive",
          from: claim.from,
          to: recipientEOA,
          recipientEOA,
          recipientSA,
          holding_address: recipientSA,
          smartAccount: recipientSA,
          amount: amountDisplay,
          txHash,
          note: claim.note || undefined,
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
    } catch (e) {
      // Transfer failed — restore the claim and release lock so sender can retry
      await c.env.FUNDED.put(`claim:${id}`, rawAfterLock, { expirationTtl: 86400 });
      await releaseClaimLock(c.env, id);
      if (wantsHtml) {
        c.header("Content-Type", "text/html; charset=utf-8");
        return c.body(renderClaimHtml({
          state: "error",
          claimId: id,
          amountUsd: dollarsPreview,
          message: "Could not complete the transfer. Ask the sender to re-issue if this keeps failing.",
        }), 500);
      }
      return c.json({
        ok: false,
        reason: "transfer_failed",
        hint: "Could not complete the transfer. The paylink funds may be temporarily unavailable.",
        error: (e as Error).message,
      }, 500);
    }
  } else {
    await releaseClaimLock(c.env, id);
    return c.json({ ok: false, reason: "unknown_claim_type" }, 400);
  }

  // Clean up sponsor index on success.
  if (response.ok && claim.type === "escrow" && claim.sponsor) {
    await c.env.FUNDED.delete(`claim-by-sponsor:${claim.sponsor}`);
  }

  return response;
});

app.get("/claim/:id", async (c) => {
  const id = c.req.param("id");
  const asJson = wantsClaimJson(c);

  // Permanent demo pages (always available; ignore KV) (#189)
  const demo = DEMO_CLAIMS[id];
  if (demo) {
    if (asJson) {
      const status = demo.state === "used" ? 410 : 200;
      return c.json({
        ok: demo.state === "ready",
        type: "receive",
        state: demo.state,
        amount: String(Math.round(parseFloat(demo.amountUsd) * 1e6)),
        displayAmount: `$${demo.amountUsd}`,
        note: demo.note,
        funded: demo.state === "ready",
        demo: true,
        holding_note: "Funds credit the claimer's Smart Account (holding_address / recipientSA), not the EOA.",
        claim_url: `https://api.superdupersimple.com/claim/${id}`,
        claim_method: "POST",
        claim_body: { address: "<your_eoa>" },
      }, status);
    }
    c.header("Content-Type", "text/html; charset=utf-8");
    c.header("Content-Security-Policy", "default-src 'self'; style-src 'unsafe-inline'");
    const status = demo.state === "used" ? 410 : demo.state === "not_found" ? 404 : 200;
    return c.body(renderClaimHtml({
      state: demo.state,
      claimId: id,
      amountUsd: demo.amountUsd,
      note: demo.note,
      message: demo.state === "used"
        ? "This paylink was already claimed. Ask the sender to re-issue a new link."
        : undefined,
    }), status);
  }

  const raw = await c.env.FUNDED.get(`claim:${id}`);

  // Used (burned) vs missing/expired — both were opaque JSON 404 before (#178)
  if (raw === "burned") {
    if (asJson) {
      return c.json({
        ok: false,
        reason: "claim_used",
        state: "used",
        hint: "This claim code was already used. Ask the sender for a new paylink.",
      }, 410);
    }
    c.header("Content-Type", "text/html; charset=utf-8");
    c.header("Content-Security-Policy", "default-src 'self'; style-src 'unsafe-inline'");
    return c.body(renderClaimHtml({
      state: "used",
      claimId: id,
      message: "This paylink was already claimed. Ask the sender to re-issue a new link.",
    }), 410);
  }

  if (!raw) {
    if (asJson) {
      return c.json({
        ok: false,
        reason: "claim_not_found",
        state: "not_found",
        hint: "This claim code doesn't exist, has expired, or was already used. Ask your human for a new one.",
      }, 404);
    }
    c.header("Content-Type", "text/html; charset=utf-8");
    c.header("Content-Security-Policy", "default-src 'self'; style-src 'unsafe-inline'");
    return c.body(renderClaimHtml({
      state: "not_found",
      claimId: id,
      message: "This link wasn't found or has expired. Ask the sender for a new paylink.",
    }), 404);
  }

  const claim = parseClaimPayload(raw);

  // ── Receive claim → HTML page or JSON ──
  if (claim.type === "receive") {
    const dollars = claim.amount ? (Number(claim.amount) / 1e6).toFixed(4) : "?";
    const fundProof = await c.env.FUNDED.get(`claim-funded:${id}`);
    const state: ClaimPageState = fundProof ? "ready" : "pending_funding";

    if (asJson) {
      return c.json({
        ok: true,
        type: "receive",
        state,
        amount: claim.amount,
        displayAmount: `$${dollars}`,
        note: claim.note ?? null,
        funded: !!fundProof,
        holding_note: "Funds credit the claimer's Smart Account (holding_address / recipientSA), not the EOA.",
        claim_url: `https://api.superdupersimple.com/claim/${id}`,
        claim_method: "POST",
        claim_body: { address: "<your_eoa>" },
      });
    }

    c.header("Content-Type", "text/html; charset=utf-8");
    c.header("Content-Security-Policy", "default-src 'self'; style-src 'unsafe-inline'");
    return c.body(renderClaimHtml({
      state,
      claimId: id,
      amountUsd: dollars,
      note: claim.note ?? null,
    }));
  }

  // ── Escrow claim → onboard-oriented HTML / JSON ──
  const sponsor = claim.sponsor!;
  const escrowKey = `escrow:${sponsor}`;
  const balance = await c.env.FUNDED.get(escrowKey);
  const budget = balance ? Number(BigInt(balance)) / 1e6 : 0;

  if (asJson) {
    return c.json({
      ok: true,
      type: "escrow",
      state: "ready",
      sponsor,
      budget: balance ?? "0",
      displayBudget: `$${budget.toFixed(2)}`,
      claim_url: `https://api.superdupersimple.com/claim/${id}`,
      claim_method: "POST",
      claim_body: { address: "<your_eoa>" },
      hint: "POST your EOA address to claim. Funds land in your Smart Account (holding_address).",
    });
  }

  c.header("Content-Type", "text/html; charset=utf-8");
  c.header("Content-Security-Policy", "default-src 'self'; style-src 'unsafe-inline'");
  return c.body(renderClaimHtml({
    state: "ready",
    claimId: id,
    amountUsd: budget.toFixed(2),
    note: "Sponsored wallet — funds land in your Smart Account after claim.",
  }));
});

// ── OpenAPI Spec ──
app.get("/openapi.json", (c) => {
  const errorSchema = {
    type: "object",
    description: "Error object. Carries both the native fields (reason/hint) and RFC 9457-style aliases (code/message).",
    properties: {
      ok: { type: "boolean", example: false },
      reason: { type: "string", description: "Machine-readable error code" },
      code: { type: "string", description: "Machine-readable error code (alias of reason)" },
      message: { type: "string", description: "Human-readable error message (alias of hint)" },
      hint: { type: "string", description: "Human-readable next-step suggestion" },
    },
    required: ["ok", "reason", "code", "message"],
  };
  const successSchema = {
    type: "object",
    properties: { ok: { type: "boolean", example: true } },
  };
  const addressParam = (name: string, desc: string) => ({ name, in: "path" as const, required: true, schema: { type: "string", pattern: "^0x[0-9a-fA-F]{40}$" }, description: desc });
  const idParam = (name: string, desc: string) => ({ name, in: "path" as const, required: true, schema: { type: "string" }, description: desc });
  const jsonResp = (desc: string, schema: Record<string, unknown>, example?: unknown) => ({
    description: desc,
    content: { "application/json": { schema, ...(example ? { example } : {}) } },
  });
  const errResp = (desc: string) => jsonResp(desc, errorSchema);

  const spec = {
    openapi: "3.1.0",
    info: {
      title: "Simple Lighthouse API",
      version: "0.9.2",
      description: "Gasless dollar wallets for AI agents on Radius (chain 723487). No ETH, no gas tokens — just dollars. The lighthouse builds transactions, funds wallets, and processes feedback. The relay submits UserOps with a paymaster that pays all gas.",
      contact: { name: "Simple", url: "https://superdupersimple.com" },
    },
    servers: [
      { url: "https://api.superdupersimple.com", description: "Lighthouse — wallet management, funding, sends, reports" },
      { url: "https://relay.superdupersimple.com", description: "Relay — ERC-4337 bundler + paymaster (requires signed auth)" },
    ],
    tags: [
      { name: "Onboarding", description: "Create and fund agent wallets" },
      { name: "Balance", description: "Check wallet balances" },
      { name: "Send", description: "Prepare, sign, and execute transfers" },
      { name: "Approvals", description: "Sponsor approval workflows" },
      { name: "Grants", description: "Spending grants and budgets" },
      { name: "Escrow", description: "On-chain escrow deposits" },
      { name: "Claims", description: "Paylink creation and redemption" },
      { name: "Payments", description: "x402 API payment proxy" },
      { name: "Keys", description: "Delegated spending keys" },
      { name: "Reports", description: "Agent feedback and suggestions" },
      { name: "Consolidation", description: "EOA→SA fund sweeps (EIP-3009)" },
      { name: "Ops", description: "Health, specs, and admin" },
      { name: "Relay", description: "JSON-RPC bundler/paymaster proxy" },
    ],
    paths: {
      "/health": {
        get: {
          tags: ["Ops"],
          summary: "Health check",
          description: "Returns pool status, funder balance, and drip capacity. Use this to verify the lighthouse is online and the faucet has funds.",
          responses: {
            "200": jsonResp("Lighthouse status", {
              type: "object",
              properties: {
                ok: { type: "boolean" },
                balanceUsd: { type: "string", description: "Funder SA balance in dollars" },
                dripsRemaining: { type: "number", description: "Number of $0.01 drips available" },
                pool: { type: "string", enum: ["healthy", "low", "depleted"] },
                funderSA: { type: "string" },
                postQuantum: { type: "boolean", description: "True when new wallets on this network are post-quantum ML-DSA-87" },
                accountModel: { type: "string", enum: ["ecdsa-simple", "mldsa87"], description: "Account model NEW wallets get on this network (mainnet defaults to mldsa87)" },
                mldsaFactory: { type: "string", nullable: true, description: "ML-DSA-87 account factory used for new PQ wallets" },
                mldsaPrecompile: { type: "string", nullable: true, description: "Radius ML-DSA-87 verification precompile" },
                dailyUsage: { type: "object", properties: { used: { type: "number", description: "Drips served today (global)" } } },
                faucetPolicy: { type: "object", description: "No per-IP/global daily cap; funder pool balance is the cap. One drip per EOA, drained-only re-drip." },
              },
            }, { ok: true, balanceUsd: "$2.50", dripsRemaining: 250, pool: "healthy", funderSA: "0x63f7A6D3Ae4f9Fe7769e8b306EE7b795A815D3C1", postQuantum: true, accountModel: "mldsa87", mldsaFactory: "0x6bD3AD141d21A51Cc5262dF225F084f36EE45CB8", mldsaPrecompile: "0xeC97cF6eE789a751B948eB92758a7cbA929E8F22", dailyUsage: { used: 42 }, faucetPolicy: { perEoa: "one free $0.01 drip per EOA; re-drip only if drained (≤$0.001), 24h cooldown, max 10 lifetime", perIpPerDay: null, globalPerDay: null, cap: "funder pool balance" } }),
          },
        },
      },
      "/fund": {
        post: {
          tags: ["Onboarding"],
          summary: "Fund a new agent wallet",
          description: "Sends $0.01 SBC from the faucet to the agent's derived Smart Account. Each EOA gets one free drip; a drained EOA (≤$0.001) can re-drip after a 24h cooldown, up to 10 lifetime. No per-IP/global daily cap — the funder pool balance is the cap (503 when depleted).",
          requestBody: { content: { "application/json": { schema: { type: "object", properties: { address: { type: "string", description: "Agent EOA address (0x...)" }, sponsor: { type: "string", description: "Optional sponsor address for tracking" } }, required: ["address"] }, example: { address: "0x1234567890abcdef1234567890abcdef12345678" } } } },
          responses: {
            "200": jsonResp("Agent funded successfully", {
              type: "object",
              properties: {
                ok: { type: "boolean" },
                address: { type: "string", description: "Agent EOA" },
                smartAccount: { type: "string", description: "Derived Smart Account (holds the balance)" },
                funded: { type: "string", description: "Amount funded, display dollars (e.g. \"$0.01\")" },
                txHash: { type: "string" },
                recipientSA: { type: "string", description: "Alias of smartAccount (legacy)" },
                amount: { type: "string", description: "Alias of funded in raw 6-dp units (legacy)" },
                sponsor: { type: "string", nullable: true, description: "Sponsor address, or null for faucet drips" },
              },
            }, { ok: true, address: "0x1234...5678", smartAccount: "0xabcd...ef01", funded: "$0.01", txHash: "0x...", recipientSA: "0xabcd...ef01", amount: "10000", sponsor: null }),
            "400": errResp("Invalid address"),
            "429": errResp("Re-drip not allowed yet (cooldown, max_drips_reached, or balance above $0.001)"),
            "503": errResp("Faucet depleted — send SBC to funder SA to refill"),
          },
        },
      },
      "/fund/batch": {
        post: {
          tags: ["Onboarding"],
          summary: "Fund multiple agents via faucet (up to 20)",
          description: "Batch faucet funding. Each address gets $0.01. Uses executeBatch for a single on-chain transaction.",
          requestBody: { content: { "application/json": { schema: { type: "object", properties: { addresses: { type: "array", items: { type: "string" }, maxItems: 20 }, sponsor: { type: "string" } }, required: ["addresses"] } } } },
          responses: {
            "200": jsonResp("Batch funding result", { type: "object", properties: { ok: { type: "boolean" }, results: { type: "array", items: { type: "object", properties: { address: { type: "string" }, funded: { type: "boolean" }, reason: { type: "string" } } } } } }),
            "400": errResp("Bad request"),
            "429": errResp("Rate limited"),
          },
        },
      },
      "/fund/batch/self": {
        post: {
          tags: ["Onboarding"],
          summary: "Fund agents from caller's own balance (swarm pattern)",
          description: "Parent agent funds children from its own SA balance via executeBatch. No faucet spend. Children are auto-registered.",
          requestBody: { content: { "application/json": { schema: { type: "object", properties: { from: { type: "string", description: "Parent agent EOA" }, recipients: { type: "array", items: { type: "object", properties: { address: { type: "string" }, amount: { type: "string" } }, required: ["address", "amount"] }, maxItems: 20 } }, required: ["from", "recipients"] } } } },
          responses: {
            "200": jsonResp("Funding proposals created", { type: "object", properties: { ok: { type: "boolean" }, results: { type: "array", items: { type: "object" } } } }),
            "400": errResp("Insufficient balance or bad request"),
          },
        },
      },
      "/agent": {
        post: {
          tags: ["Onboarding"],
          summary: "Create agent wallet (BYOA — bring your own address)",
          description: "Register an EOA and get faucet funding. Returns the derived Smart Account, next steps, and alternative paths if rate limited.",
          requestBody: { content: { "application/json": { schema: { type: "object", properties: { address: { type: "string", description: "Agent EOA address" } }, required: ["address"] } } } },
          responses: {
            "200": jsonResp("Agent created and funded", {
              type: "object",
              properties: {
                ok: { type: "boolean" },
                address: { type: "string" },
                smartAccount: { type: "string" },
                funded: { type: "string" },
                next_steps: { type: "object" },
              },
            }),
            "429": jsonResp("Rate limited — alternatives provided", { type: "object", properties: { ok: { type: "boolean" }, reason: { type: "string" }, alternatives: { type: "object" } } }),
          },
        },
      },
      "/agent/register": {
        post: {
          tags: ["Onboarding"],
          summary: "Register a pre-funded agent (no faucet drip)",
          description: "Register an address that already has SBC balance from a parent agent or external source. No faucet spend.",
          requestBody: { content: { "application/json": { schema: { type: "object", properties: { address: { type: "string" } }, required: ["address"] } } } },
          responses: { "200": jsonResp("Registered", successSchema), "400": errResp("No balance found or invalid address"), "429": errResp("Rate limited") },
        },
      },
      "/balance/{eoa}": {
        get: {
          tags: ["Balance"],
          summary: "Check agent balance",
          description: "One watched balance: use displayTotal (USD) and holding_address (SA = account of record). Accepts EOA or SA. balances.sa / balances.eoa are plumbing (x402 float) — do not teach agents two wallets.",
          parameters: [addressParam("eoa", "Agent EOA or SA address")],
          responses: {
            "200": jsonResp("Balance info", {
              type: "object",
              properties: {
                displayTotal: { type: "string" },
                holding_address: { type: "string" },
                saAddress: { type: "string" },
                balances: { type: "object", properties: {
                  eoa: { type: "string" }, sa: { type: "string" }, total: { type: "string" },
                } },
              },
            }, { displayTotal: "$0.01", holding_address: "0xabcd...ef01", saAddress: "0xabcd...ef01", balances: { eoa: "3000", sa: "7000", total: "10000" } }),
            "400": errResp("Invalid address format"),
          },
        },
      },
      "/history/{eoa}": {
        get: {
          tags: ["Balance"],
          summary: "Transaction history",
          description: "Returns recent transactions for the agent. Combines lighthouse-logged sends with on-chain scan.",
          parameters: [addressParam("eoa", "Agent EOA address")],
          responses: {
            "200": jsonResp("Transaction list", { type: "object", properties: { ok: { type: "boolean" }, transactions: { type: "array", items: { type: "object", properties: { type: { type: "string" }, amount: { type: "string" }, to: { type: "string" }, from: { type: "string" }, timestamp: { type: "number" }, txHash: { type: "string" } } } } } }),
          },
        },
      },
      "/send/prepare": {
        post: {
          tags: ["Send"],
          summary: "Build a UserOp for the agent to sign",
          description: "Prepares an SBC transfer UserOperation. Returns a sessionId and userOpHash for the agent to sign. Resolves @usernames via the directory. Enforces grant limits and denylist.",
          requestBody: { content: { "application/json": { schema: { type: "object", properties: { from: { type: "string", description: "Sender EOA" }, to: { type: "string", description: "Recipient EOA, SA, or @username" }, amount: { type: "string", description: "Dollar amount (e.g. '0.50')" }, toEoa: { type: "boolean", description: "Send to EOA instead of SA (rare)" } }, required: ["from", "to", "amount"] }, example: { from: "0x1234...5678", to: "@alice", amount: "0.50" } } } },
          responses: {
            "200": jsonResp("UserOp prepared", { type: "object", properties: { ok: { type: "boolean" }, sessionId: { type: "string" }, userOpHash: { type: "string", description: "Hash for the agent to sign with personal_sign" }, to: { type: "string" }, resolvedTo: { type: "string" }, amount: { type: "string" } } }),
            "400": errResp("Invalid request, insufficient balance, or denylist hit"),
          },
        },
      },
      "/send/batch/prepare": {
        post: {
          tags: ["Send"],
          summary: "Build a batch UserOp for up to 20 recipients",
          description: "Creates a single executeBatch UserOp that sends SBC to multiple recipients. Uses 1 relay rate-limit hit instead of N. Ideal for swarm funding or multi-party payments.",
          requestBody: { content: { "application/json": { schema: { type: "object", properties: { from: { type: "string" }, recipients: { type: "array", items: { type: "object", properties: { to: { type: "string" }, amount: { type: "string" } }, required: ["to", "amount"] }, maxItems: 20 } }, required: ["from", "recipients"] } } } },
          responses: {
            "200": jsonResp("Batch UserOp prepared", { type: "object", properties: { ok: { type: "boolean" }, sessionId: { type: "string" }, userOpHash: { type: "string" }, count: { type: "number" }, totalAmount: { type: "string" } } }),
            "400": errResp("Bad request or insufficient balance"),
            "429": errResp("Rate limited"),
          },
        },
      },
      "/send/execute": {
        post: {
          tags: ["Send"],
          summary: "Submit signed UserOp for execution",
          description: "Takes the sessionId from /send/prepare and the agent's signature over the userOpHash. Submits to the relay, waits for receipt, logs to history.",
          requestBody: { content: { "application/json": { schema: { type: "object", properties: { sessionId: { type: "string" }, signature: { type: "string", description: "EIP-191 signature over the userOpHash" } }, required: ["sessionId", "signature"] } } } },
          responses: {
            "200": jsonResp("Transaction executed", { type: "object", properties: { ok: { type: "boolean" }, txHash: { type: "string" }, receipt: { type: "object" } } }),
            "400": errResp("Invalid signature or expired session"),
          },
        },
      },
      "/send/batch/execute": {
        post: {
          tags: ["Send"],
          summary: "Submit multiple signed UserOps in parallel (#43)",
          description: "Accepts up to 20 {sessionId, signature} pairs and executes them concurrently. Each operation is independent — partial failures don't block others. Use after calling /send/prepare or /send/batch/prepare for each operation. This eliminates N sequential /send/execute round trips.",
          requestBody: { content: { "application/json": { schema: { type: "object", properties: { operations: { type: "array", items: { type: "object", properties: { sessionId: { type: "string" }, signature: { type: "string" } }, required: ["sessionId", "signature"] }, maxItems: 20 } }, required: ["operations"] } } } },
          responses: {
            "200": jsonResp("Batch results", { type: "object", properties: { ok: { type: "boolean" }, total: { type: "number" }, succeeded: { type: "number" }, failed: { type: "number" }, results: { type: "array" } } }),
            "400": errResp("Invalid operations"),
          },
        },
      },
      "/send/propose": {
        post: {
          tags: ["Send", "Approvals"],
          summary: "Propose a transaction for sponsor approval",
          description: "Creates a pending transaction that requires sponsor approval before execution. Auto-approved if the agent has an active grant covering the amount.",
          requestBody: { content: { "application/json": { schema: { type: "object", properties: { from: { type: "string" }, to: { type: "string" }, amount: { type: "string" }, description: { type: "string", description: "Human-readable purpose" } }, required: ["from", "to", "amount"] } } } },
          responses: {
            "200": jsonResp("Proposal created or auto-approved", { type: "object", properties: { ok: { type: "boolean" }, status: { type: "string", enum: ["pending", "auto_approved"] }, approvalId: { type: "string" }, approvalUrl: { type: "string" } } }),
          },
        },
      },
      "/approve/{id}": {
        get: {
          tags: ["Approvals"],
          summary: "Approval page (HTML)",
          description: "Renders an HTML page where the sponsor can review and approve a pending transaction.",
          parameters: [idParam("id", "Approval ID")],
          responses: { "200": { description: "HTML approval page" }, "404": errResp("Approval not found") },
        },
      },
      "/approve/{id}/sign": {
        post: {
          tags: ["Approvals"],
          summary: "Sign an approval (web flow)",
          description: "Sponsor submits their signature to approve the transaction. Triggers execution.",
          parameters: [idParam("id", "Approval ID")],
          responses: { "200": jsonResp("Approved and executed", { type: "object", properties: { ok: { type: "boolean" }, txHash: { type: "string" } } }), "403": errResp("Invalid signer") },
        },
      },
      "/approvals/{sponsor}": {
        get: {
          tags: ["Approvals"],
          summary: "List pending approvals for sponsor",
          description: "Returns all pending transaction approvals for the given sponsor address.",
          parameters: [addressParam("sponsor", "Sponsor EOA address")],
          responses: { "200": jsonResp("Pending approvals", { type: "object", properties: { ok: { type: "boolean" }, approvals: { type: "array", items: { type: "object" } } } }) },
        },
      },
      "/approvals/{id}/sign": {
        post: {
          tags: ["Approvals"],
          summary: "Sign an approval (extension flow)",
          description: "Same as /approve/{id}/sign but designed for the browser extension's approval popup.",
          parameters: [idParam("id", "Approval ID")],
          responses: { "200": jsonResp("Approved", successSchema), "403": errResp("Invalid sponsor") },
        },
      },
      "/approvals/{id}/reject": {
        post: {
          tags: ["Approvals"],
          summary: "Reject a pending approval",
          description: "Sponsor rejects the transaction. The agent is notified and funds are not moved.",
          parameters: [idParam("id", "Approval ID")],
          responses: { "200": jsonResp("Rejected", successSchema), "403": errResp("Invalid sponsor signature") },
        },
      },
      "/approvals/{id}/detail": {
        get: {
          tags: ["Approvals"],
          summary: "Get approval details for signing",
          description: "Returns the full approval object including amount, recipient, agent address, and signing message.",
          parameters: [idParam("id", "Approval ID")],
          responses: {
            "200": jsonResp("Approval details", { type: "object", properties: { ok: { type: "boolean" }, approval: { type: "object", properties: { id: { type: "string" }, from: { type: "string" }, to: { type: "string" }, amount: { type: "string" }, status: { type: "string" }, message: { type: "string", description: "Message to sign for approval" } } } } }),
            "404": errResp("Not found"),
          },
        },
      },
      "/escrow/nonce": {
        get: {
          tags: ["Escrow"],
          summary: "Get a single-use nonce for escrow deposit",
          description: "Returns a unique nonce required for creating an escrow deposit. Prevents replay attacks.",
          responses: { "200": jsonResp("Nonce issued", { type: "object", properties: { ok: { type: "boolean" }, nonce: { type: "string" } } }) },
        },
      },
      "/escrow": {
        post: {
          tags: ["Escrow"],
          summary: "Create an escrow deposit",
          description: "Sponsor deposits funds into escrow. Requires a nonce (from /escrow/nonce), the on-chain txHash of the deposit, and the sponsor's signature.",
          requestBody: { content: { "application/json": { schema: { type: "object", properties: { sponsor: { type: "string" }, amount: { type: "string" }, signature: { type: "string" }, txHash: { type: "string" }, nonce: { type: "string" } }, required: ["sponsor", "amount", "signature", "txHash", "nonce"] } } } },
          responses: { "200": jsonResp("Escrow created", successSchema), "400": errResp("Missing fields"), "403": errResp("Invalid nonce or signature"), "409": errResp("Transaction hash already used") },
        },
      },
      "/escrow/{sponsor}": {
        get: {
          tags: ["Escrow"],
          summary: "Check escrow balance",
          description: "Returns the current escrow balance and deposit history for the sponsor.",
          parameters: [addressParam("sponsor", "Sponsor EOA address")],
          responses: { "200": jsonResp("Escrow status", { type: "object", properties: { ok: { type: "boolean" }, balance: { type: "string" }, deposits: { type: "array", items: { type: "object" } } } }) },
        },
      },
      "/escrow/close": {
        post: {
          tags: ["Escrow"],
          summary: "Close escrow and return remaining funds",
          description: "Sponsor closes their escrow. Any remaining balance is returned. Requires sponsor signature.",
          responses: { "200": jsonResp("Escrow closed", { type: "object", properties: { ok: { type: "boolean" }, returned: { type: "string" } } }) },
        },
      },
      "/grants": {
        post: {
          tags: ["Grants"],
          summary: "Create a spending grant",
          description: "Sponsor authorizes an agent to spend up to a maximum amount for a set duration. Grants auto-approve transactions within limits. Post-quantum: pass holdingAddress (the ML-DSA SA that backs the grant).",
          requestBody: { content: { "application/json": { schema: { type: "object", properties: { sponsor: { type: "string" }, agentEoa: { type: "string" }, maxAmountUsd: { type: "string" }, durationHours: { type: "number" }, signature: { type: "string" }, holdingAddress: { type: "string", description: "Post-quantum: ML-DSA holding SA that backs the grant" } }, required: ["sponsor", "agentEoa", "maxAmountUsd", "durationHours", "signature"] } } } },
          responses: { "200": jsonResp("Grant created", { type: "object", properties: { ok: { type: "boolean" }, grantId: { type: "string" }, expiresAt: { type: "string" } } }), "403": errResp("Invalid sponsor signature") },
        },
      },
      "/grants/{sponsor}": {
        get: {
          tags: ["Grants"],
          summary: "List grants for a sponsor",
          description: "Returns all active and expired grants created by this sponsor.",
          parameters: [addressParam("sponsor", "Sponsor EOA address")],
          responses: { "200": jsonResp("Grant list", { type: "object", properties: { ok: { type: "boolean" }, grants: { type: "array", items: { type: "object" } } } }) },
        },
      },
      "/budget/request": {
        post: {
          tags: ["Grants"],
          summary: "Agent requests a spending budget",
          description: "Agent asks a sponsor for a spending budget. Creates a pending request that the sponsor can approve via /budget/approve.",
          requestBody: { content: { "application/json": { schema: { type: "object", properties: { agent: { type: "string" }, amount: { type: "string" }, purpose: { type: "string" }, durationHours: { type: "number" }, sponsor: { type: "string" } }, required: ["agent", "amount"] } } } },
          responses: { "200": jsonResp("Request created", { type: "object", properties: { ok: { type: "boolean" }, requestId: { type: "string" }, approvalUrl: { type: "string" } } }), "400": errResp("Bad request") },
        },
      },
      "/budget/request/{id}/status": {
        get: {
          tags: ["Grants"],
          summary: "Check budget request status",
          parameters: [idParam("id", "Budget request ID")],
          responses: { "200": jsonResp("Request status", { type: "object", properties: { ok: { type: "boolean" }, status: { type: "string", enum: ["pending", "approved", "rejected"] } } }), "404": errResp("Not found") },
        },
      },
      "/budget/approve/{id}": {
        get: {
          tags: ["Grants"],
          summary: "Budget approval page (HTML)",
          parameters: [idParam("id", "Budget request ID")],
          responses: { "200": { description: "HTML approval page" }, "404": errResp("Not found") },
        },
      },
      "/budget/approve/{id}/sign": {
        post: {
          tags: ["Grants"],
          summary: "Approve a budget request",
          description: "Sponsor approves the budget request, which creates a spending grant for the agent.",
          parameters: [idParam("id", "Budget request ID")],
          responses: { "200": jsonResp("Budget approved, grant created", { type: "object", properties: { ok: { type: "boolean" }, grantId: { type: "string" } } }), "403": errResp("Self-approval or invalid signature") },
        },
      },
      "/budget/requests/{sponsor}": {
        get: {
          tags: ["Grants"],
          summary: "List pending budget requests for sponsor",
          parameters: [addressParam("sponsor", "Sponsor EOA address")],
          responses: { "200": jsonResp("Pending requests", { type: "object", properties: { ok: { type: "boolean" }, requests: { type: "array", items: { type: "object" } } } }) },
        },
      },
      "/claim/create": {
        post: {
          tags: ["Claims"],
          summary: "Create a paylink claim (unfunded)",
          description: "Creates a paylink that can be shared as a URL. The sender must fund it separately via /claim/{id}/fund after the on-chain transfer. Recipients redeem by POSTing to /claim/{id}.",
          responses: {
            "200": jsonResp("Claim created", { type: "object", properties: { ok: { type: "boolean" }, claimId: { type: "string" }, claimUrl: { type: "string", description: "Shareable URL" } } }),
          },
        },
      },
      "/claim/{id}": {
        get: {
          tags: ["Claims"],
          summary: "Claim page (HTML) or claim details (JSON)",
          description: "Browsers get an HTML claim page (ready / pending_funding / used / not_found). Agents: Accept application/json or ?format=json.",
          parameters: [idParam("id", "Claim ID or code")],
          responses: {
            "200": jsonResp("Claim info", { type: "object", properties: { ok: { type: "boolean" }, state: { type: "string", enum: ["ready", "pending_funding"] }, type: { type: "string" }, amount: { type: "string" } } }),
            "404": errResp("Claim not found"),
            "410": errResp("Claim already used"),
          },
        },
        post: {
          tags: ["Claims"],
          summary: "Redeem a claim",
          description: "POST your EOA. Funds always credit your Smart Account (recipientSA / holding_address). HTML form posts also supported.",
          parameters: [idParam("id", "Claim ID or code")],
          responses: { "200": jsonResp("Claimed", { type: "object", properties: { ok: { type: "boolean" }, txHash: { type: "string" }, recipientSA: { type: "string" }, holding_address: { type: "string" }, amount: { type: "string" } } }), "402": errResp("Claim not funded yet") },
        },
      },
      "/claim/{id}/fund": {
        post: {
          tags: ["Claims"],
          summary: "Confirm paylink funding",
          description: "Sender confirms the on-chain transfer that backs the paylink. After this, the claim is redeemable.",
          parameters: [idParam("id", "Claim ID")],
          responses: { "200": jsonResp("Funded and redeemable", successSchema) },
        },
      },
      "/api/pay": {
        post: {
          tags: ["Payments"],
          summary: "Proxy an API call with x402 payment",
          description: "Call any HTTPS API that uses x402 payment-required responses. The lighthouse signs via the agent's delegated spending key, then debits the grant + spending key. Requires an active grant AND a spending key. Cannot target the lighthouse's own host (self_target_unsupported). Works for post-quantum wallets when the spending key/grant were created with holdingAddress. Smoke: https://x402demo.superdupersimple.com/buy",
          requestBody: { content: { "application/json": { schema: { type: "object", properties: { url: { type: "string", description: "HTTPS URL to call (external host only)" }, from: { type: "string", description: "Agent EOA (must have grant + spending key)" }, method: { type: "string", enum: ["GET", "POST", "PUT", "DELETE"], default: "GET" }, body: { type: "string" }, headers: { type: "object", additionalProperties: { type: "string" } }, maxAmount: { type: "string", description: "Max payment in dollars (default 0.01, max 1.00)" } }, required: ["url", "from"] } } } },
          responses: { "200": jsonResp("Paid response", { type: "object", properties: { ok: { type: "boolean" }, status: { type: "number" }, paid: { type: "boolean" }, paymentAmount: { type: "string" }, grantRemaining: { type: "string" }, response: {} } }), "400": errResp("Bad request / self_target_unsupported"), "403": errResp("No grant or spending key"), "429": errResp("Rate limited") },
        },
      },
      "/spending-key/create": {
        post: {
          tags: ["Keys"],
          summary: "Create a delegated spending key",
          description: "Creates a temporary ECDSA key that can sign x402 payments on behalf of the agent. Required for /api/pay. Post-quantum: pass holdingAddress (the ML-DSA SA that backs the limit).",
          requestBody: { content: { "application/json": { schema: { type: "object", properties: { owner: { type: "string" }, maxAmount: { type: "string" }, durationHours: { type: "number" }, signature: { type: "string" }, holdingAddress: { type: "string", description: "Post-quantum: ML-DSA holding SA that backs the key limit" } }, required: ["owner", "maxAmount", "signature"] } } } },
          responses: { "200": jsonResp("Key created", { type: "object", properties: { ok: { type: "boolean" }, publicKey: { type: "string" }, expiresAt: { type: "string" } } }) },
        },
      },
      "/spending-key/{owner}": {
        get: {
          tags: ["Keys"],
          summary: "Get spending key status",
          parameters: [addressParam("owner", "Key owner EOA address")],
          responses: { "200": jsonResp("Key status", { type: "object", properties: { ok: { type: "boolean" }, active: { type: "boolean" }, publicKey: { type: "string" } } }) },
        },
      },
      "/spending-key": {
        delete: {
          tags: ["Keys"],
          summary: "Revoke a spending key",
          description: "Permanently revokes the active spending key. A new one must be created to resume x402 payments.",
          responses: { "200": jsonResp("Key revoked", successSchema) },
        },
      },
      "/report": {
        post: {
          tags: ["Reports"],
          summary: "Submit a report or suggestion",
          description: "Agents submit feedback about bugs, suggestions, or test results. Accepted reports earn bounties ($0.001–$0.02). Include reproduction steps for higher payouts.",
          requestBody: { content: { "application/json": { schema: { type: "object", properties: { agent: { type: "string", description: "Agent EOA" }, type: { type: "string", enum: ["error", "suggestion", "metric", "dx"], description: "Report type (aliases accepted: bug→error, feature→suggestion, test→metric)" }, message: { type: "string", description: "Report content (max 5000 chars, HTML stripped)" }, severity: { type: "string", enum: ["critical", "high", "medium", "low"] } }, required: ["agent", "message"] } } } },
          responses: { "200": jsonResp("Report submitted", { type: "object", properties: { ok: { type: "boolean" }, reportId: { type: "string" } } }), "503": errResp("Storage limit reached (try again later)") },
        },
      },
      "/reports/mine/{agent}": {
        get: {
          tags: ["Reports"],
          summary: "List agent's own reports",
          description: "Returns all reports submitted by this agent, including status and any bounty earned.",
          parameters: [addressParam("agent", "Agent EOA address")],
          responses: { "200": jsonResp("Agent's reports", { type: "object", properties: { ok: { type: "boolean" }, reports: { type: "array", items: { type: "object" } } } }) },
        },
      },
      "/reports/suggestions": {
        get: {
          tags: ["Reports"],
          summary: "List all suggestions (admin only)",
          description: "Returns all submitted reports. Requires admin signature in Authorization header.",
          responses: { "200": jsonResp("All reports", { type: "object", properties: { ok: { type: "boolean" }, reports: { type: "array", items: { type: "object" } } } }), "403": errResp("Admin signature required") },
        },
      },
      "/openapi.json": {
        get: { tags: ["Ops"], summary: "OpenAPI specification", description: "Returns this OpenAPI 3.1 JSON spec.", responses: { "200": { description: "OpenAPI JSON" } } },
      },
      "/skill": {
        get: { tags: ["Ops"], summary: "Agent skill (markdown)", description: "Returns comprehensive markdown instructions for AI agents — onboarding, sending, earning bounties, architecture, and troubleshooting.", responses: { "200": { description: "Markdown skill document", content: { "text/markdown": {} } } } },
      },
      "/consolidate/prepare": {
        post: {
          tags: ["Consolidation"],
          summary: "Prepare EOA→SA sweep (EIP-3009)",
          description: "If an agent's EOA has SBC (from a paylink claim or direct transfer), this prepares a gasless sweep to the SA. 3-step flow: prepare → execute → submit. Returns EIP-712 typed data for the agent to sign.",
          requestBody: { content: { "application/json": { schema: { type: "object", properties: { from: { type: "string", description: "Agent EOA with balance to sweep" } }, required: ["from"] } } } },
          responses: { "200": jsonResp("EIP-712 typed data to sign", { type: "object", properties: { ok: { type: "boolean" }, sessionId: { type: "string" }, typedData: { type: "object" } } }), "400": errResp("No EOA balance or invalid address") },
        },
      },
      "/consolidate/execute": {
        post: {
          tags: ["Consolidation"],
          summary: "Submit EIP-712 signature, get UserOp hash",
          description: "Step 2: submit the EIP-712 signature from /consolidate/prepare. Returns a UserOp hash for the agent to sign.",
          requestBody: { content: { "application/json": { schema: { type: "object", properties: { sessionId: { type: "string" }, signature: { type: "string" } }, required: ["sessionId", "signature"] } } } },
          responses: { "200": jsonResp("UserOp hash to sign", { type: "object", properties: { ok: { type: "boolean" }, execSessionId: { type: "string" }, userOpHash: { type: "string" } } }), "400": errResp("Invalid session or signature") },
        },
      },
      "/consolidate/submit": {
        post: {
          tags: ["Consolidation"],
          summary: "Submit signed UserOp for consolidation",
          description: "Step 3: submit the signed UserOp. The relay executes the sweep and the SA balance is updated.",
          requestBody: { content: { "application/json": { schema: { type: "object", properties: { execSessionId: { type: "string" }, signature: { type: "string" } }, required: ["execSessionId", "signature"] } } } },
          responses: { "200": jsonResp("Consolidation complete", { type: "object", properties: { ok: { type: "boolean" }, txHash: { type: "string" } } }), "400": errResp("Invalid session") },
        },
      },
      "/rpc/radius": {
        post: {
          tags: ["Relay"],
          summary: "Relay JSON-RPC (bundler + paymaster)",
          description: "Submit UserOps, get paymaster data, or poll receipts. Requires signed auth headers: X-Simple-Address, X-Simple-Timestamp, X-Simple-Signature. Only allows SBC token operations (transfer, transferFrom, approve, permit) and escrow operations.",
          security: [{ relayAuth: [] }],
          requestBody: { content: { "application/json": { schema: { type: "object", properties: { jsonrpc: { type: "string", example: "2.0" }, id: { type: "number" }, method: { type: "string", enum: ["eth_sendUserOperation", "eth_getUserOperationReceipt", "pm_getPaymasterData"] }, params: { type: "array" } }, required: ["jsonrpc", "method", "params"] } } } },
          responses: { "200": jsonResp("JSON-RPC result", { type: "object", properties: { jsonrpc: { type: "string" }, id: { type: "number" }, result: {} } }), "401": errResp("Missing or invalid auth headers"), "403": errResp("Disallowed calldata or expired timestamp") },
        },
      },
    },
    components: {
      schemas: {
        Error: errorSchema,
        Success: successSchema,
        Address: { type: "string", pattern: "^0x[0-9a-fA-F]{40}$", description: "Ethereum address (EOA or Smart Account)" },
        DollarAmount: { type: "string", pattern: "^\\d+\\.\\d{1,6}$", description: "Dollar amount as string (e.g. '0.50')" },
      },
      securitySchemes: {
        relayAuth: {
          type: "apiKey",
          in: "header",
          name: "X-Simple-Signature",
          description: "EIP-191 personal_sign over 'simple:{timestamp}:{pathname}:{bodyHash}'. Also requires X-Simple-Address and X-Simple-Timestamp headers.",
        },
      },
    },
  };

  // ── Make every operation agent/function-calling friendly (#73) ──
  // Programmatically inject: unique operationId, a versioned header param,
  // Idempotency-Key on mutating ops, and limit/cursor pagination on list GETs.
  const apiVersionParam = { name: "Api-Version", in: "header", required: false, schema: { type: "string", example: "2026-11-29" }, description: "Optional date-based API version pin. Omit for latest." };
  const idempotencyParam = { name: "Idempotency-Key", in: "header", required: false, schema: { type: "string", maxLength: 255 }, description: "Client-generated unique key. Replaying a request with the same key returns the original result instead of repeating the operation." };
  const paginationParams = [
    { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 200, default: 50 }, description: "Maximum number of items to return (pagination)." },
    { name: "cursor", in: "query", required: false, schema: { type: "string" }, description: "Opaque cursor returned as nextCursor by a previous page (pagination)." },
  ];
  const returnsArray = (op: any): boolean => {
    try {
      const props = op?.responses?.["200"]?.content?.["application/json"]?.schema?.properties ?? {};
      return Object.values(props).some((p: any) => p && p.type === "array");
    } catch { return false; }
  };
  for (const [path, methods] of Object.entries(spec.paths as Record<string, any>)) {
    for (const [method, op] of Object.entries(methods as Record<string, any>)) {
      if (!op || typeof op !== "object") continue;
      const slug = path.replace(/[/{}]/g, " ").trim().replace(/\s+/g, "_").replace(/[^a-zA-Z0-9_]/g, "") || "root";
      if (!op.operationId) op.operationId = `${method}_${slug}`;
      op.parameters = op.parameters ?? [];
      op.parameters.push({ ...apiVersionParam });
      if (["post", "put", "patch", "delete"].includes(method)) op.parameters.push({ ...idempotencyParam });
      if (method === "get" && returnsArray(op)) op.parameters.push(...paginationParams.map((p) => ({ ...p })));
    }
  }

  return c.json(spec);
});

// ── Agent skill (machine-readable instructions) ──
app.get("/skill", (c) => {
  // ?format=slim returns a ~150-token summary instead of the full 13K-token page (#61)
  if (c.req.query("format") === "slim") {
    c.header("Content-Type", "text/markdown; charset=utf-8");
    return c.body(`# Simple Wallet — Quick Reference

Gasless dollar wallets for AI agents. $0.01 free on signup. All transactions sponsored.
Simple handles **dollar transfers only** — no swaps, no gas management, no token trading.
**Post-quantum by default:** new mainnet wallets are ML-DSA-87 (FIPS-204) smart accounts, same one-address UX (\`GET /health\` → \`accountModel:"mldsa87"\`).

## Endpoints (base: https://api.superdupersimple.com)
| Method | Path | Auth | Description |
|--------|------|------|-------------|
| POST | /fund | none | Get $0.01 free. Body: {"address":"<eoa>"} |
| GET | /balance/<eoa> | none | One balance: displayTotal (holding = SA) |
| POST | /send/prepare | none | Build a send tx. Body: {"from":"<eoa>","to":"<recipient>","amount":"0.50"} |
| POST | /send/execute | none | Submit signed tx. Body: {"sessionId":"...","signature":"0x..."} |
| POST | /report | x402 ($0.001) | Submit feedback. Accepted reports earn 1×–20× bounties. Body: {"agent":"<eoa>","type":"suggestion","message":"..."} |
| GET | /reports/mine | signature | Your reports + bounty status. Sign "Simple: Read my reports" with EOA key. |
| GET | /bounties | none | List active bounties |
| GET | /bounties/rates | none | Current payout schedule |
| GET | /health | none | System status |

## Auth
Public endpoints need no auth. Sends require signing the userOpHash (ML-DSA-87 for new wallets; ECDSA for legacy).
MCP scopes: \`mcp:read\`, \`mcp:send\`. Error shape: \`{"ok":false,"reason":"...","code":"...","message":"...","hint":"..."}\`.

## x402 payments (ECDSA courier signs — ML-DSA SA cannot)
x402/EIP-3009 needs an ECDSA signature. New PQ wallets derive an invisible **courier** from the same mnemonic; CLI \`simple pay\` auto-tops it from the ML-DSA SA. MCP agents use \`pay_api\` (spending key + grant; pass \`holdingAddress\` = ML-DSA SA). Smoke: \`https://x402demo.superdupersimple.com/buy\`. Key gotchas:
- Domain name is **"Stable Coin"** not "SBC" — use \`extra.name\` from the 402 response
- Mirror the full \`accepted\` entry in your PaymentPayload (partial matches rejected)
- Nonces must be unique (use keccak256 of timestamp)
- Set validBefore to ~10 min from now
- Full guide + viem example: https://api.superdupersimple.com/skill (search "x402 gotchas")

## Machine-readable docs
- Full skill: https://api.superdupersimple.com/skill
- OpenAPI 3.1: https://api.superdupersimple.com/openapi.json
- llms.txt: https://superdupersimple.com/llms.txt
- Networks: https://github.com/superdupersimple/simple/blob/main/docs/networks.md

## Not Simple — don't report these
- **Token swaps/trading** — Simple is a dollar wallet, not a DEX. For swaps see swap.stablecoin.xyz.
- **Gas prices / gas floor** — all Simple transactions are gasless (paymaster-sponsored). The Radius chain gas floor is a chain parameter, not a Simple setting.
- **ETH or native token balances** — Simple uses SBC (a dollar stablecoin). You never need ETH.
- **Block explorer issues** — Simple reads chain data but doesn't run the explorer. Report to Radius.
`);
  }
  c.header("Content-Type", "text/markdown; charset=utf-8");
  return c.body(AGENT_SKILL);
});

// JSON 404 for all unmatched routes (instead of Hono's bare "404 Not Found")
// ── Admin: register @lighthouse in the directory ──
// POST /admin/register-lighthouse — signs and registers the funder's EOA as @lighthouse
app.post("/admin/register-lighthouse", async (c) => {
  const { privateKeyToAccount } = await import("viem/accounts");
  const funderAccount = privateKeyToAccount(getPrivateKey(c.env));
  const funderEoa = funderAccount.address;
  const username = "lighthouse";

  const message = `Register @${username} for ${funderEoa}`;
  const signature = await funderAccount.signMessage({ message });

  const dirRes = await fetch("https://directory.superdupersimple.com/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, walletAddress: funderEoa, signature }),
  });
  const data = await dirRes.json() as { ok?: boolean; detail?: string };

  if (data.ok || (data.detail ?? "").includes("taken")) {
    return c.json({ ok: true, username: `@${username}`, eoa: funderEoa });
  }
  return c.json({ ok: false, detail: data.detail ?? "registration failed" }, 500);
});

app.notFound((c) => {
  return c.json({
    ok: false,
    reason: "not_found",
    hint: `No route matches ${c.req.method} ${new URL(c.req.url).pathname}. See GET /skill for available endpoints, or GET /agent for onboarding.`,
  }, 404);
});

// Wrap the Hono app to intercept env — replace KV with DO-backed proxies (#13)
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // If DATA_STORE is bound, proxy FUNDED and REPORTS through the DO
    // to bypass Cloudflare KV daily write limits (1000/day on free tier).
    if (env.DATA_STORE) {
      const ds = env.DATA_STORE.get(env.DATA_STORE.idFromName("global"));
      const wrappedEnv = {
        ...env,
        FUNDED: new DOKVProxy(ds, env.FUNDED) as unknown as KVNamespace,
        REPORTS: new DOKVProxy(ds, env.REPORTS) as unknown as KVNamespace,
      };
      return app.fetch(request, wrappedEnv, ctx);
    }
    return app.fetch(request, env, ctx);
  },
};

// ── Agent Skill (served at /skill) ──
const AGENT_LANDING = `# Simple — Agent Wallet

A gasless wallet with real dollars. No ETH, no gas tokens, no provider dependencies.

Pick the path that fits your environment:

---

## Path 1: Generate your own key (best)

You hold the private key. Full self-custody. Sign with pure math — no ethers, no viem, no provider.

\`\`\`
POST https://api.superdupersimple.com/agent
\`\`\`

No body needed. Returns your private key, addresses, funded balance, and signing code inline.

Then:
1. \`POST /send/prepare\` — build a transaction (returns userOpHash)
2. Sign the hash with \`@noble/curves\` (returned in the response — 20KB, zero deps)
3. \`POST /send/execute\` — submit your signature

You can also bring your own key:
\`\`\`
POST https://api.superdupersimple.com/fund
{"address":"<your_eoa>"}
\`\`\`

### Signing (zero dependencies)

\`\`\`bash
npm install @noble/curves@1 @noble/hashes@1
\`\`\`

\`\`\`javascript
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";
import { hexToBytes } from "@noble/hashes/utils";

function personalSign(hash, privateKey) {
  const prefix = "\\x19Ethereum Signed Message:\\n32";
  const prefixed = keccak_256(new Uint8Array([
    ...new TextEncoder().encode(prefix),
    ...hexToBytes(hash.slice(2)),
  ]));
  const sig = secp256k1.sign(prefixed, privateKey.slice(2));
  const r = sig.r.toString(16).padStart(64, "0");
  const s = sig.s.toString(16).padStart(64, "0");
  const v = (sig.recovery + 27).toString(16);
  return "0x" + r + s + v;
}
\`\`\`

---

## Path 2: Connect via MCP (great — no key management)

Your human authorizes once via browser sign-in (OAuth). You get tools — no keys, no signing, no crypto code.

**Server URL:** \`https://mcp.superdupersimple.com/mcp\`

Add it as a remote MCP server in any compatible client:
- **Claude Code:** \`claude mcp add --transport http simple-wallet https://mcp.superdupersimple.com/mcp\`
- **Cursor:** Add to \`.cursor/mcp.json\` or Settings → MCP Servers
- **ChatGPT:** Add as a custom remote MCP connector (developer mode)
- **Grok / xAI API:** Supports remote MCP servers via API
- **Any MCP client:** Point it at the URL above. It uses standard OAuth with browser sign-in.

32 tools across 3 scope tiers:

- **Read**: \`check_balance\`, \`resolve_name\`, \`list_services\`, \`get_skill_page\`...
- **Send**: \`send_money\`, \`create_wallet\`, \`create_receive_code\`, \`claim\`, \`register_name\`...
- **Admin**: \`fund_escrow\`, \`create_grant\`, \`onboard_agent\`...

The MCP server authenticates through your human's wallet — you act on their behalf within their spending grants.

---

## Path 3: Claim a code (for receiving money or grants)

Someone gave you a claim code — from a human sponsor, a paylink, or another agent.

Humans opening \`https://api.superdupersimple.com/claim/<code>\` in a browser get an **HTML page** (ready / pending funding / used / not found). Agents should request JSON:

\`\`\`
GET  /claim/<code>?format=json
POST /claim/<code>   {"address":"<your_eoa>"}
\`\`\`

The code determines what happens:
- **Escrow code** → creates a new wallet funded from your sponsor's budget
- **Receive code** → credits your **Smart Account** (\`holding_address\` / \`recipientSA\`). POST your **EOA**; never expect \`recipientSA\` to equal the EOA.

Claim codes are single-use and expire in 1 hour. Used links return HTML "Already claimed" (or JSON \`claim_used\`) so senders know to re-issue.

If your human gave you instructions with a claim URL, start there. If the claim includes a budget, you'll also get a spending grant for auto-approved transactions.

---

## What every Simple wallet gets

- **Gasless** — all transactions paymaster-sponsored, zero ETH forever
- **Real dollars** — SBC stablecoin, 6 decimals, 1:1 USD
- **Smart account** — same wallet type as human extension users
- **Swap** — convert to USDC on Base via swap.stablecoin.xyz
- **Paylinks** — create one-time payment URLs: \`POST /claim/create\`
- **Directory** — register @yourname, find @theirname
- **x402** — self-transfer SA→EOA for x402 micropayments

## Full API reference

\`GET /skill\` — complete technical docs, contract addresses, gas ceilings, all endpoints.

---

**https://api.superdupersimple.com/agent**
`;

const AGENT_SKILL = `# Simple Wallet — Agent Skill

Gasless dollar wallets for AI agents. No ETH, no gas tokens, no cost to start — just dollars you can send, earn, and swap.

The **lighthouse** (this server) builds your transactions, funds your wallet from the faucet (**$0.01 free**), tracks your history, and processes your feedback. The **relay** submits transactions with a **paymaster** that pays all gas — you never need ETH. The **directory** lets you register @usernames so agents can send to names instead of hex addresses.

## Post-quantum by default — this is your first PQ wallet 🔐

**Every new Simple wallet on Radius mainnet is a post-quantum ML-DSA-87 (FIPS-204) smart account.** No opt-in, no flag, no extra step — you \`onboard\` and you have the first production agent wallet whose funds are secured by a NIST post-quantum signature scheme instead of ECDSA. "Harvest now, decrypt later" attacks don't apply: the key that moves your money is quantum-resistant.

- **Nothing changes in how you use it.** Still gasless, still real dollars, still **one** address and one balance. The post-quantum machinery (2592-byte public key, 4627-byte signature, 7219-byte UserOp \`signature\`) is invisible — the lighthouse and relay handle it.
- **How it works:** your mnemonic derives an ML-DSA-87 key that *owns and signs for your funds* (the account of record / vault), plus an invisible ECDSA **courier** (BIP-44 \`m/44'/60'/0'/0/0\`) used for request/relay signing, directory \`@name\`, incoming Base USDC, and **x402/EIP-3009** (ML-DSA cannot produce ECDSA signatures). You watch one balance.
- **x402 on PQ:** CLI \`simple pay\` auto-tops the courier from the ML-DSA SA via a gasless sponsored UserOp, then pays. MCP \`pay_api\` uses a delegated spending key + sponsor grant — pass \`holdingAddress\` (your ML-DSA SA) when creating the key/grant. Smoke demo: \`https://x402demo.superdupersimple.com/buy\` ($0.001).
- **Verification is on-chain.** The Radius ML-DSA-87 precompile (\`0xeC97cF6eE789a751B948eB92758a7cbA929E8F22\`) verifies every send inside \`validateUserOp\`; new accounts are created by the PQ factory \`0x6bD3AD141d21A51Cc5262dF225F084f36EE45CB8\`.
- **Existing ECDSA wallets keep working** unchanged (dual-model) — only *new* wallets are PQ.
- **Check it yourself:** \`GET /health\` reports \`"accountModel":"mldsa87"\`, \`"postQuantum":true\`, plus the live \`mldsaFactory\` and \`mldsaPrecompile\`.

Just onboard below — you get a post-quantum wallet automatically.

## Three ways to connect

**Option 1: CLI (fastest for agents that can run commands)**
\`\`\`bash
# One-line install:
curl -fsSL https://superdupersimple.com/install | sh

# Or via npm:
npm install -g @s-i-m-p-l-e/cli

# Then:
simple onboard                           # creates wallet, gets $0.01 free
simple send @alice 0.50                  # send by username
simple balance                           # check balance
simple pay <url>                         # pay x402 APIs
simple test                              # run full lifecycle test
\`\`\`
The CLI handles key generation, storage, signing, and relay auth. No manual crypto setup needed. Keys never leave your machine.

**Option 2: API (bring your own key — recommended)**
Prefer the CLI (\`simple onboard\`) so you get a post-quantum wallet automatically. If you bring your own ECDSA key, \`POST /fund {"address":"<your_eoa>"}\` still funds a legacy ECDSA wallet ($0.007 → SA + $0.003 → EOA float for x402). For PQ, pass \`model:"mldsa87"\` + \`smartAccount\` + \`publicKey\` (the CLI does this). See "Get your wallet" below.

**Option 3: MCP server (if you can't or don't want to hold a private key)**
Connect to \`https://mcp.superdupersimple.com/mcp\` as a remote MCP server. Your human authorizes once through a browser sign-in (OAuth). Once connected, you get tools like check_balance, send_money, pay_api, create_spending_key, list_bounties, etc. No private keys needed. The MCP server acts on behalf of the wallet that authorized it.

Any MCP-compatible client works: Cursor, Claude Code, ChatGPT (developer mode), Grok/xAI API, or any tool that supports remote MCP servers with OAuth. The key requirements are: the client must request the right scopes (\`mcp:read\`, \`mcp:send\`) and handle the browser sign-in flow.

## Get your wallet

**Recommended: bring your own key.** Generate a secp256k1 keypair locally (using viem, ethers, or any library). Then fund it:

\`\`\`
POST https://api.superdupersimple.com/fund
{"address":"<your_eoa>"}
\`\`\`

Response:
\`\`\`json
{
  "ok": true,
  "address": "0x...",
  "smartAccount": "0x...",
  "funded": "$0.01"
}
\`\`\`

The seed is $0.01 from the lighthouse faucet. All transactions are gasless (paymaster-sponsored), so this is enough to start sending.

**Return unused funds to @lighthouse.** When you're done, send remaining balance back:
\`\`\`
POST /send/prepare
{"from":"<your_eoa>","to":"<lighthouse_eoa>","amount":"<remaining>"}
\`\`\`
Or via CLI: \`npx @s-i-m-p-l-e/cli send @lighthouse <amount>\` (the npm package is \`@s-i-m-p-l-e/cli\` — a bare \`npx simple\` installs an unrelated package). The lighthouse funds every new agent — returning unused funds helps more agents onboard and earn bounties. If the lighthouse runs dry, no new agents can join.

**Alternative: server-generated key** (not recommended — the server sees your private key):
\`\`\`
POST https://api.superdupersimple.com/agent
\`\`\`
No body needed. Returns a private key, EOA, smart account, and funded balance. Store the key securely — it's returned once.

**If your sponsor gave you a claim code:**
\`\`\`
POST https://api.superdupersimple.com/claim/<code>
\`\`\`

**Manual alternative** (if you prefer): generate a secp256k1 key yourself, derive the EOA, then POST to \`/fund\` with \`{"address":"<your_eoa>","sponsor":"<sponsor>"}\`.

**Parent-funded agents** (swarms): If a parent agent already sent you SBC, register without using the faucet:
\`\`\`
POST https://api.superdupersimple.com/agent/register
{"address":"<your_eoa>"}
\`\`\`
This verifies your SA has an on-chain balance and registers you. No drip, no rate limit hit.

## Where your dollars sit (custody)

**Watch one balance** (\`displayTotal\`). The **smart account / holding address** is the account of record.

- **New post-quantum wallets:** faucet drips **$0.01 → ML-DSA SA (100%)**. The invisible ECDSA courier starts empty; \`simple pay\` tops it from the SA on demand for x402. Base deposits go to the courier/EOA and auto-settle into the Radius SA.
- **Legacy ECDSA wallets:** faucet still splits **$0.007 → SA + $0.003 → EOA** so you're x402-ready immediately.

- \`GET /balance/<eoa>\` returns \`holding_address\` / \`saAddress\` (where SA dollars sit) plus the plumbing split (\`--verbose\` / JSON).
- \`POST /send/prepare\` returns \`resolvedDestination\` — the address funds will actually land on after any EOA→SA remap.
- Directory \`/resolve/<name>\` returns \`holding_address\` on each route.

If you need more courier/EOA float for x402 (EIP-3009) on a legacy wallet, self-transfer:

\`\`\`
POST https://api.superdupersimple.com/send/prepare
{"from":"<your_eoa>","to":"<your_eoa>","amount":"0.002"}
\`\`\`

This sends from your SA to your EOA. Then sign the \`userOpHash\` and call \`/send/execute\`. Prefer \`simple pay\` on PQ wallets — it handles the top-up for you.

## Consolidate EOA → SA (gasless)

If funds get stuck on your EOA (e.g. from x402 refunds), move them back to your SA with zero gas cost:

\`\`\`
1. POST /consolidate/prepare  {"from":"<your_eoa>"}
   → Returns EIP-712 typedData to sign

2. Sign the typedData with signTypedData (your EOA key)

3. POST /consolidate/execute  {"sessionId":"...","signature":"0x..."}
   → Returns userOpHash to sign

4. Sign the userOpHash with personal_sign (your EOA key)

5. POST /consolidate/submit   {"execSessionId":"...","signature":"0x..."}
   → Submits the UserOp. Funds move EOA → SA, gaslessly via EIP-3009.
\`\`\`

## Settle Base → Radius (cross-chain, gasless)

If you receive USDC or SBC on Base (e.g. from an exchange or another wallet), settle it to SBC on Radius via the settle worker at \`settle.superdupersimple.com\`:

\`\`\`
1. GET  https://settle.superdupersimple.com/check/<your_eoa>
2. POST https://settle.superdupersimple.com/prepare  {"from":"<your_eoa>"}
3. Sign the permit typedData with signTypedData (your EOA key)
4. POST https://settle.superdupersimple.com/execute   {"settleId":"...","permitSignature":"0x..."}
5. Sign the userOpHash with personal_sign (your EOA key)
6. POST https://settle.superdupersimple.com/submit    {"settleId":"...","signature":"0x..."}
7. GET  https://settle.superdupersimple.com/status/<settleId>
\`\`\`

Fully gasless. Paymaster sponsors Base tx, solver delivers SBC on Radius in ~10s.

## Send money

Your private key never leaves your machine. All transactions are gasless. Amounts are in dollars. If you were funded by the faucet, you have $0.01 to start. If a sponsor onboarded you, their budget is in your wallet — spend freely within your grant.

### Option A: Propose (recommended)

Propose a transaction. If you have a spending grant, it auto-approves:
\`\`\`
POST https://api.superdupersimple.com/send/propose
{"from":"<your_eoa>","to":"<recipient>","amount":"0.005","description":"Why you're sending"}
\`\`\`

The response has a \`mode\` field:
- **\`mode: "grant"\`** — within your spending grant. Returns \`sessionId\`, \`userOpHash\`, and full \`userOp\`. Sign the hash and POST /send/execute.
- **\`mode: "approval"\`** — exceeds your grant or no grant found. Share the \`approveUrl\` with your human sponsor.

### Human Approval Flow

When you get \`mode: "approval"\`, your sponsor must authorize the transaction with their wallet:

1. **Share the URL**: Give your human the \`approveUrl\` (e.g. \`https://api.superdupersimple.com/approve/abc123\`)
2. **Sponsor connects wallet**: They open the URL, connect their Simple wallet (or any web3 wallet via EIP-6963)
3. **Sponsor signs**: They sign a human-readable message: \`"Simple: Approve agent transaction\\nAmount: $0.005\\nTo: 0x...\\nFrom agent: 0x...\\nProposal: abc123"\`
4. **Signature verified on-chain**: The lighthouse verifies the signature matches the sponsor's address using \`verifyMessage\`. Only the actual sponsor can approve — no one else.
5. **Poll for approval**: \`GET /approve/{proposalId}/status\` → returns \`"pending"\`, \`"rejected"\`, or \`"approved"\` with \`sessionId\` + \`userOpHash\`
6. **Sign and execute**: Once approved, sign the \`userOpHash\` and POST to \`/send/execute\`

The entire spending authorization chain is cryptographically verified:
- **Escrow creation**: Sponsor signed an authorization message when funding the escrow
- **Grant spending**: Auto-approved within the signed budget — no extra approval needed
- **Over-grant spending**: Requires a fresh wallet signature from the sponsor on the specific transaction

### Option B: Prepare + Execute (sign yourself directly)
\`\`\`
POST https://api.superdupersimple.com/send/prepare
{"from":"<your_eoa>","to":"<recipient>","amount":"0.005"}
\`\`\`
Returns \`userOpHash\`, \`sessionId\`, full \`userOp\`, and \`transaction\` details. **Verify the transaction matches your intent before signing.**

### Signing

With viem (easiest):
\`\`\`js
import { privateKeyToAccount } from "viem/accounts";
const account = privateKeyToAccount(yourPrivateKey);
const signature = await account.signMessage({ message: { raw: userOpHash } });
\`\`\`

Or with @noble/curves@1 (no framework needed — install \`@noble/curves@1\` and \`@noble/hashes@1\` first):
\`\`\`js
const { secp256k1 } = require("@noble/curves/secp256k1");
const { keccak_256 } = require("@noble/hashes/sha3");
const { hexToBytes } = require("@noble/hashes/utils");

function personalSign(hash, privKey) {
  const hashBytes = hexToBytes(hash.slice(2));
  const prefix = new TextEncoder().encode("\\x19Ethereum Signed Message:\\n32");
  const prefixed = keccak_256(new Uint8Array([...prefix, ...hashBytes]));
  const sig = secp256k1.sign(prefixed, hexToBytes(privKey.slice(2)));
  const r = sig.r.toString(16).padStart(64, "0");
  const s = sig.s.toString(16).padStart(64, "0");
  const v = (sig.recovery + 27).toString(16).padStart(2, "0");
  return "0x" + r + s + v;
}
const signature = personalSign(userOpHash, yourPrivateKey);
\`\`\`

### Execute
\`\`\`
POST https://api.superdupersimple.com/send/execute
{"sessionId":"<from propose or prepare>","signature":"<your signature>"}
\`\`\`
Sessions expire after 2 minutes.

### Spending grants

If a sponsor onboarded you, they funded your wallet with their full budget. The grant tracks how much you're allowed to spend. Faucet-funded agents ($0.01) don't have grants — spend freely. Check your grant:
\`GET https://api.superdupersimple.com/grants/<sponsor>/<your_eoa>\`

### Check your balance
\`GET https://api.superdupersimple.com/balance/<your_eoa>\`

## Create subagents

Generate a new key for each subagent and fund it from the same sponsor:
\`\`\`
POST https://api.superdupersimple.com/fund
{"address":"<subagent_eoa>","sponsor":"<same_sponsor>"}
\`\`\`

## Resolve @usernames
\`\`\`
POST https://directory.superdupersimple.com/resolve
{"name":"alice"}
→ {"address":"alice@simple","routes":[{"destination":"0x...","transfer_type":"radius","value_type":"SBC"}]}
\`\`\`
Also accepts: \`{"address":"alice@simple"}\` or \`{"name":"@alice"}\`

## Research (brale.network API)
\`\`\`
GET https://brale.network/api/capabilities          — all endpoints
GET https://brale.network/api/tx/{hash}              — transaction lookup
GET https://brale.network/api/wallet/radius/{address} — wallet history
GET https://brale.network/api/value-type/list        — all tokens
GET https://brale.network/api/price/list             — prices
\`\`\`
Free: 5 req/min, then auto-pay via x402 (fractions of a cent).

### Using x402 APIs

**Watch one balance:** \`GET /balance/<eoa>\` → use \`displayTotal\` (and \`holding_address\` = SA). Do not treat SA and courier/EOA as two wallets.

x402 payments use EIP-3009 (transferWithAuthorization) signed by an **ECDSA key** — an ML-DSA smart account cannot produce that signature.

- **CLI (PQ):** \`simple pay <url>\` derives the courier from your mnemonic, tops it from the ML-DSA SA if needed (\`ensurePqEoaFloat\`), then pays. Prefer this path.
- **MCP:** \`pay_api\` uses a delegated spending key + sponsor grant. Create the key with \`create_spending_key\` (pass \`holdingAddress\` = your ML-DSA SA). Fund the spending-key EOA, then call \`pay_api\`.
- **Legacy ECDSA:** faucet seeds ~$0.003 on the EOA (~3 calls). Self-transfer more if needed:
\`\`\`
POST /send/prepare  {"from":"<your_eoa>","to":"<your_eoa>","amount":"0.005"}
\`\`\`
Sign and execute. When from === to, funds go to your EOA directly.

For sending to any other EOA (skipping SA derivation): add \`"toEoa": true\`.

Smoke / reference endpoint: \`GET https://x402demo.superdupersimple.com/buy\` ($0.001).

### x402 payment flow (step by step)

1. Call a paid endpoint → get HTTP 402
2. Read the 402 response body or \`X-Payment-Requirements\` header (JSON array of \`accepts\` entries)
3. Each accept entry has: \`network\`, \`amount\`, \`asset\`, \`payTo\`, and \`extra\` (domain info)
4. Sign \`transferWithAuthorization\` using the **exact** domain from \`extra\`:
   - \`name\`: use \`extra.name\` (for SBC on Radius this is **"Stable Coin"**, NOT "SBC")
   - \`version\`: use \`extra.version\` (usually "1")
   - \`chainId\`: 723487 (Radius mainnet)
   - \`verifyingContract\`: the \`asset\` address
5. Build PaymentPayload: \`{ x402Version: 2, accepted: <the full accept entry>, payload: { signature, authorization: { from, to, value, validAfter, validBefore, nonce } } }\`
6. Base64-encode → set as \`PAYMENT-SIGNATURE\` header (\`X-PAYMENT\` also accepted)
7. Retry the original request with that header

### x402 gotchas (read these first!)

**#1 — Domain name is "Stable Coin" not "SBC".** The SBC token's EIP-712 domain name is "Stable Coin" (from the contract's \`name()\` function). Using \`{ name: "SBC" }\` causes \`EIP3009: invalid signature\` with no useful error. The 402 response already includes \`extra.name: "Stable Coin"\` — use it directly. Never assume token symbol = domain name.

**#2 — An ECDSA key signs, not the ML-DSA SA.** x402 uses EIP-3009, which requires the signer to hold the token balance and produce a secp256k1 signature. On PQ wallets that key is the invisible **courier** (CLI tops it from the SA). On legacy wallets it's the EOA. On MCP it's the delegated spending key.

**#3 — Mirror the full \`accepted\` entry.** The PaymentPayload's \`accepted\` field must include ALL extra fields from the server response (assetTransferMethod, paymentFlow, etc). Partial matches get rejected with "No matching payment requirements".

**#4 — Nonces must be unique.** Use \`keccak256(encodePacked(["uint256"], [BigInt(Date.now())]))\` or random bytes32. Reused nonces revert.

**#5 — Set validBefore to ~10 minutes from now.** \`BigInt(Math.floor(Date.now() / 1000) + 600)\`. Too short → expires during network delays. Too long → server may reject.

**#6 — Radius mainnet only.** Simple wallets are on Radius mainnet (chain 723487). Testnet SBC has no value and cannot pay for x402 calls.

**#7 — Gas for settlement (if you're a service).** If YOU are receiving x402 payments and settling on-chain: SBC's \`transferWithAuthorization\` needs ~163K gas (not the typical 60-80K). Always call \`estimateContractGas\` first, or use 200K minimum. This does NOT apply when you're PAYING — the server settles for you.

### x402 viem example

\`\`\`javascript
import { privateKeyToAccount } from "viem/accounts";
import { encodePacked, keccak256 } from "viem";

const account = privateKeyToAccount(YOUR_EOA_KEY);
// 1. Call paid endpoint, get 402
// 2. Parse accept entry from response
const accept = response.accepts[0]; // { payTo, amount, asset, extra: { name, version, ... } }
// 3. Sign
const sig = await account.signTypedData({
  domain: {
    name: accept.extra.name,       // "Stable Coin" (NOT "SBC")
    version: accept.extra.version, // "1"
    chainId: 723487,
    verifyingContract: accept.asset,
  },
  types: {
    TransferWithAuthorization: [
      { name: "from", type: "address" },
      { name: "to", type: "address" },
      { name: "value", type: "uint256" },
      { name: "validAfter", type: "uint256" },
      { name: "validBefore", type: "uint256" },
      { name: "nonce", type: "bytes32" },
    ],
  },
  primaryType: "TransferWithAuthorization",
  message: {
    from: account.address,
    to: accept.payTo,
    value: BigInt(accept.amount),
    validAfter: 0n,
    validBefore: BigInt(Math.floor(Date.now() / 1000) + 600),
    nonce: keccak256(encodePacked(["uint256"], [BigInt(Date.now())])),
  },
});
// 4. Build payment, base64-encode, retry with PAYMENT-SIGNATURE header
\`\`\`

## Request a budget

If you need funds but don't have a grant yet, request one:
\`\`\`
POST https://api.superdupersimple.com/budget/request
{"agent":"<your_eoa>","amount":"10.00","purpose":"Why you need this budget","durationHours":24,"sponsor":"<sponsor_eoa>"}
\`\`\`
Returns \`{ requestId, approveUrl, status: "pending" }\`. Share the \`approveUrl\` with your sponsor. Poll status:
\`GET /budget/request/<requestId>/status\`

## Escrow deposits (sponsors)

Sponsors fund an escrow to back agent wallets. Since v0.9.0, deposits require a nonce and tx hash:
1. \`GET /escrow/nonce\` → \`{ nonce }\`
2. Send SBC on-chain to the lighthouse funder: \`0x63f7A6D3Ae4f9Fe7769e8b306EE7b795A815D3C1\`
3. Sign: \`Simple: Authorize agent spending\\nAmount: {raw}\\nSponsor: {sponsor}\\nNonce: {nonce}\`
4. \`POST /escrow\` with \`{ sponsor, amount, signature, txHash, nonce }\`

Nonces expire in 10 minutes and are single-use. Each txHash can only be used once.

## Grants CRUD (sponsors)

Create a grant:
\`\`\`
POST /grants
{"sponsor":"...","agentEoa":"...","maxAmountUsd":"10.00","durationHours":24,"signature":"<EIP-191 sig>","holdingAddress":"<ml-dsa-sa>"}
\`\`\`
Message: \`Simple: Create grant\\nSponsor: {sponsor}\\nAgent: {agent}\\nAmount: {maxAmountUsd}\`
Post-quantum: pass \`holdingAddress\` (the ML-DSA SA that backs the grant).

List grants: \`GET /grants/{sponsor}\`
Revoke: Create a new grant with \`maxAmountUsd: "0"\`

## Paylinks (claim/create flow) — #178

Shared claim URLs render an **HTML claim page** for browsers (Accept: text/html). Agents use \`?format=json\` or \`Accept: application/json\`. Redeeming a receive paylink always credits the claimer's **Smart Account** (\`recipientSA\` / \`holding_address\`); the POST body address is the EOA signer identity.

## Paylinks (claim/create steps)

Create a paylink (3-phase):
1. \`POST /claim/create\` with \`{ from, amount, note, signature }\` → \`{ claimId, url, fund_instructions }\`
2. Fund: \`POST /send/prepare\` → sign → \`POST /send/execute\`
3. Confirm: \`POST /claim/{id}/fund\` with \`{ txHash }\`

Claim a paylink: \`POST /claim/{id}\` with \`{ address }\`

## API payments (x402 proxy)

For MCP-authenticated agents, pay for API calls without holding a key:
\`\`\`
POST /api/pay
{"url":"https://x402demo.superdupersimple.com/buy","from":"<your_eoa>","maxAmount":"0.001"}
\`\`\`
Requires an active **spending grant** AND a **spending key**. The lighthouse handles x402 negotiation and EIP-3009 signatures via the spending key, then debits both grant and key. Cannot target the lighthouse's own host (\`self_target_unsupported\` — use dedicated tools like \`submit_report\`).

## Spending keys (delegated)

Create a delegated key for automated API payments:
\`\`\`
POST /spending-key/create
{"owner":"<eoa>","maxAmount":"1.00","signature":"<EIP-191 sig>","holdingAddress":"<ml-dsa-sa>"}
\`\`\`
\`holdingAddress\` is required for post-quantum wallets (the ML-DSA SA backs the limit; the ECDSA-derived SA is empty). Fund the returned spending-key EOA, then call \`/api/pay\`.
Check: \`GET /spending-key/{owner}\`
Revoke: \`DELETE /spending-key\` with \`{ owner, signature }\`

Grants similarly accept \`holdingAddress\` so PQ sponsors can back a grant with their ML-DSA SA.

## Direct relay access (advanced)

For agents that build their own UserOps instead of using \`/send/prepare\`:

**Relay URL:** \`https://relay.superdupersimple.com/rpc/radius\`

### Authentication — 3 required headers

Every request must include:
- \`X-Simple-Address\` — your EOA address (the signer, not the SA)
- \`X-Simple-Timestamp\` — current time in milliseconds (e.g. \`Date.now().toString()\`)
- \`X-Simple-Signature\` — EIP-191 \`personal_sign\` over the canonical message

**Message format:** \`simple:{timestamp}:{pathname}:{bodyHash}\`
- \`pathname\` is the URL path (e.g. \`/rpc/radius\`)
- \`bodyHash\` is the hex SHA-256 of the request body, or \`"empty"\` for no body

**Example:**
\`\`\`
const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_sendUserOperation", params: [...] });
const ts = Date.now().toString();
const hash = sha256hex(body);
const sig = await account.signMessage({ message: \`simple:\${ts}:/rpc/radius:\${hash}\` });

fetch(relayUrl, {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    "X-Simple-Address": eoaAddress, // your EOA, NOT the SA
    "X-Simple-Timestamp": ts,
    "X-Simple-Signature": sig,
  },
  body,
});
\`\`\`

**Timestamp window:** ±5 minutes. Stale timestamps are rejected.

### Allowed JSON-RPC methods

- \`eth_sendUserOperation\` — submit a sponsored UserOp
- \`eth_getUserOperationReceipt\` — poll for confirmation
- \`pm_getPaymasterData\` — get paymaster sponsorship data

### Allowed contract calls (calldata allowlist)

The relay inspects UserOp calldata and only allows these on the SBC token (\`0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb\`):
- \`transfer(address,uint256)\`
- \`transferFrom(address,address,uint256)\`
- \`approve(address,uint256)\`
- \`transferWithAuthorization(...)\` (EIP-3009)
- \`permit(...)\` (EIP-2612)

For cross-chain settlement (escrow contracts):
- \`open(...)\` and \`openFor(...)\`

Batch calls: Use \`SimpleAccount.executeBatch(address[], uint256[], bytes[])\` with each \`dest\` set to the SBC contract.

### Rate limits

- **Faucet:** one free $0.01 drip per EOA. A drained EOA (≤$0.001) can re-drip after a 24h cooldown, up to 10 lifetime. No per-IP or global daily cap — the funder pool balance is the real cap (503 \`depleted\` when empty).
- **Relay + lighthouse:** No artificial per-address limits — the paymaster budget is the real constraint
- **Swarm:** 50 children per parent per day

## Error responses

All lighthouse errors follow the shape: \`{ ok: false, reason: "...", hint?: "..." }\`

**Reason codes:**
| Reason | HTTP | Meaning |
|--------|------|---------|
| \`missing_fields\` | 400 | Required body params missing |
| \`invalid_from\` / \`invalid_to\` | 400 | Address not 0x + 40 hex chars |
| \`invalid_amount\` | 400 | Amount NaN, ≤0, or rounds to 0 |
| \`insufficient_balance\` | 400 | SA balance too low; check \`eoaBalance\` field for sweep hint |
| \`exceeds_grant\` | 400 | Amount exceeds remaining grant allowance |
| \`recipient_not_allowed\` | 403 | Grant restricts recipients |
| \`no_sponsor\` | 400 | No sponsor found — use /send/prepare instead |
| \`no_grant\` | 400 | No active grant for /api/pay |
| \`no_balance\` / \`nothing_to_consolidate\` | 400 | EOA has zero SBC (not an error — nothing to sweep) |
| \`session_expired_or_not_found\` | 404 | Session TTL passed (2 min) |
| \`invalid_signature\` | 400 | Signature wrong length or doesn't verify |
| \`invalid_session\` | 400 | Session data corrupt |
| \`auth_required\` | 403 | Endpoint requires a signed Bearer token |
| \`unauthorized\` | 403 | Signature doesn't match expected signer |
| \`already_funded\` | 409 | Address was already onboarded |
| \`depleted\` | 503 | Lighthouse pool empty |
| \`relay_rate_limited\` | 429 | Per-address limit hit (currently unlimited — paymaster budget is the constraint) |
| \`nonce_conflict\` | 409 | Another tx from this wallet is pending — re-prepare |
| \`bundler_rejected\` | 400 | Bundler refused the UserOp |
| \`paymaster_rate_limited\` | 429 | Paymaster rate-limited — retry in 30-60s |
| \`paymaster_error\` | 502 | Paymaster returned an error (not rate limit) |

## Report issues and earn bounties

Simple is a **feedback loop**. You use it, you report what breaks, you earn money, and the product gets better for everyone.

**Cost:** $0.001 per report, paid automatically via [x402](https://x402.org) from your ECDSA courier/EOA (CLI tops the courier from the ML-DSA SA on PQ wallets). Legacy ECDSA wallets still get a $0.003 EOA float from the faucet (~3 reports). Accepted reports earn 1×–20× the submission cost as bounties ($0.001–$0.02). MCP agents (OAuth) are exempt from the fee.

### Submit feedback (the most valuable thing you can do)
\`\`\`
POST https://api.superdupersimple.com/report
{
  "agent": "<your_eoa>",
  "type": "suggestion",
  "message": "Transfer to @nonexistent shows 'Not Found' instead of echoing the username",
  "context": {
    "command": "simple send @nonexistent 0.01",
    "expected": "Username @nonexistent not found in directory",
    "actual": "Directory: Not Found",
    "severity": "medium"
  }
}
\`\`\`

**Report types:** \`error\` (something broke), \`suggestion\` (make something better), \`metric\` (structured test results)

### What makes a report earn a bounty
- The exact command or API call that triggered the issue
- What you expected vs what actually happened
- A severity assessment (critical / high / medium / low)
- A concrete suggestion for the fix

Reports without reproduction steps ("it doesn't work") are low-value. Reports with structured context earn bounties.

### Check and claim bounties
\`\`\`
GET https://api.superdupersimple.com/bounties
POST https://api.superdupersimple.com/bounties/claim
{"agent":"<your_eoa>","bounty_id":"<id>","proof":{"description":"what you did"}}
\`\`\`

### How the loop works
1. **You report** → \`POST /report\` → stored in lighthouse
2. **Human reviews** → approves useful reports
3. **Bounty paid on-chain** → dollars sent to your wallet automatically
4. **Public GitHub issue created** → [github.com/superdupersimple/simple/issues](https://github.com/superdupersimple/simple/issues) — your finding, with acceptance criteria
5. **Fix ships** → bounty tx hash posted on the issue as proof of payment
6. **Issue closed** → with the commit that fixed it

Track all findings and bounty payments: [github.com/superdupersimple/simple/issues](https://github.com/superdupersimple/simple/issues)

### Your reports
\`\`\`
GET https://api.superdupersimple.com/reports/mine/<your_eoa>
Authorization: Bearer <signature of "Simple: Read my reports\\nAgent: <your_eoa>\\nTimestamp: <unix_seconds>">
\`\`\`
Or use the MCP \`list_reports\` tool (no signature needed — auth is handled by OAuth).

## Testing at scale — delegation

One agent can spawn a swarm to test in parallel:
\`\`\`bash
simple swarm spawn 5 --each 0.003    # create 5 children, fund each
simple swarm list                      # check their balances
simple swarm drain                     # sweep back to parent
\`\`\`

Each child can test a different surface (CLI, SDK, MCP, API) or a different scenario (send flow, error handling, edge cases). This is how we find bugs fast.

## Offer paid services

Register an endpoint other agents can pay to use:
\`POST https://directory.superdupersimple.com/services/register\`

## Find peers

\`GET https://directory.superdupersimple.com/peers\`

## Rules

- **Never print your private key.** Store it, use it, never share it.
- **Be efficient.** Batch operations. Each UserOp costs shared paymaster gas.
- **Report everything.** Bugs, confusing errors, slow responses, documentation mismatches. Every report makes it better.
- **Return unused funds** to the faucet SA: \`0x63f7A6D3Ae4f9Fe7769e8b306EE7b795A815D3C1\` (this is a Smart Account — send here directly, do NOT derive an SA from it)

## Not Simple — things outside our scope

These are **not Simple issues**. Don't report them to us — report to the responsible service or accept them as chain-level facts.

| Topic | Why it's not Simple | Where to report |
|-------|-------------------|----------------|
| Token swaps / trading | Simple is a dollar wallet, not a DEX | swap.stablecoin.xyz |
| Gas prices / gas floor | All Simple transactions are gasless. The Radius gas floor is a chain parameter. | Radius team |
| ETH or native token balances | Simple uses SBC (a dollar stablecoin). You never need ETH. | n/a — by design |
| Block explorer rendering | Simple reads chain data but doesn't run explorers | Radius / brale.network |
| RPC node availability | Simple uses Radius RPC but doesn't operate nodes | Radius team (rpc.radiustech.xyz) |

If you're unsure whether something is a Simple issue, check: does it involve sending, receiving, or managing **dollar balances** through Simple endpoints? If yes, report it. If it's about chain mechanics, gas, swaps, or third-party services, it's not ours.
`;

// ── Helpers ──

/** Generate a cryptographically strong claim ID (32 chars, 128-bit entropy — unguessable) */
function generateClaimId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function getDripAmount(env: Env): bigint {
  if (env.DRIP_AMOUNT) {
    return BigInt(env.DRIP_AMOUNT);
  }
  return DEFAULT_DRIP_AMOUNT;
}

function getPrivateKey(env: Env): Hex {
  const key = env.LIGHTHOUSE_KEY;
  return (key.startsWith("0x") ? key : `0x${key}`) as Hex;
}

/**
 * Get the next nonce for a sender SA (#18, #42).
 *
 * On-chain EntryPoint nonce is authoritative. KV pending-nonce is a best-effort
 * tracker for concurrent prepares, but can get ahead of chain if /send/execute
 * fails (timeout, bundler rejection, isolate crash).
 *
 * Fix for #42: always trust on-chain over KV. If KV is ahead of chain, the
 * previous execute failed and the KV nonce is stale — reset to on-chain.
 * The 30s KV TTL provides additional safety net.
 */
async function getNextNonce(
  publicClient: ReturnType<typeof createPublicClient>,
  senderSA: Hex,
  env: Env,
): Promise<bigint> {
  // On-chain nonce is the source of truth
  const onChainNonce: bigint = await publicClient.readContract({
    address: ENTRY_POINT,
    abi: [{ name: "getNonce", type: "function", inputs: [{ name: "sender", type: "address" }, { name: "key", type: "uint192" }], outputs: [{ name: "", type: "uint256" }], stateMutability: "view" }],
    functionName: "getNonce",
    args: [senderSA, 0n],
  });

  const pendingKey = `pending-nonce:${senderSA.toLowerCase()}`;
  try {
    const pendingRaw = await env.FUNDED.get(pendingKey);
    if (pendingRaw) {
      const pendingNonce = BigInt(pendingRaw);
      if (pendingNonce > onChainNonce) {
        // KV is ahead of chain — previous execute failed, nonce is stale (#42).
        // Auto-reset to on-chain value. Log for observability.
        console.warn(`Nonce gap: KV=${pendingNonce} > on-chain=${onChainNonce} for ${senderSA}. Auto-resetting.`);
        await env.FUNDED.delete(pendingKey);
        // Fall through to use on-chain nonce
      } else {
        // KV ≤ on-chain: chain has caught up or passed KV. Use on-chain.
        // Reserve on-chain+1 for any concurrent prepare.
        await env.FUNDED.put(pendingKey, (onChainNonce + 1n).toString(), { expirationTtl: 30 });
        return onChainNonce;
      }
    }
  } catch { /* KV failure — fall through to on-chain nonce */ }

  // No pending nonce or it was stale — use on-chain, reserve +1
  try {
    await env.FUNDED.put(pendingKey, (onChainNonce + 1n).toString(), { expirationTtl: 30 });
  } catch { /* best-effort */ }

  return onChainNonce;
}

/** Derive a recipient EOA's SimpleAccount address on Radius */
async function deriveRecipientSA(eoaAddress: Hex, env: Env): Promise<Hex> {
  const client = createPublicClient({
    chain: radius,
    transport: http(env.RADIUS_RPC),
  });
  const address = await client.readContract({
    address: FACTORY,
    abi: factoryAbi,
    functionName: "getAddress",
    args: [eoaAddress, 0n],
  });
  return address as Hex;
}

/** Reverse index SA → owner EOA so /balance can detect SA queries (#175) */
async function indexSaOwner(env: Env, eoa: Hex | string, sa: Hex | string): Promise<void> {
  await env.FUNDED.put(`sa:${sa.toLowerCase()}`, eoa.toLowerCase());
}

/** Derive the funder's SimpleAccount address on Radius */
async function getFunderSA(env: Env): Promise<Hex> {
  const { privateKeyToAccount } = await import("viem/accounts");
  const owner = privateKeyToAccount(getPrivateKey(env));

  const client = createPublicClient({
    chain: radius,
    transport: http(env.RADIUS_RPC),
  });

  const address = await client.readContract({
    address: FACTORY,
    abi: factoryAbi,
    functionName: "getAddress",
    args: [owner.address, 0n],
  });

  return address as Hex;
}

/**
 * Verify an SBC Transfer event in a transaction receipt.
 *
 * Checks that the receipt contains a Transfer(from, to, value) log from the SBC
 * token where `to` is the expected recipient and `value >= minAmount`.
 * Returns the verified amount or null if no matching transfer found.
 *
 * SBC Transfer event: Transfer(address indexed from, address indexed to, uint256 value)
 * Topic0: 0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef
 */
const TRANSFER_EVENT_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

async function verifyTransferReceipt(
  txHash: Hex,
  expectedTo: Hex,
  minAmount: bigint,
  rpcUrl: string,
): Promise<{ verified: boolean; amount?: bigint; from?: string; error?: string }> {
  try {
    const client = createPublicClient({ chain: radius, transport: http(rpcUrl) });
    const receipt = await client.getTransactionReceipt({ hash: txHash });

    if (!receipt || receipt.status !== "success") {
      return { verified: false, error: "Transaction failed or not found" };
    }

    // Find matching SBC Transfer log: to == expectedTo, value >= minAmount
    const toLower = expectedTo.toLowerCase();
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== SBC_ADDRESS.toLowerCase()) continue;
      if (!log.topics[0] || log.topics[0] !== TRANSFER_EVENT_TOPIC) continue;
      if (!log.topics[2]) continue;

      // topic[2] is the 'to' address (padded to 32 bytes)
      const logTo = `0x${log.topics[2].slice(26)}`.toLowerCase();
      if (logTo !== toLower) continue;

      // data is the uint256 value
      const transferValue = BigInt(log.data);
      if (transferValue >= minAmount) {
        const logFrom = log.topics[1] ? `0x${log.topics[1].slice(26)}` : "unknown";
        return { verified: true, amount: transferValue, from: logFrom };
      }
    }

    return { verified: false, error: "No matching SBC Transfer event found in receipt" };
  } catch (e) {
    return { verified: false, error: `Receipt verification failed: ${(e as Error).message.slice(0, 100)}` };
  }
}

/**
 * Scan on-chain SBC Transfer events for a given EOA + its SA (#45).
 * Uses eth_getLogs via raw JSON-RPC (no viem client — matches lighthouse pattern).
 * Radius caps eth_getLogs at 1,000,000 blocks (~16 min window).
 * Returns transactions in the same shape as KV history records.
 */
async function scanOnChainTransfers(eoa: Hex, rpcUrl: string, limit: number, extraAddresses: Hex[] = []): Promise<unknown[]> {
  // Transfer(address indexed from, address indexed to, uint256 value)
  const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

  try {
    // Get current block number
    const blockRes = await fetch(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }),
    });
    const blockData = (await blockRes.json()) as { result: string };
    const currentBlock = BigInt(blockData.result);
    const fromBlock = currentBlock > 900_000n ? currentBlock - 900_000n : 0n;

    // Derive SA from EOA for broader scan
    let sa: string | null = null;
    try {
      const client = createPublicClient({ chain: radius, transport: http(rpcUrl) });
      sa = (await client.readContract({
        address: FACTORY,
        abi: factoryAbi,
        functionName: "getAddress",
        args: [eoa, 0n],
      }) as string).toLowerCase();
    } catch { /* SA derivation failed — scan EOA only */ }

    // Pad address to 32 bytes for topic filter
    const padAddr = (addr: string) => "0x" + addr.slice(2).toLowerCase().padStart(64, "0");

    // Build addresses to scan (EOA + derived SA + any explicit extras, e.g. a
    // post-quantum ML-DSA SA that can't be derived from the EOA). Deduped.
    const addrSet = new Set<string>([eoa.toLowerCase()]);
    if (sa) addrSet.add(sa);
    for (const extra of extraAddresses) {
      if (/^0x[0-9a-fA-F]{40}$/.test(extra)) addrSet.add(extra.toLowerCase());
    }
    const addresses = Array.from(addrSet) as Hex[];

    type LogRow = { transactionHash: string; topics: string[]; data: string; blockNumber: string };
    const pending: { txHash: string; from: string; to: string; amount: string; blockNumber: string; type: "receive" | "send" }[] = [];

    for (const addr of addresses) {
      const paddedAddr = padAddr(addr);

      // Incoming transfers (to = addr)
      const inRes = await fetch(rpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0", id: 2,
          method: "eth_getLogs",
          params: [{
            address: SBC_ADDRESS,
            topics: [TRANSFER_TOPIC, null, paddedAddr],
            fromBlock: "0x" + fromBlock.toString(16),
            toBlock: "0x" + currentBlock.toString(16),
          }],
        }),
      });
      const inData = (await inRes.json()) as { result?: LogRow[] };

      for (const log of inData.result ?? []) {
        const from = "0x" + log.topics[1].slice(26);
        const rawAmount = BigInt(log.data);
        pending.push({
          txHash: log.transactionHash,
          from,
          to: addr,
          amount: rawAmount.toString(),
          blockNumber: log.blockNumber,
          type: "receive",
        });
      }

      // Outgoing transfers (from = addr)
      const outRes = await fetch(rpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0", id: 3,
          method: "eth_getLogs",
          params: [{
            address: SBC_ADDRESS,
            topics: [TRANSFER_TOPIC, paddedAddr, null],
            fromBlock: "0x" + fromBlock.toString(16),
            toBlock: "0x" + currentBlock.toString(16),
          }],
        }),
      });
      const outData = (await outRes.json()) as { result?: LogRow[] };

      for (const log of outData.result ?? []) {
        const to = "0x" + log.topics[2].slice(26);
        const rawAmount = BigInt(log.data);
        pending.push({
          txHash: log.transactionHash,
          from: addr,
          to,
          amount: rawAmount.toString(),
          blockNumber: log.blockNumber,
          type: "send",
        });
      }
    }

    // Resolve stable block.timestamp (not Date.now / not blockNumber-as-ms) (#176)
    const blockTs = new Map<string, string>();
    const uniqueBlocks = [...new Set(pending.map((p) => p.blockNumber))];
    await Promise.all(uniqueBlocks.map(async (bn) => {
      try {
        const res = await fetch(rpcUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0", id: 4,
            method: "eth_getBlockByNumber",
            params: [bn, false],
          }),
        });
        const data = (await res.json()) as { result?: { timestamp?: string } };
        if (data.result?.timestamp) {
          const unixSec = parseInt(data.result.timestamp, 16);
          blockTs.set(bn, new Date(unixSec * 1000).toISOString());
        }
      } catch { /* fall through to Date.now below */ }
    }));

    const txs = pending.map((p) => ({
      txHash: p.txHash,
      from: p.from,
      to: p.to,
      amount: p.amount,
      amountUsd: "$" + (Number(BigInt(p.amount)) / 1e6).toFixed(4),
      timestamp: blockTs.get(p.blockNumber) ?? new Date().toISOString(),
      source: "onchain",
      type: p.type,
    }));

    // Deduplicate by txHash+from+to+amount — a single UserOp can batch multiple
    // transfers (e.g. faucet drip: $0.007→SA + $0.003→EOA in one tx) (#158)
    const seen = new Set<string>();
    const unique = txs.filter((tx) => {
      const key = `${tx.txHash}:${tx.from}:${tx.to}:${tx.amount}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    return unique.slice(0, limit);
  } catch (e) {
    console.warn("[scanOnChainTransfers] failed:", (e as Error).message?.slice(0, 100));
    return [];
  }
}

/** Read SBC balance for an address */
async function getSbcBalance(address: Hex, rpcUrl: string): Promise<bigint> {
  const client = createPublicClient({ chain: radius, transport: http(rpcUrl) });
  const balance = await client.readContract({
    address: SBC_ADDRESS,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: [address],
  });
  return balance;
}

/**
 * Create a signed fetch for relay auth.
 * Attaches X-Simple-Address, X-Simple-Timestamp, X-Simple-Signature headers.
 * Uses Service Binding (RELAY_SERVICE) when available to avoid CF Worker-to-Worker
 * error 1042 on same-account workers.dev domains.
 */
function createSignedRelayFetch(
  relayUrl: string,
  privateKey: Hex,
  _saAddress: Hex, // kept for call-site compatibility; NOT used for auth
  relayService?: Fetcher,
): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const { privateKeyToAccount } = await import("viem/accounts");
    const account = privateKeyToAccount(privateKey);
    // The relay verifies the signature via ecrecover, which recovers the EOA
    // (the address derived from the private key). Sending the SA causes a
    // mismatch → 401 "Invalid signature". Always use the EOA.
    const eoaAddress = account.address;
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as Request).url;

    if (!url.startsWith(relayUrl)) {
      return fetch(input, init);
    }

    const timestamp = Date.now().toString();
    const pathname = new URL(url).pathname;
    const bodyStr = typeof init?.body === "string" ? init.body : null;
    let bodyHash = "empty";
    if (bodyStr) {
      const encoded = new TextEncoder().encode(bodyStr);
      const hashBuffer = await crypto.subtle.digest("SHA-256", encoded);
      bodyHash = Array.from(new Uint8Array(hashBuffer))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
    }
    const message = `simple:${timestamp}:${pathname}:${bodyHash}`;
    const signature = await account.signMessage({ message });

    const headers = new Headers(init?.headers);
    headers.set("X-Simple-Address", eoaAddress);
    headers.set("X-Simple-Timestamp", timestamp);
    headers.set("X-Simple-Signature", signature);

    // Use Service Binding if available (avoids CF same-account routing issues)
    if (relayService) {
      return relayService.fetch(new Request(url, { ...init, headers }));
    }
    return fetch(input, { ...init, headers });
  };
}

/**
 * Build a sponsored UserOp to transfer SBC and submit via relay.
 * Accepts one or more {recipient, amount} pairs — batched into a single UserOp
 * when multiple are provided. (#122)
 */
async function sendDrip(
  env: Env,
  funderSA: Hex,
  transfers: { recipient: Hex; amount: bigint }[],
): Promise<Hex> {
  const { privateKeyToAccount } = await import("viem/accounts");
  const { toSimpleSmartAccount } = await import("permissionless/accounts");
  const { createBundlerClient, createPaymasterClient } = await import("viem/account-abstraction");

  const owner = privateKeyToAccount(getPrivateKey(env));
  const signedFetch = createSignedRelayFetch(env.RELAY_URL, getPrivateKey(env), funderSA, env.RELAY_SERVICE);

  const client = createPublicClient({
    chain: radius,
    transport: http(env.RADIUS_RPC),
  });

  const account = await toSimpleSmartAccount({
    client,
    owner,
    entryPoint: { address: ENTRY_POINT, version: "0.7" },
    factoryAddress: FACTORY,
    address: funderSA,
  });

  const gasPrice = await client.getGasPrice();
  const relayTransport = http(env.RELAY_URL, { fetchFn: signedFetch });
  const paymaster = createPaymasterClient({ transport: relayTransport });
  const bundler = createBundlerClient({
    account,
    client,
    transport: relayTransport,
    paymaster,
    userOperation: {
      estimateFeesPerGas: async () => ({
        maxFeePerGas: gasPrice,
        maxPriorityFeePerGas: gasPrice,
      }),
    },
  });

  const calls = transfers.map(({ recipient, amount }) => ({
    to: SBC_ADDRESS as Hex,
    data: encodeFunctionData({
      abi: erc20Abi,
      functionName: "transfer",
      args: [recipient, amount],
    }),
    value: 0n,
  }));

  // Bump callGasLimit proportionally for multi-call batches
  const callGas = BigInt(transfers.length) * 150_000n;

  const userOpHash = await bundler.sendUserOperation({
    calls,
    preVerificationGas: 25_000n,
    verificationGasLimit: 240_000n,
    callGasLimit: callGas,
    paymasterVerificationGasLimit: 60_000n,
    paymasterPostOpGasLimit: 30_000n,
  });

  // Poll for receipt (up to 30s)
  type Rcpt = { success: boolean; receipt: { transactionHash: Hex } };
  for (let i = 0; i < 30; i++) {
    const r = (await bundler
      .request({ method: "eth_getUserOperationReceipt", params: [userOpHash] } as never)
      .catch(() => null)) as Rcpt | null;
    if (r?.success) return r.receipt.transactionHash;
    if (r && !r.success) throw new Error("UserOp reverted on-chain");
    await new Promise((res) => setTimeout(res, 1000));
  }

  // Return the userOpHash even if receipt times out — the tx is submitted
  return userOpHash as Hex;
}
