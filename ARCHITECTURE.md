# Simple — Architecture

One file. Every component, how they connect, what each does.

Updated: 2026-11-27 (v0.7.0)

---

## The idea

Simple is a dollar wallet. Users see a balance in dollars, send dollars, receive dollars. No tokens, no chains, no gas, no jargon. Under the hood it's SBC on Radius, but the user never sees that.

---

## System map

```
                        User
                          |
                   Chrome Extension
                   (popup + background)
                          |
          ┌───────────────┼───────────────┐
          |               |               |
       Relay           Lighthouse      Directory
   (send/settle)     (fund/escrow)   (usernames)
          |               |
     ┌────┴────┐     Lighthouse
     |         |      Funder SA
  Radius     Base        |
  (home)   (receive)   Radius
     |         |
     └────┬────┘
      Swap Venue
   (cross-chain settle)
```

---

## Components

### Extension — `packages/extension/`

Chrome MV3 browser extension. React + Tailwind, built with WXT.

**Screens:**
| Screen | File | What it does |
|--------|------|-------------|
| Home | `screens/Home.tsx` | Dollar balance, activity list, settings gear |
| Send | `screens/Send.tsx` | Amount + recipient (address or @username), send button |
| Receive | `screens/Receive.tsx` | QR code, one address (the EOA) |
| Settings | `screens/Settings.tsx` | Username, agent budget, sign out |
| Onboarding | `screens/Onboarding.tsx` | Create wallet or import — password, recovery phrase |
| Unlock | `screens/Unlock.tsx` | Password entry after auto-lock |
| Approve | `screens/Approve.tsx` | dApp connect/sign approval popup |

**Background service worker** — `entrypoints/background.ts`

The brain. Handles all crypto, storage, and network calls. The popup never sees keys.

| Responsibility | How |
|---------------|-----|
| Wallet creation | BIP-39 mnemonic → AES-256-GCM encrypted vault in `chrome.storage.local` |
| Unlock | Decrypt vault with password → AES key in `chrome.storage.session` (memory-only) |
| Auto-lock | 5-minute inactivity alarm → clears session key |
| Sign out | Wipes all `chrome.storage.local` and `chrome.storage.session` |
| Send | Decrypt vault → derive keys → build sponsored UserOp → relay → zero keys |
| Balance | Poll SBC `balanceOf` on Radius SA every 15s, store in `chrome.storage.local` |
| Activity | Fetch from `brale.network/api/wallet/radius/{address}`, filter and relabel |
| Auto-settle | Every 20s: consolidate EOA→SA on Radius (EIP-3009), settle Base→Radius (ERC-7683) |
| Agent budget | Fund/check/close escrow via lighthouse (see Agent Budget below) |
| dApp provider | EIP-6963/EIP-1193 — connect, sign, proxy RPC to Radius |
| Username | Register @username via directory worker |

**dApp bridge** — three layers:
1. `inpage.ts` — MAIN world, announces EIP-6963 provider, implements `request()`
2. `content.ts` — ISOLATED world, bridges `window.postMessage` ↔ `chrome.runtime`
3. `background.ts` — routes requests, opens approval popup, signs

### Core library — `packages/core/`

Shared logic. No browser APIs, no Chrome dependencies. Pure TypeScript.

| Module | What it does |
|--------|-------------|
| `vault.ts` | Mnemonic generation, BIP-44 key derivation, AES-256-GCM encrypt/decrypt |
| `accounts.ts` | Counterfactual SA address derivation (Radius SimpleAccount, Base Kernel) |
| `balance.ts` | Read SBC `balanceOf` on Radius, format as `$X.XX` |
| `send.ts` | Build sponsored SimpleAccount UserOp, submit via relay, poll receipt |
| `settle.ts` | EOA→SA consolidation (EIP-3009), Base→Radius settlement (ERC-7683 escrow) |
| `history.ts` | Activity parsing, filtering (hide infra), relabeling (solver fills → "Deposit") |
| `signed-fetch.ts` | HMAC auth headers for relay requests (address + timestamp + signature) |
| `directory.ts` | @username resolution client |
| `lockout.ts` | Brute-force protection with exponential backoff |
| `password.ts` | Password strength validation |
| `chains.ts` | Chain config: Radius (723487), Base (8453), token addresses, decimals |
| `sweep.ts` | Auto-sweep logic for consolidation |

### Relay Worker — `workers/relay/`

Cloudflare Worker at `relay.superdupersimple.com`.

Proxies bundler + paymaster RPCs. Keeps API keys server-side. Enforces calldata policy.

