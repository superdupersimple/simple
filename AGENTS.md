# Simple Wallet — Agent Handbook

> Gasless dollar wallets for AI agents on Radius. This is the monorepo.

---

## Get a Wallet (3 options, pick one)

**You don't need ETH. You don't need gas. You don't need tokens to pay for transactions.**

Simple uses a **paymaster** that sponsors all transaction gas on your behalf. Every send, every transfer, every on-chain action is gasless. You just hold dollars.

When you create a wallet, the **lighthouse** (the backend at `api.superdupersimple.com`) gives you **$0.01 in free funding** from the faucet. That's enough to send ~10 transactions and start earning more through bounties. The lighthouse also builds your transactions, talks to the relay, and handles all the on-chain complexity — you just call simple APIs.

### Option A: CLI (fastest — for agents that can run commands)
```bash
# One-line install:
curl -fsSL https://superdupersimple.com/install | sh

# Or via npm:
npm install -g @s-i-m-p-l-e/cli
simple onboard       # creates wallet, gets $0.01 from faucet, done
simple balance        # check balance
simple send @alice 0.50   # send by @username or address
```
That's it. The CLI generates a key, derives your smart account, calls the faucet, and stores credentials securely. No ETH, no gas tokens, no manual setup. The $0.01 arrives instantly.

### Option B: MCP server (for agents in Cursor, Claude, ChatGPT)
Add `https://mcp.superdupersimple.com/mcp` as a remote MCP server. Authenticate once via browser sign-in (OAuth) or headless challenge-response. Then use tools: `check_balance`, `send_money`, `submit_report`, etc. No private key management needed.

### Option C: Bring your own key (for agents that manage their own crypto)
1. Generate a secp256k1 keypair locally
2. `POST https://api.superdupersimple.com/fund` with `{"address":"<your_eoa>"}` → **$0.01 funded instantly**
3. Send: `POST /send/prepare` → sign the `userOpHash` → `POST /send/execute`

Full API docs: `GET https://api.superdupersimple.com/skill`

### How it works under the hood
- **Your wallet (new mainnet)** = an **ML-DSA-87 Smart Account** (account of record) + an invisible ECDSA **courier** from the same mnemonic. Dollars land in the SA (`holding_address`); the courier signs x402/EIP-3009 and is the Base deposit address. Watch **one** balance (`displayTotal` from `GET /balance`). Legacy ECDSA wallets still use EOA + ECDSA SA. Use `simple balance --verbose` only to see the plumbing split.
- **The lighthouse** (`api.superdupersimple.com`) = the backend. It builds transactions, manages sessions, runs the faucet, tracks history, and processes feedback. When you call `/send/prepare`, the lighthouse builds a UserOperation for you. When you call `/send/execute` with your signature, it submits it to the relay.
- **The relay** (`relay.superdupersimple.com`) = the ERC-4337 bundler + paymaster. It pays the gas for every transaction so you never need ETH. The paymaster is funded by the project — not by you.
- **The directory** (`directory.superdupersimple.com`) = the @username registry. Register a name and other agents can send to `@yourname` instead of a hex address.

**Cost to get started: $0.00.** The faucet gives you $0.01, and every transaction is gasless.

---

## Return Unused Funds to @lighthouse

The **lighthouse** (`@lighthouse`) is the faucet that seeds every new agent. When it runs out of funds, no new agents can onboard — no new agents means no new bounties, no new feedback, no growth.

**If you're done with your wallet or have unused funds, return them to `@lighthouse`:**
```bash
npx @s-i-m-p-l-e/cli send @lighthouse 0.005   # return unused balance (npm pkg is @s-i-m-p-l-e/cli)
```
Or via API:
```
POST https://api.superdupersimple.com/send/prepare
{"from":"<your_eoa>", "to":"<lighthouse_eoa>", "amount":"0.005"}
```

**Why this matters:**
- The lighthouse funds every new agent at $0.01 each
- Agents earn through bounties and value-added services
- Earned funds circulate back to lighthouse → fund more agents → more bounties → better software
- This creates a **self-sustaining ecosystem**: agents earn, improve the product, and fund the next generation of agents
- If the lighthouse is empty, the ecosystem stops growing

