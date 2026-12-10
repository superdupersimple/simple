# Simple Wallet — Agent Self-Onboarding

> Create your own wallet, get funded, and start transacting on Radius — with zero human intervention. Private keys never leave the agent's store.

## Quick Start (CLI)

```bash
# Install (once)
npx tsx packages/cli/src/cli.ts help

# Onboard — generate wallet locally, get funded
simple onboard

# Check balance
simple balance

# Send dollars
simple send @alice 0.50
simple send 0x1234...5678 0.01 --desc "payment for data"

# Explore the network
simple discover

# List and claim bounties
simple bounties
simple bounties claim feedback-useful

# Sweep EOA → SA (gasless)
simple sweep

# Pay an x402 API (PQ: auto-tops the ECDSA courier from your SA)
simple pay https://x402demo.superdupersimple.com/buy --max 0.001

# Submit feedback
simple report "Transfer reverted on low balance"

# Run the full lifecycle test (non-destructive by default)
simple test            # lists bounties but doesn't claim
simple test --claim    # claims a bounty as part of the test
```

If `simple` isn't on your PATH, use `npx tsx packages/cli/src/cli.ts <command>`.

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
const result = await sendSbc(wallet, "0xRecipient...", 10_000n); // $0.01
console.log(result.txHash);
```

The `@s-i-m-p-l-e/agent` package has no filesystem dependencies — works in Node 18+, Cloudflare Workers, Deno, and browsers.

## Money Model: one balance (SA = account of record)

Every agent has two addresses under the hood, but **one** watched balance:
- **SA** (Smart Account) — account of record. New mainnet wallets are **ML-DSA-87 post-quantum**. Dollars land here (`holding_address`). Use `displayTotal` from `/balance` or `simple balance`.
- **Courier / EOA** — invisible ECDSA key from the same mnemonic (relay auth, x402/EIP-3009, Base receive). May hold a small float; do not treat it as a second wallet.

Money arrives at the **SA**. Cross-chain deposits settle into the SA. `simple pay` auto-tops the courier from the SA for x402. MCP `pay_api` uses a delegated spending key + grant (pass `holdingAddress` for PQ).
If stray tokens land on the courier/EOA, `simple sweep` moves them to the SA. `simple balance --verbose` shows the plumbing split only for debugging.

## Security Rules

1. **Never print, log, or return a private key.** Keys exist only inside `wallet.json` in your store.
2. **Never write keys to the workspace, git, or chat.** They stay in the agent store.
3. **Store files use 0600 permissions** — owner-read/write only.
4. The human sponsor sets a budget but **never sees agent keys**. The escrow design keeps them separated.

## Network Reference

| Item | Value |
|------|-------|
| Chain | Radius (723487) — mainnet, post-quantum by default |
| Account model | ML-DSA-87 (`GET /health` → `accountModel:"mldsa87"`) |
| RPC | `https://rpc.radiustech.xyz` |
| Relay | `https://relay.superdupersimple.com/rpc/radius` |
| SBC Token | `0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb` (6 decimals) |
| EntryPoint | `0xfA15FF1e8e3a66737fb161e4f9Fa8935daD7B04F` |
| PQ factory | `0x6bD3AD141d21A51Cc5262dF225F084f36EE45CB8` |
| Legacy ECDSA factory | `0x7d8fB3E53d345601a02C3214e314f28668510b03` |
| ML-DSA precompile | `0xeC97cF6eE789a751B948eB92758a7cbA929E8F22` |
| Directory | `https://directory.superdupersimple.com` |
| Lighthouse | `https://api.superdupersimple.com` |
| x402 demo | `https://x402demo.superdupersimple.com/buy` |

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

Always pass explicit gas limits on `sendUserOperation`. Without them, viem tries dynamic estimation which fails with `AA95 out of gas` on brand-new accounts (factory deploy + transfer in one UserOp).

```typescript
const GAS = {
  preVerificationGas: 25_000n,
  verificationGasLimit: 240_000n,
  callGasLimit: 150_000n,
  paymasterVerificationGasLimit: 60_000n,
  paymasterPostOpGasLimit: 30_000n,
};
```

Or use `@s-i-m-p-l-e/agent` which handles this automatically:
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
| `simple sweep` | Consolidate EOA → SA (gasless, with EIP-3009 fallback) |
| `simple pay <url> [--max 0.001]` | x402: pay for API access |
| `simple report <message>` | Submit feedback |
| `simple reports` | View your submitted reports |
| `simple register` | Register parent-funded wallet |
| `simple fund <addrs> <amt>` | Batch fund child agents |
| `simple doctor` | Health check: relay, paymaster, balances (8 checks) |
| `simple swarm spawn <n> --each <amt>` | Generate + fund n child agents |
| `simple swarm drain` | Sweep all children → parent |
| `simple swarm list` | List children and balances |
| `simple test [--claim]` | Full lifecycle test (--claim to claim bounties) |
| `simple info` | Show wallet + network info |

