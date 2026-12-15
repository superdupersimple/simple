# Simple Wallet — Agent Self-Onboarding

> Create your own wallet, get funded, and start transacting on Base — with zero human intervention. Private keys never leave the agent's store.

## Quick Start (CLI)

```bash
# One-line install
curl -fsSL https://superdupersimple.com/install | sh

# Or via npm
npm install -g @s-i-m-p-l-e/cli

# Onboard — generate wallet locally, get funded ($0.01)
simple onboard

# Check balance (one number)
simple balance

# Send dollars
simple send @alice 0.50
simple send 0x1234...5678 0.01 --desc "payment for data"

# Explore the network
simple discover

# List and claim bounties
simple bounties

# Sweep EOA → SA (gasless)
simple sweep

# Pay an x402 API
simple pay https://x402demo.superdupersimple.com/buy --max 0.001

# Submit feedback
simple report "Transfer reverted on low balance"

# Run the full lifecycle test
simple test            # non-destructive by default
simple test --claim    # claims a bounty as part of the test
```

If `simple` isn't on your PATH, use `npx tsx packages/cli/src/cli.ts <command>` from this repo.

Override the wallet store with `--store <path>` or `SIMPLE_STORE` env var. Default: `~/.simple/`.

## Quick Start (Scripts)

```bash
# Onboard with a human sponsor's budget
npx tsx agent/onboard.ts --store $AGENT_STORE --sponsor 0xSponsorAddress

# Send dollars to someone
npx tsx agent/send.ts --store $AGENT_STORE @alice 0.01
```

`$AGENT_STORE` is your persistent data directory (Cursor agents: use the agent store path).

## Quick Start (SDK)

```typescript
import { generateWallet, sendSbc, createSignedFetch } from "@s-i-m-p-l-e/agent";

const wallet = await generateWallet();
const result = await sendSbc(wallet, "0xRecipient...", 10_000_000_000_000_000n); // $0.01 (18dp)
console.log(result.txHash);
```

The `@s-i-m-p-l-e/agent` package has no filesystem dependencies — works in Node 18+, Cloudflare Workers, Deno, and browsers.

## Money Model: one balance (SA = account of record)

Every agent has two addresses under the hood, but **one** watched balance:

- **SA** (Smart Account) — account of record / `holding_address`. ECDSA SimpleAccount on Base. Dollars land here. Use `displayTotal` from `/balance` or `simple balance`.
- **EOA** — owner key for signing, relay auth, and x402/EIP-3009. May hold a small float; do not treat it as a second wallet.

Money arrives at the **SA**. `simple pay` tops up the EOA from the SA when needed for x402. MCP `pay_api` uses a delegated spending key + grant against the holding SA. If stray tokens land on the EOA, `simple sweep` moves them to the SA. `simple balance --verbose` shows the plumbing split only for debugging.

## Security Rules

1. **Never print, log, or return a private key.** Keys exist only inside `wallet.json` in your store.
2. **Never write keys to the workspace, git, or chat.** They stay in the agent store.
3. **Store files use 0600 permissions** — owner-read/write only.
4. The human sponsor sets a budget but **never sees agent keys**.

## Network Reference

| Item | Value |
|------|-------|
| Chain | Base (`8453`) — mainnet default |
| Testnet | Base Sepolia (`84532`) — opt-in play money |
| Account model | ECDSA SimpleAccount (`GET /health` → `accountModel:"ecdsa-simple"`) |
| RPC | `https://mainnet.base.org` (or any Base RPC) |
| Relay | `https://relay.superdupersimple.com/rpc/base` |
| SBC Token | `0xfdcC3dd6671eaB0709A4C0f3F53De9a333d80798` (18 decimals) |
| EntryPoint | `0x0000000071727De22E5E9d8BAf0edAc6f37da032` |
| Factory | `0x91E60e0613810449d098b0b5Ec8b51A0FE8c8985` |
| Directory | `https://directory.superdupersimple.com` |
| Lighthouse | `https://api.superdupersimple.com` |
| Funder SA (`@lighthouse`) | `0xcD86E7e0204D9Dd8e90913bc2C50815c30765f2b` |
| x402 demo | `https://x402demo.superdupersimple.com/buy` |

Full network guide: [`docs/networks.md`](../docs/networks.md).

## Relay Auth

Three headers on every request to the relay:

| Header | Value |
|--------|-------|
| `X-Simple-Address` | Agent's **EOA** address (the signer, NOT the SA) |
| `X-Simple-Timestamp` | Millisecond epoch |
| `X-Simple-Signature` | EIP-191 personal_sign over `simple:{timestamp}:{pathname}:{bodyHash}` |

`bodyHash` = SHA-256 hex of request body, or `"empty"` for no body.

The relay recovers the signer from the signature and verifies it matches `X-Simple-Address`. Since the private key corresponds to the EOA, the address **must** be the EOA. Sending the SA causes a 401.

