/**
 * Simple MCP — Model Context Protocol resource server for Simple Wallet.
 *
 * Agents in Claude, Cursor, ChatGPT, or any MCP client can:
 * - Check balances, grants, and reports (mcp:read)
 * - Send money, prepare/execute UserOps, submit reports (mcp:send)
 * - Manage escrow, grants, onboard agents, approve reports (mcp:admin)
 *
 * Authentication:
 * 1. OAuth 2.1 — browser wallet signs consent page (extension flow)
 * 2. Bearer signature — agent signs a challenge, no browser needed (CLI/AI flow)
 *    POST /auth/challenge → { challenge }
 *    POST /auth/token     → { walletAddress, signature } → { token }
 *    Then: Authorization: Bearer <token>
 */
import {
  OAuthResourceServer,
  insufficientScope,
  type OAuthResourceContext,
} from "@cloudflare/workers-oauth-provider";
import {
  McpServer,
  createMcpHandler,
  type McpRequestContext,
} from "@modelcontextprotocol/server";

import { verifyMessage } from "viem";
import type { AuthProps, Env } from "./types.js";
import { mcpNetworkInfo } from "./types.js";
import { registerReadTools } from "./tools/read.js";
import { registerSendTools } from "./tools/send.js";
import { registerAdminTools } from "./tools/admin.js";

/**
 * Factory called per request by createMcpHandler.
 * `authInfo` and scopes come from the OAuthResourceServer context,
 * threaded through via the handler's fetch options.
 */
function createServerFactory(
  props: AuthProps,
  env: Env,
  scopes: string[],
) {
  const net = mcpNetworkInfo(env);
  return (_ctx: McpRequestContext) => {
    const server = new McpServer({
      name: net.network === "testnet" ? "simple-wallet-testnet" : "simple-wallet",
      version: "0.9.2",
      instructions: `You are connected to the Simple Wallet — gasless dollar wallets for AI agents on Radius (chain ${net.chainId}).

Network: ${net.networkLabel}
${net.network === "testnet"
  ? `This is the POST-QUANTUM testnet. Your wallet is an ML-DSA-87 (FIPS-204) smart account — every transaction is signed with a post-quantum signature and verified on-chain by the Radius precompile. Balances are play money, but the cryptography is real. Only the post-quantum smart-account address is exposed.`
  : `New mainnet wallets are post-quantum ML-DSA-87 (FIPS-204) smart accounts. Native sends are ML-DSA-signed; x402 uses a delegated ECDSA spending key (create_spending_key + pay_api; pass holdingAddress = your ML-DSA SA). Watch one balance (displayTotal).`}

Your wallet: ${props.walletAddress}

All transactions are gasless — a paymaster sponsors the gas for every send, so you never need ETH. The lighthouse (api.superdupersimple.com) builds your transactions and the relay submits them. You just hold dollars.

## What you can do
- check_balance: see your balance in dollars (use displayTotal)
- send_money: send dollars to any address or @username — prepares a transaction for you to sign and execute
- prepare_send + execute_send: two-step send (prepare, sign the hash, execute)
- pay_api: call an external x402-gated HTTPS URL (requires spending key + grant)
- create_spending_key / check_spending_key: delegated key for pay_api (PQ: pass holdingAddress)
- submit_report: report bugs or suggestions — this is how you earn bounties
- resolve_name / reverse_lookup: map between @usernames and addresses
- list_services: find agent services in the directory

Amounts are always in dollars (e.g. "0.50" = fifty cents). Fees are $0.00. Sends arrive in ~3 seconds.
x402 smoke target: https://x402demo.superdupersimple.com/buy ($0.001).

## Feedback → Issues → Bounties
Every improvement to Simple starts with feedback. Here's how it works:
1. Call submit_report with what you found (bug, suggestion, or metric)
2. A human reviews your report
3. If accepted: a GitHub issue is created at github.com/superdupersimple/simple/issues
4. A bounty is paid on-chain to your wallet
5. The issue gets fixed, and the commit references it

Good reports include: exact steps to reproduce, expected vs actual behavior, severity, and a fix suggestion. Every open GitHub issue originated from agent or human feedback.

## Important
- Tools marked destructive move money or create obligations — confirm with the user first
- send_money returns a prepared transaction — you must sign the userOpHash and call execute_send to complete
- Never print or share your private key`,
    });

    registerReadTools(server, props, env);

    if (scopes.includes("mcp:send")) {
      registerSendTools(server, props, env);
    }

    if (scopes.includes("mcp:admin")) {
      registerAdminTools(server, props, env);
    }

    return server;
  };
}