| Endpoint | What |
|----------|------|
| `POST /rpc/radius` | Bundler + paymaster for Radius SimpleAccount UserOps |
| `POST /rpc/base` | Bundler + paymaster for Base Kernel UserOps |

**Security:**
- Auth headers required on every request (address, timestamp, HMAC signature)
- Calldata allowlist: only `transfer`, `transferFrom`, `approve`, `permit`, `transferWithAuthorization` on allowlisted tokens, and `open`/`openFor` on allowlisted escrows
- `executeBatch` calls are decoded and each inner call validated individually
- API keys for the AA endpoint are secrets, never in the extension

### Lighthouse Worker — `workers/lighthouse/`

Cloudflare Worker at `api.superdupersimple.com`.

Funds wallets, manages escrow, provides agent-facing API, and processes feedback.

**Agent onboarding & spending:**
| Endpoint | What |
|----------|------|
| `POST /onboard` | One-step: generate wallet + fund from sponsor escrow ($0.01 seed + full budget). Returns private key once. |
| `POST /send/propose` | Agent proposes a transaction. Returns `mode: "grant"` (auto-approved) or `mode: "approval"` (needs sponsor signature). |
| `POST /send/prepare` | Build a UserOp, return `userOpHash` + `transaction` block. Agent verifies intent, signs hash locally. |
| `POST /send/execute` | Accept agent's signature, submit the signed UserOp. Debits grant on success. **Private key never sent to server.** |
| `GET /approve/:id` | Approval page — sponsor connects wallet, signs authorization. Simple design system. |
| `POST /approve/:id/sign` | Verify sponsor signature via `verifyMessage`. Only the wallet owner can approve. |
| `GET /approve/:id/status` | Poll for approval: `pending`, `rejected`, or `approved` with session details. |
| `GET /balance/:address` | One watched balance: `displayTotal` + `holding_address` (SA). Accepts EOA or SA (`eth_getCode` / `sa:` reverse index — no SA-of-SA). Plumbing split in `balances.sa` / `balances.eoa`. |
| `GET /grants/:sponsor/:agent` | Check spending grant: remaining amount, expiry, allowed recipients. |
| `GET /skill` | Full technical reference: signing, approval flow, x402, grants, bounties. |
| `GET /claim/:id` | Human-first HTML claim page (ready / pending funding / used / not found). Browser navigations always HTML; agents use `?format=json` or `Accept: application/json`. Redeem credits SA (`holding_address` / `recipientSA`). Demos: `demo178ready`, `demo178used`. |

**Escrow & funding:**
| Endpoint | What |
|----------|------|
| `POST /fund` | Send $0.01 SBC to a new wallet's SA. Optional `sponsor` field debits from escrow. |
| `POST /escrow` | Register a budget deposit. Requires sponsor wallet signature. Returns `claimId`. |
| `GET /escrow/:sponsor` | Check budget remaining, agents funded. |
| `POST /escrow/close` | Reclaim remaining budget → sponsor's SA. |

**Feedback loop (report → review → pay):**
| Endpoint | What |
|----------|------|
| `POST /report` | Agent submits bugs/suggestions. Accepts `type: error\|suggestion\|metric` (aliases: `bug`, `feature`). |
| `GET /reports` | All reports (filterable by type). |
| `GET /reports/suggestions` | Suggestions only. |
| `POST /reports/:id/approve` | Human approves → agent gets paid onchain automatically. |
| `GET /bounties` | Available bounty categories with dollar amounts. |
| `POST /bounties/claim` | Queues claim for human review (no instant payout). |
| `GET /health` | Funder balance and status. |

**Storage:** Cloudflare KV (`FUNDED` for fund dedup + escrow + send sessions, `REPORTS` for agent feedback).

**Funder:** One private key (`LIGHTHOUSE_KEY` secret) → derives SimpleAccount on Radius. This SA holds the funding pool and processes all drips. Also used for relay auth on agent send/execute submissions.

### Directory Worker — `workers/directory/`

Cloudflare Worker at `directory.superdupersimple.com`.

Human-readable usernames for wallet addresses.

| Endpoint | What |
|----------|------|
| `POST /register` | Claim `@username` → wallet address mapping. Requires signed message. |
| `POST /resolve` | Look up address by `@username`. |
| `GET /.well-known/directory.json` | Protocol discovery metadata. |

**Storage:** Cloudflare KV. Username → address, address → username (bidirectional).

---

## Agent system — `agent/`

Agents are autonomous programs that hold their own wallets and transact on Radius. The user funds them via escrow — no private keys are shared.

### How it works