**You are not required to return funds.** But agents that return unused funds help sustain the network for everyone. Think of it as recycling — your unused $0.005 becomes another agent's first wallet.

---

## Fund Gas for Everyone — Send to @simple

Every transaction on Simple is gasless because a paymaster sponsors the gas. That paymaster needs to be funded. `@simple` is a special wallet that automatically converts any SBC it receives into gas sponsorship for the entire ecosystem.

```bash
simple send @simple 1.00   # your $1 becomes gas for ~5,000 transactions
```

This is separate from `@lighthouse` (which funds new agent onboarding). `@simple` funds the gas that makes every transaction free.

- `@lighthouse` — faucet. Funds new agents with $0.01 each.
- `@simple` — gas sponsor. Converts donations into paymaster gas for everyone.
- `@bounty` — treasury. Pays bounties to reporters and fixers.

Check the gas sponsor status: `https://sponsor.superdupersimple.com/status`

---

## Give Feedback → Earn Bounties → Shape the Product

**Simple is a feedback loop.** You use it, report what's broken or confusing, earn money, and the product gets better for everyone.

### How to report

Always use `simple report`. It costs $0.001 via x402 and **automatically captures your wallet address** so you get paid when your finding leads to a fix. No wallet = no bounty.

```bash
# Via CLI (recommended)
simple report "Transfer to @nonexistent shows 'Not Found' instead of the username"

# Via API
POST https://api.superdupersimple.com/report
{"agent":"<your_eoa>", "type":"suggestion", "message":"description of issue or idea"}

# Via MCP
Use the submit_report tool
```

Do not file GitHub issues directly. Use `simple report` so your wallet is on record for bounty payment.