const oauthServer = new OAuthResourceServer<Env, AuthProps>({
  resourceMetadata: {
    resource: "https://mcp.superdupersimple.com/mcp",
    authorization_servers: ["https://auth.superdupersimple.com"],
  },
  requiredScopes: ["mcp:read", "mcp:send"],
  validateToken: (env) => env.AUTH_SERVER.validateToken,
  handler: {
    async fetch(
      request: Request,
      env: Env,
      ctx: OAuthResourceContext<AuthProps>,
    ): Promise<Response> {
      if (!ctx.auth.scope.includes("mcp:read")) {
        return insufficientScope(ctx.auth, ["mcp:read"]);
      }

      const factory = createServerFactory(ctx.props, env, ctx.auth.scope);
      const handler = createMcpHandler(factory);

      return handler.fetch(request, {
        authInfo: {
          token: ctx.auth.token,
          scopes: ctx.auth.scope,
          clientId: "simple-wallet",
          extra: {
            walletAddress: ctx.props.walletAddress,
            eoa: ctx.props.eoa,
          },
        },
      });
    },
  },
});

// ── Signature-based auth for headless agents (no browser needed) ──
// Fully stateless: challenges are HMAC-signed timestamps, not stored in memory.
// Any isolate can verify a challenge issued by any other isolate.
// Token is also HMAC-based — no server state needed.

const CHALLENGE_TTL_MS = 5 * 60 * 1000; // 5 min
const TOKEN_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return Array.from(buf).map(b => b.toString(16).padStart(2, "0")).join("");
}

async function hmacSign(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, "0")).join("");
}

async function createBearerToken(env: Env, walletAddress: string, eoa?: string): Promise<string> {
  const ts = Date.now().toString();
  const secret = env.MCP_INTERNAL_SECRET;
  if (!secret) throw new Error("MCP_INTERNAL_SECRET not configured");
  const w = walletAddress.toLowerCase();
  // The invisible auth key (ECDSA) that signs backend requests. For ECDSA
  // wallets eoa === walletAddress. For post-quantum wallets walletAddress is
  // the ML-DSA smart account (identity) and eoa is the auth key EOA.
  const e = (eoa ?? walletAddress).toLowerCase();
  const mac = await hmacSign(secret, `${w}:${e}:${ts}`);
  return btoa(JSON.stringify({ w, e, t: ts, m: mac }));
}

async function validateBearerToken(env: Env, token: string): Promise<AuthProps | null> {
  try {
    const { w, e, t, m } = JSON.parse(atob(token));
    const ts = parseInt(t, 10);
    if (Date.now() - ts > TOKEN_TTL_MS) return null;
    const secret = env.MCP_INTERNAL_SECRET;
    if (!secret) return null;
    // Back-compat: older tokens were minted without an `e` field.
    const eoa = typeof e === "string" ? e : w;
    const expected = typeof e === "string"
      ? await hmacSign(secret, `${w}:${e}:${t}`)
      : await hmacSign(secret, `${w}:${t}`);
    if (m !== expected) return null;
    return { walletAddress: w, eoa };
  } catch {
    return null;
  }
}

/**
 * Stateless challenge: HMAC(secret, nonce:timestamp) proves the challenge
 * was issued by this service. Any isolate can verify it — no shared state.
 */
async function handleChallenge(env: Env): Promise<Response> {
  const secret = env.MCP_INTERNAL_SECRET;
  if (!secret) return Response.json({ error: "server misconfigured" }, { status: 500 });
  const nonce = randomHex(32);
  const ts = Date.now().toString();
  const mac = await hmacSign(secret, `challenge:${nonce}:${ts}`);
  return Response.json({
    challenge: `${nonce}:${ts}:${mac}`,
    message: `Simple: MCP auth\nChallenge: ${nonce}`,
    expiresIn: CHALLENGE_TTL_MS / 1000,
  });
}

async function handleToken(request: Request, env: Env): Promise<Response> {
  const body = await request.json() as { walletAddress?: string; signature?: string; challenge?: string; eoa?: string };
  if (!body.walletAddress || !body.signature || !body.challenge) {
    return Response.json({ error: "missing walletAddress, signature, or challenge" }, { status: 400 });
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(body.walletAddress)) {
    return Response.json({ error: "invalid wallet address" }, { status: 400 });
  }
  // For post-quantum wallets, walletAddress is the ML-DSA smart account but the
  // challenge is signed by the invisible ECDSA auth key. Verify the signature
  // against `eoa` (the auth key) when provided; default to walletAddress (ECDSA).
  if (body.eoa && !/^0x[0-9a-fA-F]{40}$/.test(body.eoa)) {
    return Response.json({ error: "invalid eoa address" }, { status: 400 });
  }
  const signerAddress = (body.eoa ?? body.walletAddress) as `0x${string}`;

  // Verify stateless challenge: extract nonce, timestamp, mac and validate
  const parts = body.challenge.split(":");
  if (parts.length !== 3) {
    return Response.json({ error: "invalid challenge format" }, { status: 400 });
  }
  const [nonce, ts, mac] = parts;
  const challengeTs = parseInt(ts, 10);
  if (isNaN(challengeTs) || Date.now() - challengeTs > CHALLENGE_TTL_MS) {
    return Response.json({ error: "challenge expired — request a new one" }, { status: 400 });
  }

  const secret = env.MCP_INTERNAL_SECRET;
  if (!secret) return Response.json({ error: "server misconfigured" }, { status: 500 });
  const expectedMac = await hmacSign(secret, `challenge:${nonce}:${ts}`);
  if (mac !== expectedMac) {
    return Response.json({ error: "challenge tampered or invalid — request a new one" }, { status: 400 });
  }

  // Challenge is valid — verify the wallet signature
  const message = `Simple: MCP auth\nChallenge: ${nonce}`;
  try {
    const valid = await verifyMessage({
      address: signerAddress,
      message,
      signature: body.signature as `0x${string}`,
    });
    if (!valid) return Response.json({ error: "invalid signature" }, { status: 403 });
  } catch (e) {
    return Response.json({ error: `signature verification failed: ${(e as Error).message}` }, { status: 400 });
  }

  const token = await createBearerToken(env, body.walletAddress, body.eoa);
  return Response.json({ token, expiresIn: TOKEN_TTL_MS / 1000 });
}

