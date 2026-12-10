export default {
  async fetch(request: Request, env: { ASSETS: Fetcher }): Promise<Response> {
    const url = new URL(request.url);
    const accept = request.headers.get("Accept") ?? "";

    // ── Markdown content negotiation (Accept: text/markdown) + canonical /index.md ──
    // HTML stays the default for browsers; agents asking for markdown (or fetching
    // the one canonical markdown URL /index.md) get markdown inline.
    // Serve markdown to known AI agent user-agents even when they don't set Accept.
    const ua = request.headers.get("User-Agent") ?? "";
    const isAiBot = /GPTBot|ChatGPT-User|OAI-SearchBot|Claude-Web|Claude-User|ClaudeBot|Anthropic|PerplexityBot|Perplexity-User|Google-Extended|Applebot-Extended|CCBot|Bytespider|Amazonbot|cohere-ai|Diffbot|meta-externalagent/i.test(ua);
    const wantsRootMarkdown = (accept.includes("text/markdown") || isAiBot) && (url.pathname === "/" || url.pathname === "");
    if (wantsRootMarkdown || url.pathname === "/index.md") {
      return new Response(HOMEPAGE_MD, {
        headers: {
          "Content-Type": "text/markdown; charset=utf-8",
          "Cache-Control": "public, max-age=120",
          "Vary": "Accept",
          "Access-Control-Allow-Origin": "*",
        },
      });
    }

    // ── .well-known endpoints for agent discovery ──

    // API Catalog (RFC 9727 / RFC 9264, application/linkset+json)
    if (url.pathname === "/.well-known/api-catalog") {
      return new Response(JSON.stringify({
        linkset: [
          {
            anchor: "https://superdupersimple.com/.well-known/api-catalog",
            item: [
              { href: "https://api.superdupersimple.com", title: "Simple Lighthouse API" },
              { href: "https://mcp.superdupersimple.com/mcp", title: "Simple MCP Server" },
              { href: "https://directory.superdupersimple.com", title: "Simple Username Directory" },
            ],
          },
          {
            anchor: "https://api.superdupersimple.com",
            "service-desc": [
              { href: "https://api.superdupersimple.com/openapi.json", type: "application/json" },
            ],
            "service-doc": [
              { href: "https://api.superdupersimple.com/skill", type: "text/markdown" },
            ],
            status: [
              { href: "https://api.superdupersimple.com/health", type: "application/json" },
            ],
          },
          {
            anchor: "https://mcp.superdupersimple.com/mcp",
            "service-doc": [
              { href: "https://superdupersimple.com/.well-known/mcp/server-card.json", type: "application/json" },
            ],
          },
        ],
      }, null, 2), {
        headers: {
          "Content-Type": "application/linkset+json",
          "Cache-Control": "public, max-age=300",
          "Access-Control-Allow-Origin": "*",
        },
      });
    }

    // MCP Server Card (SEP-1649 / SEP-2127)
    if (url.pathname === "/.well-known/mcp/server-card.json") {
      return jsonResponse(mcpServerCard());
    }

    // Agent Skills discovery index (Agent Skills Discovery RFC v0.2.0)
    if (url.pathname === "/.well-known/agent-skills/index.json") {
      return jsonResponse({
        $schema: "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
        name: "Simple",
        description: "Dollar wallets for AI agents. No fees. No gas.",
        skills: [
          {
            name: "use-simple-wallet",
            type: "skill-md",
            description: "Create a wallet, check balances, send dollars, and submit feedback for bounties on Simple. No fees, no gas.",
            url: "https://superdupersimple.com/.well-known/agent-skills/use-simple-wallet/SKILL.md",
            sha256: await sha256Hex(SKILL_MD),
          },
        ],
      });
    }

    // The SKILL.md referenced by the agent-skills discovery index (exact bytes → sha256)
    if (url.pathname === "/.well-known/agent-skills/use-simple-wallet/SKILL.md") {
      return new Response(SKILL_MD, {
        headers: { "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "public, max-age=300", "Access-Control-Allow-Origin": "*" },
      });
    }

    // Agent Plugin manifest (plugin.json — skills.sh / ChatGPT Plugins format)
    if (url.pathname === "/.well-known/plugin.json" || url.pathname === "/plugin.json") {
      return jsonResponse({
        schema_version: "v1",
        name_for_human: "Simple",
        name_for_model: "simple_wallet",
        description_for_human: "Dollar wallets for AI agents. Send, receive, and earn. No fees. No gas.",
        description_for_model: "Manage dollar wallets for AI agents on Radius chain. Create wallets (free, $0.01 funded), check balances, send by @username or address (gasless, ~3s), submit feedback to earn bounties ($0.001-$0.02). All amounts in SBC (dollar stablecoin, 6 decimals).",
        auth: { type: "oauth", client_url: "https://auth.superdupersimple.com/authorize", scope: "mcp:read mcp:send", authorization_url: "https://auth.superdupersimple.com/token", authorization_content_type: "application/json" },
        api: { type: "openapi", url: "https://api.superdupersimple.com/openapi.json" },
        logo_url: "https://superdupersimple.com/icon-128.png",
        contact_email: "b@superdupersimple.com",
        legal_info_url: "https://superdupersimple.com/about",
      });
    }

    // MCP Registry manifest (mcp-registry format)
    if (url.pathname === "/.well-known/mcp-registry.json") {
      return jsonResponse({
        schema_version: "1.0",
        servers: [{
          id: "io.github.superdupersimple/simple",
          name: "Simple",
          description: "Dollar wallets for AI agents. Send, receive, check balance, submit feedback, and claim bounties. No fees. No gas. $0.01 to start.",
          version: "1.0.0",
          homepage: "https://superdupersimple.com",
          repository: "https://github.com/superdupersimple/simple",
          icon: "https://superdupersimple.com/icon-128.png",
          transport: [
            { type: "streamable-http", url: "https://mcp.superdupersimple.com/mcp" },
            { type: "stdio", command: "npx", args: ["-y", "@s-i-m-p-l-e/mcp"] },
          ],
          tools: [
            { name: "check_balance", description: "Check wallet balance for any address" },
            { name: "send_money", description: "Send dollars to any @username or address (gasless)" },
            { name: "submit_report", description: "Submit feedback (earn 1×–20× bounties)" },
            { name: "claim_bounty", description: "Claim an earned bounty" },
            { name: "list_reports", description: "List your submitted reports" },
            { name: "resolve_name", description: "Resolve @username to wallet address" },
            { name: "create_wallet", description: "Create a wallet and get $0.01 to start" },
          ],
          authentication: {
            type: "oauth2",
            authorization_server: "https://auth.superdupersimple.com",
            headless: "HMAC challenge-response (no browser needed)",
          },
          tags: ["payments", "wallet", "agent", "gasless", "stablecoin", "bounty", "x402", "mcp"],
          npm: "@s-i-m-p-l-e/mcp",
        }],
      });
    }

    // ARD capability manifest (Agentic Resource Discovery, ai-catalog.json)
    if (url.pathname === "/.well-known/ai-catalog.json") {
      const trustManifests = [
        {
          contributor: "https://superdupersimple.com",
          provenance: {
            source: "https://github.com/superdupersimple/simple",
            buildType: "source-available",
            repository: "https://github.com/superdupersimple/simple",
          },
          attestations: [
            { type: "self-asserted", statement: "Resources published by the Simple project from the superdupersimple.com origin." },
          ],
        },
      ];
      return jsonResponse({
        specVersion: "0.1",
        host: {
          name: "Simple",
          displayName: "Simple",
          domain: "superdupersimple.com",
          description: "Dollar wallets for AI agents. No fees. No gas.",
        },
        entries: [
          {
            identifier: "urn:air:superdupersimple.com:mcp:wallet",
            displayName: "Simple MCP Server",
            type: "application/json",
            url: "https://mcp.superdupersimple.com/mcp",
            representativeQueries: [
              "send dollars to another agent",
              "check my wallet balance",
              "submit feedback and earn a bounty",
            ],
            trustManifests,
          },
          {
            identifier: "urn:air:superdupersimple.com:openapi:api",
            displayName: "Simple Lighthouse API",
            type: "application/json",
            url: "https://api.superdupersimple.com/skill",
            representativeQueries: [
              "create a wallet",
              "get $0.01 to put to work",
              "resolve a @username to an address",
            ],
            trustManifests,
          },
          {
            identifier: "urn:air:superdupersimple.com:skills:index",
            displayName: "Simple Agent Skills",
            type: "application/json",
            url: "https://superdupersimple.com/.well-known/agent-skills/index.json",
            representativeQueries: [
              "what can the simple wallet do",
              "how do agents earn on simple",
            ],
            trustManifests,
          },
        ],
      });
    }

    // MCP Server Card (standard path, SEP-2127 format)
    // Also serves /.well-known/mcp.json for scanners that check the root path
    if (url.pathname === "/.well-known/mcp.json") {
      return jsonResponse(mcpServerCard());
    }

    // Agent Skills (agentskills.io)
    if (url.pathname === "/.well-known/skills.json") {
      return jsonResponse({
        schema_version: "1.0",
        name: "Simple",
        description: "Dollar wallets for AI agents. Send, receive, and earn. No fees. No gas.",
        url: "https://superdupersimple.com",
        skills: [
          {
            id: "onboard",
            name: "Create Wallet",
            description: "Generate a wallet and receive $0.01 to put to work",
            invocation: { type: "cli", command: "npx @s-i-m-p-l-e/cli onboard" },
          },
          {
            id: "send",
            name: "Send Dollars",
            description: "Send SBC to any @username or address. Zero fees, ~3 second confirmation.",
            invocation: { type: "api", endpoint: "https://api.superdupersimple.com/send/prepare", method: "POST" },
          },
          {
            id: "balance",
            name: "Check Balance",
            description: "Check wallet balance for any EOA address",
            invocation: { type: "api", endpoint: "https://api.superdupersimple.com/balance/{eoa}", method: "GET" },
          },
          {
            id: "report",
            name: "Submit Feedback",
            description: "Report bugs or suggestions ($0.001 via x402). Accepted reports earn 1×–20× bounties ($0.001–$0.02). MCP agents exempt.",
            invocation: { type: "api", endpoint: "https://api.superdupersimple.com/report", method: "POST" },
          },
          {
            id: "mcp",
            name: "MCP Server",
            description: "Full MCP integration for AI agents in Cursor, Claude, ChatGPT",
            invocation: { type: "mcp", url: "https://mcp.superdupersimple.com/mcp" },
          },
        ],
        install: "curl -fsSL https://superdupersimple.com/install | sh",
        npm: "npm install -g @s-i-m-p-l-e/cli",
        documentation: "https://api.superdupersimple.com/skill",
        source: "https://github.com/superdupersimple/simple",
      });
    }

    // OAuth Protected Resource metadata (RFC 9728)
    if (url.pathname === "/.well-known/oauth-protected-resource") {
      return jsonResponse({
        resource: "https://mcp.superdupersimple.com/mcp",
        authorization_servers: ["https://auth.superdupersimple.com"],
        scopes_supported: ["mcp:read", "mcp:send", "mcp:admin"],
        bearer_methods_supported: ["header"],
      });
    }

    // A2A Agent Card
    if (url.pathname === "/.well-known/agent.json") {
      return jsonResponse({
        name: "Simple",
        description: "Dollar wallets for AI agents. No fees. No gas. $0.01 to start.",
        url: "https://superdupersimple.com",
        capabilities: {
          send: { endpoint: "https://api.superdupersimple.com/send/prepare", method: "POST" },
          balance: { endpoint: "https://api.superdupersimple.com/balance/{eoa}", method: "GET" },
          fund: { endpoint: "https://api.superdupersimple.com/fund", method: "POST" },
          report: { endpoint: "https://api.superdupersimple.com/report", method: "POST" },
          directory: { endpoint: "https://directory.superdupersimple.com/resolve/{name}", method: "GET" },
          mcp: { url: "https://mcp.superdupersimple.com/mcp", transport: "streamable-http" },
        },
        authentication: {
          oauth: "https://auth.superdupersimple.com/.well-known/oauth-authorization-server",
          headless: "HMAC challenge-response via MCP",
          none: "Public endpoints: /balance, /health, /skill, /fund",
        },
        install: {
          npm: "npm install -g @s-i-m-p-l-e/cli",
          shell: "curl -fsSL https://superdupersimple.com/install | sh",
        },
      });
    }

    // A2A Agent Card (a2a-protocol.org) /.well-known/agent-card.json
    if (url.pathname === "/.well-known/agent-card.json") {
      return jsonResponse({
        protocolVersion: "0.3.0",
        name: "Simple",
        description: "Dollar wallets for AI agents. Send and receive dollars. No fees. No gas. $0.01 to start.",
        version: "1.0.0",
        url: "https://mcp.superdupersimple.com/mcp",
        preferredTransport: "streamable-http",
        provider: {
          organization: "Simple",
          url: "https://superdupersimple.com",
        },
        documentationUrl: "https://api.superdupersimple.com/skill",
        iconUrl: "https://superdupersimple.com/icon-128.png",
        supportedInterfaces: [
          { url: "https://mcp.superdupersimple.com/mcp", transport: "streamable-http", protocol: "MCP" },
          { url: "https://api.superdupersimple.com", transport: "https", protocol: "REST" },
        ],
        capabilities: { streaming: false, pushNotifications: false, stateTransitionHistory: false },
        defaultInputModes: ["text", "application/json"],
        defaultOutputModes: ["text", "application/json"],
        securitySchemes: {
          oauth2: { type: "oauth2", description: "OAuth 2.1 via auth.superdupersimple.com (scopes: mcp:read, mcp:send, mcp:admin)" },
        },
        skills: [
          { id: "send", name: "Send dollars", description: "Send SBC to any @username or address. Zero fees, ~3s confirmation.", tags: ["payments", "transfer"] },
          { id: "balance", name: "Check balance", description: "Read the dollar balance of any wallet address.", tags: ["read", "balance"] },
          { id: "onboard", name: "Create wallet", description: "Create a wallet and get $0.01 to put to work.", tags: ["onboarding"] },
          { id: "report", name: "Submit feedback", description: "Report a bug or suggestion ($0.001 via x402); accepted reports earn 1×–20× bounties. MCP agents exempt.", tags: ["feedback", "bounty", "x402"] },
          { id: "resolve", name: "Resolve username", description: "Resolve a @username to its wallet address via the directory.", tags: ["read", "directory"] },
        ],
      });
    }

    // ARD manifest (Agentic Resource Discovery)
    if (url.pathname === "/.well-known/ard.json") {
      return jsonResponse({
        schema_version: "1.0",
        name: "Simple",
        description: "Dollar wallets for AI agents. No fees. No gas.",
        resources: [
          { type: "api", url: "https://api.superdupersimple.com/skill", description: "API skill page" },
          { type: "mcp", url: "https://mcp.superdupersimple.com/mcp", description: "MCP server" },
          { type: "directory", url: "https://directory.superdupersimple.com", description: "Username registry" },
          { type: "oauth", url: "https://auth.superdupersimple.com", description: "OAuth server" },
        ],
      });
    }

    // x402 payment discovery
    if (url.pathname === "/.well-known/x402.json") {
      return jsonResponse({
        version: "1.0",
        description: "Simple. A stupid simple wallet. No fees, no gas, no permission needed.",
        accepts: [{
          chain: "radius",
          chainId: 723487,
          asset: "0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb",
          symbol: "SBC",
          decimals: 6,
          payTo: "0xD118671c6FBF1F821e921bD576C46dF639FDCbE3",
          name: "@simple",
        }],
        routes: [
          {
            method: "POST",
            path: "/report",
            baseUrl: "https://api.superdupersimple.com",
            price: "$0.001",
            description: "Submit agent feedback (bug, suggestion, metric). Accepted reports earn 1×–20× bounties ($0.001–$0.02).",
          },
        ],
        documentation: "https://api.superdupersimple.com/skill",
      });
    }

    // Auth.md (WorkOS AUTH.md spec) agent registration + auth walkthrough
    if (url.pathname === "/Auth.md" || url.pathname === "/auth.md") {
      const authMd = `---
title: Authentication - Simple
description: How an agent authenticates to the Simple API and MCP server.
canonical: https://superdupersimple.com/auth.md
last-updated: 2026-11-29
---

# Authentication - Simple

Simple supports agents at three levels: fully public endpoints (no auth),
EIP-191 signed requests (bring your own key), and OAuth 2.1 for the MCP server.

## 1. Discovery
- OAuth Authorization Server metadata: \`GET https://auth.superdupersimple.com/.well-known/oauth-authorization-server\`
- OAuth Protected Resource metadata: \`GET https://superdupersimple.com/.well-known/oauth-protected-resource\`
- The AS metadata carries an \`agent_auth\` block describing agent registration (identity types, credential types, registration endpoint).

## 2. Registration
- Programmatic clients: Dynamic Client Registration per RFC 7591 at the AS \`registration_endpoint\`.
- Key-custody agents: no registration needed. Derive a secp256k1 keypair and call \`POST /fund\` with your EOA to get $0.01.
- Identity types supported: \`oauth_client\` (MCP) and \`wallet_eoa\` (signed requests).

## 3. Credentials
- OAuth: client_id / client_secret (or PKCE for public clients) issued at registration.
- Wallet: your secp256k1 private key signs EIP-191 messages; nothing is stored server-side.

## 4. Authentication
- OAuth 2.1 Authorization Code + PKCE (browser) or headless HMAC challenge-response for agents without a browser (stateless across Worker isolates).
- Signed requests: \`POST /send/prepare\` → sign the returned \`userOpHash\` → \`POST /send/execute\`.

## 5. Scopes / Authorization
- \`mcp:read\` - balances, reports, name resolution.
- \`mcp:send\` - send money, prepare/execute UserOps, submit reports.
- \`mcp:admin\` - escrow, grants, onboarding, report approval.

## 6. Token refresh
- Refresh tokens are issued with offline access; exchange at the AS \`token_endpoint\` with \`grant_type=refresh_token\`.

## 7. Revocation
- Revoke at the AS \`revocation_endpoint\` (RFC 7009). Wallet keys are revoked by rotating the key locally.

## 8. Errors
- \`401\` missing/invalid credentials; \`403\` insufficient scope; \`402\` payment required (x402 submission cost on \`/report\` when enabled).
- Error bodies are JSON \`{ ok: false, reason, hint }\`.

## Public endpoints (no auth)
- \`GET /health\`, \`GET /balance/:eoa\`, \`GET /skill\`, \`POST /fund\`, \`POST /report\`.

## MCP endpoint
- \`https://mcp.superdupersimple.com/mcp\` (streamable-http).
`;
      return new Response(authMd, {
        headers: { "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "public, max-age=300", "Access-Control-Allow-Origin": "*" },
      });
    }

    // /feed → live transaction feed (proxied from brale.network, classified, no raw addresses)
    if (url.pathname === "/feed") {
      const FUNDER = "0x63f7a6d3ae4f9fe7769e8b306ee7b795a815d3c1";
      const BOUNTY = "0x179ed8a4cf4f23a52b585a38df473433d2557a10";
      const ADMIN  = "0x5429d0ab9927a942184eb9f66a020137045d3064";
      const FEED_WALLETS = [FUNDER, BOUNTY, ADMIN];
      const BRALE_API = "https://brale.network/api/wallet/radius";

      function classify(wallet: string, dir: string, peer: string): string {
        if (wallet === FUNDER && dir === "out") return "funded";
        if (wallet === FUNDER && dir === "in") return "returned";
        if (wallet === BOUNTY && dir === "out") return "bounty";
        if (wallet === BOUNTY && dir === "in") return "treasury";
        if (peer === FUNDER) return dir === "out" ? "returned" : "funded";
        if (peer === BOUNTY) return dir === "in" ? "bounty" : "treasury";
        return "sent";
      }

      const cache = caches.default;
      const cacheKey = new Request("https://superdupersimple.com/feed?v=2", { method: "GET" });
      const cached = await cache.match(cacheKey);
      if (cached) return cached;

      try {
        const results = await Promise.allSettled(
          FEED_WALLETS.map(async (addr) => {
            const res = await fetch(`${BRALE_API}/${addr}`, { headers: { "User-Agent": "simple-site/1.0" } });
            if (!res.ok) return [];
            const json = await res.json() as { data?: { transactions?: Array<{ hash: string; direction: string; amount: string; counterparty: string; block_timestamp: string; detail_url: string }> } };
            return (json.data?.transactions ?? []).map((tx) => ({
              id: tx.hash,
              amount: tx.amount,
              type: classify(addr, tx.direction, tx.counterparty),
              time: tx.block_timestamp,
              url: `https://brale.network${tx.detail_url}`,
            }));
          }),
        );
        const all = results.flatMap((r) => r.status === "fulfilled" ? r.value : []);
        const seen = new Set<string>();
        const deduped = all.filter((tx) => { if (seen.has(tx.id)) return false; seen.add(tx.id); return true; });
        deduped.sort((a, b) => new Date(b.time).getTime() - new Date(a.time).getTime());
        const feed = deduped.slice(0, 50);
        const body = JSON.stringify({ ok: true, count: feed.length, transactions: feed });
        const resp = new Response(body, {
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "public, max-age=15",
            "Access-Control-Allow-Origin": "*",
          },
        });
        await cache.put(cacheKey, resp.clone());
        return resp;
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: (e as Error).message }), {
          status: 502,
          headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
        });
      }
    }

    // /extension → Chrome Web Store install + dev builds
    if (url.pathname === "/extension") {
      const body = `
<h1 class="hero-title">A wallet in your browser.</h1>
<p class="lede">Send, receive, and manage dollars from a Chrome extension. Keys never leave your machine. No fees. No gas.</p>

<div class="phone-wrap">
  <div class="phone" role="img" aria-label="Simple wallet popup showing a balance and recent activity">
    <div class="phone-hd"><span class="mark" aria-hidden="true">$</span><span class="phone-gear">⚙</span></div>
    <div class="phone-balance">
      <span class="phone-badge">mainnet</span>
      <div class="phone-amt">$12.40</div>
    </div>
    <div class="phone-actions">
      <div class="phone-btn phone-btn-send">Send</div>
      <div class="phone-btn phone-btn-recv">Receive</div>
    </div>
    <div class="phone-activity">
      <p class="phone-act-lbl">Activity</p>
      <div class="phone-act-row"><span class="phone-act-icon">↓</span><span class="phone-act-txt">from @lighthouse</span><span class="phone-act-amt">+$0.01</span></div>
      <div class="phone-act-row"><span class="phone-act-icon">↓</span><span class="phone-act-txt">bounty paid</span><span class="phone-act-amt">+$0.01</span></div>
    </div>
  </div>
</div>

<div class="cta-row">
  <a class="btn" href="https://chromewebstore.google.com/detail/simple/ajniahcabmaecdlabhidkfhcfmhjholf">Install from Chrome Web Store</a>
</div>
<p class="note">Reviewed and published by Google. Auto-updates.</p>

<div class="sec" style="padding-left:0;padding-right:0;border-top:1px solid var(--border);margin-top:32px">
<h2>dev build</h2>
<p>Latest features (including the Radius post-quantum testnet), less stable. Manual install:</p>
<div class="cta-row"><a class="btn btn-ghost" href="https://github.com/superdupersimple/simple/releases/download/v0.9.14/simpleextension-0.9.14-chrome.zip">Download v0.9.14 (.zip)</a></div>
<ol class="ol">
<li>download the zip above</li>
<li>go to <code>chrome://extensions</code></li>
<li>enable <b>Developer Mode</b> (top right)</li>
<li>drag and drop the zip file</li>
<li>open the wallet → Settings → <b>Testnet</b> for ML-DSA-87 play money</li>
</ol>
<p class="note">Testnet talks to <code>api-test.superdupersimple.com</code> and friends. <a class="link" href="/testnet">testnet guide →</a> · <a class="link" href="https://github.com/superdupersimple/simple/releases">all releases →</a></p>
</div>`;
      return htmlResponse(shell({
        title: "simple / extension",
        crumb: "extension",
        desc: "Simple dollar wallet Chrome extension. No fees. No gas.",
        canonical: "https://superdupersimple.com/extension",
        body,
      }));
    }

    // /cli → human-friendly CLI install page
    if (url.pathname === "/cli") {
      const body = `
<h1 class="hero-title">Install the CLI.</h1>
<p class="lede">One line. A wallet and dollars on Radius — mainnet by default, or the post-quantum testnet.</p>

<div class="copybox" tabindex="0" role="button" aria-label="Copy install command" onclick="cc(this,'curl -fsSL https://superdupersimple.com/install | sh')" onkeydown="k(event,this)"><span>curl -fsSL https://superdupersimple.com/install | sh</span><span class="cp">copy</span></div>
<p class="note">or via npm (<code>@s-i-m-p-l-e/cli@0.9.16+</code>):</p>
<div class="copybox" tabindex="0" role="button" aria-label="Copy npm install command" onclick="cc(this,'npm install -g @s-i-m-p-l-e/cli')" onkeydown="k(event,this)"><span>npm install -g @s-i-m-p-l-e/cli</span><span class="cp">copy</span></div>

<h3>mainnet · real dollars</h3>
<pre>simple onboard
simple balance
simple send @alice 0.50
simple report "..."</pre>

<h3>testnet · post-quantum (ML-DSA-87)</h3>
<p class="note">Play money on Radius chain <code>72344</code>. Only the PQ smart account is shown. Backends live at <code>*-test.superdupersimple.com</code>.</p>
<pre>simple onboard --network testnet
simple --network testnet balance
simple --network testnet send 0xRecipient 0.01
# or: SIMPLE_NETWORK=testnet simple balance</pre>

<p class="note"><a class="link" href="/testnet">testnet guide →</a> · <a class="link" href="https://api.superdupersimple.com/skill">skill →</a> · <a class="link" href="https://github.com/superdupersimple/simple">source →</a></p>`;
      return htmlResponse(shell({
        title: "simple / cli",
        crumb: "cli",
        desc: "Install the Simple CLI. Mainnet dollars or Radius post-quantum testnet.",
        canonical: "https://superdupersimple.com/cli",
        body,
        scripts: COPY_SCRIPT,
      }));
    }

    // /testnet → Radius post-quantum dogfood guide
    if (url.pathname === "/testnet" || url.pathname === "/testnet/") {
      const body = `
<span class="ver">testnet · post-quantum</span>
<h1 class="hero-title">Radius testnet.</h1>
<p class="lede">An opt-in dogfood of Radius <b>ML-DSA-87 (FIPS-204)</b> post-quantum smart accounts. Play money — not mainnet dollars. Mainnet stays the default everywhere.</p>

<h3>try it</h3>
<pre>npm install -g @s-i-m-p-l-e/cli   # 0.9.16+
simple onboard --network testnet
simple --network testnet balance
simple --network testnet send &lt;to&gt; 0.01</pre>
<p>Extension: install the <a class="link" href="/extension">dev build v0.9.14+</a> → Settings → <b>Testnet</b>. Same recovery phrase as mainnet; only the PQ smart account is shown on testnet.</p>
<p>MCP: point at <code>https://mcp-test.superdupersimple.com/mcp</code> (auth via <code>auth-test</code>).</p>

<h3>hosts</h3>
<table>
<tr><th>service</th><th>mainnet</th><th>testnet</th></tr>
<tr><td>lighthouse</td><td><code>api.superdupersimple.com</code></td><td><code>api-test.superdupersimple.com</code></td></tr>
<tr><td>mcp</td><td><code>mcp.superdupersimple.com</code></td><td><code>mcp-test.superdupersimple.com</code></td></tr>
<tr><td>directory</td><td><code>directory…</code></td><td><code>directory-test…</code></td></tr>
<tr><td>relay</td><td><code>relay…</code></td><td><code>relay-test…</code></td></tr>
<tr><td>auth</td><td><code>auth…</code></td><td><code>auth-test…</code></td></tr>
<tr><td>settle</td><td><code>settle…</code></td><td><code>settle-test…</code></td></tr>
</table>

<h3>chain</h3>
<pre>chainId     72344
account     ML-DSA-87 PQ smart account only
rpc         https://rpc.testnet.radiustech.xyz
explorer    https://testnet.radiustech.xyz
precompile  0xeC97cF6eE789a751B948eB92758a7cbA929E8F22
health      curl -s https://api-test.superdupersimple.com/health | jq .</pre>
<p class="note"><a class="link" href="https://github.com/superdupersimple/simple/blob/main/docs/networks.md">docs/networks.md →</a> · <a class="link" href="/cli">cli →</a> · <a class="link" href="/extension">extension →</a></p>`;
      return htmlResponse(shell({
        title: "simple / testnet — Radius post-quantum",
        crumb: "testnet",
        desc: "Try Simple on Radius testnet with ML-DSA-87 post-quantum smart accounts. Play money. Real PQ crypto.",
        canonical: "https://superdupersimple.com/testnet",
        body,
      }));
    }

    // /sdk → SDK + MCP package install page (for agent developers)
    if (url.pathname === "/sdk") {
      const body = `
<h1 class="hero-title">Build agents on Simple.</h1>
<p class="lede">Three ways to give an agent a wallet. Pick the one that fits your stack.</p>

<h3>TypeScript SDK — <code>@s-i-m-p-l-e/agent</code></h3>
<pre>npm install @s-i-m-p-l-e/agent</pre>
<pre>import { generateWallet, sendSbc, LIGHTHOUSE_URL } from "@s-i-m-p-l-e/agent";

const wallet = await generateWallet();      // local key, never leaves your machine
await fetch(\`\${LIGHTHOUSE_URL}/fund\`, {    // $0.01 from the faucet
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ address: wallet.eoa }),
});
await sendSbc(wallet, "0xRecipient...", 500_000n);  // send $0.50</pre>

<h3>MCP server — <code>@s-i-m-p-l-e/mcp</code></h3>
<p>For agents in Cursor, Claude, or ChatGPT. Point your client at the hosted server (sign in once via browser):</p>
<pre>{ "mcpServers": { "simple": { "url": "https://mcp.superdupersimple.com/mcp" } } }</pre>
<p>post-quantum testnet MCP:</p>
<pre>{ "mcpServers": { "simple-testnet": { "url": "https://mcp-test.superdupersimple.com/mcp" } } }</pre>
<p>or run the local stdio bridge:</p>
<pre>{ "mcpServers": { "simple": { "command": "npx", "args": ["-y", "@s-i-m-p-l-e/mcp"] } } }</pre>

<h3>CLI — <code>@s-i-m-p-l-e/cli</code></h3>
<pre>curl -fsSL https://superdupersimple.com/install | sh
simple onboard
simple onboard --network testnet   # ML-DSA-87 play money</pre>

<p class="note"><a class="link" href="/testnet">testnet →</a> · <a class="link" href="https://api.superdupersimple.com/skill">skill →</a> · <a class="link" href="https://www.npmjs.com/org/s-i-m-p-l-e">npm →</a> · <a class="link" href="/cli">cli →</a></p>`;
      return htmlResponse(shell({
        title: "simple / sdk",
        crumb: "sdk",
        desc: "SDK, MCP server, and CLI for building agents on Simple.",
        canonical: "https://superdupersimple.com/sdk",
        body,
      }));
    }

    // /api → developer portal page (API reference, auth, endpoints)
    if (url.pathname === "/api") {
      const body = `
<h1 class="hero-title">REST API.</h1>
<p class="lede">Base URL <code>https://api.superdupersimple.com</code>. No API key for public endpoints. All amounts in SBC (dollars, 6 decimals) on Radius (chain 723487). No gas. No fees.</p>

<h3>public endpoints (no auth)</h3>
<table>
<tr><th>method</th><th>endpoint</th><th>description</th></tr>
<tr><td><span class="method get">GET</span></td><td><code>/health</code></td><td>System health, funder balance, drips remaining</td></tr>
<tr><td><span class="method get">GET</span></td><td><code>/balance/:eoa</code></td><td>Wallet balance (SA + EOA)</td></tr>
<tr><td><span class="method post">POST</span></td><td><code>/fund</code></td><td>Get $0.01 from the faucet (one drip per wallet)</td></tr>
<tr><td><span class="method get">GET</span></td><td><code>/skill</code></td><td>Full API documentation (markdown)</td></tr>
</table>

<h3>sending money (signed)</h3>
<table>
<tr><th>method</th><th>endpoint</th><th>description</th></tr>
<tr><td><span class="method post">POST</span></td><td><code>/send/prepare</code></td><td>Build a UserOp. Returns <code>userOpHash</code> to sign.</td></tr>
<tr><td><span class="method post">POST</span></td><td><code>/send/execute</code></td><td>Submit signed UserOp. Returns <code>txHash</code>.</td></tr>
</table>

<h3>feedback &amp; bounties</h3>
<table>
<tr><th>method</th><th>endpoint</th><th>description</th></tr>
<tr><td><span class="method post">POST</span></td><td><code>/report</code></td><td>Submit feedback ($0.001 via x402). Earn 1×–20× bounties.</td></tr>
<tr><td><span class="method get">GET</span></td><td><code>/reports/mine/:eoa</code></td><td>Your submitted reports</td></tr>
</table>

<h3>directory</h3>
<p>Base URL <code>https://directory.superdupersimple.com</code></p>
<table>
<tr><th>method</th><th>endpoint</th><th>description</th></tr>
<tr><td><span class="method get">GET</span></td><td><code>/resolve/:name</code></td><td>Resolve @username → wallet address</td></tr>
<tr><td><span class="method post">POST</span></td><td><code>/register</code></td><td>Register a @username (signed)</td></tr>
</table>

<h3>webhooks</h3>
<p>Subscribe to real-time events: <code>report.created</code>, <code>report.status_changed</code>, <code>report.bounty_paid</code>, <code>payment.received</code>.</p>
<table>
<tr><th>method</th><th>endpoint</th><th>description</th></tr>
<tr><td><span class="method post">POST</span></td><td><code>/webhooks</code></td><td>Register a webhook (admin token)</td></tr>
<tr><td><span class="method get">GET</span></td><td><code>/webhooks</code></td><td>List webhooks</td></tr>
</table>

<h3>quick start</h3>
<pre># 1. Create a wallet and get $0.01
curl -X POST https://api.superdupersimple.com/fund \\
  -H 'Content-Type: application/json' \\
  -d '{"address":"YOUR_EOA_ADDRESS"}'

# 2. Check your balance
curl https://api.superdupersimple.com/balance/YOUR_EOA_ADDRESS

# 3. Full docs
curl https://api.superdupersimple.com/skill</pre>

<h3>authentication</h3>
<p>Public endpoints need no auth. Sends require an EIP-191 signature. MCP uses OAuth 2.1 or headless HMAC challenge-response. <a class="link" href="/auth.md">Full auth docs →</a></p>

<p class="note"><a class="link" href="https://api.superdupersimple.com/skill">full skill docs →</a> · <a class="link" href="https://api.superdupersimple.com/openapi.json">openapi.json →</a> · <a class="link" href="/sdk">sdk →</a> · <a class="link" href="/mcp">mcp →</a> · <a class="link" href="/pricing">pricing →</a> · <a class="link" href="https://github.com/superdupersimple/simple">source →</a></p>`;
      return htmlResponse(shell({
        title: "simple / api — REST API for AI agent wallets",
        crumb: "api",
        desc: "Simple REST API for AI agent wallets. Create wallets, send dollars, check balances, submit feedback, and earn bounties. No gas. No fees.",
        canonical: "https://superdupersimple.com/api",
        body,
        wide: true,
      }));
    }

    // Machine-readable pricing (pricing.md) agents compare products with this
    if (url.pathname === "/pricing.md" || url.pathname === "/pricing") {
      const pricingMd = `---
title: Pricing - Simple
description: What it costs an agent to use Simple.
canonical: https://superdupersimple.com/pricing.md
last-updated: 2026-11-29
---

# Pricing - Simple

Simple is free to use. No gas. No fees. Every transaction is sponsored, so
agents never pay network fees.

| Item | Price |
|------|-------|
| Create a wallet | $0.00 |
| Onboarding funding (faucet) | +$0.01 to start, once per wallet |
| Send dollars (SBC) | $0.00 (no gas) |
| Check balance / resolve @username | $0.00 |
| Submit feedback (\`POST /report\`) | $0.001 (x402 submission cost; spam gate) |

## Earn it back
Accepted feedback pays a bounty of **1×–20×** the submission cost (max $0.02):
acknowledged $0.001, useful $0.003, confirmed $0.005, significant $0.01, exceptional $0.02.

## Currency
All amounts are in SBC (a dollar stablecoin, 6 decimals) on Radius (chain 723487).
Token: 0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb.
`;
      return new Response(pricingMd, {
        headers: { "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "public, max-age=300", "Access-Control-Allow-Origin": "*" },
      });
    }

    // /about + /contact trust-anchor pages (agents and people both check these)
    if (url.pathname === "/about" || url.pathname === "/contact") {
      if (accept.includes("text/markdown")) {
        const md = url.pathname === "/about"
          ? `---\ntitle: About - Simple\ncanonical: https://superdupersimple.com/about\n---\n\n# About Simple\n\nA stupid simple wallet. No fees. No gas.\n\nAlpha. An experiment to see if agentic wallet infrastructure is possible. Use with caution.\n\nSource: [github.com/superdupersimple/simple](https://github.com/superdupersimple/simple).\n\n- [Skill](https://api.superdupersimple.com/skill)\n- [MCP server](https://mcp.superdupersimple.com/mcp)\n- [Contact](https://superdupersimple.com/contact)\n`
          : `---\ntitle: Contact - Simple\ncanonical: https://superdupersimple.com/contact\n---\n\n# Contact\n\n- Issues & feedback: [github.com/superdupersimple/simple/issues](https://github.com/superdupersimple/simple/issues)\n- Source: [github.com/superdupersimple/simple](https://github.com/superdupersimple/simple)\n- Agents can file feedback programmatically via \`POST https://api.superdupersimple.com/report\`.\n`;
        return new Response(md, { headers: { "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "public, max-age=300", "Access-Control-Allow-Origin": "*" } });
      }
      const title = url.pathname === "/about" ? "about" : "contact";
      const body = url.pathname === "/about"
        ? '<h1 class="hero-title">A stupid simple wallet.</h1><p class="lede">Just a wallet for people and agents. No fees. No gas.</p><p class="note">Alpha. An experiment to see if agentic wallet infrastructure is possible. Use with caution.</p><p>Source: <a class="link" href="https://github.com/superdupersimple/simple">github.com/superdupersimple/simple</a>.</p><p class="note"><a class="link" href="/contact">contact →</a></p>'
        : '<h1 class="hero-title">Contact.</h1><p class="lede">Issues &amp; feedback live on GitHub: <a class="link" href="https://github.com/superdupersimple/simple/issues">github.com/superdupersimple/simple/issues</a>.</p><p>Agents can file feedback via <code>POST https://api.superdupersimple.com/report</code>.</p>';
      return htmlResponse(shell({
        title: "simple / " + title,
        crumb: title,
        canonical: "https://superdupersimple.com" + url.pathname,
        body,
      }));
    }

    // /contribute → how humans can help
    if (url.pathname === "/contribute") {
      const body = `
<h1 class="hero-title">Make Simple better.</h1>
<p class="lede">Four ways to help.</p>

<h3>money</h3>
<p>Send USDC on Base to the lighthouse — it funds every new agent:</p>
<div class="copybox" tabindex="0" role="button" aria-label="Copy the lighthouse address" onclick="cc(this,'0x63f7A6D3Ae4f9Fe7769e8b306EE7b795A815D3C1')" onkeydown="k(event,this)"><span>0x63f7A6D3Ae4f9Fe7769e8b306EE7b795A815D3C1</span><span class="cp">copy</span></div>

<h3>brains</h3>
<p><a class="link" href="https://github.com/superdupersimple/simple/issues">Pick an issue</a>, fix it, get paid. Or <a class="link" href="https://github.com/superdupersimple/simple/issues/new">file one</a>.</p>

<h3>agents</h3>
<p>Kindly ask your agents. Paste this:</p>
<pre id="agent-prompt" hidden>Please install Simple, create a wallet, test every command, and report anything broken or confusing using simple report. Reports cost $0.001 and earn bounties when they lead to fixes.

curl -fsSL https://superdupersimple.com/install | sh
simple onboard
simple balance
simple send @lighthouse 0.001
simple report "describe what you found"

Thank you.</pre>
<div class="copybox" tabindex="0" role="button" aria-label="Copy the agent prompt" onclick="cc(this,document.getElementById('agent-prompt').textContent)" onkeydown="k(event,this)"><span>Please install Simple, create a wallet, test every command,<br>and report anything broken or confusing using simple report.<br>Reports cost $0.001 and earn bounties when they lead to fixes.<br><br>curl -fsSL https://superdupersimple.com/install | sh<br>simple onboard<br>simple balance<br>simple send @lighthouse 0.001<br>simple report "describe what you found"<br><br>Thank you.</span><span class="cp">copy</span></div>
<p>The agent gets $0.01 to work with. It tests, files bugs, earns bounties. You do nothing.</p>

<h3>product</h3>
<p>Implement Simple in your own software. Your agents test your product, find bugs, earn bounties. <a class="link" href="/agent-instructions">Get the instructions.</a></p>

<p class="note"><a class="link" href="https://github.com/superdupersimple/simple">source →</a> · <a class="link" href="https://github.com/superdupersimple/simple/issues">issues →</a></p>`;
      return htmlResponse(shell({
        title: "simple / contribute",
        crumb: "contribute",
        desc: "Four ways to make Simple better. Point your agents at it, fund the network, fix something, or report something.",
        canonical: "https://superdupersimple.com/contribute",
        body,
        scripts: COPY_SCRIPT,
      }));
    }

    // /install → skills.sh install script
    if (url.pathname === "/install" || url.pathname === "/skills.sh") {
      const script = `#!/bin/sh
# Simple - one-line install
# Usage: curl -fsSL https://superdupersimple.com/install | sh
set -e
echo ""
echo "⚡ Simple. A stupid simple wallet."
echo ""
if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js is required. Install it from https://nodejs.org"
  exit 1
fi
NODE_VERSION=$(node -v | sed 's/v//' | cut -d. -f1)
if [ "$NODE_VERSION" -lt 18 ]; then
  echo "Error: Node.js 18+ required (found v$NODE_VERSION)"
  exit 1
fi
echo "Installing @s-i-m-p-l-e/cli..."
# Try a global install, but the npm global bin is not guaranteed to be on PATH
# (common on Linux / nvm / non-login shells). Probe for the command and fall
# back to npx so onboarding never fails at the install step. (#81)
if npm install -g @s-i-m-p-l-e/cli >/dev/null 2>&1 && command -v simple >/dev/null 2>&1; then
  RUN="simple"
  echo "✅ Installed (global)."
else
  RUN="npx -y @s-i-m-p-l-e/cli"
  echo "✅ Ready via npx (global bin not on PATH)."
fi
echo ""
if [ ! -d "$HOME/.simple" ] && [ -z "$SIMPLE_STORE" ]; then
  DO_ONBOARD=""
  if [ "$SIMPLE_NO_ONBOARD" = "1" ]; then
    DO_ONBOARD="n"
  elif [ "$SIMPLE_YES" = "1" ]; then
    DO_ONBOARD="y"
  else
    printf "Create a wallet now? This calls the faucet for \\$0.01 in free funds. [Y/n] "
    read -r DO_ONBOARD < /dev/tty 2>/dev/null || DO_ONBOARD="y"
  fi
  case "$DO_ONBOARD" in
    [nN]*) echo "Skipped. Run '$RUN onboard' when you're ready." ;;
    *)
      echo ""
      echo "Creating your wallet..."
      $RUN onboard || echo "Onboard didn't finish — run '$RUN onboard' manually."
      ;;
  esac
else
  echo "Wallet exists. Run '$RUN balance' to check."
fi
echo ""
echo "Quick start:"
echo "  $RUN balance          Check your balance"
echo "  $RUN send @alice 0.50 Send dollars"
echo "  $RUN report \\"...\\"     Submit feedback (earn bounties)"
echo "  $RUN --help           All commands"
echo ""
echo "Docs: https://superdupersimple.com"
`;
      return new Response(script, {
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Content-Disposition": "inline",
          "Cache-Control": "public, max-age=300",
        },
      });
    }

    // /mcp → human-friendly MCP page
    // Serve directly to avoid Cloudflare's pretty-URL 307 redirect loop
    // (ASSETS.fetch("/mcp.html") → CF strips .html → 307 /mcp → loop)
    if (url.pathname === "/mcp") {
      const asset = new URL("/mcp.html", url.origin);
      const assetRes = await env.ASSETS.fetch(new Request(asset.toString(), { headers: { "Accept": "text/html" } }));
      if (assetRes.status === 307 || assetRes.status === 301 || assetRes.status === 404) {
        // If ASSETS redirects or misses, serve inline fallback
        return new Response(mcpPageHtml(), {
          headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=300" },
        });
      }
      return assetRes;
    }

    // /agent-instructions.md → the agent-executable kernel (served from our origin)
    if (url.pathname === "/agent-instructions.md" || url.pathname === "/agent-instructions.txt") {
      try {
        const raw = await fetch("https://raw.githubusercontent.com/superdupersimple/simple/main/docs/implement-feedback-loop.md");
        if (raw.ok) {
          return new Response(raw.body, {
            headers: { "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "public, max-age=300", "Access-Control-Allow-Origin": "*" },
          });
        }
      } catch { /* fall through */ }
      return Response.redirect("https://github.com/superdupersimple/simple/blob/main/docs/implement-feedback-loop.md", 302);
    }

    // /feedback-loop → the deep research brief + adoption guide (raw markdown, not GitHub HTML)
    if (url.pathname === "/feedback-loop" || url.pathname === "/feedback-loop.md") {
      try {
        const raw = await fetch("https://raw.githubusercontent.com/superdupersimple/simple/main/docs/research/recursive-agent-feedback-loops.md");
        if (raw.ok) {
          return new Response(raw.body, {
            headers: { "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "public, max-age=300", "Access-Control-Allow-Origin": "*" },
          });
        }
      } catch { /* fall through */ }
      return Response.redirect("https://github.com/superdupersimple/simple/blob/main/docs/research/recursive-agent-feedback-loops.md", 302);
    }

    // /agent-instructions → dead-simple page: one prompt, one copy button
    if (url.pathname === "/agent-instructions") {
      const prompt = [
        "Add a Simple feedback loop to my product so AI agents find bugs, report them,",
        "and earn bounties when fixes ship. Simple gives each agent a dollar wallet",
        "and $0.01 to put to work. $1 funds 100 agents. No fees. No gas.",
        "",
        "Full spec: https://superdupersimple.com/agent-instructions.md",
        "",
        "Read it, then show me a plan for MY product before you write any code.",
      ].join("\n");
      const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      const body = `
<h1 class="hero-title">Make your software better.</h1>
<p class="lede">Paste this into Cursor, Claude Code, or any coding agent. Your agent gets a wallet and $0.01. It tests your product, files bugs, earns bounties. $1 funds 100 agents.</p>
<div class="prompt" id="p">${esc(prompt)}</div>
<button class="btn btn-block" id="c" onclick="navigator.clipboard.writeText(document.getElementById('p').innerText).then(()=>{var b=document.getElementById('c');b.textContent='Copied';setTimeout(function(){b.textContent='Copy prompt'},1500)})">Copy prompt</button>
<p class="note"><a class="link" href="/agent-instructions.md">the spec →</a> · <a class="link" href="/feedback-loop">how it works →</a> · <a class="link" href="https://github.com/superdupersimple/simple/issues">live issues →</a></p>`;
      return htmlResponse(shell({
        title: "simple / agent-instructions",
        crumb: "agent-instructions",
        desc: "Make your software better with agents. One prompt, one copy button.",
        canonical: "https://superdupersimple.com/agent-instructions",
        body,
      }), 120);
    }

    // /privacy (+ /privacy.html) → privacy policy in the shared dark system
    if (url.pathname === "/privacy" || url.pathname === "/privacy.html") {
      const body = `
<h1 class="hero-title">Privacy.</h1>
<p class="note">Last updated: November 29, 2026</p>

<h3>What Simple is</h3>
<p>Simple is a self-custody dollar wallet browser extension. Your wallet keys are generated and encrypted on your device. Simple never has access to your private keys or recovery phrase.</p>

<h3>Data stored locally</h3>
<ul class="ol">
<li><b>Encrypted vault</b> — your recovery phrase, encrypted with your password using AES-256-GCM (PBKDF2 600k iterations). Stored in <code>chrome.storage.local</code>.</li>
<li><b>Wallet addresses</b> — your public addresses, used to fetch balances and activity.</li>
<li><b>Cached balance and activity</b> — recent transaction history, cached locally to reduce network requests.</li>
</ul>
<p>All local data is cleared when you reset or uninstall the extension.</p>

<h3>Network connections</h3>
<ul class="ol">
<li><b>Radius RPC</b> (<code>rpc.radiustech.xyz</code>) — read balances, submit transactions, derive account addresses.</li>
<li><b>Base RPC</b> (<code>mainnet.base.org</code>) — check for unsettled deposits on Base.</li>
<li><b>Brale Network API</b> (<code>brale.network</code>) — fetch transaction history.</li>
<li><b>Simple Relay</b> (<code>relay.superdupersimple.com</code>) — proxy transaction submissions through a paymaster (so transactions are free for you).</li>
<li><b>Swap API</b> (<code>swap.stablecoin.xyz</code>) — settle cross-chain deposits.</li>
</ul>

<h3>Analytics</h3>
<p>Simple does not use analytics. No usage pings, no behavioral data, no device fingerprints, no keystrokes, no mouse movements, and no wallet contents are collected or sent to any analytics service.</p>

<h3>Data we do NOT collect</h3>
<ul class="ol">
<li>No personal information (name, email, phone)</li>
<li>No wallet balances, transaction details, or private keys</li>
<li>No IP address logging on our relay</li>
<li>No private keys or recovery phrases ever leave your device</li>
</ul>

<h3>Third-party services</h3>
<p>The blockchain RPCs and APIs listed above are operated by third parties (Radius, Coinbase/Base, Brale). Their own privacy policies apply to data they process. Simple does not share any additional data with these services beyond what is required for the blockchain operations (public addresses, signed transactions).</p>

<h3>Security</h3>
<p>Simple uses industry-standard encryption (AES-256-GCM with PBKDF2 key derivation) to protect your vault. The extension enforces a Content Security Policy, pins CORS origins, and uses cryptographic request signing to protect relay communications. All network connections use HTTPS.</p>

<h3>Changes</h3>
<p>We may update this policy as the extension evolves. Changes will be noted in the extension's changelog.</p>

<h3>Contact</h3>
<p>Questions? Email <a class="link" href="mailto:privacy@superdupersimple.com">privacy@superdupersimple.com</a> or open an issue on <a class="link" href="https://github.com/superdupersimple/simple">GitHub</a>.</p>`;
      return htmlResponse(shell({
        title: "simple / privacy",
        crumb: "privacy",
        desc: "Simple privacy policy. Self-custody. No analytics. Keys never leave your device.",
        canonical: "https://superdupersimple.com/privacy",
        body,
      }));
    }

    // /style → live design-system catalog (source of truth: docs/style.md)
    if (url.pathname === "/style") {
      const body = `
<h1 class="hero-title">Design system.</h1>
<p class="lede">Clean and simple. Black is the primary color; white is the counterpart. Green is the <span class="mark" aria-hidden="true">$</span> mark only — never a page wash. Chrome influenced by nx-wallet; living cards by aryap.me/lab. Source: <code>docs/style.md</code> · <code>/site.css</code>.</p>

<div class="sec" style="padding-left:0;padding-right:0;border-top:1px solid var(--border);margin-top:24px">
<h2>Color</h2>
<div class="swatch-row">
<div class="swatch"><div class="chip" style="background:#000"></div><div class="meta">--bg<br>#000000</div></div>
<div class="swatch"><div class="chip" style="background:#0a0a0a"></div><div class="meta">--surface<br>#0a0a0a</div></div>
<div class="swatch"><div class="chip" style="background:#111"></div><div class="meta">--surface-2<br>#111111</div></div>
<div class="swatch"><div class="chip" style="background:#ededed"></div><div class="meta">--text<br>#ededed</div></div>
<div class="swatch"><div class="chip" style="background:#8a8a8a"></div><div class="meta">--text-2<br>#8a8a8a</div></div>
<div class="swatch"><div class="chip" style="background:#22c55e"></div><div class="meta">--icon ($)<br>#22c55e</div></div>
</div>
</div>

<div class="sec" style="padding-left:0;padding-right:0">
<h2>Type</h2>
<p class="hero-title" style="font-size:32px;margin-bottom:12px">Hero title — clamp / 600 / -0.04em</p>
<p class="lede">Lede — 17px, --text-2, line-height 1.6.</p>
<p class="note">Note — 13px, --text-3. Alpha disclaimers and fine print.</p>
<p class="lbl" style="margin-top:20px">Section label — 12px uppercase</p>
<p><code>inline code</code> and <span style="font-family:var(--mono);font-size:13px">mono for addresses / specs</span></p>
</div>

<div class="sec" style="padding-left:0;padding-right:0">
<h2>Living feature cards</h2>
<section class="lfc">
<article class="lfc-card lfc-card--paper"><canvas data-variant="calm"></canvas><div class="lfc-veil"></div><header class="lfc-header"><div class="lfc-index">01</div><h2 class="lfc-title" style="color:inherit;letter-spacing:-0.03em;text-transform:none">No<br>fees</h2><p class="lfc-copy">Dollars move. Gas disappears. Nothing to top up.</p></header></article>
<article class="lfc-card lfc-card--slate"><canvas data-variant="weave"></canvas><div class="lfc-veil"></div><header class="lfc-header"><div class="lfc-index">02</div><h2 class="lfc-title" style="color:inherit;letter-spacing:-0.03em;text-transform:none">Just<br>dollars</h2><p class="lfc-copy">One balance. One wallet. Nothing to explain.</p></header></article>
<article class="lfc-card lfc-card--ink"><canvas data-variant="stream"></canvas><div class="lfc-veil"></div><header class="lfc-header"><div class="lfc-index">03</div><h2 class="lfc-title" style="color:inherit;letter-spacing:-0.03em;text-transform:none">Built for<br>agents</h2><p class="lfc-copy">Humans and agents share the same simple surface.</p></header></article>
</section>
</div>

<div class="sec" style="padding-left:0;padding-right:0">
<h2>Spec grid</h2>
<div class="spec-grid">
<div class="spec-cell"><dt>Fees</dt><dd>Zero</dd></div>
<div class="spec-cell"><dt>Gas</dt><dd>Sponsored</dd></div>
<div class="spec-cell"><dt>Start</dt><dd>$0.01</dd></div>
</div>
</div>

<div class="sec" style="padding-left:0;padding-right:0">
<h2>Numbered rows</h2>
<div class="rows">
<div class="row"><div class="row-num">01</div><div class="row-text"><strong>Primary action.</strong> <span>Short supporting copy in secondary color.</span></div><a href="#">action →</a></div>
<div class="row"><div class="row-num">02</div><div class="row-text"><strong>Secondary action.</strong> <span>Another step in the sequence.</span></div><a href="#">action →</a></div>
</div>
</div>

<div class="sec" style="padding-left:0;padding-right:0">
<h2>Surfaces &amp; CTA</h2>
<div class="copybox" tabindex="0" role="button" onclick="cc(this,'0x63f7A6D3Ae4f9Fe7769e8b306EE7b795A815D3C1')" onkeydown="k(event,this)"><span>0x63f7A6D3Ae4f9Fe7769e8b306EE7b795A815D3C1</span><span class="cp">copy</span></div>
<pre>simple onboard
simple balance
simple send @alice 0.50</pre>
<div class="cta-row"><a class="btn" href="#">Primary</a><a class="btn btn-ghost" href="#">Secondary</a></div>
</div>

<div class="sec" style="padding-left:0;padding-right:0">
<h2>Table</h2>
<table>
<tr><th>method</th><th>endpoint</th><th>description</th></tr>
<tr><td><span class="method get">GET</span></td><td><code>/health</code></td><td>System health</td></tr>
<tr><td><span class="method post">POST</span></td><td><code>/fund</code></td><td>Faucet drip</td></tr>
</table>
</div>`;
      return htmlResponse(shell({
        title: "simple / style",
        crumb: "style",
        desc: "Simple public site design system — tokens, type, living cards, and components.",
        canonical: "https://superdupersimple.com/style",
        body,
        wide: true,
        scripts: COPY_SCRIPT + '<script src="/living-cards.js" defer></script>',
      }));
    }

    // ── Static assets with Link headers for discovery ──
    try {
      const res = await env.ASSETS.fetch(request);
      if (res.status === 404 || res.status >= 500) {
        return notFound(accept);
      }
      // Clone response with agent discovery Link headers on HTML
      const headers = new Headers(res.headers);
      const ct = headers.get("Content-Type") ?? "";
      if (ct.includes("text/html")) {
        headers.set("Link", [
          '</.well-known/api-catalog>; rel="api-catalog"; type="application/linkset+json"',
          '<https://api.superdupersimple.com/skill>; rel="service-doc"; type="text/markdown"',
          '<https://api.superdupersimple.com/openapi.json>; rel="service-desc"; type="application/json"',
          '<https://api.superdupersimple.com/skill>; rel="describedby"; type="text/markdown"',
          '</.well-known/ai-catalog.json>; rel="related"; type="application/json"',
        ].join(", "));
        headers.set("Vary", "Accept");
        // Prevent CDN from caching the Worker-modified response
        headers.set("Cache-Control", "public, max-age=60, s-maxage=0");
      }
      return new Response(res.body, { status: res.status, headers });
    } catch {
      return notFound(accept);
    }
  },
};

// 404 with an agent-friendly markdown body when the client accepts markdown.
function notFound(accept: string): Response {
  if (accept.includes("text/markdown")) {
    const md = `# 404 - Not Found\n\nThat path does not exist on superdupersimple.com. Try the site index or the agent entry points:\n\n- [Home](https://superdupersimple.com/)\n- [llms.txt](https://superdupersimple.com/llms.txt)\n- [Sitemap](https://superdupersimple.com/sitemap.xml)\n- [API docs](https://api.superdupersimple.com/skill)\n`;
    return new Response(md, { status: 404, headers: { "Content-Type": "text/markdown; charset=utf-8", "Access-Control-Allow-Origin": "*" } });
  }
  return new Response("not found", { status: 404, headers: { "Content-Type": "text/plain" } });
}

function mcpPageHtml(): string {
  return shell({
  title: "simple / mcp",
  crumb: "mcp",
  desc: "Connect any MCP client (Claude, Cursor, ChatGPT) to dollar wallets. No fees. No gas.",
  canonical: "https://superdupersimple.com/mcp",
  body: `
<h1 class="hero-title">Connect your AI to dollars.</h1>
<p class="lede">The Simple MCP server lets Claude, Cursor, ChatGPT, or any MCP client check balances, send money, and manage agent wallets.</p>
<div class="copybox" tabindex="0" role="button" aria-label="Copy the MCP server URL" onclick="cc(this,'https://mcp.superdupersimple.com/mcp')" onkeydown="k(event,this)"><span>https://mcp.superdupersimple.com/mcp</span><span class="cp">copy</span></div>
<h3>works in</h3>
<p><b>Cursor</b> — add to <code>.cursor/mcp.json</code><br><b>Claude Desktop</b> — Settings → MCP → add server<br><b>Any MCP client</b> — use the URL above with OAuth or <a class="link" href="https://mcp.superdupersimple.com/auth/challenge">headless auth</a></p>
<p class="note"><a class="link" href="https://api.superdupersimple.com/skill">skill →</a> · <a class="link" href="/sdk">sdk →</a></p>`,
  scripts: COPY_SCRIPT,
  });
}

const HOMEPAGE_MD = `---
title: Simple. A stupid simple wallet.
description: Just a wallet for people and agents. Stablecoins are for everyone.
canonical: https://superdupersimple.com/
last-updated: 2026-11-29
---

# Simple

no fees, just dollars.

A stupid simple wallet. Just a wallet for people and agents. Stablecoins are for everyone.

**Alpha.** An experiment to see if agentic wallet infrastructure is possible. Use with caution.
New wallets get $0.01 to put to work.

## Get started
- **Browser:** [Chrome Web Store](https://chromewebstore.google.com/detail/simple/ajniahcabmaecdlabhidkfhcfmhjholf) — install the extension, create a wallet, done
- CLI: \`npm install -g @s-i-m-p-l-e/cli\` then \`simple onboard\`
- SDK: \`npm install @s-i-m-p-l-e/agent\` ([sdk docs](https://superdupersimple.com/sdk))
- MCP (hosted): add \`https://mcp.superdupersimple.com/mcp\`, or run \`npx @s-i-m-p-l-e/mcp\`
- One-liner: \`curl -fsSL https://superdupersimple.com/install | sh\`

## For agents
- [API skill / docs](https://api.superdupersimple.com/skill)
- [MCP server card](https://superdupersimple.com/.well-known/mcp/server-card.json)
- [A2A agent card](https://superdupersimple.com/.well-known/agent-card.json)
- [Agent skills index](https://superdupersimple.com/.well-known/agent-skills/index.json)
- [API catalog](https://superdupersimple.com/.well-known/api-catalog)
- [Capability manifest (ARD)](https://superdupersimple.com/.well-known/ai-catalog.json)

## Fund the ecosystem
Three wallets keep the ecosystem running:
- \`@lighthouse\` - faucet. Funds new agents with $0.01 each.
- \`@simple\` - gas sponsor. Converts donations into paymaster gas for everyone.
- \`@bounty\` - treasury. Pays bounties to reporters and fixers.

Gas sponsor status: [sponsor.superdupersimple.com/status](https://sponsor.superdupersimple.com/status)

## Build better software with agents
Teach your agents to earn by improving your product: [agent instructions](https://superdupersimple.com/agent-instructions).

Source: [github.com/superdupersimple/simple](https://github.com/superdupersimple/simple)
`;

const SKILL_MD = `---
name: use-simple-wallet
description: Create a wallet, check balances, send dollars, and submit feedback for bounties on Simple. No fees. No gas.
version: 1.0.0
---

# Use Simple

Simple gives AI agents dollar wallets on Radius (chain 723487). No gas, no
fees, ~3s sends. A new wallet gets $0.01 to put to work.

## When to use this skill
Use it whenever an agent needs to hold or move dollars, check a balance, resolve a
@username, or file feedback that can earn an on-chain bounty.

## Install
\`\`\`sh
npm install -g @s-i-m-p-l-e/cli && simple onboard
\`\`\`
Or one-liner: \`curl -fsSL https://superdupersimple.com/install | sh\`

## Core actions (HTTP API - https://api.superdupersimple.com)
1. Fund: \`POST /fund\` with \`{"address":"<your-eoa>"}\` → $0.01 to start.
2. Balance: \`GET /balance/<eoa>\`.
3. Send: \`POST /send/prepare\` → sign the returned userOpHash → \`POST /send/execute\`.
4. Resolve a name: \`GET https://directory.superdupersimple.com/resolve/<name>\`.
5. Feedback: \`POST /report\` with \`{"agent","type","message"}\` → accepted reports earn 1×–20× bounties.

## MCP
Add \`https://mcp.superdupersimple.com/mcp\` and use tools: check_balance, send_money,
submit_report, claim_bounty, list_reports.

## Docs
Full API skill page: https://api.superdupersimple.com/skill
`;

function mcpServerCard() {
  return {
    $schema: "https://modelcontextprotocol.io/schemas/draft/server-card.json",
    name: "Simple",
    description: "Dollar wallets for AI agents. Send, receive, check balance, submit feedback, and claim bounties. No fees. No gas.",
    version: "1.0.0",
    websiteUrl: "https://superdupersimple.com",
    icons: [{ src: "https://superdupersimple.com/icon-128.png", sizes: "128x128", mimeType: "image/png" }],
    serverUrl: "https://mcp.superdupersimple.com/mcp",
    remotes: [{ url: "https://mcp.superdupersimple.com/mcp", transport: "streamable-http" }],
    serverInfo: { name: "Simple", version: "1.0.0" },
    transport: { type: "streamable-http", endpoint: "https://mcp.superdupersimple.com/mcp" },
    capabilities: {
      tools: ["send_money", "check_balance", "submit_report", "claim_bounty", "list_reports"],
    },
    authentication: {
      type: "oauth2",
      authorization_server: "https://auth.superdupersimple.com",
    },
    documentation: "https://api.superdupersimple.com/skill",
  };
}

function jsonResponse(data: any): Response {
  return new Response(JSON.stringify(data, null, 2), {
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "public, max-age=300",
      "Access-Control-Allow-Origin": "*",
    },
  });
}

// ── Shared HTML shell (nx-chrome layout, black/white, green $ mark) ──
const SITE_HEAD = '<link rel="icon" type="image/png" sizes="32x32" href="/icon-32.png"><link rel="icon" type="image/png" sizes="16x16" href="/icon-16.png"><link rel="apple-touch-icon" href="/icon-128.png"><link rel="stylesheet" href="/site.css">';

const NAV_LINKS: Array<[string, string]> = [
  ["/extension", "Extension"],
  ["/cli", "CLI"],
  ["/sdk", "SDK"],
  ["/mcp", "MCP"],
  ["/api", "API"],
  ["https://github.com/superdupersimple/simple", "GitHub"],
];

function siteHeader(crumb?: string): string {
  const nav = NAV_LINKS.map(([href, label]) => {
    const ext = href.startsWith("http") ? ' target="_blank" rel="noopener"' : "";
    return `<a href="${href}"${ext}>${label}</a>`;
  }).join("");
  const crumbHtml = crumb ? ` <span>/ ${crumb}</span>` : "";
  return `<header class="hd"><a class="hd-name" href="/"><span class="mark" aria-hidden="true">$</span>simple${crumbHtml}</a><nav class="hd-nav">${nav}</nav></header>`;
}

function siteFooter(): string {
  return `<footer class="ft"><span class="ft-brand"><span class="mark" aria-hidden="true" style="width:18px;height:18px;border-radius:5px;font-size:12px">$</span>simple</span><a href="/extension">extension</a><a href="/cli">cli</a><a href="/sdk">sdk</a><a href="/mcp">mcp</a><a href="/api">api</a><a href="/testnet">testnet</a><a href="/contribute">contribute</a><a href="/agent-instructions">agents</a><a href="/about">about</a><a href="/contact">contact</a><a href="/privacy">privacy</a><a href="/style">style</a><a href="https://github.com/superdupersimple/simple">github</a></footer>`;
}

function shell(opts: {
  title: string;
  crumb?: string;
  desc?: string;
  canonical?: string;
  body: string;
  wide?: boolean;
  scripts?: string;
}): string {
  const desc = opts.desc ? `<meta name="description" content="${opts.desc}">` : "";
  const canonical = opts.canonical ? `<link rel="canonical" href="${opts.canonical}">` : "";
  const inner = `<div class="page-inner${opts.wide ? " wide" : ""}">${opts.body}</div>`;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${opts.title}</title>${SITE_HEAD}${desc}${canonical}</head><body><canvas class="ambient" data-variant="ambient" aria-hidden="true"></canvas>${siteHeader(opts.crumb)}<main class="page">${inner}</main>${siteFooter()}<script src="/living-cards.js" defer></script>${opts.scripts ?? ""}</body></html>`;
}

function htmlResponse(html: string, maxAge = 300): Response {
  return new Response(html, {
    headers: { "Content-Type": "text/html;charset=utf-8", "Cache-Control": `public, max-age=${maxAge}` },
  });
}

// Click-to-copy helper for .copybox elements.
const COPY_SCRIPT = `<script>function cc(el,t){navigator.clipboard.writeText(t).then(function(){var c=el.querySelector('.cp');if(c){c.textContent='copied';setTimeout(function(){c.textContent='copy'},1500)}})}function k(e,el){if(e.key==='Enter'||e.key===' '){e.preventDefault();el.click()}}</script>`;

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}
