/**
 * Simple Auth — OAuth 2.1 Authorization Server for Simple Wallet MCP.
 *
 * Users connect their Simple wallet (EIP-6963), sign a message proving ownership,
 * and the token carries their wallet address to every MCP tool call.
 *
 * Uses @cloudflare/workers-oauth-provider with the split auth/resource pattern:
 * - This Worker: authorization server (issues tokens)
 * - simple-mcp Worker: resource server (validates tokens, serves tools)
 */
import {
  OAuthAuthorizationServer,
  AuthorizationError,
  type AuthRequest,
  type CompleteAuthorizationOptions,
} from "@cloudflare/workers-oauth-provider";
import { WorkerEntrypoint } from "cloudflare:workers";
import { verifyWalletOwnership } from "./ownership.js";

export interface Env {
  OAUTH_KV: KVNamespace;
  ISSUER: string;
  MCP_SERVER_URL: string;
  /** Radius RPC used to derive a counterfactual Smart Account from an EOA. */
  RADIUS_RPC?: string;
}

export interface AuthProps {
  /** User-facing wallet address (the Smart Account). */
  walletAddress: string;
  /** Signing key address (EOA). Lighthouse derives the SA from this. */
  eoa: string;
}

const SCOPES = ["mcp:read", "mcp:send", "mcp:admin", "offline_access"];

/** SimpleAccount factory on Radius (counterfactual SA derivation). */
const FACTORY = "0x7d8fB3E53d345601a02C3214e314f28668510b03" as const;
const DEFAULT_RADIUS_RPC = "https://rpc.radiustech.xyz";

/**
 * Derive the counterfactual SimpleAccount (Smart Account) address for an EOA
 * via the factory's `getAddress(owner, salt=0)`. Does not deploy anything.
 */
async function deriveSmartAccount(eoa: string, env: Env): Promise<string> {
  const { createPublicClient, http, parseAbi } = await import("viem");
  const client = createPublicClient({
    transport: http(env.RADIUS_RPC || DEFAULT_RADIUS_RPC),
  });
  const abi = parseAbi([
    "function getAddress(address owner, uint256 salt) view returns (address)",
  ]);
  const sa = (await client.readContract({
    address: FACTORY as `0x${string}`,
    abi,
    functionName: "getAddress",
    args: [eoa as `0x${string}`, 0n],
  })) as string;
  return sa;
}

const authorizationServer = new OAuthAuthorizationServer<Env>({
  issuer: "https://auth.superdupersimple.com",
  resources: ["https://mcp.superdupersimple.com/mcp"],
  scopesSupported: SCOPES,
  clientIdMetadataDocumentEnabled: true,
  clientRegistrationEndpoint: "/oauth/register",
});

/** Known first-party client names that display as verified */
const VERIFIED_CLIENTS = new Set([
  "cursor",
  "claude",
  "chatgpt",
  "simple wallet",
  "simple",
]);