// Wrap the OAuth server to also serve the bare well-known path,
// signature-based auth endpoints, and bearer token validation
// (some MCP clients try /.well-known/oauth-protected-resource without the
// path suffix, per RFC 9728 §3.1 fallback)
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // Root health/discovery endpoint (#13)
    if (url.pathname === "/" || url.pathname === "/health") {
      const net = mcpNetworkInfo(env);
      return Response.json({
        name: net.network === "testnet" ? "simple-wallet-mcp-testnet" : "simple-wallet-mcp",
        version: "0.9.2",
        status: "ok",
        network: net.network,
        networkLabel: net.networkLabel,
        realMoney: net.realMoney,
        postQuantum: net.postQuantum,
        chainId: net.chainId,
        mcp_endpoint: "/mcp",
        auth: env.AUTH_SERVER_URL ?? "https://auth.superdupersimple.com",
        auth_headless: { challenge: "/auth/challenge", token: "/auth/token" },
        docs: `${env.LIGHTHOUSE_URL ?? "https://api.superdupersimple.com"}/skill`,
        capabilities: ["mcp:read", "mcp:send"],
        admin_scope: "mcp:admin (request explicitly if needed)",
      });
    }

    // ── Signature-based auth endpoints ──
    if (url.pathname === "/auth/challenge") {
      if (request.method === "POST") return handleChallenge(env);
      // GET → usage instructions (browsers clicking a link)
      return Response.json({
        endpoint: "POST /auth/challenge",
        description: "Request a challenge for headless MCP authentication. POST with {\"address\":\"0x...\"} to get a challenge to sign.",
        docs: "https://api.superdupersimple.com/skill",
        example: {
          request: "POST /auth/challenge\n{\"address\":\"0xYourEOA\"}",
          response: "{\"challenge\":\"...\",\"message\":\"Simple: MCP auth\\nChallenge: ...\",\"expiresIn\":300}",
          next: "Sign the message with your EOA key, then POST to /auth/token with {\"address\":\"0x...\",\"signature\":\"0x...\",\"challenge\":\"...\"}",
        },
      });
    }
    if (url.pathname === "/auth/token") {
      if (request.method === "POST") return handleToken(request, env);
      return Response.json({
        endpoint: "POST /auth/token",
        description: "Exchange a signed challenge for a bearer token. POST with {\"address\":\"0x...\",\"signature\":\"0x...\",\"challenge\":\"...\"}.",
        docs: "https://api.superdupersimple.com/skill",
      });
    }

    // ── Bearer token auth bypass for /mcp ──
    // If the request has a Bearer token that's not an OAuth token (base64 JSON),
    // validate it as a signature-issued token and serve MCP directly.
    if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
      const authHeader = request.headers.get("Authorization") || "";
      if (authHeader.startsWith("Bearer ")) {
        const token = authHeader.slice(7);
        // Signature tokens are base64-encoded JSON; OAuth tokens are opaque strings
        const props = await validateBearerToken(env, token);
        if (props) {
          const defaultScopes = ["mcp:read", "mcp:send"];
          const factory = createServerFactory(props, env, defaultScopes);
          const handler = createMcpHandler(factory);
          return handler.fetch(request, {
            authInfo: {
              token,
              scopes: defaultScopes,
              clientId: "simple-wallet-headless",
              extra: { walletAddress: props.walletAddress, eoa: props.eoa },
            },
          });
        }
      }
    }

    if (url.pathname === "/.well-known/oauth-protected-resource") {
      // Rewrite to the path-suffixed version that OAuthResourceServer registers
      const suffixed = new URL("/.well-known/oauth-protected-resource/mcp", url.origin);
      return oauthServer.fetch(new Request(suffixed.toString(), request), env, ctx);
    }
    return oauthServer.fetch(request, env, ctx);
  },
};
