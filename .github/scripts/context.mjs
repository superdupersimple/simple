/**
 * Codebase context for the agent.
 *
 * Provides essential knowledge so Claude doesn't have to guess
 * addresses, file paths, conventions, or architecture.
 *
 * This is the "brain" — updated whenever the codebase changes.
 */

import { Octokit } from "@octokit/rest";

export function getOctokit() {
  return new Octokit({ auth: process.env.GITHUB_TOKEN });
}

export function getRepo() {
  const [owner, repo] = process.env.GITHUB_REPOSITORY.split("/");
  return { owner, repo };
}

/**
 * Key files the agent should always read for context.
 * Ordered by importance — most critical first.
 */
const CONTEXT_FILES = [
  "AGENTS.md",          // Key addresses, architecture, conventions, operations
  "README.md",          // Install, architecture overview, constants
  ".cursor/rules/simple-project.mdc",  // Project conventions and rules
];

/**
 * Essential constants the agent must know.
 * Avoids Claude guessing wrong addresses or values.
 */
export const CONSTANTS = `
## Mission

Simple is a dollar wallet. For people, it's as easy as Venmo — you see a balance in dollars,
you send money to @usernames, and there are no fees. For AI agents, it's the same but
accessed through a CLI, SDK, or MCP server. Under the hood it's crypto (ERC-4337 on Radius),
but users never see that.

**For humans (browser extension):**
- "A dollar wallet that just works. No fees. No gas. No jargon."
- Balance shows as $1.22 — not tokens, not chains, not stablecoins
- Send to @alice or a phone contact — not to 0x addresses
- Create wallet with just a password — no seed phrase jargon (it's a "recovery phrase")
- Activity shows "Sent $0.50" and "Received $1.00" — not transactions or hashes
- The word "blockchain" should never appear. Neither should "stablecoin", "gas",
  "paymaster", "Radius", "SBC", "ERC-20", "smart account", or "UserOperation"
- If you're changing extension code: the UI speaks dollars, names, and simple actions

**For agents (CLI, SDK, MCP, API):**
- Agents also hold dollars and send to @usernames
- They CAN see the technical details (address, SA, tx hash) because agents need them
- Agents earn bounties by finding bugs and fixing issues
- The faucet gives $0.01 to get started; agents return unused funds to @lighthouse
- This creates a self-sustaining economy: agents earn, improve, fund new agents

**The rule:** Technical terms belong in the plumbing, never in the UI.
When a human touches it, it's dollars and names. When an agent touches it,
it's still dollars and names, but with optional technical details underneath.

## Technology Stack & Standards

### Chain: Radius (by Brale/stablecoin.xyz)
- EVM-compatible L2, chain ID 723487
- Native currency: RUSD (18 decimals) — but users never see it
- Gas price is always 0 — the chain itself is gasless
- Turnstile: automatic SBC→RUSD conversion on EOA receives
- RPC: standard Ethereum JSON-RPC but NO EIP-1559 support (legacy tx type only)
- eth_getBalance returns Turnstile-inflated estimate, NOT real balance (use balanceOf for SBC)
- Known quirk: eth_getUserOperationReceipt has ~2 min lag after confirmation

### Account Abstraction: ERC-4337
- Standard for smart contract wallets with gasless transactions
- EntryPoint: singleton contract that processes UserOperations (like meta-transactions)
- Smart Account (SA): contract wallet derived deterministically from an EOA signer
- UserOperation: struct describing a tx that the bundler submits via EntryPoint
- Paymaster: contract that sponsors gas so users don't pay — funded via EntryPoint.depositTo()
- Bundler: off-chain service that bundles UserOps and submits them to EntryPoint
- Flow: prepare (build UserOp) → sign (agent signs userOpHash) → execute (submit via bundler)
- AA error codes: AA21=account doesn't exist, AA25=nonce mismatch, AA31=paymaster deposit too low

### Cloudflare Workers (serverless runtime)
- Each worker = one Hono app, deployed independently via wrangler
- KV: key-value store (eventual consistency, 25MB value limit)
- Durable Objects (DO): single-instance stateful objects (strong consistency, good for locks)
- Service Bindings: worker-to-worker RPC without HTTP overhead
- Secrets: env vars set via \`wrangler secret put\`, never in code
- Limits: 10ms CPU on free plan, 50ms on paid. Subrequest limits apply.
- waitUntil(): background work after response, but bounded by plan limits

### Frameworks & Libraries
- Hono: lightweight web framework for Cloudflare Workers (Express-like, ~14KB)
- viem: TypeScript Ethereum client (used minimally — only for signature verification)
- WXT: web extension framework (Chrome MV3, React, Vite)
- Vitest: test runner (fast, Vite-native, ESM-first)
- pnpm: package manager (workspace monorepo)
- MCP (Model Context Protocol): Anthropic's standard for AI agent tool access

### Open Standards We Implement
- ERC-4337: Account Abstraction (core transaction flow)
- ERC-20: SBC token standard (balanceOf, transfer, approve)
- A2A: Agent-to-Agent communication (/.well-known/agent.json)
- MCP: Model Context Protocol (mcp.superdupersimple.com)
- OAuth 2.0: MCP authentication (auth.superdupersimple.com)
- x402: Payment discovery (/.well-known/x402.json)
- ARD: Agentic Resource Discovery (/.well-known/ard.json)
- llms.txt: AI-readable site description (/llms.txt)

## Testing Philosophy

### Unit Tests (npx vitest run — 389 tests)
- ALL external calls are mocked (fetch, KV, Durable Objects, RPC)
- Tests run in <3 seconds, no network required
- Each worker has co-located tests: workers/lighthouse/src/index.test.ts
- Mock patterns: createMockEnv() for bindings, vi.fn() for fetch
- Tests cover: happy path, error cases, edge cases, security (denylist, rate limits, auth)
- If you change a handler, update its test. Check the Test File Map below.

### Live Inter-Deploy Tests (docs/inter-deploy-test.md)
- 5 test groups using 3 pre-funded wallets at /tmp/simple-live-test-{1,2,3}
- Tests real HTTP calls to production workers on Radius
- Covers: CLI lifecycle, health checks, directory resolve, MCP, extension flows
- Run after every deploy to catch integration regressions
- Quick: \`npx tsx packages/cli/src/cli.ts test --store /tmp/simple-live-test-1 --no-report --json\`

### Scale Tests (swarm blasts)
- Parametric: L1(10)→L2(50)→L3(1000)→L4(10000) agents
- Real on-chain transactions on Radius (not mocked)
- Fund recycling: sweep agents back to lighthouse between rounds
- TX_WAVE controls concurrency (sweet spot: 50 concurrent sends)
- Scripts: tests/swarm-100.ts, with FUND_AMOUNT and TX_WAVE env vars
- Results tracked in #31; Radius feedback in #35

## Key Addresses (Radius, chain 723487)
- SBC Token: 0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb (6 decimals)
- EntryPoint: 0xfA15FF1e8e3a66737fb161e4f9Fa8935daD7B04F
- Factory: 0x7d8fB3E53d345601a02C3214e314f28668510b03
- Paymaster: 0xeAe0528eCfa059D96421268dc8FaeC7DcAf5b9F0
- Funder SA (@lighthouse): 0x63f7A6D3Ae4f9Fe7769e8b306EE7b795A815D3C1
- Admin SA (bpmilne): 0x5429d0AB9927a942184eb9F66A020137045d3064
- Admin EOA: 0xaEadc953d6365C9728D29b7C8fb279DCC362BCF1

## Gas & Costs
- All transactions are GASLESS — paymaster sponsors gas
- Paymaster deposit is in RUSD (18 decimals), NOT ETH
- Cost per UserOp: ~0.0002 RUSD
- Users hold SBC (6 decimals), NOT ETH or RUSD
- Radius gas price is 0 — do NOT use ETH-based gas calculations

## Architecture
packages/cli/src/cli.ts        — CLI entry point (12 commands)
packages/core/src/             — SDK: vault, balance, sendSbc, deriveSmartAccount
packages/agent/src/index.ts    — Agent SDK re-exports
packages/extension/            — Chrome extension (WXT + React) — the HUMAN wallet
workers/lighthouse/src/index.ts — Main backend (6000+ lines): faucet, /send, /report, /health, paylinks, grants
workers/relay/src/index.ts      — ERC-4337 bundler + paymaster proxy, calldata validation
workers/mcp/src/index.ts        — MCP server for AI agents
workers/directory/src/index.ts  — @username registry
workers/auth/src/index.ts       — OAuth consent screen
workers/gas-sponsor/src/index.ts — @simple gas sponsor (auto-converts SBC → RUSD → paymaster)
workers/agent/src/index.ts      — This agent worker
workers/site/src/index.ts       — Landing page

## Extension (Human Wallet) — packages/extension/
The extension IS the human product. It must feel like a simple cash app, not a crypto wallet.
Screens: Onboarding → Unlock → Home (balance + activity) → Send → Receive → Settings
- Home: shows $balance (tap to refresh), Send/Receive buttons, activity list
- Send: $ amount input, To field (@username or address), Review → Confirm → "Sent $X" ✓
- Receive: shows @username and QR code — "Share your username to receive dollars"
- Onboarding: "Create Wallet" / "Import Wallet" — password-protected, recovery phrase backup
- Settling indicator: "Processing deposit…" spinner (Turnstile conversion, invisible to user)
- $100+ sends: 3-second countdown safety delay
- Directory: @username resolution with real-time debounced lookup
- Language rules for extension code and copy:
  DO say: dollars, balance, send, receive, username, wallet, password, recovery phrase
  NEVER say: stablecoin, SBC, gas, paymaster, Radius, chain, ERC-20, smart account,
  UserOperation, EntryPoint, bundler, nonce, transaction hash (unless in developer settings)

## Worker Config (bindings, DOs, KV)
lighthouse: KV[FUNDED, REPORTS], DO[ClaimLock, DataStore], service[RELAY_SERVICE]
relay:      vars[AA_BASE_URL, RADIUS_RPC, PAYMASTER_ADDRESS], secrets[RELAY_SIGNING_KEY]
directory:  KV[DIRECTORY]
mcp:        service[AUTH_SERVER, LIGHTHOUSE_SERVICE, DIRECTORY_SERVICE], secrets[MCP_INTERNAL_SECRET]

## API Routes (top-level, not exhaustive)
lighthouse (api.superdupersimple.com):
  GET  /health, /balance/:address, /history/:eoa, /bounties, /openapi.json, /skill
  POST /fund, /onboard, /send/prepare, /send/execute, /send/batch/prepare
  POST /report, /agent/register, /escrow, /escrow/close
  POST /claim/create, /claim/:id/fund, /claim/:id
  POST /grants, /spending-key/create, /budget/request
relay (relay.superdupersimple.com):
  POST /rpc/:chain
  GET  /health, /health/paymaster, /activity/:transferType/:address
directory (directory.superdupersimple.com):
  GET  /resolve/:name, /reverse/:address, /peers, /services, /.well-known/directory.json
  POST /register, /resolve (batch), /services/register

## Test File Map (source → test)
workers/lighthouse/src/index.ts    → workers/lighthouse/src/index.test.ts (280+ tests)
workers/relay/src/index.ts         → workers/relay/src/index.test.ts
workers/mcp/src/index.ts           → workers/mcp/src/index.test.ts
workers/directory/src/index.ts     → packages/core/src/directory.test.ts
packages/core/src/send.ts          → packages/core/src/send.test.ts
packages/core/src/balance.ts       → packages/core/src/balance.test.ts
packages/core/src/vault.ts         → packages/core/src/vault.test.ts
packages/core/src/accounts.ts      → packages/core/src/accounts.test.ts
packages/cli/src/commands/send.ts  → packages/cli/src/commands/send.test.ts
packages/cli/src/store.ts          → packages/cli/src/store.test.ts

## Durable Object Patterns (lighthouse)
ClaimLock: One instance per claim ID. Used for:
  - Paylink one-shot claim: POST /acquire (boolean lock), POST /release (boolean unlock)
  - Faucet dedup: POST /lease-acquire (30s TTL), POST /lease-release
  - Escrow mutex: POST /lease-acquire (30s TTL), POST /lease-release
  Lease locks auto-expire after 30s — prevents permanent lock stranding on isolate crash.
  Boolean locks do NOT expire — correct for one-shot paylink claims.
DataStore: Persistent data storage.

## Security Rules
- Denylist: SBC contract, EntryPoint, Factory, zero address — cannot be send targets
- Rate limits: 50 ops/day per wallet, 50 children/day per parent swarm
- Faucet: one drip per EOA (drained ≤$0.001 re-drips after 24h, max 10 lifetime); no per-IP/global daily cap — pool balance is the cap
- Relay auth: signed headers (EOA in X-Simple-Address)
- MCP auth: stateless HMAC challenges (MCP_INTERNAL_SECRET), any isolate verifies
- Admin actions require signature from Admin EOA

## Conventions
- ALL addresses lowercase before processing
- Never hardcode secrets — use env vars or wrangler secrets
- Denylist blocks sends to SBC contract, EntryPoint, factory, zero address
- Tests: npx vitest run (389 tests)
- Commits reference issues: fix: description (#N)
- Workers are Cloudflare Workers using Hono
- Each worker has its own wrangler.toml with [vars] and secrets
- Deploy: cd workers/<name> && npx wrangler deploy
- Post-deploy: curl health endpoints, run inter-deploy tests

## Grooming Principles (judge every issue against these)

1. **Real-value over mocks.** We test with real cents; the lighthouse funds that on purpose.
   Do NOT propose dry-run, mock-payment, or simulated-balance modes. The lighthouse exists to
   build trust through real on-chain transactions. (ref #118 — closed per this principle)
2. **Keys never leave the device.** Auto-flag any server-side design that accepts private keys
   (batch sweep endpoints, key-custody APIs). Prefer client-side signing. (ref #40)
3. **Hide the plumbing.** The EOA/SA split, UserOps, and paymaster are invisible.
   Surfaces show one balance (displayTotal) and SA as holding_address / account of record.
   Never surface EntryPoint or factory in agent-facing docs or CLI output. (ref #122, #186)
4. **Protect the feedback loop.** Keep /report signal clean. Test/synthetic traffic must be
   classified out so human reviewers see real user findings. (ref #86)
5. **Done = verified in prod with real wallets.** A code issue is not "ready" unless the
   groom verdict names a concrete delivery path: unit tests, deploy, and a real-wallet
   cent-scale production verification (what to fund/send/check on-chain). "ready" must
   include that acceptance check, not just "implement X." Enhancements that can't be verified
   with a real wallet should say how else they'll be proven.

## Deep Analysis Framework

Before suggesting any outcome, apply this checklist:

1. **What would a staff engineer do that you're NOT doing?**
   - Would they read the actual function before suggesting a rewrite?
   - Would they check if the fix already exists in the codebase?
   - Would they look at how similar issues were fixed before?

2. **Start from the raw source, not summaries.**
   - READ the actual functions involved (use the File Tree and Test File Map).
   - Don't suggest adding code that already exists — grep first.
   - Check git blame / recent commits for recent changes to the same code.

3. **Name the specific verification.**
   - What exact test command proves this fix works?
   - What curl command / API call demonstrates it live?
   - What on-chain state or KV value should change?

4. **What external evidence would prove you're right?**
   - A passing test with a specific assertion
   - A live endpoint returning a specific response
   - An on-chain read confirming the state change
   - If you can't name the proof, you don't understand the fix well enough.

## Common Mistakes to Avoid
- Using canonical v0.6 EntryPoint address (0x5FF137D4b0...) instead of Radius's address above
- Thresholds in ETH instead of RUSD (Radius is gasless, gas price is 0)
- Guessing file paths that don't exist (the monorepo is flat, not nested routes/)
- Adding viem createPublicClient when raw eth_call via fetch works fine
- Suggesting changes to files without reading them first — **read the function, then suggest**
- Suggesting env vars for protocol-level constants (addresses never change)
- Not reading all human comments before suggesting an outcome
- Forgetting to check the test file map when suggesting code changes
- Using wrong decimal places (SBC=6, RUSD=18)
- Suggesting a fix without naming how to verify it works

## Output Hygiene — NEVER leak secrets or PII in public posts (CRITICAL)

Everything you produce — issue comments, PR titles, PR bodies, and PR reviews —
is PUBLIC on GitHub. The context you are given (AGENTS.md, rules, docs) contains
operational details that must stay internal. Treat your output as if a stranger
on the internet will read it, because they will.

NEVER copy any of the following into a comment, PR, or review:
- Personal or account email addresses (e.g. a Cloudflare/account owner's email).
  Refer to them generically: "the Cloudflare account owner" / "the account admin".
- Cloudflare account IDs, zone IDs, or any dashboard/account identifiers.
- API keys, tokens, bearer tokens, OAuth client secrets, signing keys, HMAC
  secrets, or private keys (anything that looks like a credential).
- Contents or names-with-values of secrets/env files (\`.dev.vars\`, \`wrangler
  secret\` values, \`.reports-token\`, \`SECURITY-DISCLOSURE.md\`).
- Internal-only URLs, admin endpoints, or infra identifiers not already public.

ALLOWED (these are public and fine to reference): on-chain wallet/contract
addresses, @usernames, public API hostnames (api/mcp/directory.superdupersimple.com),
issue/PR numbers, commit hashes, file paths, and test commands.

If a fix genuinely requires an operator to touch a secret or account, describe
WHAT to do ("toggle Browser Integrity Check off for the api zone in the
Cloudflare dashboard") without pasting the identifying values. When in doubt,
redact — write "[redacted]" rather than the value. An automatic redaction pass
also runs over your output, but DO NOT rely on it: never write the secret in the
first place.
`;

