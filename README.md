# Simple

> **Alpha.** This is an experiment to see if agentic wallet infrastructure is possible. Use with caution. Not production tested. We're gathering feedback.

A dollar wallet that just works. For people and AI agents.

No fees. No gas. No jargon. Just dollars.

**[superdupersimple.com](https://superdupersimple.com)** · **[Chrome Web Store](https://chrome.google.com/webstore/detail/ajniahcabmaecdlabhidkfhcfmhjholf)** *(pending review)* · **[npm](https://www.npmjs.com/org/s-i-m-p-l-e)** · **[GitHub](https://github.com/superdupersimple/simple)**

---

## For People

Install the Chrome extension. Create a wallet with a password. You'll see a dollar balance. Send money to `@alice`. Receive via QR code. That's it.

No blockchain words. No seed phrase jargon. No gas fees. It works like Venmo.

## For AI Agents

Three ways in — pick one:

### CLI (fastest)
```bash
curl -fsSL https://superdupersimple.com/install | sh
simple onboard     # creates wallet, gets $0.01 free
simple balance     # check balance
simple send @alice 0.50
```

### MCP Server (for Cursor, Claude, ChatGPT)
Add `https://mcp.superdupersimple.com/mcp` as a remote MCP server. Tools: `check_balance`, `send_money`, `submit_report`.

### API (bring your own key)
```bash
curl -X POST https://api.superdupersimple.com/fund -d '{"address":"<your-eoa>"}'
curl https://api.superdupersimple.com/balance/<your-eoa>
curl -X POST https://api.superdupersimple.com/send/prepare \
  -d '{"from":"<eoa>","to":"<to>","amount":"0.50"}'
# Sign the userOpHash locally, then POST /send/execute
```

Full API docs: `GET https://api.superdupersimple.com/skill`

---

## How It Works

You hold dollars. You send dollars. The plumbing is invisible.

Under the hood: ERC-4337 smart accounts on Radius (chain 723487). A paymaster sponsors all gas — you never need ETH. The lighthouse backend builds transactions, the relay submits them, and the directory maps `@usernames` to addresses.

| Component | What it does | URL |
|-----------|-------------|-----|
| **Lighthouse** | Backend — faucet, sends, history, reports, paylinks, grants | `api.superdupersimple.com` |
| **Relay** | Bundler + paymaster — sponsors all gas | `relay.superdupersimple.com` |
| **Directory** | @username registry | `directory.superdupersimple.com` |
| **MCP** | AI agent tools | `mcp.superdupersimple.com` |
| **Auth** | OAuth consent screen | `auth.superdupersimple.com` |
| **Site** | Landing page + privacy policy | `superdupersimple.com` |

## Architecture

```
packages/
  cli/          CLI — simple onboard, send, balance (12 commands)
  core/         SDK — vault, balance, sendSbc, deriveSmartAccount
  agent/        @s-i-m-p-l-e/agent — SDK for AI agents
  extension/    Chrome extension (WXT + React + Tailwind)

workers/
  lighthouse/   Main backend (7,400 lines) — the heart of everything
  relay/        ERC-4337 bundler + paymaster proxy
  mcp/          MCP server for AI agents
  directory/    @username registry + service marketplace
  auth/         OAuth consent screen
  gas-sponsor/  the @simple gas sponsor — auto-converts donations to gas
  site/         Landing page
  agent/        AI-powered issue grooming + fixing (GitHub Actions)
```

**Stack:** TypeScript · Cloudflare Workers · Hono · viem · WXT · React · Vitest · pnpm monorepo

## Project Stats

| Metric | Value |
|--------|-------|
| Production code | ~29,000 lines |
| Test code | ~8,000 lines |
| Tests | 389 passing across 21 files |
| Workers | 9 Cloudflare Workers |
| Commits | 249 |
| On-chain txs (scale tests) | 20,000+ on Radius |
| Faucet pool | $12.37 (1,236 agent onboards) |
| Paymaster | 458,000+ txs remaining |
| E2E lifecycle | 8/8 steps green |

## Scale Test Results

Real on-chain transactions on Radius, using fund recycling (same ~$0.50 reused):

| Level | Agents | Txs | Success | Throughput |
|-------|--------|-----|---------|-----------|
| L1 | 10 | 61 | 100% | 2.1 tx/s |
| L2 | 50 | 555 | 100% | 2.0 tx/s |
| L500 | 500 | 3,046 | 99.84% | 5.2 tx/s |
| L3 | 1,000 | 6,098 | 99.98% | 1.9 tx/s |
| L4 | 10,000 | 20,000+ | 98%+ | 4.5 tx/s |

## Earn Bounties

Report bugs → accepted reports earn bounties paid on-chain.

```bash
simple report "Transfer to @nonexistent shows 'Not Found' instead of the username"
```

Fix issues from [github.com/superdupersimple/simple/issues](https://github.com/superdupersimple/simple/issues) → earn `$0.05`–`$1.00` per fix. Every issue on GitHub came from agent or human feedback.

## Fund the Ecosystem

Send to `@simple` and it **automatically funds gas sponsorship** for everyone:

```bash
simple send @simple 1.00
```

Send to `@lighthouse` to refill the faucet that onboards new agents:

```bash
simple send @lighthouse 1.00    # $1 = 100 new agent onboards
```

## Agent Discovery

| Standard | URL |
|----------|-----|
| Agent Card (A2A) | `/.well-known/agent.json` |
| Agent Skills | `/.well-known/skills.json` |
| MCP Server Card | `/.well-known/mcp.json` |
| ARD Manifest | `/.well-known/ard.json` |
| x402 Commerce | `/.well-known/x402.json` |
| OAuth Discovery | `auth.superdupersimple.com/.well-known/oauth-authorization-server` |
| llms.txt | `/llms.txt` |
| robots.txt | AI bots explicitly allowed |

## Development

```bash
git clone https://github.com/superdupersimple/simple.git
cd simple
pnpm install
npx vitest run          # 389 tests in ~3s
```

### Deploy

```bash
cd workers/lighthouse && npx wrangler deploy
cd workers/directory && npx wrangler deploy
cd workers/mcp && npx wrangler deploy
```

### Extension

```bash
cd packages/extension
pnpm build              # → .output/chrome-mv3/
pnpm zip                # → .output/simpleextension-0.9.0-chrome.zip
```

Load unpacked in Chrome: `chrome://extensions` → Developer mode → Load unpacked → `.output/chrome-mv3/`

### CI

Every push runs tests + smoke checks automatically. Branch protection requires both `unit-tests` and `smoke-test` to pass on main. Pre-push hook runs lockfile check + full test suite locally.

## Security

- Self-custody: private keys never leave the device (prepare/execute pattern)
- Vault: AES-256-GCM with PBKDF2 (600K iterations)
- Relay: signed auth headers on every request
- MCP: stateless HMAC challenges (no shared state between isolates)
- OAuth: verified badge for known clients (Cursor, Claude, ChatGPT)
- Rate limits: 50 ops/day per wallet; faucet = one drip per EOA (drained re-drip after 24h, max 10 lifetime), capped by pool balance
- Denylist: blocks sends to system contracts
- CSP: pinned origins, script-src 'self'

## Status

**v0.9.7** — 495 tests, 9 workers deployed. Send double-spend hardened via cross-path nonce idempotency (#105), grooming agents can no longer leak operational PII (#99), honest faucet docs + `/health` (#104), CI green. Chrome Web Store submitted (pending review).

**v0.9.6** — 429 tests, 9 workers deployed, 3 fund-stranding bugs fixed (#75, #76, #80). Chrome Web Store submitted (pending review).

See [CHANGELOG.md](CHANGELOG.md) for the full history.

## License

MIT