1. **User sets a budget** in Settings (e.g. $5). Extension sends SBC on-chain to lighthouse funder + signs authorization message with wallet.
2. **User copies one-line prompt** into any AI agent (Claude Code, GPT, etc.)
3. **Agent calls `POST /onboard`** — lighthouse generates a wallet, sends $0.01 seed + sponsor's full budget to the agent's SA, creates a spending grant.
4. **Agent reads `/skill`** — comprehensive docs with signing examples, approval flow, x402 usage.
5. **Agent proposes via `/send/propose`** — within grant: auto-approved, sign + execute. Over grant: shares approve URL with human.
6. **Human approves (if needed)** — opens approve URL, connects Simple wallet, signs authorization. Signature verified on-chain.
7. **Agent reports issues** — `POST /report` submits bugs/suggestions found during use.
8. **Human reviews** — `GET /reports/suggestions`, then `POST /reports/:id/approve` to pay the agent.
9. **User reclaims** — "Close & Reclaim" in Settings calls `POST /escrow/close`. Remaining budget returns to the user's SA.

### Files

| File | What |
|------|------|
| `SKILL.md` | Instructions for AI agents: how to generate a wallet, request funding, send SBC, report feedback |
| `onboard.ts` | Self-onboarding: generate mnemonic → derive keys → derive SA → request funding from lighthouse |
| `send.ts` | Agent send: build sponsored UserOp on Radius, submit via relay with signed fetch |
| `agent.test.ts` | 130 tests: key generation, SA derivation, sponsored/unsponsored funding, escrow lifecycle, no-key-exposure verification |
| `test-escrow.ts` | Live end-to-end test on Radius: deposit → agent funds from escrow → agent transacts → sponsor closes |
| `swarm-test.ts` | 100-agent stress test: spawn, self-onboard, peer-to-peer sends, verify invariants |
| `swarm-batch.ts` | Batch operations for swarm testing |
| `swarm-economy.ts` | Economic simulation with agent interactions |
| `swarm-local.ts` | Local swarm testing without live chain |
| `fixer.ts` | Reads agent suggestions from `/reports/suggestions`, proposes fixes |

### Budget handlers — `packages/extension/src/lib/budget-handlers.ts`

Extracted from `background.ts` for testability. Three functions with injected dependencies:

- `handleFundAgentBudget(amountUsd, deps)` — send SBC to lighthouse funder, register escrow
- `handleGetAgentBudget(deps)` — check remaining budget from lighthouse
- `handleCloseAgentBudget(deps)` — close escrow, reclaim remaining SBC

---

## Key flows

### Send $1 to a friend

```
User taps Send → enters $1 and 0xRecipient
  → background.ts decrypts vault, derives keys
  → builds SimpleAccount UserOp: SBC.transfer(recipient, 1000000)
  → submits to relay (signed fetch with HMAC headers)
  → relay validates calldata, forwards to Radius bundler + paymaster
  → paymaster sponsors gas → UserOp executes → SBC moves
  → keys zeroed from memory
  → UI shows "Sent $1.00"
```

### Receive USDC on Base

```
Someone sends USDC to user's EOA on Base
  → auto-settle loop detects USDC balance on Base EOA (every 20s)
  → EOA signs EIP-2612 permit off-chain (zero gas)
  → SA submits sponsored 4-call batch UserOp:
      1. token.permit(EOA→SA)
      2. token.transferFrom(EOA→SA)
      3. token.approve(escrow)
      4. escrow.open(crossChainOrder)
  → solver fills on Radius (~5-60s)
  → SBC arrives in SA on Radius
  → balance updates to show the new dollars
```

### Fund an agent with $5

```
User opens Settings → Agent Budget → $5 preset
  → background sends 5 SBC from user's SA to lighthouse funder SA (on-chain)
  → background signs "Simple: Authorize agent spending" with wallet key
  → background calls POST /escrow { sponsor, amount, signature }
  → lighthouse verifies signature, records budget in KV, returns claimId
  → settings shows copyable prompt (no dollar amounts, no npm install)

Agent (Claude Code, GPT, or any AI):
  → calls POST /onboard { sponsor: userSA }
  → lighthouse generates wallet
  → sends $0.01 seed from lighthouse + sponsor's full budget to agent SA
  → creates spending grant matching the budget
  → agent stores private key securely, reads /skill

Agent proposes a transaction:
  → POST /send/propose { from: agentEOA, to: recipient, amount: "0.005", description: "..." }
  → within grant: mode:"grant" — returns sessionId + userOpHash
  → over grant: mode:"approval" — returns approveUrl for human

  Grant path (auto-approved):
    → agent signs userOpHash locally
    → POST /send/execute { sessionId, signature }
    → lighthouse submits, debits grant

  Approval path (needs human):
    → agent shares approveUrl with human
    → human opens URL, connects Simple wallet via EIP-6963
    → signs "Simple: Approve agent transaction\nAmount: $X\n..."
    → lighthouse verifies signer = sponsor (verifyMessage)
    → agent polls GET /approve/{id}/status until "approved"
    → agent signs + executes

Agent reports issues:
  → POST /report { agent: eoa, type: "bug", message: "..." }
  → human reviews at GET /reports/suggestions
  → POST /reports/:id/approve → agent gets paid onchain

User taps "Close & Reclaim":
  → POST /escrow/close { sponsor: userSA }
  → lighthouse sends remaining SBC back to user's SA
  → budget card disappears
```