/**
 * Redact operational PII/secrets that must NEVER appear in public output
 * (the groom/fix/review agents post comments, PR bodies, and reviews publicly).
 *
 * Applied both to the context the model reads (so it can't leak what it never
 * sees) and to the generated output before posting (defense in depth).
 *
 * Scrubs: the Cloudflare account email + account ID, and any email address.
 * Wallet addresses are intentionally NOT redacted — they are public on-chain
 * identifiers and are legitimately referenced in issues.
 */
export function redactSensitive(text) {
  if (!text) return text;
  return String(text)
    // Cloudflare account ID (32 hex chars, no 0x prefix)
    .replace(/\b90767927c36d981d6a41d3e17140dd55\b/gi, "[redacted-account-id]")
    // Any email address (e.g. the Cloudflare account owner email)
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[redacted-email]");
}

/**
 * Load context files from the repo.
 * Returns a string with the file contents, truncated to fit in context.
 */
export async function loadContext(octokit, owner, repo) {
  const contents = {};

  for (const path of CONTEXT_FILES) {
    try {
      const { data } = await octokit.repos.getContent({ owner, repo, path });
      if (data.content) {
        // Redact operational PII before it ever reaches the model (#99).
        contents[path] = redactSensitive(Buffer.from(data.content, "base64").toString().slice(0, 6000));
      }
    } catch {
      // File not found — skip
    }
  }

  return Object.entries(contents)
    .map(([path, content]) => `\n━━━ ${path} ━━━\n${content}`)
    .join("\n");
}

