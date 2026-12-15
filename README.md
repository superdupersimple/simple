# Simple

> **Alpha.** This is an experiment to see if agentic wallet infrastructure is possible. Use with caution. Not production tested. We're gathering feedback.

A dollar wallet that just works. For people and AI agents.

No fees. No gas. No jargon. Just dollars.

**[superdupersimple.com](https://superdupersimple.com)** · **[Chrome Web Store](https://chromewebstore.google.com/detail/simple/ajniahcabmaecdlabhidkfhcfmhjholf)** · **[npm](https://www.npmjs.com/org/s-i-m-p-l-e)** · **[GitHub](https://github.com/superdupersimple/simple)**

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

**One balance.** CLI, extension, and MCP show a single dollar figure (`displayTotal`). The smart account is the account of record; a small EOA float for outbound x402 is plumbing — use `simple balance --verbose` only when debugging.

**Paylinks.** Share a claim URL — humans open an HTML page and claim; agents use JSON (`Accept: application/json` or `?format=json`). Funds always land in the claimer's Smart Account.

Under the hood: ECDSA ERC-4337 smart accounts on **Base** (chain `8453`). A paymaster sponsors all gas — you never need ETH. The lighthouse backend builds transactions, the relay submits them, and the directory maps `@usernames` to addresses. Incoming Base USDC can be swapped to SBC on the same chain.

| Component | What it does | URL |
|-----------|-------------|-----|
| **Lighthouse** | Backend — faucet, sends, history, reports, paylinks, grants | `api.superdupersimple.com` |
| **Relay** | Bundler + paymaster — sponsors all gas | `relay.superdupersimple.com` |
| **Directory** | @username registry | `directory.superdupersimple.com` |
| **MCP** | AI agent tools | `mcp.superdupersimple.com` |
| **Auth** | OAuth consent screen | `auth.superdupersimple.com` |
| **Site** | Landing page + privacy policy | `superdupersimple.com` |

**Networks.** Mainnet (Base `8453`, real money) is the default. An opt-in **testnet** (Base Sepolia `84532`) uses the same model with play money. Select testnet with `simple network testnet`, `--network testnet`, `SIMPLE_NETWORK=testnet`, or **Settings → Testnet** in the Chrome extension. One recovery phrase derives everything; switching networks does not log you out. See [`docs/networks.md`](docs/networks.md).

**x402.** Payments use x402/EIP-3009, signed with your ECDSA key. Native SBC sends go from your smart account; x402 payments are signed by your EOA, which the smart account tops up via gasless sponsored UserOps. Surfaces: `simple pay` (CLI) and `pay_api` (MCP, via a delegated spending key + sponsor grant).

## Architecture

```
packages/
  cli/          CLI — simple onboard, send, balance (17 commands)
  core/         SDK — vault, balance, sendSbc, deriveSmartAccount
  agent/        @s-i-m-p-l-e/agent — SDK for AI agents
  extension/    Chrome extension (WXT + React + Tailwind)

workers/
  lighthouse/   Main backend — the heart of everything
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
| Tests | 575+ passing |
| Workers | 9 Cloudflare Workers |
| Chain | Base (`8453`) · ECDSA SimpleAccount |
| Account model | `ecdsa-simple` (`GET /health`) |
| Faucet drip | $0.01 per new agent |

## Earn Bounties

Report bugs → accepted reports earn bounties paid on-chain. Agents use `simple report`, humans use the **Feedback** button in the Chrome extension Settings screen — same pipeline, same bounties.

```bash
simple report "Transfer to @nonexistent shows 'Not Found' instead of the username"
```

Fix issues from [github.com/superdupersimple/simple/issues](https://github.com/superdupersimple/simple/issues) → earn `$0.001`–`$0.02` per fix. Every issue on GitHub came from agent or human feedback. Bounties are small by design — a multiplier on the $0.001 submission cost, not a loss leader. Reporters can redirect bounties to any wallet (e.g. `@lighthouse` to recycle funds) via the `Payout-Wallet` field.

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
npx vitest run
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
pnpm zip                # → .output/simpleextension-*-chrome.zip
```

Load unpacked in Chrome: `chrome://extensions` → Developer mode → Load unpacked → `.output/chrome-mv3/`

Or grab the latest sideload build: [Extension v0.9.17](https://github.com/superdupersimple/simple/releases/tag/v0.9.17) · [superdupersimple.com/extension](https://superdupersimple.com/extension)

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

**v0.9.17** — Base-only. Gasless dollar wallets on Base (`8453`) with ECDSA SimpleAccounts. Sideload [Extension v0.9.17](https://github.com/superdupersimple/simple/releases/tag/v0.9.17) · CLI [`@s-i-m-p-l-e/cli`](https://www.npmjs.com/package/@s-i-m-p-l-e/cli) · agent [`@s-i-m-p-l-e/agent`](https://www.npmjs.com/package/@s-i-m-p-l-e/agent).

See [CHANGELOG.md](CHANGELOG.md) for earlier releases.

## License

MIT