function consentPage(
  clientName: string,
  scopes: string[],
  handle: string,
  consentHeaders: Headers,
  redirectUri?: string,
): Response {
  const scopeDescriptions: Record<string, string> = {
    "mcp:read": "View your balance, grants, and reports",
    "mcp:send": "Send money and submit reports on your behalf",
    "mcp:admin": "Manage escrow, grants, and approve reports",
    "offline_access": "Stay connected between sessions",
  };

  const scopeList = scopes
    .filter((s) => s !== "offline_access")
    .map((s) => scopeDescriptions[s] || s)
    .map((s) => `<li>${s}</li>`)
    .join("\n");

  const isVerified = VERIFIED_CLIENTS.has(clientName.toLowerCase().trim());
  const escapedName = clientName.replace(/</g, "&lt;").replace(/>/g, "&gt;").slice(0, 40);
  const verifiedBadge = isVerified
    ? '<span style="display:inline-flex;align-items:center;gap:3px;color:#16a34a;font-size:12px;font-weight:500;vertical-align:middle"> ✓ verified</span>'
    : '<span style="display:inline-flex;align-items:center;gap:3px;color:#d97706;font-size:12px;font-weight:500;vertical-align:middle"> ⚠ unverified</span>';
  let redirectHost = "";
  try { if (redirectUri) redirectHost = new URL(redirectUri).host; } catch {}
  const redirectNote = redirectHost ? ` Redirects to <strong>${redirectHost.replace(/</g, "&lt;")}</strong>.` : "";
  const unverifiedWarning = isVerified ? "" : `
    <div style="background:#fef3c7;border:1px solid #fbbf24;border-radius:8px;padding:12px;margin-bottom:16px;font-size:13px;color:#92400e;line-height:1.5">
      <strong>Unverified app.</strong> "${escapedName}" is a self-registered name.${redirectNote} Only approve if you trust this application.
    </div>`;

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Simple — Authorize</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #fff;
      color: #111;
      display: flex;
      justify-content: center;
      align-items: center;
      min-height: 100vh;
      padding: 24px;
    }
    .card {
      max-width: 420px;
      width: 100%;
      border: 1px solid #e5e5e5;
      border-radius: 16px;
      padding: 32px;
    }
    .logo {
      width: 48px;
      height: 48px;
      background: #22c55e;
      border-radius: 12px;
      display: flex;
      align-items: center;
      justify-content: center;
      color: #fff;
      font-size: 28px;
      font-weight: 500;
      margin-bottom: 24px;
    }
    h1 { font-size: 20px; font-weight: 600; margin-bottom: 8px; }
    .subtitle { color: #666; font-size: 14px; margin-bottom: 24px; }
    .client-name { font-weight: 600; color: #111; }
    .permissions { margin-bottom: 24px; }
    .permissions h2 { font-size: 14px; font-weight: 500; color: #666; margin-bottom: 8px; text-transform: uppercase; letter-spacing: 0.5px; }
    .permissions ul { list-style: none; }
    .permissions li {
      padding: 10px 0;
      border-bottom: 1px solid #f0f0f0;
      font-size: 15px;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .permissions li::before { content: "\\2713"; color: #22c55e; font-weight: bold; }
    .wallet-section { margin-bottom: 24px; }
    .wallet-section label { display: block; font-size: 13px; color: #666; margin-bottom: 6px; }
    #walletDisplay {
      width: 100%;
      padding: 12px;
      border: 1px solid #e5e5e5;
      border-radius: 8px;
      font-family: monospace;
      font-size: 13px;
      background: #fafafa;
      color: #666;
      min-height: 42px;
      display: flex;
      align-items: center;
    }
    .btn {
      width: 100%;
      padding: 14px;
      border: none;
      border-radius: 10px;
      font-size: 16px;
      font-weight: 600;
      cursor: pointer;
      margin-bottom: 8px;
      transition: opacity 0.15s;
    }
    .btn:hover { opacity: 0.85; }
    .btn:disabled { opacity: 0.4; cursor: not-allowed; }
    .btn-primary { background: #111; color: #fff; }
    .btn-secondary { background: #f5f5f5; color: #666; }
    .status { font-size: 13px; color: #666; text-align: center; margin-top: 12px; min-height: 20px; }
    .error { color: #dc2626; }
    .browser-fallback {
      display: none;
      margin-top: 16px;
      padding: 16px;
      background: #fef3c7;
      border: 1px solid #f59e0b;
      border-radius: 10px;
      text-align: center;
    }
    .browser-fallback p { font-size: 13px; color: #92400e; margin: 0 0 10px 0; line-height: 1.5; }
    .browser-fallback .btn { margin: 4px; font-size: 14px; padding: 10px 20px; }
    .btn-browser { background: #f59e0b; color: #fff; }
    .copy-toast { font-size: 12px; color: #16a34a; display: none; margin-top: 6px; }
  </style>
</head>
<body>
  <div class="card">
    <div class="logo">$</div>
    <h1>Authorize access</h1>
    <p class="subtitle"><span class="client-name">${escapedName}</span>${verifiedBadge} wants to use your Simple wallet</p>
    ${unverifiedWarning}
    <div class="permissions">
      <h2>Permissions</h2>
      <ul>${scopeList}</ul>
    </div>

    <div class="wallet-section">
      <label>Connected wallet</label>
      <div id="walletDisplay">Not connected</div>
    </div>

    <button id="connectBtn" class="btn btn-primary">Connect Wallet</button>
    <button id="approveBtn" class="btn btn-primary" disabled style="display:none">Approve</button>
    <button id="denyBtn" class="btn btn-secondary">Deny</button>

    <div id="status" class="status"></div>

    <div id="browserFallback" class="browser-fallback">
      <p><strong>No wallet extension found.</strong><br>
      Open this page in Chrome or Safari where your Simple wallet is installed.</p>
      <button class="btn btn-browser" onclick="navigator.clipboard.writeText(window.location.href).then(()=>{document.getElementById('copyToast').style.display='block'})">Copy Link</button>
      <div id="copyToast" class="copy-toast">✓ Copied! Paste in your browser.</div>
    </div>
  </div>

  <form id="approveForm" method="POST" action="/authorize/callback" style="display:none">
    <input type="hidden" name="handle" value="${handle}">
    <input type="hidden" name="walletAddress" id="walletAddressInput">
    <input type="hidden" name="signature" id="signatureInput">
    <input type="hidden" name="signedMessage" id="signedMessageInput">
    <input type="hidden" name="action" value="approve">
  </form>
  <form id="denyForm" method="POST" action="/authorize/callback" style="display:none">
    <input type="hidden" name="handle" value="${handle}">
    <input type="hidden" name="action" value="deny">
  </form>

  <script>
    let provider = null;
    let walletAddress = null;

    // EIP-6963: discover injected wallets
    // The listener stays active — extensions can announce at any time
    // Prefer the Simple wallet; fall back to any other provider
    const providers = [];
    window.addEventListener("eip6963:announceProvider", (e) => {
      const info = e.detail.info || {};
      const p = e.detail.provider;
      providers.push({ info, provider: p });

      // Prefer Simple wallet by rdns or name
      const isSimple = info.rdns === "xyz.simple.wallet" || (info.name || "").toLowerCase().includes("simple");
      if (isSimple || !provider) {
        provider = p;
        document.getElementById("status").textContent = "Wallet detected: " + (info.name || "wallet");
        document.getElementById("connectBtn").style.display = "block";
        document.getElementById("browserFallback").style.display = "none";
      }
    });

    // Dispatch request immediately and retry — the extension's inpage.js
    // loads asynchronously and may not be ready on the first dispatch
    window.dispatchEvent(new Event("eip6963:requestProvider"));
    setTimeout(() => window.dispatchEvent(new Event("eip6963:requestProvider")), 200);
    setTimeout(() => window.dispatchEvent(new Event("eip6963:requestProvider")), 500);
    setTimeout(() => window.dispatchEvent(new Event("eip6963:requestProvider")), 1500);

    // Fallback: window.ethereum (some wallets use this instead of EIP-6963)
    // After 2s with no provider, check window.ethereum or show the browser fallback
    setTimeout(() => {
      if (!provider && window.ethereum) {
        provider = window.ethereum;
        document.getElementById("status").textContent = "Wallet detected (injected)";
      }
      if (!provider) {
        const ua = navigator.userAgent;
        const isEmbedded = /Electron|Cursor/i.test(ua);
        const hint = isEmbedded
          ? "This appears to be an embedded browser. Extensions may not be available."
          : "No wallet extension found on this page.";
        document.getElementById("status").textContent = hint;
        document.getElementById("browserFallback").style.display = "block";
        document.getElementById("connectBtn").style.display = "none";
      }
    }, 2000);

    document.getElementById("connectBtn").addEventListener("click", async () => {
      if (!provider) {
        document.getElementById("status").textContent = "No wallet available";
        document.getElementById("status").classList.add("error");
        return;
      }
      try {
        document.getElementById("status").textContent = "Connecting...";
        const accounts = await provider.request({ method: "eth_requestAccounts" });
        walletAddress = accounts[0];
        document.getElementById("walletDisplay").textContent = walletAddress;
        document.getElementById("walletAddressInput").value = walletAddress;

        // Sign authorization message — bind to consent session + timestamp (#156)
        document.getElementById("status").textContent = "Sign the message in your wallet...";
        const consentHandle = document.querySelector('input[name="handle"]').value;
        const ts = Math.floor(Date.now() / 1000);
        const message = "Simple: Authorize MCP access\\nWallet: " + walletAddress + "\\nClient: ${clientName}\\nSession: " + consentHandle.slice(0, 16) + "\\nTime: " + ts;
        // personal_sign expects [hex-encoded message, address]
        const msgHex = "0x" + Array.from(new TextEncoder().encode(message)).map(b => b.toString(16).padStart(2, "0")).join("");
        const signature = await provider.request({
          method: "personal_sign",
          params: [msgHex, walletAddress],
        });
        document.getElementById("signatureInput").value = signature;
        document.getElementById("signedMessageInput").value = message;

        // Show approve button
        document.getElementById("connectBtn").style.display = "none";
        document.getElementById("approveBtn").style.display = "block";
        document.getElementById("approveBtn").disabled = false;
        document.getElementById("status").textContent = "Wallet connected and verified. Click Approve to continue.";
      } catch (err) {
        const msg = err.message || "Connection failed";
        // Clean up common wallet provider error messages
        const display = err.code === 4001 ? "Connection rejected" :
          msg.includes("must ha") ? "No wallet accounts found. Open your Simple wallet first." :
          msg.includes("locked") ? "Wallet is locked. Open your Simple wallet and unlock it." :
          msg;
        document.getElementById("status").textContent = display;
        document.getElementById("status").classList.add("error");
      }
    });

    document.getElementById("approveBtn").addEventListener("click", () => {
      document.getElementById("approveForm").submit();
    });

    document.getElementById("denyBtn").addEventListener("click", () => {
      document.getElementById("denyForm").submit();
    });
  </script>
</body>
</html>`;

  const headers = new Headers(consentHeaders);
  headers.set("Content-Type", "text/html;charset=utf-8");
  return new Response(html, { headers });
}

async function handleAuthorize(request: Request, env: Env): Promise<Response> {
  const oauth = authorizationServer.getOAuthApi(env);

  let authRequest: AuthRequest;
  try {
    authRequest = await oauth.parseAuthRequest(request);
  } catch (error) {
    if (!(error instanceof AuthorizationError)) throw error;
    if (error.redirectTo) return Response.redirect(error.redirectTo, 302);
    return new Response(error.description, { status: 400 });
  }

  const consent = await oauth.describeConsent(authRequest);
  const { handle, headers } = await oauth.beginConsent(authRequest);

  return consentPage(
    consent.clientName,
    authRequest.scope,
    handle,
    headers,
    (authRequest as { redirectUri?: string }).redirectUri,
  );
}

async function handleAuthorizeCallback(request: Request, env: Env): Promise<Response> {
  const oauth = authorizationServer.getOAuthApi(env);
  const form = await request.formData();
  const action = form.get("action") as string;
  const handle = form.get("handle") as string;

  if (action === "deny") {
    const { headers } = await oauth.denyConsent(request, handle);
    return new Response(null, { status: 302, headers });
  }

  // Approve path
  const walletAddress = form.get("walletAddress") as string;
  const signature = form.get("signature") as string;
  const signedMessage = form.get("signedMessage") as string;

  if (!walletAddress || !signature || !signedMessage) {
    return new Response("Missing wallet address, signature, or signed message", { status: 400 });
  }

  // Validate address format
  if (!/^0x[0-9a-fA-F]{40}$/.test(walletAddress)) {
    return new Response("Invalid wallet address format", { status: 400 });
  }

  // Prove ownership (recover the EOA signer; accept connect-by-EOA or
  // connect-by-Smart-Account). Bind signature to this consent handle (#156).
  const ownership = await verifyWalletOwnership({
    walletAddress,
    signedMessage,
    signature,
    consentHandle: handle,
    deriveSA: (e) => deriveSmartAccount(e, env),
  });
  if (!ownership.ok) {
    return new Response(ownership.message, { status: ownership.status });
  }
  const { eoa, smartAccount } = ownership;

  // Approve consent (binds the handle). The OAuth SDK requires the consent
  // cookie from GET /authorize — without it, approveConsent throws. (#150)
  let approved;
  try {
    approved = await oauth.approveConsent(request, handle);
  } catch {
    return new Response(
      "Consent session expired or missing. Please restart the authorization flow by visiting the original authorize URL.",
      { status: 400, headers: { "Content-Type": "text/plain" } },
    );
  }

  // Complete authorization. `eoa` is the signer (lighthouse derives the SA from
  // it for sends/balance); `walletAddress` is the user-facing Smart Account.
  let redirectTo: string;
  try {
    ({ redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: eoa,
      metadata: { label: `Simple Wallet ${smartAccount.slice(0, 6)}...${smartAccount.slice(-4)}` },
      scope: approved.request.scope.filter((s: string) => SCOPES.includes(s)),
      props: {
        walletAddress: smartAccount,
        eoa,
      } as AuthProps,
    } as CompleteAuthorizationOptions));
  } catch {
    return new Response(
      "Authorization failed. The consent session may have expired. Please restart the flow.",
      { status: 400, headers: { "Content-Type": "text/plain" } },
    );
  }

  const responseHeaders = new Headers(approved.headers);
  responseHeaders.set("Location", redirectTo);
  return new Response(null, { status: 302, headers: responseHeaders });
}

export default class AuthServer extends WorkerEntrypoint<Env> {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/authorize" && request.method === "GET") {
      return handleAuthorize(request, this.env);
    }

    if (url.pathname === "/authorize/callback" && request.method === "POST") {
      return handleAuthorizeCallback(request, this.env);
    }

    // Augment AS metadata with an agent_auth block (WorkOS AUTH.md / agent registration)
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      const res = await authorizationServer.fetch(request, this.env, this.ctx);
      let meta: Record<string, unknown> = {};
      try { meta = await res.clone().json(); } catch { /* fall back to library response */ }
      if (meta && typeof meta === "object" && Object.keys(meta).length > 0) {
        meta.agent_auth = {
          register_uri: "https://auth.superdupersimple.com/oauth/register",
          identity_types: ["oauth_client", "wallet_eoa"],
          credential_types: ["client_secret_basic", "none", "eip191_signature"],
          scopes_supported: SCOPES,
          documentation: "https://superdupersimple.com/auth.md",
          revocation_uri: "https://auth.superdupersimple.com/oauth/revoke",
        };
        return new Response(JSON.stringify(meta), {
          headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=300" },
        });
      }
      return res;
    }

    // Library handles: /oauth/token, /oauth/register, /.well-known/oauth-authorization-server
    return authorizationServer.fetch(request, this.env, this.ctx);
  }

  validateToken(resource: string, token: string) {
    return authorizationServer.validateToken(resource, token, this.env);
  }
}