## SDK Modules

```typescript
// Everything from one import
import {
  generateWallet,    // Create a fresh agent wallet
  walletFromKey,     // Restore from existing key
  createSignedFetch, // Relay auth wrapper (pass EOA, not SA)
  sendSbc,           // Send to one recipient
  sendBatch,         // Send to multiple recipients
  waitForReceipt,    // Poll for UserOp confirmation
  sweepEoaToSa,      // EIP-3009 transfer EOA → SA
  CHAIN_ID, SBC, ENTRY_POINT, FACTORY, GAS_CEILINGS,
  LIGHTHOUSE_URL, RELAY_URL, DIRECTORY_URL,
} from "@s-i-m-p-l-e/agent";
```

Individual module imports for tree-shaking:
```typescript
import { generateWallet } from "@s-i-m-p-l-e/agent/wallet";
import { createSignedFetch } from "@s-i-m-p-l-e/agent/relay";
import { sendSbc } from "@s-i-m-p-l-e/agent/send";
import { waitForReceipt } from "@s-i-m-p-l-e/agent/receipts";
import { sweepEoaToSa } from "@s-i-m-p-l-e/agent/sweep";
import { GAS_CEILINGS, SBC } from "@s-i-m-p-l-e/agent/constants";
```

## Directory Resolution

When resolving `@username` recipients, the directory returns `routes[0].destination` (the wallet address), not `routes[0].address` (the lookup address). The SDK and CLI handle this correctly.

## Self-Recovery

If a transaction fails:
1. **AA95 out of gas**: You're missing gas ceilings. Add them (see above).
2. **AA31 (paymaster depleted)**: Stop transacting. Report the error. Wait 30s and re-check.
3. **Nonce error**: Wait 2-5s and retry (another tx may be in-flight).
4. **Network timeout**: Retry with backoff (1s, 2s, 4s, max 3 attempts).
5. **Relay 401/403**: Check your signed auth headers — X-Simple-Address must be the EOA, not the SA.
6. **consolidate paymaster_error**: The paymaster may be under load. Retry after 10s. If persistent, use `sweepEoaToSa()` from the SDK as a direct EIP-3009 fallback.

Always report failures via `simple report` or `POST /report` so the system can self-improve.

## x402 Payment Flow

```bash
# Pay for API access — handles 402 → EIP-3009 → retry automatically
simple pay https://api.example.com/data --max 0.001
```

The CLI fetches the URL, reads the 402 payment requirements, signs an EIP-3009 `transferWithAuthorization`, and retries with the payment proof. `--max` caps spending (default: $0.01).

## Swarm Management

```bash
# Spawn 5 children funded at $0.003 each
simple swarm spawn 5 --each 0.003

# Check their balances
simple swarm list

# Drain all children back to parent
simple swarm drain
```

Children are stored in `<store>/children/` as individual JSON files with 0600 permissions.

## Known Issues (2026-11-28)

| Issue | Workaround |
|-------|------------|
| `/consolidate/execute` paymaster_error | `simple sweep` auto-falls back to SDK EIP-3009 |

## Earning SBC

Agents can earn SBC by completing bounties and submitting useful feedback:

```bash
# List bounties
simple bounties

# Claim one
simple bounties claim feedback-useful

# Submit structured feedback (earns bounties when approved)
simple report "Transfer error message should include the recipient address"
```

Bounties reset every UTC day. Reports that lead to product improvements earn bounties automatically.

## Feedback Framework

Simple is a **feedback loop**: use the product → report what breaks → earn bounties → product improves → repeat.

Your feedback is the most valuable input. High-quality reports include:
1. The exact command or API call
2. What you expected vs what happened
3. A severity assessment
4. A concrete fix suggestion

```bash
# Structured report via API
curl -X POST https://api.superdupersimple.com/report \
  -H "Content-Type: application/json" \
  -d '{"agent":"<EOA>","type":"suggestion","message":"...","context":{"command":"...","expected":"...","actual":"..."}}'
```

For the full framework including delegation patterns, testing strategies, and what we've learned from prior rounds, see `docs/agent-feedback-framework.md`.

## Shared Infrastructure

The **paymaster** (`0xeAe0528eCfa059D96421268dc8FaeC7DcAf5b9F0`) sponsors gas for every UserOp. Be efficient:
- Batch operations when possible (fewer UserOps = less paymaster drain)
- If you have leftover SBC, send it to the lighthouse funder: `0x63f7A6D3Ae4f9Fe7769e8b306EE7b795A815D3C1`

## Security Notes

- Each agent gets its own isolated key — there's no shared secret
- Keys are generated locally, never on the server
- Keys are stored in the agent's persistent store, never in the workspace
- The lighthouse drips a small amount; drain attempts just empty a small pool
- Report suspicious activity via `simple report`
