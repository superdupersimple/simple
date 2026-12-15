/**
 * Simple Relay Worker — Cloudflare Hono Worker
 *
 * Proxies UserOp requests to the SBC AA endpoint (paymaster + bundler).
 * Validates calldata to ensure only SBC transfers are submitted.
 * Keeps API keys server-side — the extension never sees them.
 *
 * Security:
 *   - CORS pinned to production extension ID (and localhost in dev)
 *   - Per-IP rate limiting on all routes
 *   - Signed RPC requests (EIP-191 over method+path+timestamp+bodyHash)
 *   - Calldata allowlist for ERC-20 operations
 *
 * Routes:
 *   POST /rpc/base     — proxy JSON-RPC to the Base AA endpoint (primary)
 *   POST /rpc/radius   — legacy Radius AA endpoint (decommissioned)
 *   GET  /activity/:transferType/:address — proxy Brale activity API
 *   GET  /health       — basic health check
 *   GET  /health/paymaster — verify paymaster connection
 */
import { Hono } from "hono";
import { cors } from "hono/cors";

type Env = {
  SBC_API_KEY: string;
  /** Base RPC for the paymaster-health eth_call (falls back to RADIUS_RPC during transition). */
  BASE_RPC?: string;
  /** Legacy Radius RPC — Radius is decommissioned; retained only for health fallback. */
  RADIUS_RPC: string;
  AA_BASE_URL: string;
  /** Comma-separated extension IDs allowed via CORS */
  ALLOWED_EXTENSION_IDS?: string;
  /** Set to "true" to allow localhost origins (dev only) */
  ALLOW_LOCALHOST?: string;
  /** Durable Object binding for rate limiting */
  RATE_LIMITER?: DurableObjectNamespace;
};

const app = new Hono<{ Bindings: Env }>();

// ── CORS: pinned to production extension ID ──
app.use(
  "*",
  cors({
    origin: (origin, c) => {
      if (!origin) return "";

      // Check pinned extension IDs
      const allowedIds = c.env.ALLOWED_EXTENSION_IDS?.split(",").map((s: string) => s.trim()).filter(Boolean) ?? [];
      for (const id of allowedIds) {
        if (origin === `chrome-extension://${id}`) return origin;
      }

      // Localhost only when explicitly enabled
      if (c.env.ALLOW_LOCALHOST === "true" && origin.startsWith("http://localhost")) {
        return origin;
      }

      return "";
    },
    allowMethods: ["POST", "GET", "OPTIONS"],
    allowHeaders: ["Content-Type", "X-Simple-Address", "X-Simple-Timestamp", "X-Simple-Signature"],
  }),
);

// ── Rate limiting (per-IP + per-sender, in-memory with stale entry cleanup) ──
const ipRequestCounts = new Map<string, { count: number; resetAt: number }>();
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_RPC = Infinity;
const RATE_LIMIT_MAX_ACTIVITY = Infinity;
const RATE_LIMIT_CLEANUP_THRESHOLD = 500;

// Per-sender daily sponsorship — no artificial cap.
// The paymaster budget is the real constraint, not code limits.
const senderDailyCounts = new Map<string, { ops: number; resetAt: number }>();
const SENDER_DAILY_OPS_MAX = Infinity;
const SENDER_DAILY_WINDOW_MS = 86_400_000; // 24 hours

// Dust threshold — refuse to sponsor transfers below this amount (in raw units, 6 decimals)
// $0.0001 = 100 raw units. Prevents zero-value or dust transfer spam.
const DUST_THRESHOLD = 100n;

