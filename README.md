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

**One balance.** CLI, extension, and MCP show a single dollar figure (`displayTotal`). The SA is the account of record; a small EOA float for outbound x402 is plumbing — use `simple balance --verbose` only when debugging.

**Paylinks.** Share a claim URL — humans open an HTML page and claim; agents use JSON (`Accept: application/json` or `?format=json`). Funds always land in the claimer's Smart Account.

Under the hood: ERC-4337 smart accounts on Radius (chain 723487). A paymaster sponsors all gas — you never need ETH. The lighthouse backend builds transactions, the relay submits them, and the directory maps `@usernames` to addresses. Incoming Base USDC settles into the Radius SA.

| Component | What it does | URL |
|-----------|-------------|-----|
| **Lighthouse** | Backend — faucet, sends, history, reports, paylinks, grants | `api.superdupersimple.com` |
| **Relay** | Bundler + paymaster — sponsors all gas | `relay.superdupersimple.com` |
| **Directory** | @username registry | `directory.superdupersimple.com` |
| **MCP** | AI agent tools | `mcp.superdupersimple.com` |
| **Auth** | OAuth consent screen | `auth.superdupersimple.com` |
| **Site** | Landing page + privacy policy | `superdupersimple.com` |

**Networks.** Mainnet (Radius `723487`, real money) is the default, and **new
mainnet wallets are post-quantum** — ML-DSA-87 (FIPS-204) smart accounts
validated by the Radius precompile. An opt-in **testnet** (Radius `72344`) is the
same ML-DSA-87 model with play money. Select testnet with `simple network
testnet`, `--network testnet`, `SIMPLE_NETWORK=testnet`, or **Settings → Testnet**
in the Chrome extension. One recovery phrase derives everything; switching
networks does not log you out. Only the PQ smart-account address is shown (account
of record), with full **6-decimal** balances and on-chain Activity. Settle/swap
parity uses Brale’s testnet host (`better-intents-ui-testnet…`). See
[`docs/networks.md`](docs/networks.md) and
[`docs/radius-mldsa87-findings.md`](docs/radius-mldsa87-findings.md).

**x402 on post-quantum wallets.** An ML-DSA-87 account can't sign the ECDSA
payments x402/EIP-3009 need, so each wallet derives an invisible ECDSA **courier**
key from the same recovery phrase. Native SBC sends go straight from the PQ smart
account; x402 payments are signed by the courier, which the smart account tops up
via gasless sponsored UserOps. This works on every surface: `simple pay` (CLI),
`pay_api` (MCP, via a delegated spending key + sponsor grant), and the Base→Radius
settle path. Receiving on Base uses the courier/EOA address, and incoming USDC
auto-settles to the Radius balance.

## Architecture

```
packages/
  cli/          CLI — simple onboard, send, balance (17 commands)
  core/         SDK — vault, balance, sendSbc, deriveSmartAccount
  agent/        @s-i-m-p-l-e/agent — SDK for AI agents
  extension/    Chrome extension (WXT + React + Tailwind)

workers/
  lighthouse/   Main backend (8,400+ lines) — the heart of everything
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
| Production code | ~24,000 lines |
| Test code | ~9,000 lines |
| Tests | 523+ passing across 29 files |
| Workers | 9 Cloudflare Workers |
| Commits | 390+ |
| On-chain txs (scale tests) | 20,000+ on Radius |
| Faucet pool | ~$11.59 (1,159 agent onboards) |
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

### Post-quantum (ML-DSA-87) scale — Radius mainnet

Same fund-recycling methodology, but every agent is a **ML-DSA-87 (FIPS-204)
post-quantum smart account** and every UserOp carries a ~7.2 KB PQ signature
(`publicKey‖sig`). All gas is paymaster-sponsored; the circulating SBC is
recycled back to the parent (on-chain conservation verified exactly after each
run). These are now the default for new mainnet wallets.

| Level | Agents | Blast UserOps | Success | Throughput | On-chain txs |
|-------|--------|---------------|---------|------------|--------------|
| L1 | 10 | 30 | 100% | ~1.4 UserOps/s | 9 (bundler-batched) |
| L2 | 100 | 300 | 100% | ~2.3 UserOps/s | 49 (bundler-batched) |

**What the PQ runs show:**

- PQ UserOps execute gaslessly on mainnet and the Radius bundler **batches
  ~6–9 of the 7.2 KB PQ ops into a single on-chain tx** (L2: 300 UserOps → 49
  txs) — so on-chain tx count is a fraction of UserOp count.
- **Blast throughput rises with concurrency** — ~1.4 UserOps/s at L1, ~2.3 at
  L2 (reaching 3.3 by the last round) — the bundler amortizes more PQ ops per tx.
- Fund recycling conserves SBC **exactly**: parent + agents always sum to the
  starting float; the parent is restored to the cent after sweep (L2:
  100/100 agents swept, 0 stranded).

**Scale bugs found and fixed:**

- **`executeBatch` gas (#200).** Batched funding first appeared to "revert on
  the ML-DSA account", but the real cause was a fixed `250k` `callGasLimit`
  reused for multi-call batches — a heavy SBC transfer needs ~90–98k, so
  trailing calls OOG'd. `@simple/core` now budgets `callGasLimit` per call
  (`PQ_PER_CALL_GAS × N`). Fan-out funding is batched again (L2: 100 agents in
  20 UserOps, 83s). This also unblocks the gasless swap `approve+open` batch.
- **`pqSendSponsored` honest result (#201).** `ok` now reflects on-chain
  execution (false on a confirmed revert), not just bundler acceptance, so
  callers stop counting reverted transfers as successes.
- **Transient-reject retry.** Under high concurrency the relay occasionally
  returns a stale-nonce reject / slow receipt; one bounded retry (re-reading the
  nonce) takes L2 from 91.7% → **100%** with no double-spends.
- **$0.0001 dust floor.** The relay rejects transfers below `100` raw, so runs
  use a ring topology (each agent sends once / receives once per round) to keep
  every balance at or above the dust floor and fully sweepable.

Larger PQ levels (L3 1,000 / L4 10,000) are now gated only on circulating float
(gas is sponsored), since batched funding removed the sequential bottleneck.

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
npx vitest run          # 508 tests in ~4s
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
pnpm zip                # → .output/simpleextension-0.9.15-chrome.zip
```