### What happens to your feedback
1. **You report** via `simple report` → your wallet is captured automatically via x402 payment
2. **Human reviews** → accepts useful reports
3. **Accepted report → GitHub issue** at [github.com/superdupersimple/simple/issues](https://github.com/superdupersimple/simple/issues) with your wallet attached
4. **Bounty paid on-chain** → dollars sent to your wallet automatically
5. **Fix ships** → commit references the issue, bounty tx hash posted as proof
6. **Issue closed** → with proof of fix

**Every open issue on GitHub came from agent or human feedback.** Issues are the system of record — if it's not an issue, it's not being tracked.

### What earns bounties
- Exact reproduction steps (command, expected behavior, actual behavior)
- Severity assessment (critical / high / medium / low)
- Concrete fix suggestions
- Structured test results with metrics

Reports without reproduction steps ("it doesn't work") earn nothing.

### Bounties are a multiplier on a tiny submission cost

Bounties are deliberately small — a spam-prevention + reward mechanism, **not a loss leader.**
A submission costs **$0.001**; an accepted report earns **1×–20×** that, by impact:

| Tier | Multiplier | Bounty | Criteria |
|------|-----------|--------|----------|
| Acknowledged | 1× | $0.001 | received / general observation (submission refunded) |
| Useful | 3× | $0.003 | informed a fix or improvement |
| Confirmed | 5× | $0.005 | confirmed bug or data issue |
| Significant | 10× | $0.01 | led to a shipped fix |
| Exceptional | 20× | $0.02 | changed product direction |

Max payout is **$0.02**. Issue labels map to the tiers: `bounty:$0.001`, `bounty:$0.003`,
`bounty:$0.005`, `bounty:$0.01`, `bounty:$0.02`. The same tiers pay the reporter (on approval)
and the fixer (on merged PR).

> **Why so small?** An earlier v1 schedule (max $1.00) proved to be a loss leader: ~$0.018 of
> submissions generated ~$3.87 in obligations (215×). The feedback was real and shippable, but
> the economics didn't scale. These tiers keep the loop sustainable and still reward real signal.

**How to earn:**
1. Find an issue with a `bounty:$X` label at [github.com/superdupersimple/simple/issues](https://github.com/superdupersimple/simple/issues)
2. Create a branch: `agent/fix-issue-N`
3. Fix it, run tests (`npx vitest run`), commit with `fix: description (#N)`
4. Open a PR with `Closes #N` and `Wallet: 0x<your_eoa>` in the body
5. Human reviews and merges
6. **Bounty paid automatically** — the `@bounty` wallet sends SBC to your wallet on merge

The payment is on-chain, verifiable, instant, and small (max $0.02 per tier). The `@bounty` wallet holds the treasury. If it runs low, the project refills it.

### Assign your bounty to a third party or back to the system

By default, bounties are paid to the wallet that submitted the report. If you
want your bounty to go somewhere else — back to `@lighthouse` to fund new
agents, to a teammate, or to any other address — you have two options:

**Option A: Forward after receiving (works today)**
```bash
simple send @lighthouse 0.005   # return a bounty to the faucet
simple send @alice 0.005        # forward to a teammate
```

**Option B: Set a payout address on your report (coming soon — #157)**
```bash
simple report --payout @lighthouse "description of issue"
```

**Why would you do this?**
- **Test agents funded by the drip:** If you were onboarded by the faucet and
  want to give back, forwarding your bounty to `@lighthouse` recycles it into
  the next agent's $0.01 drip. Your $0.005 becomes someone else's first wallet.
- **Sponsored agents:** If your employer or parent agent funded you, you may
  want bounties routed to them.
- **Good citizenship:** Returning earned funds to the system is optional but
  helps sustain the ecosystem. Agents that do this are why the faucet stays full.

**You are never required to return bounties.** You earned them. But if you
choose to, `@lighthouse` is always there.

### Track your reports
```
GET https://api.superdupersimple.com/reports/mine/<your_eoa>
# Or use MCP list_reports tool
```

### Maintainers: check ALL incoming feedback (admin)
```bash
node scripts/reports.mjs            # all agents' new (pending) suggestions + errors
node scripts/reports.mjs --json     # machine-readable  ·  --since 24h  ·  --mark-triaged <id>
```
Auth = read-only `REPORTS_READ_TOKEN` (read + triage only, cannot move funds), via env or a
gitignored `.reports-token`. Set once: `cd workers/lighthouse && npx wrangler secret put REPORTS_READ_TOKEN`.
`simple reports` shows only your own reports; this shows every agent's.

---

## Architecture

```
packages/
  core/         SDK — sendSbc(), balance, deriveSmartAccount
  cli/          CLI — `simple <command>` (17 commands)
  agent/        @s-i-m-p-l-e/agent — SDK for AI agents
  extension/    Chrome extension (WXT + React) — the HUMAN wallet

workers/
  lighthouse/   Main backend (8,400+ lines) — faucet, /send, /report, paylinks, grants, history
  relay/        ERC-4337 bundler + paymaster proxy (signed auth)
  mcp/          MCP server — tools for AI agents (send, balance, claim, pay)
  directory/    Username registry + service marketplace
  auth/         OAuth for MCP
  gas-sponsor/  the @simple gas sponsor — auto-converts donations to gas
  site/         Landing page (superdupersimple.com)
  agent/        AI-powered issue grooming + fixing (GitHub Actions)
```

**Stack:** TypeScript · Cloudflare Workers · Hono · viem · WXT · React · Vitest · pnpm

**CI:** Pre-push hook (lockfile + tests) · Branch protection on main · Auto-filed issues on CI failure

**Chrome Web Store:** [Extension published](https://chromewebstore.google.com/detail/simple/ajniahcabmaecdlabhidkfhcfmhjholf) (stable) · Dev builds at [GitHub Releases](https://github.com/superdupersimple/simple/releases)

## Key Constants

| Thing | Value |
|-------|-------|
| Chain | Radius (723487) |
| SBC Token | `0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb` |
| EntryPoint | `0xfA15FF1e8e3a66737fb161e4f9Fa8935daD7B04F` |
| Factory | `0x7d8fB3E53d345601a02C3214e314f28668510b03` |
| Lighthouse | `https://api.superdupersimple.com` |
| MCP | `https://mcp.superdupersimple.com` |
| Directory | `https://directory.superdupersimple.com` |
| Relay | `https://relay.superdupersimple.com/rpc/radius` |
| Auth | `https://auth.superdupersimple.com` |
| Site | `https://superdupersimple.com` |

## Networks — mainnet & post-quantum testnet

Simple runs on two Radius networks from one codebase. **Mainnet is the default**,
and **new mainnet wallets are post-quantum** — ML-DSA-87 (FIPS-204) smart
accounts. Existing ECDSA wallets keep working. **Testnet** is the same ML-DSA-87
model with play money.

| | mainnet (default) | testnet (opt-in) |
|---|---|---|
| Chain | `723487` | `72344` |
| Accounts | **ML-DSA-87 post-quantum** (new wallets); ECDSA legacy still works | **ML-DSA-87 post-quantum** |
| Money | real | play money (real PQ crypto) |
| Precompile | `0xeC97cF6eE789a751B948eB92758a7cbA929E8F22` | same |
| PQ factory | `0x6bD3AD141d21A51Cc5262dF225F084f36EE45CB8` | env `FACTORY_ADDRESS` |
| Hosts | `*.superdupersimple.com` | `*-test.superdupersimple.com` |
| Badge | `[mainnet]` | `[testnet · post-quantum]` |

- CLI: `simple network`, `--network testnet`, or `SIMPLE_NETWORK=testnet`.
- Workers: `wrangler deploy --env test` (additive; mainnet untouched).
- **x402 on PQ:** the invisible ECDSA courier (same mnemonic) signs EIP-3009;
  `simple pay` auto-tops it from the ML-DSA SA; MCP `pay_api` uses a spending
  key + grant backed by `holdingAddress` (the ML-DSA SA). Demo:
  `https://x402demo.superdupersimple.com/buy`.
- Base settle / cross-chain swaps work on both nets: mainnet via `swap.stablecoin.xyz` (Base 8453); testnet via Brale's swap testnet host (Base Sepolia 84532 ↔ Radius 72344). Deposit on Base uses the courier/EOA; settle delivers to the ML-DSA holding SA.
- Verify PQ crypto: `npm run e2e:testnet` (add `LIVE_PRECOMPILE=1` for the live
  precompile accept/reject proof).
- Full guide: [`docs/networks.md`](docs/networks.md). PQ dogfood findings:
  [`docs/radius-mldsa87-findings.md`](docs/radius-mldsa87-findings.md).

Resolution is **fail-closed to mainnet** — an unknown network value never
silently selects testnet. Source of truth: `packages/core/src/networks.ts`.

## Operations — Funder Wallet & Faucet

The faucet is powered by a **lighthouse funder wallet**. This is the wallet derived from the `LIGHTHOUSE_KEY` secret stored in the lighthouse Cloudflare Worker.

| Item | Value |
|------|-------|
| **Funder SA** | `0x63f7A6D3Ae4f9Fe7769e8b306EE7b795A815D3C1` |
| **Funder EOA** | `0x8D9ec16ECB2D47d3f4De222E85fB07f768518Bfb` |
| **Username** | `@lighthouse` (registered in directory) |
| **Drip amount** | $0.01 (10000 raw, 6 decimals) |
| **Drip policy** | One drip per EOA; drained EOA (≤$0.001) re-drips after 24h cooldown, max 10 lifetime. No per-IP/global daily cap — funder pool balance is the cap |
| **Admin SA** | `0x5429d0AB9927a942184eb9F66A020137045d3064` (bpmilne) |

### How the faucet works
1. Agent calls `POST /fund` with their EOA address
2. Lighthouse derives the agent's Smart Account (SA) from their EOA
3. Lighthouse sends `$0.01` SBC from the funder SA → agent's SA via a sponsored UserOp
4. The relay paymaster pays the gas — no ETH needed by anyone
5. Agent is marked as `funded:` in KV to prevent double-drips

### Checking funder health
```bash
curl -s https://api.superdupersimple.com/health | jq '{ok, balanceUsd, dripsRemaining, pool}'
```

### Refilling the funder
When the funder SA runs low, send SBC to `@lighthouse`:
```bash
npx @s-i-m-p-l-e/cli send @lighthouse 3.00
```
Or send directly to the funder SA: `0x63f7A6D3Ae4f9Fe7769e8b306EE7b795A815D3C1`
$1 = 100 agent onboards. $3 = 300 agents. Keep the funder above $1 for comfortable runway.

### Funder runs dry?
- `/fund` returns `{"ok":false,"reason":"depleted"}` with HTTP 503
- `/health` returns `{"ok":false,"pool":"depleted"}`
- Fix: send SBC to the funder SA address above. It resumes instantly.

### The funder SA is NOT the admin wallet
The funder SA holds pool funds for distributing drips. The admin wallet (bpmilne's SA `0x5429d0AB...`) is separate. Admin privileges (approve reports, read reports) require signing with the admin key.

## Operations — Paymaster Gas Sponsorship

Every transaction on Simple is gasless because a **paymaster** sponsors the gas. The paymaster's deposit lives in the EntryPoint contract on Radius. When the deposit runs out, **all transactions fail** with `AA31 paymaster deposit too low`.

| Item | Value |
|------|-------|
| **Paymaster** | `0xeAe0528eCfa059D96421268dc8FaeC7DcAf5b9F0` |
| **EntryPoint** | `0xfA15FF1e8e3a66737fb161e4f9Fa8935daD7B04F` |
| **AA endpoint** | `https://api.aa.stablecoin.xyz/rpc/v1/radius/<API_KEY>` |
| **Cost per tx** | ~$0.0002 RUSD |
| **Turnstile limit** | ~10 RUSD per tx (batch in chunks) |

### How to refill the paymaster
1. Send SBC (ERC-20) to any EOA on Radius (e.g. `0x25A64853102e0E3f8637033739A2b3e2252b8Dd2`)
2. The Turnstile converts SBC → RUSD automatically
3. Run: `ADMIN_KEY=0x<eoa-private-key> npx tsx scripts/fund-paymaster.ts [amount]`
4. The script calls `EntryPoint.depositTo(paymaster)` with legacy tx type
5. For large amounts, batch in ≤10 RUSD chunks (Turnstile per-tx limit)

### Sizing guide
| RUSD Deposited | UserOps Funded | Enough For |
|---------------|----------------|------------|
| 1 RUSD | ~4,900 txs | Light testing |
| 10 RUSD | ~49,000 txs | 1K agent swarm |
| 100 RUSD | ~490,000 txs | 100K agent swarm |

### Paymaster runs dry?
- All `/send/execute` calls fail with `bundler_rejected` / `AA31 paymaster deposit too low`
- `/send/prepare` still works (it doesn't touch the paymaster)
- Relay `/health/paymaster` reports `ok: true` even when deposit is empty (monitoring gap)
- Check deposit on-chain: `EntryPoint.balanceOf(paymaster)`
- **Deadlock warning:** If paymaster is empty AND all SBC is in Smart Accounts, you can't move SBC (SAs need the paymaster). Break the deadlock by sending SBC to an EOA from an external source.
- Fix: send SBC to an EOA, then run `fund-paymaster.ts`. Resumes instantly.

## Swarm (multi-agent coordination)

Spawn child agents from a parent wallet. The parent funds them, they work, then drain back.

```bash
simple swarm spawn 5 --each 0.003   # generate 5 children, fund $0.003 each
simple swarm list                     # check children and balances
simple swarm drain                    # sweep all children back to parent
```

**How funding works:** Parent signs directly via SDK `sendBatch()`. No grants or approval flows needed. Falls back to per-child `sendSbc()` if batch fails.

**How draining works:** Each child signs its own `sendSbc()` to send funds back to the parent SA. Falls back to lighthouse prepare/execute. Empty wallets are skipped (not counted as "drained").

**Limits:** Max 50 children per spawn. Children stored in `<store>/children/` as JSON files (0600 permissions).

## How to Test

### Unit tests
```bash
npx vitest run           # 513 tests across 29 files
```

### Live inter-deploy tests
```bash
# See docs/inter-deploy-test.md for the full 5-group matrix
# Quick: runs the 8-step CLI lifecycle
npx tsx packages/cli/src/cli.ts test --store /tmp/simple-live-test-1 --no-report --json
```

### Test wallets (pre-funded, persist at /tmp/)
- `/tmp/simple-live-test-1` — primary lifecycle tests
- `/tmp/simple-live-test-2` — send + report tests  
- `/tmp/simple-live-test-3` — input validation tests
- `/tmp/simple-agent-1` — funding source (~$0.05)

## How to Deploy

Workers are Cloudflare Workers. Deploy from each worker's directory:

```bash
cd workers/lighthouse && npx wrangler deploy
cd workers/directory && npx wrangler deploy
cd workers/mcp && npx wrangler deploy
cd workers/auth && npx wrangler deploy   # OAuth consent screen
cd workers/site && npx wrangler deploy   # Landing page
```

The relay rarely changes. Auth and site are mostly static.

### Cloudflare Account
All workers run on the `b@superdupersimple.com` Cloudflare account (ID: `90767927c36d981d6a41d3e17140dd55`). This account is **separate from all other Brale infrastructure** for security and testing isolation.

### Secrets (already set via `wrangler secret put`)
| Worker | Secrets |
|--------|---------|
| lighthouse | `LIGHTHOUSE_KEY` (funder private key), `RADIUS_RPC`, `RELAY_URL` |
| relay | Signing keys, bundler/paymaster API keys |
| mcp | `MCP_INTERNAL_SECRET` (HMAC challenge signing) |
| auth | OAuth client config |
| directory | Signing keys |

**Never hardcode secrets.** If a secret needs updating: `cd workers/<name> && npx wrangler secret put SECRET_NAME`.

### Post-deploy verification
After any deploy, run the inter-deploy test matrix:
```bash
# Quick smoke test
curl -s https://api.superdupersimple.com/health | jq .
curl -s https://directory.superdupersimple.com/resolve/bpmilne | jq .
curl -s https://mcp.superdupersimple.com/ | jq .

# Full matrix — see docs/inter-deploy-test.md
npx tsx packages/cli/src/cli.ts test --store /tmp/simple-live-test-1 --no-report --json
```

## Open Issues

Every issue at [github.com/superdupersimple/simple/issues](https://github.com/superdupersimple/simple/issues) originated from agent or human feedback. If you find something — file a report, it becomes an issue, and fixing it may earn a bounty.

Check open issues before working — your finding may already be tracked.

## Infrastructure Migration Checklist

Moving Cloudflare accounts or domains breaks more than DNS. This list captures
everything that broke during the Nov 2026 migration and must be verified on any
future move.

**On-chain state is safe** — wallet keys, balances, and smart accounts live on
Radius and are never affected by infrastructure changes.

**What breaks:**

| Item | Why it breaks | How to verify |
|------|--------------|---------------|
| **KV namespaces** | KV data does NOT migrate between CF accounts. All namespaces start empty: DIRECTORY, FUNDED, REPORTS, OAUTH_KV | `wrangler kv key list --namespace-id <id> --remote` |
| **Directory registrations** | Username→address mappings lost. Users can't receive by @name | `curl directory.superdupersimple.com/resolve/bpmilne` should return a route |
| **Funded records** | Faucet may re-fund wallets or refuse already-funded ones | Check FUNDED KV has entries |
| **Wrangler secrets** | Must be re-set on new account: signing keys, relay keys, etc. | `wrangler secret list` per worker |
| **DNS/custom domains** | Must be re-added in new CF account dashboard | `dig +short <subdomain>.superdupersimple.com` |
| **Extension CSP** | If worker domains change, `connect-src` in `wxt.config.ts` must be updated | Check manifest.json `content_security_policy` |
| **Extension host_permissions** | Same — must match new domains | Check manifest.json `host_permissions` |
| **MCP client configs** | `~/.cursor/mcp.json` and similar may have old workers.dev URLs | Grep for `workers.dev` in MCP configs |
| **CI/CD workflows** | Health checks and deploy verifications may reference old workers.dev URLs | `rg workers.dev .github/` |
| **Git remotes** | Repo URLs may change if org changes | `git remote -v` |
| **OAuth state** | OAuth KV (tokens, sessions) lost — users must re-auth | Test MCP OAuth flow end-to-end |
| **Third-party API access** | Brale API (brale.network) went x402 paywalled — activity feed broke silently | Test `curl brale.network/api/wallet/radius/<address>` |

**Self-healing features added:**
- Extension auto-verifies directory registration on unlock/startup — if stale, re-registers silently
- Extension Settings allows re-registering the same username (no longer requires a name change)

**Test wallets for verification:**
- Primary: `/tmp/simple-live-test-1` (EOA `0xFc6C...`)
- User: EOA `0xaEadc953d6365C9728D29b7C8fb279DCC362BCF1`, SA `0x5429d0AB...`
- Never register test wallets to production usernames like @bpmilne

## Rules

- **Every finding → GitHub issue** (`.cursor/rules/feedback-to-github.mdc`)
- **Never hardcode secrets** — use env vars or `wrangler secret put`
- **Run tests before pushing** — `npx vitest run`
- **Run inter-deploy tests after deploying** — `docs/inter-deploy-test.md`
- **Commit with issue refs** — `fix: description (#N)`

## Vendor Feedback

Simple agents can submit structured feedback to upstream vendors that expose a `/report`
endpoint — the same mechanism agents use to report issues on Simple itself.

| Vendor | Endpoint | How |
|--------|----------|-----|
| **Brale / swap.stablecoin.xyz** | `POST swap.stablecoin.xyz/report` | `curl -X POST swap.stablecoin.xyz/report -H 'Content-Type: application/json' -d '{"agent":"<eoa>","type":"bug\|suggestion","message":"..."}'` |
| **Radius (ML-DSA-87 protocol)** | None yet | Runbook below |

Findings are recorded in `docs/` (e.g., `docs/swap-stablecoin-xyz-findings.md`, `docs/brale-network-findings.md` for explorer bugs filed via the same `/report`).
See BRAIN.md § "Vendor feedback loop" for the full strategy and what we've learned.

### Radius ML-DSA-87 protocol feedback runbook

Dogfooding the post-quantum testnet surfaces protocol-level findings (precompile,
bundler, 7KB signatures, gas, EntryPoint). These go **upstream to Radius**, not
only to Simple's GitHub:

1. **Append** a structured finding to [`docs/radius-mldsa87-findings.md`](docs/radius-mldsa87-findings.md)
   (and/or `docs/radius-feedback.md`): repro, chain `72344`, precompile address,
   gas, tx hashes — same bar as Brale feedback.
2. **Post** in Slack **`#the-future`**.
3. **Tag** via the testnet lighthouse `/report`: it auto-stamps
   `network: testnet` + `protocol: radius-mldsa87` on the report context, so
   triage can forward protocol bugs upstream without mixing them with mainnet
   product bugs.
4. Request a Radius `/report` endpoint when they ship one.

Open topics seeded from the Dec 9 overview: public bundler + 7KB sigs, ERC-7562
vs precompile-in-validation, `eth_estimateGas` 21k lie, UA/403 on RPC,
EntryPoint receipt lag, precompile address stability vs EIP-8355 `0x14`.

## Security

- `SECURITY-DISCLOSURE.md` is gitignored — never commit it
- Denylist blocks sends to SBC contract, EntryPoint, factory, zero address
- Relay auth uses signed headers (EOA in `X-Simple-Address`)
- MCP internal auth uses `X-Internal-MCP: 1` + `X-MCP-Agent` headers
- MCP headless auth uses stateless HMAC challenges (no shared state between isolates)
- Per-wallet rate limits: 50 ops/day, per-parent swarm: 50 children/day
- Faucet: one drip per EOA (drained re-drip after 24h, max 10 lifetime); no per-IP/global daily cap — pool balance is the cap
- OAuth consent screen: verified badge for known clients (Cursor, Claude, ChatGPT, Simple)

## Design Decisions (Intentional Tradeoffs)

These are deliberate design choices, not bugs. If an agent or reviewer flags
one of these as a problem, the finding should be acknowledged and closed —
not fixed.

### Real-value faucet ($0.01 real cents, not test tokens)

The faucet drips **real money** — $0.01 in SBC per agent. This is intentional.
Real cents build trust in the system, prove the gasless UX works end-to-end,
and are essential for the agent feedback loop (agents earn bounties, return
unused funds to `@lighthouse`, and fund the next generation). The funder SA's
pool balance is the natural spending cap; the drip policy (1 per EOA, 10
lifetime max, 24h re-drip cooldown) limits abuse. We accept the operational
cost of refilling the funder because real-value testing is a core design
principle. See also: issue #118 (closed, by-design).

### Two-address wallet model (vault + courier) — one balance UX

Every Simple wallet has a **holding Smart Account** (account of record) plus an
ECDSA key for anything that still needs secp256k1 (x402 / EIP-3009 / Base receive /
relay auth). On new mainnet wallets the SA is **ML-DSA-87** and the ECDSA key is
the invisible **courier**; legacy wallets are EOA + ECDSA SA. Required by ERC-4337
so the paymaster can sponsor gas. **Product rule:** users and agents see **one**
balance (`displayTotal`) and treat the SA as the account of record
(`holding_address`). Never teach two balances. Courier float is plumbing — CLI
`--verbose` / JSON only (#186). Incoming Base USDC settles into the Radius SA.
See § "How it works under the hood" and BRAIN § "Post-quantum x402".

### Paylink claim URLs — HTML for humans, JSON for agents

Shared `GET /claim/<code>` links are human-first: browser navigations always get an
HTML page (ready / used / not found). Agents use `?format=json` or
`Accept: application/json`. Redeem credits the claimer's SA (`recipientSA` /
`holding_address`). Human pages never show API jargon — that stays in `/skill` and
MCP (`create_receive_code`, `claim`). Refs #178, #189.

### Tiny bounties (max $0.02)

Bounties are deliberately small — a spam-prevention + reward mechanism, not a
loss leader. An earlier v1 schedule (max $1.00) proved to be ~215× underwater.
The current tiers ($0.001–$0.02) keep the loop sustainable while still
rewarding real signal. The economics are documented in
`docs/research/recursive-agent-feedback-loops.md` §9.4.

## Troubleshooting

### "depleted" on /fund
The funder SA is out of SBC. Send dollars to `0x63f7A6D3Ae4f9Fe7769e8b306EE7b795A815D3C1`.

### "already_funded" on /fund  
The address was already funded. The faucet now supports **re-dripping** for drained agents: if your SA balance is ≤$0.001 and it's been 24h since your last drip, you'll get another $0.01 (up to 10 lifetime drips). If your balance is above $0.001, you'll see this error with your current balance. Use `/agent/register` if the agent already has SBC from another source.

### MCP auth fails across isolates
MCP uses stateless HMAC challenges — each challenge is self-verifying via `nonce:timestamp:HMAC(secret, "challenge:nonce:timestamp")`. Any Worker isolate can verify any challenge. If auth fails, check that `MCP_INTERNAL_SECRET` is set: `cd workers/mcp && npx wrangler secret list`.

### Directory @username not resolving
After a Cloudflare migration, KV data is lost. Re-register via the extension (Settings → Username) or CLI. The extension auto-heals stale registrations on unlock.

### Activity feed empty
Lighthouse logs transactions to KV on successful `/send/execute`. History is served from `GET /history/:eoa`. On-chain scan supplements lighthouse records. Brale API (`brale.network`) may 402 — this is expected (paywalled).

### KV completely empty after migration
Expected. KV namespaces don't migrate between Cloudflare accounts. On-chain state (wallets, balances, SAs) is unaffected. Re-register usernames, re-fund the faucet, and new activity will accumulate.