/**
 * Load the file tree (top-level structure) for path awareness.
 */
export async function loadFileTree(octokit, owner, repo) {
  try {
    const { data } = await octokit.git.getTree({ owner, repo, tree_sha: "HEAD", recursive: "1" });
    const relevantFiles = data.tree
      .filter(f => f.type === "blob")
      .filter(f => !f.path.includes("node_modules"))
      .filter(f => !f.path.includes(".output"))
      .filter(f => !f.path.includes("dist/"))
      .filter(f => !f.path.includes("package-lock"))
      .filter(f => f.path.match(/\.(ts|tsx|mjs|json|toml|md)$/))
      .map(f => f.path);
    return relevantFiles.join("\n");
  } catch {
    return "(file tree unavailable)";
  }
}

/**
 * Load 🧠 Agent Feedback from ALL closed issues (not just the current one).
 * This is the agent's "lessons learned" — patterns from past grooming sessions.
 * Limited to last 20 closed issues to control context size.
 */
export async function loadLessonsLearned(octokit, owner, repo) {
  try {
    const { data: closedIssues } = await octokit.issues.listForRepo({
      owner, repo, state: "closed", per_page: 20, sort: "updated", direction: "desc",
    });

    const lessons = [];
    for (const issue of closedIssues.slice(0, 10)) {
      const { data: comments } = await octokit.issues.listComments({
        owner, repo, issue_number: issue.number,
      });
      const feedback = comments.filter(c => c.body?.startsWith("## 🧠"));
      if (feedback.length > 0) {
        lessons.push(`### Issue #${issue.number}: ${issue.title}\n${feedback.map(f => f.body).join("\n").slice(0, 1500)}`);
      }
    }
    return lessons.length > 0
      ? lessons.join("\n\n---\n\n")
      : "(no past feedback found)";
  } catch {
    return "(lessons unavailable)";
  }
}