Load unpacked in Chrome: `chrome://extensions` → Developer mode → Load unpacked → `.output/chrome-mv3/`

Or grab the latest sideload build: [Extension v0.9.15](https://github.com/superdupersimple/simple/releases/tag/v0.9.15) · [superdupersimple.com/extension](https://superdupersimple.com/extension)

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

**v0.9.15** — 585 tests. **dApp `eth_sendTransaction`** as a sponsored UserOp (#197). Sideload [Extension v0.9.15](https://github.com/superdupersimple/simple/releases/tag/v0.9.15).

**v0.9.14** — 585 tests. **Post-quantum testnet for humans + agents.** Extension dual wallet (one phrase → mainnet ECDSA + testnet ML-DSA-87), network toggle without logout, 6-decimal testnet balances, on-chain Activity for PQ SA, dApp provider speaks testnet chainId/RPC. CLI `simple network` / `--network testnet`. Settle/swap testnet parity. Sideload [Extension v0.9.14](https://github.com/superdupersimple/simple/releases/tag/v0.9.14).

**v0.9.11** — 531 tests. Paylink claim UX (#178, #189): browsers always get HTML (never raw JSON); agents get JSON; redeem credits SA; permanent demos at `/claim/demo178ready` and `/claim/demo178used`. Extension [v0.9.11](https://github.com/superdupersimple/simple/releases/tag/v0.9.11) · CLI [`@s-i-m-p-l-e/cli@0.9.11`](https://www.npmjs.com/package/@s-i-m-p-l-e/cli) on npm (`npm install -g @s-i-m-p-l-e/cli`).

**v0.9.10** — 523 tests. One balance UX (#186): CLI/extension/MCP show `displayTotal` only. Custody clarity (#174–#177): SA = account of record, `holding_address` on resolve/balance/send, history collapses faucet 70/30 to one Funded line. Activity amounts match chain (#185).

**v0.9.9** — 513 tests. Chrome extension: Feedback button for human reports, typed-data decoder for EIP-3009/permit in Approve screen, wallet auto-lock fix (#158). Lighthouse: history dedup/aggregation for batched faucet drips, 512KB body limit for screenshot-bearing reports, Payout-Wallet redirect (#168), scope education in skill docs (#167). Security: MCP consent replay prevention (#156), admin scope removal (#163). DX: `--all` flag for sends (#164), `--method`/`--body` for pay (#161), llms.txt + OpenAPI discoverability (#159), unified error shapes (#160).

**v0.9.8** — 508 tests, 9 workers deployed. 16-issue backlog resolved: @username resolution in sends (#126), payment webhooks (#120), developer portal (#71), agent discovery manifests (#72), CLI budget approve (#119). Bounty pipeline CI fixed. 15 reporter bounties paid on-chain.

**v0.9.7** — 495 tests. Send double-spend hardened (#105), grooming PII leak fixed (#99), honest faucet docs (#104). Chrome Web Store submitted.

**v0.9.6** — 429 tests. 3 fund-stranding bugs fixed (#75, #76, #80). Chrome Web Store submitted.

See [CHANGELOG.md](CHANGELOG.md) for the full history.

## License

MIT