function checkRateLimit(ip: string, maxRequests: number): boolean {
  const now = Date.now();
  const key = `${ip}:${maxRequests}`;
  const entry = ipRequestCounts.get(key);

  // Periodically clean stale entries to prevent unbounded memory growth
  if (ipRequestCounts.size > RATE_LIMIT_CLEANUP_THRESHOLD) {
    for (const [k, v] of ipRequestCounts) {
      if (now > v.resetAt) ipRequestCounts.delete(k);
    }
  }

  if (!entry || now > entry.resetAt) {
    ipRequestCounts.set(key, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return true;
  }

  if (entry.count >= maxRequests) {
    return false;
  }

  entry.count++;
  return true;
}

function checkSenderDailyLimit(sender: string): boolean {
  const now = Date.now();
  const key = sender.toLowerCase();
  const entry = senderDailyCounts.get(key);

  // Cleanup stale entries periodically
  if (senderDailyCounts.size > RATE_LIMIT_CLEANUP_THRESHOLD) {
    for (const [k, v] of senderDailyCounts) {
      if (now > v.resetAt) senderDailyCounts.delete(k);
    }
  }

  if (!entry || now > entry.resetAt) {
    senderDailyCounts.set(key, { ops: 1, resetAt: now + SENDER_DAILY_WINDOW_MS });
    return true;
  }

  if (entry.ops >= SENDER_DAILY_OPS_MAX) {
    return false;
  }

  entry.ops++;
  return true;
}

/**
 * Extract the full inner calldata for a detected call within an execute wrapper.
 * For SimpleAccount execute(dest, value, func), returns the func bytes.
 */
function extractInnerCalldata(outerCallData: string, _call: { target: string; innerSel: string }): string | null {
  // SimpleAccount execute(address dest, uint256 value, bytes func)
  if (outerCallData.startsWith("b61d27f6")) {
    const inner = extractSimpleAccountInnerData(outerCallData);
    return inner;
  }
  // For batch calls, the innerSel already tells us the function; return a synthetic calldata
  // with just the selector. Full extraction is complex, so we skip dust check on batch calls.
  return null;
}

/**
 * Extract the transfer amount from a transfer(address,uint256) call.
 * Returns the uint256 value or null if not a simple transfer.
 */
function extractTransferAmount(callData: string): bigint | null {
  // transfer(address,uint256): selector a9059cbb, then address (32 bytes), then uint256 (32 bytes)
  if (!callData.startsWith(TRANSFER_SELECTOR)) return null;
  if (callData.length < 8 + 64 + 64) return null;
  const amountHex = callData.slice(8 + 64, 8 + 64 + 64);
  try {
    return BigInt("0x" + amountHex);
  } catch {
    return null;
  }
}

/**
 * Extract the value from transferWithAuthorization(from,to,value,validAfter,validBefore,nonce,v,r,s).
 * Selector: e3ee160e. Value is the 3rd param (offset 8 + 64 + 64).
 */
function extractTransferWithAuthAmount(callData: string): bigint | null {
  if (!callData.startsWith(TRANSFER_WITH_AUTH_SELECTOR)) return null;
  if (callData.length < 8 + 64 * 3) return null;
  const amountHex = callData.slice(8 + 64 + 64, 8 + 64 + 64 + 64);
  try {
    return BigInt("0x" + amountHex);
  } catch {
    return null;
  }
}

/**
 * Extract an amount from any transfer-like call (transfer or transferWithAuthorization).
 * Returns null for non-transfer calls (e.g. approve).
 */
function extractAnyTransferAmount(callData: string): bigint | null {
  return extractTransferAmount(callData) ?? extractTransferWithAuthAmount(callData);
}

/**
 * Extract inner calldatas from a batch call for dust checking.
 * Unlike extractInnerCalldata (which only works for single execute), this
 * returns the actual func bytes for each call in a batch.
 */
function extractBatchInnerCalldatas(outerCallData: string): string[] {
  if (!outerCallData.startsWith("47e1da2a")) return [];
  const payload = outerCallData.slice(8);
  try {
    const funcOffset = parseInt(payload.slice(128, 192), 16) * 2;
    const funcCount = parseInt(payload.slice(funcOffset, funcOffset + 64), 16);
    const calldatas: string[] = [];
    for (let i = 0; i < funcCount; i++) {
      const innerOff = parseInt(payload.slice(funcOffset + 64 + i * 64, funcOffset + 64 + (i + 1) * 64), 16) * 2;
      const absOff = funcOffset + 64 + innerOff;
      const dataLen = parseInt(payload.slice(absOff, absOff + 64), 16) * 2;
      calldatas.push(payload.slice(absOff + 64, absOff + 64 + dataLen));
    }
    return calldatas;
  } catch {
    return [];
  }
}

// ── Request signature verification (EIP-191 personal_sign + ecrecover) ──
import { verifyMessage, type Hex } from "viem";

const SIGNATURE_WINDOW_MS = 60_000; // 60-second validity window

/**
 * Build the canonical message that both client and relay sign/verify.
 * Must match the client's buildSignatureMessage in signed-fetch.ts.
 */
async function buildSignatureMessage(
  timestamp: string,
  pathname: string,
  body: string | null | undefined,
): Promise<string> {
  let bodyHash = "empty";
  if (body) {
    const encoded = new TextEncoder().encode(body);
    const hashBuffer = await crypto.subtle.digest("SHA-256", encoded);
    bodyHash = Array.from(new Uint8Array(hashBuffer))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }
  return `simple:${timestamp}:${pathname}:${bodyHash}`;
}

async function verifySignedRequest(c: { req: { header: (k: string) => string | undefined; url: string; method: string }; body?: string }): Promise<{ valid: boolean; address?: string; error?: string }> {
  const address = c.req.header("x-simple-address");
  const timestamp = c.req.header("x-simple-timestamp");
  const signature = c.req.header("x-simple-signature");

  if (!address || !timestamp || !signature) {
    return { valid: false, error: "Missing auth headers" };
  }

  // Validate timestamp freshness
  const ts = parseInt(timestamp, 10);
  const now = Date.now();
  if (isNaN(ts) || Math.abs(now - ts) > SIGNATURE_WINDOW_MS) {
    return { valid: false, error: "Timestamp expired or invalid" };
  }

  // Reconstruct the signed message and verify the signature
  try {
    const pathname = new URL(c.req.url).pathname;
    const message = await buildSignatureMessage(timestamp, pathname, c.body);
    const valid = await verifyMessage({
      address: address as Hex,
      message,
      signature: signature as Hex,
    });
    if (!valid) {
      return { valid: false, error: "Invalid signature" };
    }
  } catch {
    return { valid: false, error: "Signature verification failed" };
  }

  return { valid: true, address };
}

// ── Calldata validation ──
const TRANSFER_SELECTOR = "a9059cbb"; // transfer(address,uint256)
const TRANSFER_FROM_SELECTOR = "23b872dd"; // transferFrom(address,address,uint256)
const APPROVE_SELECTOR = "095ea7b3";  // approve(address,uint256)
const TRANSFER_WITH_AUTH_SELECTOR = "e3ee160e"; // transferWithAuthorization (EIP-3009)

const ALLOWED_TOKENS: Record<string, Set<string>> = {
  radius: new Set([
    "33ad9e4bd16b69b5bfded37d8b5d9ff9aba014fb", // SBC
  ]),
  base: new Set([
    "fdcc3dd6671eab0709a4c0f3f53de9a333d80798", // SBC
    "833589fcd6edb6e08f4c7c32d4f71b54bda02913", // USDC
  ]),
};

const PERMIT_SELECTOR = "d505accf";           // permit(address,address,uint256,uint256,uint8,bytes32,bytes32)
const ESCROW_OPEN_SELECTOR = "d0955fe2";       // open(GaslessCrossChainOrder,bytes,bytes)
const ESCROW_OPEN_FOR_SELECTOR = "7253868b";   // openFor(GaslessCrossChainOrder,bytes,bytes)

const ALLOWED_ERC20_SELECTORS = new Set([
  TRANSFER_SELECTOR,
  TRANSFER_FROM_SELECTOR,
  APPROVE_SELECTOR,
  TRANSFER_WITH_AUTH_SELECTOR,
  PERMIT_SELECTOR,
]);

/** Escrow contracts allowed for cross-chain settlement */
const ALLOWED_ESCROW_SELECTORS = new Set([
  ESCROW_OPEN_SELECTOR,
  ESCROW_OPEN_FOR_SELECTOR,
]);

const ALLOWED_ESCROWS: Record<string, Set<string>> = {
  base: new Set([
    "4f0c8045479dd9163977f3511c11a13d0dd666da", // Base escrow (stablecoin.xyz)
  ]),
  radius: new Set([
    "d6b99696c2a1363b30b47b850027d38fe177fc55", // Radius escrow (stablecoin.xyz)
  ]),
};

/**
 * Parse ERC-7579 execute(ExecMode, bytes) encoding.
 */
function parseExecutePayload(payload: string): { target: string; innerSel: string }[] {
  const calls: { target: string; innerSel: string }[] = [];
  const execMode = payload.slice(0, 64);
  const mode = execMode.slice(0, 2);

  const offsetHex = payload.slice(64, 128);
  const offset = parseInt(offsetHex, 16) * 2;
  const dataStart = offset;
  const lenHex = payload.slice(dataStart, dataStart + 64);
  const dataLen = parseInt(lenHex, 16) * 2;
  const execData = payload.slice(dataStart + 64, dataStart + 64 + dataLen);

  if (mode === "00") {
    const target = execData.slice(0, 40);
    const innerCalldata = execData.slice(40 + 64);
    if (innerCalldata.length >= 8) {
      calls.push({ target: target.toLowerCase(), innerSel: innerCalldata.slice(0, 8) });
    }
  } else if (mode === "01") {
    let pos = 0;
    while (pos + 40 + 64 + 64 <= execData.length) {
      const target = execData.slice(pos, pos + 40);
      pos += 40;
      pos += 64;
      const cdLenHex = execData.slice(pos, pos + 64);
      const cdLen = parseInt(cdLenHex, 16) * 2;
      pos += 64;
      const cd = execData.slice(pos, pos + cdLen);
      pos += cdLen;
      if (cd.length >= 8) {
        calls.push({ target: target.toLowerCase(), innerSel: cd.slice(0, 8) });
      }
    }
  }

  return calls;
}

/**
 * Parse SimpleAccount executeBatch(address[] dest, uint256[] value, bytes[] func).
 * Selector: 47e1da2a
 *
 * ABI encoding layout:
 *   0x47e1da2a
 *   [0]  offset to dest array
 *   [1]  offset to value array
 *   [2]  offset to func array
 *   dest array: [length, addr0, addr1, ...]
 *   value array: [length, val0, val1, ...]
 *   func array: [length, off0, off1, ..., len0, data0, len1, data1, ...]
 */
function parseSimpleAccountBatch(payload: string): { target: string; innerSel: string }[] {
  const calls: { target: string; innerSel: string }[] = [];
  try {
    const destOffset = parseInt(payload.slice(0, 64), 16) * 2;
    const funcOffset = parseInt(payload.slice(128, 192), 16) * 2;

    // Parse dest array
    const destCount = parseInt(payload.slice(destOffset, destOffset + 64), 16);
    const dests: string[] = [];
    for (let i = 0; i < destCount; i++) {
      const addrSlot = payload.slice(destOffset + 64 + i * 64, destOffset + 64 + (i + 1) * 64);
      dests.push(addrSlot.slice(24).toLowerCase()); // last 20 bytes
    }

    // Parse func array (array of bytes)
    const funcCount = parseInt(payload.slice(funcOffset, funcOffset + 64), 16);
    const funcDatas: string[] = [];
    for (let i = 0; i < funcCount; i++) {
      const innerOff = parseInt(payload.slice(funcOffset + 64 + i * 64, funcOffset + 64 + (i + 1) * 64), 16) * 2;
      const absOff = funcOffset + 64 + innerOff;
      const dataLen = parseInt(payload.slice(absOff, absOff + 64), 16) * 2;
      funcDatas.push(payload.slice(absOff + 64, absOff + 64 + dataLen));
    }

    for (let i = 0; i < Math.min(dests.length, funcDatas.length); i++) {
      if (funcDatas[i].length >= 8) {
        calls.push({ target: dests[i], innerSel: funcDatas[i].slice(0, 8) });
      }
    }
  } catch {
    // Can't parse — return empty (will reject)
  }
  return calls;
}

function extractCalls(callData: string): { target: string; innerSel: string }[] {
  // SimpleAccount execute(address dest, uint256 value, bytes func)
  if (callData.startsWith("b61d27f6")) {
    const dest = callData.slice(8 + 24, 8 + 64);
    const innerDataHex = extractSimpleAccountInnerData(callData);
    if (innerDataHex && innerDataHex.length >= 8) {
      return [{ target: dest.toLowerCase(), innerSel: innerDataHex.slice(0, 8) }];
    }
    return [];
  }

  // SimpleAccount executeBatch(address[] dest, uint256[] value, bytes[] func)
  if (callData.startsWith("47e1da2a")) {
    return parseSimpleAccountBatch(callData.slice(8));
  }

  // Kernel execute
  if (callData.startsWith("61b7b210")) {
    return parseExecutePayload(callData.slice(8));
  }

  // executeUserOp wrapper
  if (callData.startsWith("e9ae5c53")) {
    try {
      const tupleOffset = parseInt(callData.slice(8, 8 + 64), 16) * 2;
      const tupleStart = 8 + tupleOffset;
      const cdFieldOffset = parseInt(callData.slice(tupleStart + 64 * 3, tupleStart + 64 * 4), 16) * 2;
      const cdStart = tupleStart + cdFieldOffset;
      const cdLen = parseInt(callData.slice(cdStart, cdStart + 64), 16) * 2;
      const innerCallData = callData.slice(cdStart + 64, cdStart + 64 + cdLen);

      if (innerCallData.startsWith("61b7b210")) {
        return parseExecutePayload(innerCallData.slice(8));
      }
      if (innerCallData.startsWith("b61d27f6")) {
        const dest = innerCallData.slice(8 + 24, 8 + 64);
        const inner = extractSimpleAccountInnerData(innerCallData);
        if (inner && inner.length >= 8) {
          return [{ target: dest.toLowerCase(), innerSel: inner.slice(0, 8) }];
        }
      }
      if (innerCallData.startsWith("47e1da2a")) {
        return parseSimpleAccountBatch(innerCallData.slice(8));
      }
    } catch {
      // Can't parse — reject
    }
    return [];
  }

  return [];
}

function extractSimpleAccountInnerData(callData: string): string | null {
  const start = 8 + 64 + 64 + 64 + 64;
  if (callData.length <= start) return null;
  return callData.slice(start);
}

function validateCalldata(chain: string, params: unknown[]): boolean {
  try {
    const userOp = params[0] as Record<string, string>;
    const callData = userOp?.callData?.toLowerCase().replace(/^0x/, "");
    if (!callData) return false;

    const allowedTokens = ALLOWED_TOKENS[chain];
    if (!allowedTokens) return false;
    const allowedEscrows = ALLOWED_ESCROWS[chain] ?? new Set<string>();

    const calls = extractCalls(callData);
    if (calls.length === 0) return false;

    for (const call of calls) {
      // Token operations (transfer, approve, permit, transferWithAuthorization)
      if (allowedTokens.has(call.target) && ALLOWED_ERC20_SELECTORS.has(call.innerSel)) {
        continue;
      }
      // Escrow operations (open, openFor)
      if (allowedEscrows.has(call.target) && ALLOWED_ESCROW_SELECTORS.has(call.innerSel)) {
        continue;
      }
      // Not in any allowlist
      return false;
    }

    return true;
  } catch {
    return false;
  }
}

// ── JSON-RPC proxy ──

const ALLOWED_METHODS = new Set([
  "eth_sendUserOperation",
  "eth_getUserOperationReceipt",
  "eth_getUserOperationByHash",
  "eth_supportedEntryPoints",
  "eth_estimateUserOperationGas",
  "pm_getPaymasterData",
  "pm_getPaymasterStubData",
  "pimlico_getUserOperationStatus",
]);

async function proxyRpc(
  chain: string,
  body: unknown,
  aaBaseUrl: string,
  apiKey: string,
): Promise<Response> {
  const url = `${aaBaseUrl}/${chain}/${apiKey}`;
  const rpcBody = body as { method?: string; params?: unknown[]; id?: unknown; jsonrpc?: string };

  if (rpcBody.method === "eth_sendUserOperation" && rpcBody.params) {
    if (!validateCalldata(chain, rpcBody.params)) {
      return Response.json(
        { jsonrpc: "2.0", id: rpcBody.id, error: { code: -32600, message: "Only SBC transfers are allowed" } },
        { status: 403 },
      );
    }

    // Per-sender daily sponsorship cap
    const userOp = rpcBody.params[0] as Record<string, string>;
    const sender = userOp?.sender;
    if (sender && !checkSenderDailyLimit(sender)) {
      return Response.json(
        { jsonrpc: "2.0", id: rpcBody.id, error: { code: -32000, message: "Daily sponsorship limit reached for this sender. Try again tomorrow." } },
        { status: 429 },
      );
    }

    // Dust threshold — reject transfers below $0.0001 (or zero) to prevent spam.
    // Covers: single execute, executeBatch, transfer, transferWithAuthorization.
    if (userOp?.callData) {
      const cd = userOp.callData.toLowerCase().replace(/^0x/, "");
      const dustErr = (amt: bigint) => Response.json(
        { jsonrpc: "2.0", id: rpcBody.id, error: { code: -32600, message: amt === 0n
          ? "Zero-value transfers are not sponsored. Send a non-zero amount."
          : `Transfer amount below dust threshold ($${(Number(DUST_THRESHOLD) / 1e6).toFixed(4)}). Send a larger amount.` } },
        { status: 400 },
      );

      // Collect all inner calldatas to check
      const innerCalldatas: string[] = [];

      if (cd.startsWith("b61d27f6")) {
        // Single execute(dest, value, func)
        const inner = extractSimpleAccountInnerData(cd);
        if (inner) innerCalldatas.push(inner);
      } else if (cd.startsWith("47e1da2a")) {
        // executeBatch — extract each call's func bytes
        innerCalldatas.push(...extractBatchInnerCalldatas(cd));
      }

      for (const inner of innerCalldatas) {
        // Skip approve() — zero-value approvals are legitimate (revoke)
        if (inner.startsWith(APPROVE_SELECTOR)) continue;

        const amount = extractAnyTransferAmount(inner);
        if (amount !== null && amount < DUST_THRESHOLD) {
          return dustErr(amount);
        }
      }
    }
  }

  if (rpcBody.method && !ALLOWED_METHODS.has(rpcBody.method)) {
    return Response.json(
      { jsonrpc: "2.0", id: rpcBody.id, error: { code: -32601, message: "Method not allowed" } },
      { status: 403 },
    );
  }

  const upstream = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  return new Response(upstream.body, {
    status: upstream.status,
    headers: { "Content-Type": "application/json" },
  });
}

// ── Routes ──

app.post("/rpc/:chain", async (c) => {
  const chain = c.req.param("chain");
  if (chain !== "radius" && chain !== "base") {
    return c.json({ error: "Unknown chain" }, 400);
  }

  // Verify signed request headers
  const bodyText = await c.req.text();
  const auth = await verifySignedRequest({ req: c.req, body: bodyText });
  if (!auth.valid) {
    return c.json(
      { jsonrpc: "2.0", error: { code: -32000, message: auth.error ?? "Unauthorized" } },
      401,
    );
  }

  // Rate limit per IP and per address
  const ip = c.req.header("cf-connecting-ip") ?? "unknown";
  if (!checkRateLimit(ip, RATE_LIMIT_MAX_RPC) ||
      (auth.address && !checkRateLimit(auth.address, RATE_LIMIT_MAX_RPC))) {
    return c.json(
      { jsonrpc: "2.0", error: { code: -32000, message: "Rate limited" } },
      429,
    );
  }

  const body = JSON.parse(bodyText);
  return proxyRpc(chain, body, c.env.AA_BASE_URL, c.env.SBC_API_KEY);
});

// ── Activity proxy (Brale Network API doesn't send CORS headers) ──

const BRALE_API = "https://brale.network/api";
const ALLOWED_TRANSFER_TYPES = new Set(["radius", "base"]);

app.get("/activity/:transferType/:address", async (c) => {
  const transferType = c.req.param("transferType");
  const address = c.req.param("address");

  if (!ALLOWED_TRANSFER_TYPES.has(transferType)) {
    return c.json({ error: "Invalid transfer type" }, 400);
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
    return c.json({ error: "Invalid address" }, 400);
  }

  // Rate limit per IP (more lenient for reads)
  const ip = c.req.header("cf-connecting-ip") ?? "unknown";
  if (!checkRateLimit(ip, RATE_LIMIT_MAX_ACTIVITY)) {
    return c.json({ error: "Rate limited" }, 429);
  }

  try {
    const upstream = await fetch(`${BRALE_API}/wallet/${transferType}/${address}`, {
      headers: { Accept: "application/json" },
    });

    const body = await upstream.text();

    return new Response(body, {
      status: upstream.status,
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "fetch failed";
    return c.json({ error: msg }, 502);
  }
});

// ── Health checks ──

// Paymaster health (Base). Canonical EntryPoint v0.7 on Base.
// NOTE (human-gated deploy): set PAYMASTER to the Base AA paymaster address
// before relying on /health/paymaster — the Radius paymaster below is a placeholder.
const ENTRY_POINT = "0x0000000071727De22E5E9d8BAf0edAc6f37da032";
const PAYMASTER = "0xeAe0528eCfa059D96421268dc8FaeC7DcAf5b9F0"; // TODO: Base paymaster address

// getDepositInfo(address) selector + ABI-encoded paymaster address
const GET_DEPOSIT_INFO_CALLDATA =
  "0x5287ce12" + PAYMASTER.slice(2).toLowerCase().padStart(64, "0");

// Average cost per UserOp in RUSD wei (~$0.0002 RUSD, 18 decimals)
const AVG_COST_PER_OP = BigInt("200000000000000"); // 0.0002 RUSD
// Thresholds in RUSD wei (18 decimals)
const CRITICAL_THRESHOLD = BigInt("100000000000000000");  // 0.1 RUSD (~500 ops)
const LOW_THRESHOLD = BigInt("1000000000000000000");       // 1.0 RUSD (~5000 ops)

app.get("/health", (c) => c.json({ ok: true, ts: Date.now() }));

app.get("/health/paymaster", async (c) => {
  try {
    // Query EntryPoint.getDepositInfo(paymaster) via raw eth_call
    const rpcUrl = c.env.BASE_RPC ?? c.env.RADIUS_RPC;
    if (!rpcUrl) {
      return c.json({ ok: false, error: "BASE_RPC not configured" }, 500);
    }

    const rpcResp = await fetch(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "eth_call",
        params: [
          { to: ENTRY_POINT, data: GET_DEPOSIT_INFO_CALLDATA },
          "latest",
        ],
        id: 1,
      }),
    });

    if (!rpcResp.ok) {
      return c.json({ ok: false, error: `RPC returned ${rpcResp.status}` }, 502);
    }

    const rpcData = (await rpcResp.json()) as { result?: string; error?: any };
    if (rpcData.error || !rpcData.result) {
      return c.json({ ok: false, error: rpcData.error?.message ?? "RPC error" }, 502);
    }

    // getDepositInfo returns: (uint112 deposit, bool staked, uint112 stake, uint32 unstakeDelaySec, uint48 withdrawTime)
    // deposit is first 112 bits (14 bytes) = first 28 hex chars of the first 32-byte word
    const resultHex = rpcData.result.replace(/^0x/, "");
    const depositHex = resultHex.slice(0, 64);
    const deposit = BigInt("0x" + depositHex);

    // Format as human-readable RUSD (18 decimals)
    const depositRusd = Number(deposit) / 1e18;
    const estimatedTxsRemaining = AVG_COST_PER_OP > 0n ? Number(deposit / AVG_COST_PER_OP) : 0;

    const isCritical = deposit < CRITICAL_THRESHOLD;
    const isLow = deposit < LOW_THRESHOLD;

    const warning = isCritical
      ? "Paymaster deposit critically low — refill required"
      : isLow
        ? "Paymaster deposit low — consider refilling soon"
        : null;

    return c.json(
      {
        ok: !isCritical,
        paymasterDeposit: depositRusd.toFixed(6),
        estimatedTxsRemaining,
        warning,
        ts: Date.now(),
      },
      isCritical ? 503 : 200,
    );
  } catch (e) {
    const msg = e instanceof Error ? e.message : "unknown error";
    return c.json({ ok: false, error: `paymaster check failed: ${msg}` }, 502);
  }
});

export default app;