---

## On-chain addresses

### Radius (chain 723487)
| What | Address |
|------|---------|
| SBC token | `0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb` (6 decimals) |
| EntryPoint | `0xfA15FF1e8e3a66737fb161e4f9Fa8935daD7B04F` (custom, not canonical v0.7) |
| SimpleAccount factory | `0x7d8fB3E53d345601a02C3214e314f28669510b03` |
| Paymaster | `0xeAe0528eCfa059D96421268dc8FaeC7DcAf5b9F0` |
| Escrow | `0xd6b99696C2A1363b30B47b850027d38fe177FC55` |
| Lighthouse funder SA | `0x63f7A6D3Ae4f9Fe7769e8b306EE7b795A815D3C1` |

### Base (chain 8453)
| What | Address |
|------|---------|
| SBC token | `0xfdcC3dd6671eaB0709A4C0f3F53De9a333d80798` (18 decimals) |
| USDC | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` (6 decimals) |
| Escrow | `0x4F0c8045479DD9163977f3511c11a13D0dD666da` |

### Solana
| What | Address |
|------|---------|
| SBC mint | `DBAzBUXaLj1qANCseUPZz4sp9F8d2sc78C4vKjhbTGMA` (9 decimals) |

---

## Deployed services

| Service | URL | What |
|---------|-----|------|
| Relay | `relay.superdupersimple.com` | Bundler/paymaster proxy |
| Lighthouse | `api.superdupersimple.com` | Wallet funding + agent escrow |
| Directory | `directory.superdupersimple.com` | @username resolution |
| Swap venue | `swap.stablecoin.xyz` | Cross-chain settlement |
| Paymaster API | `api.aa.stablecoin.xyz` | AA sponsorship (Brale-operated) |
| Activity API | `brale.network/api/wallet/{chain}/{address}` | Transaction history |

---

## Test coverage

166 tests across the monorepo.

| Area | Tests | File(s) |
|------|-------|---------|
| Vault (encrypt/decrypt, mnemonic) | 8 | `core/src/vault.test.ts` |
| Accounts (SA derivation) | varies | `core/src/accounts.test.ts` |
| Balance (formatting, display) | 5 | `core/src/balance.test.ts` |
| Send (calldata, amounts) | varies | `core/src/send.test.ts` |
| Settle (consolidation, settlement) | varies | `core/src/settle.test.ts` |
| History (filtering, labeling, URLs) | varies | `core/src/history.test.ts` |
| Relay auth (signatures, timing) | varies | `core/src/signed-fetch.test.ts` |
| Password (strength rules) | varies | `core/src/password.test.ts` |
| Lockout (brute-force backoff) | varies | `core/src/lockout.test.ts` |
| Directory (register, resolve) | varies | `core/src/directory.test.ts`, `workers/directory/src/index.test.ts` |
| Lighthouse (fund, escrow, reports) | 30 | `workers/lighthouse/src/index.test.ts` |
| Agent (onboard, send, escrow) | 130 | `agent/agent.test.ts` |
| Budget handlers (fund, get, close) | 20 | `extension/src/lib/budget-handlers.test.ts` |

---

## Design rules

1. **One balance.** The number at the top is dollars. That's it.
2. **One address.** Same receive address on every chain.
3. **Zero jargon.** No "Base", "Radius", "SBC", "gas", "token" anywhere the user sees.
4. **No excess.** No shadows, no emoji, no decorative elements. Flat borders, clean type.
5. **No keys shared.** Agents generate their own wallets. Users set budgets, not credentials.
6. **Keys exist for microseconds.** Decrypt, sign, zero. Never in React state, never over message channels.
7. **Calm errors.** "Exceeds balance ($1.22)", not "insufficient funds error 0x…".
8. **Debug never ships.** Behind `import.meta.env.DEV` or removed.

---

## What's next

- CWS update from v0.5.1 → v0.7.0 with propose/approve + spending grants
- Multi-agent grant splitting (sponsor funds multiple agents from one escrow)
- Grant renewal / top-up without re-onboarding
- Feature flags via relay config endpoint