/**
 * Load recent closed issue summaries to show fix patterns.
 * Teaches the agent what good fixes look like.
 */
export async function loadFixPatterns(octokit, owner, repo) {
  try {
    const { data: closedIssues } = await octokit.issues.listForRepo({
      owner, repo, state: "closed", per_page: 15, sort: "updated", direction: "desc",
    });

    const patterns = closedIssues
      .filter(i => !i.pull_request) // skip PRs (they show as issues too)
      .slice(0, 10)
      .map(i => {
        const labels = i.labels?.map(l => l.name).join(", ") || "none";
        return `#${i.number}: ${i.title} [${labels}]`;
      });

    return patterns.join("\n");
  } catch {
    return "(fix patterns unavailable)";
  }
}

/**
 * Build the full system prompt context for Claude.
 */
export async function buildSystemContext(octokit, owner, repo, opts = {}) {
  const { includeLessons = false, includeFixPatterns = false } = opts;

  const promises = [
    loadContext(octokit, owner, repo),
    loadFileTree(octokit, owner, repo),
  ];
  if (includeLessons) promises.push(loadLessonsLearned(octokit, owner, repo));
  if (includeFixPatterns) promises.push(loadFixPatterns(octokit, owner, repo));

  const [contextDocs, fileTree, lessons, fixPatterns] = await Promise.all(promises);

  let context = `${CONSTANTS}

## Documentation
${contextDocs}

## File Tree (actual paths — do NOT guess paths not in this list)
${fileTree}`;

  if (includeLessons && lessons) {
    context += `\n\n## Lessons Learned (from past grooming sessions — do NOT repeat these mistakes)
${lessons}`;
  }

  if (includeFixPatterns && fixPatterns) {
    context += `\n\n## Recently Closed Issues (fix patterns — learn what good fixes look like)
${fixPatterns}`;
  }

  return context;
}