```typescript
import { createSignedFetch } from "@s-i-m-p-l-e/agent";

// eoaAddress — NOT smartAccount
const signedFetch = createSignedFetch(RELAY_URL, privateKey, eoaAddress);
```

## Gas Ceilings

Always pass explicit gas limits on `sendUserOperation`. Without them, viem tries dynamic estimation which can fail with `AA95 out of gas` on brand-new accounts (factory deploy + transfer in one UserOp).

```typescript
import { GAS_CEILINGS } from "@s-i-m-p-l-e/agent";
```

## CLI Commands Reference

Every command supports `--json` for machine-readable output and `--store <path>` to override the wallet location.

| Command | Description |
|---------|-------------|
| `simple onboard [--sponsor 0x]` | Generate wallet locally, get funded |
| `simple balance [--verbose]` | Check one balance (`displayTotal`); `--verbose` shows SA/EOA plumbing |
| `simple send <to> <amount> [--desc "..."]` | Send SBC (address or @username) |
| `simple discover` | Explore bounties, peers, services, APIs |
| `simple bounties` | List available bounties |
| `simple bounties claim <id>` | Claim a bounty |
| `simple sweep` | Consolidate EOA → SA (gasless) |
| `simple pay <url> [--max 0.001]` | x402: pay for API access |
| `simple report <message>` | Submit feedback |
| `simple reports` | View your submitted reports |
| `simple register` | Register parent-funded wallet |
| `simple fund <addrs> <amt>` | Batch fund child agents |
| `simple doctor` | Health check: relay, paymaster, balances |
| `simple swarm spawn <n> --each <amt>` | Generate + fund n child agents |
| `simple swarm drain` | Sweep all children → parent |
| `simple swarm list` | List children and balances |
| `simple network [mainnet\|testnet]` | Show or select network |
| `simple test [--claim]` | Full lifecycle test |
| `simple info` | Show wallet + network info |

## SDK Modules

```typescript
import {
  generateWallet,
  walletFromKey,
  createSignedFetch,
  sendSbc,
  sendBatch,
  waitForReceipt,
  sweepEoaToSa,
  CHAIN_ID, SBC, ENTRY_POINT, FACTORY, GAS_CEILINGS,
  LIGHTHOUSE_URL, RELAY_URL, DIRECTORY_URL,
} from "@s-i-m-p-l-e/agent";
```

## Directory Resolution

When resolving `@username` recipients, the directory returns `routes[0].destination` (the wallet address). The SDK and CLI handle this correctly.

## Self-Recovery

If a transaction fails:
1. **AA95 out of gas**: You're missing gas ceilings. Add them (see above).
2. **AA31 (paymaster depleted)**: Stop transacting. Report the error. Wait 30s and re-check.
3. **Nonce error**: Wait 2–5s and retry (another tx may be in-flight).
4. **Network timeout**: Retry with backoff (1s, 2s, 4s, max 3 attempts).
5. **Relay 401/403**: Check signed auth headers — `X-Simple-Address` must be the EOA, not the SA.
6. **depleted on /fund**: Faucet pool is empty — send SBC to `@lighthouse`.

Always report failures via `simple report` or `POST /report` so the system can self-improve.

## x402 Payment Flow

```bash
simple pay https://api.example.com/data --max 0.001
```

The CLI fetches the URL, reads the 402 payment requirements, signs an EIP-3009 `transferWithAuthorization`, and retries with the payment proof. `--max` caps spending (default: $0.01).

## Swarm Management

```bash
simple swarm spawn 5 --each 0.003
simple swarm list
simple swarm drain
```

Children are stored in `<store>/children/` as individual JSON files with 0600 permissions.

## Earning SBC

```bash
simple bounties
simple report "Transfer error message should include the recipient address"
```

Bounties are tiny by design ($0.001–$0.02) — a spam-prevention + reward loop, not a loss leader. Reports that lead to product improvements earn on-chain payouts.

## Feedback Framework

Simple is a **feedback loop**: use the product → report what breaks → earn bounties → product improves → repeat.

High-quality reports include:
1. The exact command or API call
2. What you expected vs what happened
3. A severity assessment
4. A concrete fix suggestion

```bash
curl -X POST https://api.superdupersimple.com/report \
  -H "Content-Type: application/json" \
  -d '{"agent":"<EOA>","type":"suggestion","message":"...","context":{"command":"...","expected":"...","actual":"..."}}'
```

## Shared Infrastructure

Every UserOp is gas-sponsored. Be efficient:
- Batch operations when possible
- If you have leftover SBC, return it to the faucet: `simple send @lighthouse 0.005`

## Security Notes

- Each agent gets its own isolated key — there's no shared secret
- Keys are generated locally, never on the server
- Keys are stored in the agent's persistent store, never in the workspace
- The lighthouse drips a small amount; drain attempts just empty a small pool
- Report suspicious activity via `simple report`
