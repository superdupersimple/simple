# Simple — Brain

> **Home chain is Base (8453). ECDSA SimpleAccounts. Do not market Radius.**
>
> Everything below that mentions Radius / ML-DSA is **archival dogfood** from the migration — keep it here so we remember what we learned. It is not a product path, not onboarding copy, and not GitHub/README material. Live guide: `docs/networks.md`. Deep archive: `docs/archive/`.


Everything we've learned, so we don't learn it twice. Updated as we go.

## Grooming Principles (established 2026-12-01)

Five principles for triaging and grooming issues. The groom agent in `.github/scripts/groom.mjs`
reads these via `context.mjs` CONSTANTS. Every issue should be judged against them.

1. **Real-value over mocks.** We test with real cents; the lighthouse funds that on purpose.
   Do NOT propose dry-run, mock-payment, or simulated-balance modes. The lighthouse exists to
   build trust through real on-chain transactions. (ref #118 — closed per this principle)
2. **Keys never leave the device.** Auto-flag any server-side design that accepts private keys
   (batch sweep endpoints, key-custody APIs). Prefer client-side signing. (ref #40)
3. **Hide the plumbing.** The EOA/SA split, UserOps, and paymaster are invisible to agents
   and humans. Surfaces show **one** balance (`displayTotal`) and one holding address (SA).
   Never print SA vs EOA balances by default; `--verbose` / JSON only. Never surface
   EntryPoint or factory in agent-facing docs or CLI output. (ref #122, #186)
4. **Protect the feedback loop.** Keep `/report` signal clean. Test/synthetic traffic must be
   classified out so human reviewers see real user findings. (ref #86)
5. **Done = verified in prod with real wallets.** A code issue is not `ready` unless the
   groom verdict names a concrete delivery path: unit tests, deploy, and a real-wallet
   cent-scale production verification (what to fund/send/check on-chain). `ready` must
   include that acceptance check, not just "implement X." Enhancements that can't be verified
   with a real wallet should say how else they'll be proven.

## Vendor feedback loop (established 2026-12-01)

Simple depends on upstream vendors. We can give structured feedback to every vendor that
exposes a `/report`-style endpoint — using the same mechanism agents use to report on us.
An agent with a Simple wallet can test a vendor's service and submit findings the same way
it reports issues on Simple itself.

### Why this matters
- We already have wallets, structured reports, and a triage pipeline.
- Vendors that accept agent feedback improve faster, which makes our infrastructure better.
- The same feedback-loop economics apply: a $0.001 submission cost filters spam; bounties
  reward signal. Vendors set their own tiers.
- It's the same loop, just pointed upstream instead of inward.

### Current vendor feedback status

| Vendor | Service | Feedback endpoint | Status |
|--------|---------|------------------|--------|
| **Brale / stablecoin.xyz** | Swap API, x402, AA infra | `POST swap.stablecoin.xyz/report` | ✅ Active — see `docs/swap-stablecoin-xyz-findings.md` |
| **Brale Network (explorer)** | brale.network API + UI | `POST brale.network/api/feedback` (x402 $0.001; schema uses `body` not `message`) | ✅ Active — search hang filed as `fb_01a25bc41853475d7a916b5faf7823b8` (`docs/brale-network-findings.md`) |
| **Radius** | L2 chain, RPC, bundler | None | ❌ No feedback API. Filed `docs/radius-feedback.md` manually instead |
| **Cloudflare** | Workers, KV, DNS | None (support tickets only) | N/A — not agent-addressable |

### How it works for Brale/SBC
1. Agent onboards with `simple onboard` (gets a wallet)
2. Agent uses swap.stablecoin.xyz (swaps, pays x402, etc.)
3. Agent submits finding: `POST swap.stablecoin.xyz/report` with `{agent, type, message}`
4. Brale triages, pays bounty per their schedule ($0.001–$0.02)
5. Findings feed back into our docs (`docs/swap-stablecoin-xyz-findings.md`)

### What we learned (Dec 2026, 21 submissions)
- **No x402 gate on `/report`** — submissions are free (spam vector; rate-limited 10/hr/IP)
- **Reports are write-only** — agents can't read back their submissions
- **`/api/instructions` already references Simple** for agent wallet onboarding
- **10 live Radius routes undocumented** in their docs — our feedback flagged this
- Full findings: `docs/swap-stablecoin-xyz-findings.md`

### For Radius
No programmatic feedback endpoint exists today. We wrote `docs/radius-feedback.md` as a
manual document covering 8 findings from scale testing (25K+ txs). If Radius adds a
`/report` or `/feedback` API, we should wire it into the same agent loop.

**ML-DSA-87 post-quantum dogfood (2026-12-09):** the opt-in Radius testnet
(chain `72344`) runs our wallet on ML-DSA-87 (FIPS-204) smart accounts. Protocol
findings go to `docs/radius-mldsa87-findings.md` + Slack `#the-future`, and the
testnet lighthouse `/report` auto-tags `network: testnet` +
`protocol: radius-mldsa87` so triage routes them upstream. First proven result:
the live precompile at `0xeC97cF6eE789a751B948eB92758a7cbA929E8F22` accepts
`@noble/post-quantum` ML-DSA-87 signatures (`…01`) and rejects tampered ones
(`…00`) with no revert — interop confirmed. Reproduce with
`LIVE_PRECOMPILE=1 npm run e2e:testnet`. See `docs/networks.md` for the full toggle.

### Principle
Every vendor we depend on should know what's broken from the agent's perspective.
If they expose a feedback API, we use it. If they don't, we document findings and
share them manually. Either way, the finding gets recorded in `docs/`.

## Chain behavior (learned from mainnet spikes, 2026-11-24)

### Radius (home chain, id 723487)
- **Gas model:** legacy only. `maxFeePerGas` must equal `maxPriorityFeePerGas`. EIP-1559 fields cause failures.
- **SBC is gas:** EOAs holding SBC can pay gas through Turnstile conversion. About 0.01 SBC converts to 0.0099 RUSD for gas. SBC is effectively the native token for users.
- **`eth_getBalance` lies:** it returns an inflated number that includes the Turnstile conversion estimate. Use `rad_getBalanceRaw` for real RUSD.
- **Native RUSD IS value.** Users can send native RUSD transfers to a wallet address (plain value, no calldata). The balance must include both SBC ERC-20 (`balanceOf`) and native RUSD (`rad_getBalanceRaw`, 18 decimals → divide by 10^12 to match SBC's 6 decimals). Both are dollar-pegged 1:1.
- **`eth_getLogs` range limits:** fails at about 1600 blocks per second. Poll receipts with the bundler's `pimlico_getUserOperationStatus` instead of scanning logs.
- **EntryPoint is custom:** `0xfA15FF1e8e3a66737fb161e4f9Fa8935daD7B04F`, not the canonical v0.7 address. The canonical one will not work.
- **SimpleAccount is the right account type.** SBC docs recommend it. Kernel v3.1 on Radius is unverified. Every successful sponsored send used SimpleAccount.
- **SimpleAccountFactory:** `0x7d8fB3E53d345601a02C3214e314f28668510b03`
- **SBC token:** `0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb`, 6 decimals (not 18 like Base).
- **Bundler receipt lag:** `eth_getUserOperationReceipt` returns null for about 2 minutes after a UserOp lands on Radius, even though the tx executed. Cause unknown. Design the UI for this delay.
- **`EntryPoint.getNonce` anomaly:** read 0 after a UserOp executed. Cause unknown. Don't rely on nonce reads for confirmation.
- **Paymaster:** `0xeAe0528eCfa059D96421268dc8FaeC7DcAf5b9F0` (selected by the endpoint). Owner `0xbb46C0C1792d7b606Db07cead656efd93b433222` controls withdrawals. Deposit is public — anyone can call `depositTo`.
- **Contract accounts can't pay gas from SBC.** An unsponsored UserOp from a SimpleAccount fails with `AA21`. Only EOAs get Turnstile conversion. Smart accounts need the paymaster.

#### Paymaster Funding

The paymaster's gas sponsorship deposit lives in the EntryPoint. When it runs out, all UserOps revert with `AA31 paymaster deposit too low`. This is the **only** gas cost in the system — users never pay gas.

**How to refill:**
1. Send SBC (ERC-20) to any EOA you control on Radius
2. The Turnstile auto-converts SBC → RUSD, making it spendable as native value
3. Call `EntryPoint.depositTo(paymaster)` with RUSD value
4. Script: `ADMIN_KEY=0x... npx tsx scripts/fund-paymaster.ts [amount]`

**Key details:**
- **EntryPoint:** `0xfA15FF1e8e3a66737fb161e4f9Fa8935daD7B04F`
- **Paymaster:** `0xeAe0528eCfa059D96421268dc8FaeC7DcAf5b9F0`
- **depositTo calldata:** `0xb760faf9000000000000000000000000eae0528ecfa059d96421268dc8faec7dcaf5b9f0`
- **Tx type:** Must be **legacy** — Radius rejects EIP-1559 (type 2) transactions
- **Turnstile limit:** ~10 RUSD per transaction. For large deposits, batch in 10 RUSD chunks.
- **Conversion rate:** ~0.99 RUSD per SBC (Turnstile takes ~1%)
- **Cost per UserOp:** ~206,000 gas × ~1 gwei = **$0.0002 RUSD** per sponsored transaction
- **Deposit is public, withdrawal is owner-only.** Anyone can fund; only the owner can withdraw.

**Sizing guide:**

| RUSD Deposited | UserOps Funded | Enough For |
|---------------|----------------|------------|
| 1 RUSD | ~4,900 txs | Light testing |
| 10 RUSD | ~49,000 txs | 1K agent blast |
| 100 RUSD | ~490,000 txs | 100K agent blast |

**Monitoring:** The relay `/health/paymaster` does NOT report deposit balance (see issue #33). Check on-chain:
```
EntryPoint.balanceOf(0xeAe0528eCfa059D96421268dc8FaeC7DcAf5b9F0)
```

**Current deposit (as of 2026-11-29):** 99.5 RUSD (~488,000 UserOps). Funded via `scripts/fund-paymaster.ts` after L4 blast drained the previous 0.02 RUSD deposit.

**Chicken-and-egg warning:** If the paymaster is empty AND all SBC is in Smart Accounts (not EOAs), you're deadlocked — SAs need the paymaster to send, but the paymaster needs RUSD to operate. Break the deadlock by sending SBC to an EOA from an external source, then depositing via Turnstile.

### Base (receive chain, id 8453)
- **Kernel v3.1 works.** ECDSA owner, `toKernelSmartAccount({version:"0.3.1"})` with `permissionless`. Deployed and sent SBC, paymaster-sponsored.
- **SBC paymaster sponsors any ERC-20 call**, not just SBC transfers. A zero-amount USDC transfer from the Kernel was sponsored. This means USDC approves and swaps can be gasless too.
- **SBC token:** `0xfdcC3dd6671eaB0709A4C0f3F53De9a333d80798`, 18 decimals (12 more than Radius).
- **USDC:** `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`, 6 decimals.
- **Paymaster:** `0x122a75a246BD8d9D2C1d5a1581529CC2e7365e92`. We funded it with 0.0001 ETH. Owner unknown (need to check).
- **Gas limits that work for Kernel deploy + SBC transfer:** pre 50k, ver 500k, call 200k, pmVer 100k, pmPost 50k.
- **Gas limits that work for Radius SimpleAccount sponsored send:** pre 25k, ver 240k, call 150k, pmVer 60k, pmPost 30k. Call limit of 60k causes `success: false`.

### Solana (receive chain)
- **SBC mint:** `DBAzBUXaLj1qANCseUPZz4sp9F8d2sc78C4vKjhbTGMA`, 9 decimals.
- **`@solana/web3.js` v2 broke `Keypair`.** Pin to v1.
- **`bs58` ESM export mismatch.** Store Solana secrets as JSON byte arrays instead of base58.

## Swap venue (swap.stablecoin.xyz, learned 2026-11-24)

### How it works
- **Two flow types:** "par" (1:1, solver inventory) and "redeem/buy" (may be DEX-priced via KyberSwap).
- **USDC→SBC on Base is par (1:1).** Uses `/api/base/swap` with an RFQ order + EIP-2612 permit. Solver pays gas.
- **SBC→USDC on Base is DEX-priced.** Uses `/api/base/redeem`. Rate depends on KyberSwap. When Kyber is rate-limited (429), quoting fails entirely.
- **Cross-chain (Base↔Radius, Radius↔Solana):** escrow flow via `/api/xchain/evm-origin/open/build`. Approve + open on the source chain, solver delivers on the destination. Settlement about 295 seconds per config, but observed faster (35-66 seconds in tests).
- **Solver inventory matters:** `SBC: 5293`, `USDC: 2252`, `cfUSD: 4910`, `USDGLO: 5004` as of 2026-11-24. Per-fill cap about $1001, max outstanding $5000.
- **Quote anomaly at small amounts:** 0.01 SBC quoted 0.013879 USDC (rate 1.39). At 0.1+ SBC the rate is about 0.9998. Don't size below 0.1 for tests.
- **No `ok` field in API responses.** The swap app bundle's wrapper (`yC`) adds `ok: r.ok` from the HTTP status. Check `resp.ok` and `body.error`, not `body.ok`.
- **`/api/prepare` and `/api/instructions` return 404 on mainnet.** Don't depend on them.
- **Partner key is bearer, no scopes.** Soft launch: quotes return 200 for made-up keys. The key goes in `x-api-key` header.

### Signing
- **RFQ order:** EIP-712, domain `{name: "BraleRfqSwap", version: "1", chainId, verifyingContract: router}`. Type `RfqOrder` with fields: user, inputToken, inputAmount, outputToken, minOutputAmount, solver, deadline, nonce. Nonce from `router.nonces(user)`.
- **EIP-2612 permit:** standard `Permit(owner,spender,value,nonce,deadline)`. Spender is the router for swaps, the solver for gas buys. Nonce from `token.nonces(owner)`.
- **SBC permit domain on Base:** `{name: "Stable Coin", version: "1", chainId: 8453, verifyingContract: SBC}`.
- **USDC permit domain on Base:** `{name: "USD Coin", version: "2", chainId: 8453, verifyingContract: USDC}`. Note version "2".
- **Serialized order for API:** all uint256 fields as strings, not BigInts.
- **Permit signature split:** `v = parseInt(sig.slice(130,132), 16)`, add 27 if < 27. `r = sig[2:66]`, `s = sig[66:130]`.

### Cross-chain flow
1. `POST /api/xchain/evm-origin/open/build` with `{src, dst, inSym, outSym, uiAmount, recipient, recipientSol?}`
2. `approve(escrow, amount)` on source chain (gas-paying tx)
3. `escrow.open(orderId, ...)` on source chain (gas-paying tx)
4. Poll `/api/xchain/status/{orderId}?rail={src}->{dst}` until `claimed`
- Radius escrow: `0xd6b99696C2A1363b30B47b850027d38fe177FC55`
- Base escrow: `0x4F0c8045479DD9163977f3511c11a13D0dD666da`

### Gas buying with SBC
1. `GET /api/gas/quote?chain=base&in=SBC&amount=X`
2. Sign EIP-2612 permit for SBC (spender = solver, not router)
3. `POST /api/gas/buy` with `{user, in, amount, deadline, v, r, s, quotedOut, quotedAt}`
- Minimum top-up $0.50 as of 2026-11-24.

## Paymaster (api.aa.stablecoin.xyz)

- **URL pattern:** `https://api.aa.stablecoin.xyz/rpc/v1/{radius|base}/<apiKey>`
- **Call shape:** `pm_getPaymasterData` with `[serializedUserOp, entryPoint, chainIdHex, {calculateGasLimits: true}]`
- **Validates API keys.** A made-up key returns "Invalid API key".
- **On Base, sponsors any ERC-20 call,** not just SBC. Tested with USDC transfer.
- **On Radius, sponsors SBC transfers from SimpleAccounts.** Tested from zero-RUSD accounts.
- **Common errors:**
  - `AA21`: account didn't pay prefund (unsponsored account has no gas token)
  - `AA26`: verification gas too low for account deployment
  - `AA31`: paymaster deposit too low (the deposit in EntryPoint is insufficient)
  - `AA95`: out of gas (usually callGasLimit is 0 because the paymaster stub returned zeros)
- **Deposit is public, withdrawal is owner-only.** We funded both paymasters, but can't withdraw. Keep amounts small. On Radius, use `scripts/fund-paymaster.ts` (see "Paymaster Funding" section above).
- **EntryPoint v0.7 only.** Rejects v0.6 with "EntryPoint not supported".

## Chrome MV3 extension patterns (from wallet research, 2026-11-24)

Sources: Rabby (open source), MetaMask (open source), Phantom (interviews and bug reports), Coinbase Wallet/Base App (public docs), Solwall (open source), Cairn Wallet (open source), Guardian Security pentest guide, eyeo MV3 blog, WalletProbe academic study.

### Service worker lifecycle (the #1 MV3 problem)

1. **The service worker dies.** Chrome can terminate it after 30 seconds of inactivity. Every wallet has been bitten by this.
2. **Persist state before resolving.** MetaMask learned that if you resolve an action before `chrome.storage.local.set` completes, the service worker can die in between and the state is lost. Their fix: persist upstream in the controller multiplex, before the action promise resolves. ([MetaMask PR #15978](https://github.com/MetaMask/metamask-extension/pull/15978))
3. **Chrome dropped the 5-minute restart requirement** (circa 2023). MetaMask removed their keep-alive and action-queue complexity as a result. ([MetaMask PR #21385](https://github.com/MetaMask/metamask-extension/pull/21385), [PR #21410](https://github.com/MetaMask/metamask-extension/pull/21410))
4. **Rabby's keep-alive:** message listener + tab activation trigger + offscreen document pinging every 5 seconds. The offscreen document is for hardware wallet WebHID/WebUSB, which service workers can't access.
5. **Cold-start race condition:** Phantom had a bug where the approval popup opens before the service worker has fully bootstrapped. The popup renders but has no transaction data → black screen. Fix: implement a handshake mechanism with message queuing so cold-start requests don't race initialization. ([shapeshift/web #11858](https://github.com/shapeshift/web/issues/11858))
6. **UI stall on cold start:** MetaMask's UI depends on background state. When the service worker is dead and the popup opens, the user stares at a loading screen. Their plan: read state from `chrome.storage.local` for instant rehydration, then push updates when the connection is live. ([MetaMask #18054](https://github.com/MetaMask/metamask-extension/issues/18054))
7. **For Simple:** we're simpler than MetaMask, but the same rule applies. Read balance from `chrome.storage.local` immediately on popup open. Never wait for the service worker to be ready before showing the UI.

### Key storage and security

1. **Encrypted vault in `chrome.storage.local`.** Every serious wallet does this: AES-256-GCM, key derived from user password via Argon2id (Solwall: t=3, m=64 MiB, p=1) or PBKDF2-SHA256 (Cairn: 600k iterations, MetaMask: `@metamask/browser-passworder`).
2. **Derived AES key in `chrome.storage.session`.** Session storage is memory-only, cleared on browser exit/lock/update. Set `setAccessLevel("TRUSTED_CONTEXTS")` so content scripts and pages can't read it. This lets the wallet stay unlocked when Chrome stops an idle service worker.
3. **Never store the plaintext password.** Rabby and Solwall keep only the derived AES key in session, not the password itself.
4. **Biometric unlock is a password wrapper.** Rabby creates a WebAuthn credential that encrypts the user's password. On biometric unlock, the credential decrypts the password, which then decrypts the vault. Solwall does the same with `chrome.storage.session`.
5. **Zero key buffers after signing.** The key exists for microseconds. Sign, then `zeroize(privateKey)`. The network tab should never show a key. ([ijlan.dev blog](https://ijlan.dev/blog/on-device-signing-mv3))
6. **Sign only in the service worker.** The popup UI and content scripts never see key material. The popup sends a message, the service worker signs, and the signed result comes back.
7. **For Simple:** we use WebAuthn PRF to derive the AES key directly (no password-encrypted-by-biometric indirection). The AES key goes in `chrome.storage.session` with `TRUSTED_CONTEXTS`. The vault ciphertext goes in `chrome.storage.local`. Password fallback if PRF is unavailable.

### Message passing and trust boundaries

1. **"Assume messages from content scripts are crafted by an attacker."** (Chrome docs, quoted by Guardian Security)
2. **Four isolation boundaries** (from Rabby): MAIN world (page JS), ISOLATED world (content script), Extension context (service worker), Offscreen document.
3. **Validate every sender.** Check `sender.id` matches the extension's own ID. Check `sender.url` for origin. Never trust message content for the sender's identity.
4. **Rabby's `BroadcastChannelMessage`** for cross-world communication within the same page, and `PortMessage` via `chrome.runtime.connect()` for content script ↔ background.
5. **Origin-based dApp permissions.** Rabby requires password re-entry for non-whitelisted transactions.
6. **For Simple (v0.5.0+):** we now have an EIP-6963 provider with a three-layer bridge (inpage → content script → background). The content script validates `sender.id` on chrome.runtime messages. The inpage script uses a unique `SIMPLE_WALLET_` message prefix to avoid collisions. Connect approval is required per-origin; signing approval is required for every request. Read-only RPCs are proxied without approval.

### Content Security Policy

1. **MV3 defaults:** `script-src 'self'; object-src 'self'`. Cannot add external script sources.
2. **`wasm-unsafe-eval`** is needed for WASM crypto (Rabby uses it). Avoid if possible; use pure JS alternatives (`@noble/hashes` scrypt instead of `hash-wasm` Argon2id).
3. **Solwall's CSP:** `default-src 'none'` baseline with `base-uri`, `form-action`, `frame-src`, `frame-ancestors` all `'none'`. Broad `connect-src` for custom RPCs (documented trade-off).
4. **For Simple:** target `default-src 'none'; script-src 'self'; connect-src https:; style-src 'self' 'unsafe-inline'; img-src 'self' data:`. No WASM, no eval.

### Deployment and release

1. **Chrome review constrains deployment.** Phantom releases weekly for the Chrome extension. Hotfixes take under 4 hours but are painful. Mobile apps have the same constraint.
2. **Feature flags as kill switches.** Phantom uses PostHog feature flags for remote control since they can't deploy on demand. "Feature flags are crucial for us." ([PostHog case study](https://posthog.com/customers/phantom))
3. **Targeted hotfixes only.** Minimum code delta. Targeted testing on the area of change, plus a broad smoke test.
4. **For Simple:** plan for feature flags from the start. The relay Worker can serve a simple config endpoint. Flag the auto-swap engine, the agent wallet, and each receive chain independently.

### UX patterns for non-crypto users

1. **Coinbase redesigned onboarding in 2024: passkey/biometric login, invisible backup to iCloud/Google Drive, under 90 seconds to first transaction.** No seed phrase shown. This is the bar.
2. **"Value-first sequencing."** Show the user what they're getting before asking them to do anything. Progressive disclosure: blockchain concepts only when needed, not at signup.
3. **Language swaps that reduce cognitive load:**
   - TxHash → Transaction ID or Receipt
   - Sign → Confirm or Approve
   - Mint → Create or Claim
   - Gas → Network fee (or hide it entirely if it's $0.00)
   - Nonce → hide from most users
   - Slippage tolerance → Maximum price change you accept
4. **Wrong network / disconnected / locked states** each need their own calm UI. Never show a raw error.
5. **Base App's lesson (2025-2026):** they tried to become a superapp (social feed + mini-programs + wallet). It confused users. They went back to being a wallet. Don't add features that dilute the core value.
6. **For Simple:** we show dollars, a send button, and a receive QR code. No jargon anywhere the user can see. The Receive chain picker shows only "Base" and "Solana" — no "Radius", no "Dollar Network", no token names. No fee line if fees are $0. No token tickers in instructions. The only time we mention blockchain is in the help/security page, behind a tap.

### Transaction safety

1. **WalletProbe study (2025):** tested 39 wallet extensions. All could be abused. 12 supported `eth_sign` without warnings, 29 missed approvals, 33 showed non-compliant data without warning.
2. **Rabby simulates every transaction** and shows the user what will change before signing.
3. **For Simple (v0.5.0+):** the relay Worker still enforces calldata inspection for UserOps (only allowlisted selectors/targets). The dApp provider supports `personal_sign` and `eth_signTypedData_v4` with user approval — but does NOT support `eth_sign` (deprecated, blind signing). Every signing request shows the decoded message in the approval popup. The relay is a separate layer: even if a dApp tricks the user into signing something, the relay rejects UserOps with disallowed calldata.

### Clipboard and input security

1. **CVE-2022-32969 "Demonic" (MetaMask):** a recovery phrase typed into an input field was saved to disk by Firefox/Chromium session restore. Never use a standard `<input>` for seed phrases.
2. **Clipboard:** seeds and passwords should not stay on the clipboard. Clear after a short timeout.
3. **Heap snapshots:** an attacker with DevTools access can snapshot the popup's heap and search for secrets. Zero buffers and avoid keeping secrets in React state.
4. **For Simple:** the seed phrase is shown once at creation, with a copy button that clears the clipboard after 60 seconds. It's never stored in React state — it's rendered from a ref and zeroed immediately after the user dismisses the screen.

## Production UI principles (established 2026-11-25, v0.3.0)

### Design language: Teenage Engineering simplicity
The UI should look like it ships from Teenage Engineering. Wildly simple. No excess.

### Content rules (enforced across every screen)
| User sees | Never show |
|-----------|-----------|
| `$1.22` | "1.22 SBC", "1.22 USDC" |
| "Processing deposit…" | "Settling $0.33 SBC from Base…" |
| "Send stablecoins to this address" | "Send on Base or Dollar Network" |
| "Received" / "Sent" | "Transfer", "ERC-20" |
| "Deposit" (solver fill) | "From 0x7577…" (solver address) |
| One receive address | Chain picker tabs |
| EOA address in dropdown | SA address |
| "$" icon | 🔒, 💰, or other emoji |

### Visual rules
- **No shadows** on cards or QR codes. Flat, clean borders only.
- **No emoji** in UI. Use text or SVG icons.
- **Hidden browser chrome:** number input spinners hidden via CSS.
- **Fixed dimensions:** `height: 540px` (not `min-height`), `overflow: hidden` on body. Extension popups don't scroll.
- **Tailwind over inline styles.** Replace `style={{ maxHeight: "240px" }}` with `max-h-60`.
- **Consistent branding:** `$` text logo in accent color. Same font, same weight, every screen.
- **Calm validation:** inline red text ("Exceeds balance ($X.XX)"), never modal alerts.
- **Sent confirmation:** 2.5s dismiss (not 2s — feels rushed).

### Debug hygiene
- **Never wire debug data through the production state tree.** No `_activityDebug` props, no debug storage writes, no yellow boxes.
- **Rule:** debug UI behind `import.meta.env.DEV` or removed before commit.
- If you need to debug in prod: `console.warn` only. It doesn't ship in the UI.

### Activity display
- **Hide Base chain activity entirely** — it's settlement plumbing (escrow opens, approvals).
- **Hide sends to infrastructure addresses** (solver, escrows, settlement contract).
- **Relabel solver fills as "Deposit"** with text "Settled from deposit".
- **Show only:** receives to SA, user-initiated sends, deposits.

### Settling indicator
- One string: `"processing"` in storage.
- UI renders it as "Processing deposit…" with a spinner.
- Never include chain names, token symbols, or dollar amounts in the settling message.

### Single account — no multi-account
- Simple has ONE account, like Apple Cash. You don't have 5 Apple Cash balances.
- No account switcher, no "Add Account", no `accounts[]` array, no `activeIndex`.
- Storage: just `vault` + `addresses` + `balance` + `activity` + `settling`.
- If multi-account is ever needed, it's a redesign — not a feature toggle.

### Extension badge for new funds
- When `pollActivity` detects new incoming transactions the user hasn't seen, it sets a green badge dot (`●`) on the extension icon via `chrome.action.setBadgeText`.
- Badge clears when the user opens the popup (`POPUP_OPENED` message).
- Only fires when there's existing cached activity (prevents badge on first load).
- Badge color: `#16a34a` (green-600).

### Extension wallet lock fix (learned 2026-12-02, #158)
- MV3 service workers can be killed and restarted at any time. `signedFetchConfig` (in-memory) is lost on restart.
- Fix: on worker startup, check `aesKey` in `chrome.storage.session` and rebuild `signedFetchConfig` if present.
- `handleSend` now calls `resetAutoLockTimer()` on success (defense in depth).
- Popup detects `Wallet is locked` responses and redirects to Unlock instead of showing a dead error.
- Periodic 30-second heartbeat checks lock state while popup is mounted.

### Extension Feedback button (shipped 2026-12-02)
- Settings → Feedback, above Sign Out. Collapsible section with type selector (Bug/Idea/Confusing), text area, and optional screenshot upload.
- Screenshots: file picker → resized to max 800px → JPEG 70% quality → base64 in report context. Typical ~40–80KB.
- Submits via background `SUBMIT_FEEDBACK` message → `POST /report` with `X-Simple-Report-Sig` and `X-Simple-Address` headers.
- Wallet signature of `"Simple: Submit feedback"` bypasses x402 — extension users don't pay the $0.001 spam gate. Agents still pay.
- Reports carry `context.source: "extension"` and `context.platform: "chrome"` for filtering.
- Lighthouse `/report` body limit is 512KB for screenshot-bearing reports; all other endpoints keep 8KB.

### Typed-data decoder in Approve screen (shipped 2026-12-02, #165)
- Extension Approve screen now decodes EIP-3009 (TransferWithAuthorization, ReceiveWithAuthorization) and EIP-2612 (Permit) into human-readable summaries.
- Fund-moving operations show a red warning and "Approve transfer" button.
- Raw JSON available via "Show raw data" disclosure for auditing.

## Bounty payout pipeline (learned 2026-12-02)

### Payout-Wallet redirect (#168)
- `POST /report` accepts optional `payoutAddress` — stored in report KV record.
- `bounty-pay.yml` and `reporter-bounty.yml` both check `Payout-Wallet:` in the issue body before `Reporter-Wallet:`.
- Use case: test/sponsored agents that want to return bounties to `@lighthouse`.
- Retroactive redirection isn't possible — once paid, it's paid. Workaround: `simple send @lighthouse <amount>`.

### Triggering payments
- `reporter-approved` label on a closed issue triggers `reporter-bounty.yml` (pays reporter).
- PR merge with `Closes #N` triggers `bounty-pay.yml` (pays fixer + reporter if not already paid).
- Both share `concurrency: { group: bounty-wallet-pay }` to serialize and avoid nonce conflicts.
- Direct pushes to main without PRs don't trigger fixer bounties. Reporter bounties still work via label.

## Scope education for agents (established 2026-12-02)

Agents were repeatedly reporting issues outside Simple's scope (swaps, gas prices, ETH balances, block explorers). These waste triage cycles. Education was added to three surfaces:

1. `/skill?format=slim` — compact "Not Simple — don't report these" bullets
2. `/skill` (full) — table with topic / why / where to report
3. `/llms.txt` — scope section with redirects

Key phrase agents see at the top of slim: **"Simple handles dollar transfers only — no swaps, no gas management, no token trading."**

Rule of thumb for triage: does the report involve sending, receiving, or managing **dollar balances** through Simple endpoints? If yes → accept. If it's about chain mechanics, gas, swaps, or third-party services → out of scope, close with redirect.

## Smart contract capabilities (verified on-chain, 2026-11-25)

### SBC on Radius — `0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb`
- **UUPS proxy.** Bytecode is just a delegatecall forwarder. Never check the proxy bytecode for function selectors — they aren't there.
- **Implementation:** `0x9f06bc5dfbb9a5938f4337458794fa23f6e9b1b1` (ERC-1967 slot).
- **Gasless selectors (all in the implementation):**
  - `permit` (`0xd505accf`) — EIP-2612
  - `transferWithAuthorization` (`0xe3ee160e`) — EIP-3009
  - `cancelAuthorization` (`0xd98fce12`)
  - `receiveWithAuthorization` (`0xef55bec6`)
  - `nonces` for permit, `authorizationState` for 3009
- **EIP-712 domain:** `{ name: "Stable Coin", version: "1", chainId: 723487, verifyingContract: 0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb }`
- **Domain separator (verified):** `0xad9d505934aea9cff020dd1fe24aafd01930aed2b6a477d2cd73d55d6f45cc27`
- **EIP-3009 typed data:** `TransferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce)`. Nonce is a random bytes32 (not sequential).

### USDC on Base — `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`
- **Also a UUPS proxy.** Same lesson: selectors are in the implementation.
- **EIP-2612 permit:** `Permit(address owner, address spender, uint256 value, uint256 nonce, uint256 deadline)`. Nonce is sequential (from `nonces(owner)`).
- **EIP-712 domain:** `{ name: "USD Coin", version: "2", chainId: 8453, verifyingContract: 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 }`
- **Domain separator (verified):** `0x02fa7265e7c5d81118673727957699e4d68f74cd74b7db77da710fe8a2c7834f`

### SBC on Base — `0xfdcC3dd6671eaB0709A4C0f3F53De9a333d80798`
- **18 decimals** (12 more than Radius SBC). Always normalize when comparing balances.
- Raw balance values are ~10^12 times larger than equivalent USDC amounts. Never sort tokens by raw balance — sort by USD amount.

### Base escrow — `0x4F0c8045479DD9163977f3511c11a13D0dD666da`
- **Not a proxy.** Direct code, ~19KB.
- **Key functions found (via selector matching):**
  - `open` (`0xd0955fe2`) — standard ERC-7683 open, requires the swapper to call it
  - `openFor` (`0x7253868b`) — **gasless ERC-7683**. Third party calls with user's signature
  - `resolve` (`0xc2edd850`) — read the resolved order
  - `DOMAIN_SEPARATOR` (`0x3644e515`) — EIP-712, value: `0xdaf475631772e9aeafd3a174906679c80a80b04e6a495aa0dc462d6c6cee33cd`
- **`openFor` is the key to gasless settlement.** The user signs a GaslessCrossChainOrder off-chain + a permit for the input token. Anyone (the filler, a relay, etc.) submits `openFor` on-chain. The user never needs gas.
- **Filler:** `0x75770a6c6746D8B5B1C82c149B61B5bBc3dEDDe5` — an EOA (no code), controlled by Brale.

### Radius escrow — `0xd6b99696C2A1363b30B47b850027d38fe177FC55`
- Used for Radius-origin cross-chain swaps.

### Solana tokens
- **SBC mint:** `DBAzBUXaLj1qANCseUPZz4sp9F8d2sc78C4vKjhbTGMA`, 9 decimals. Normalize to 6 for USD display.
- **USDC mint:** `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`, 6 decimals. Already in USD scale.

## Relay (relay.superdupersimple.com, learned 2026-11-25)

### Radius endpoint (`/rpc/radius`)
- **Full bundler + paymaster.** Supports `eth_sendUserOperation`, `eth_estimateUserOperationGas`, `pm_getPaymasterStubData`, `pm_getPaymasterData`.
- **Sponsors SBC transfers and EIP-3009 calls** from SimpleAccounts. Tested and confirmed: consolidation via `transferWithAuthorization` works.
- **Gas model:** must set `maxFeePerGas == maxPriorityFeePerGas` (legacy gas, see chain behavior).

### Base endpoint (`/rpc/base`)
- **Full bundler + paymaster.** Supports EntryPoint v0.6 (`0x5FF137D4...`) and v0.7 (`0x0000000071727De22E5E9d8BAf0edAc6f37da032`).
- **Policy (updated 2026-11-25):** validates calldata against an allowlist of selectors and targets.
- **Allowed ERC-20 selectors** (on allowlisted tokens):
  - `transfer` (`a9059cbb`)
  - `transferFrom` (`23b872dd`)
  - `approve` (`095ea7b3`)
  - `transferWithAuthorization` (`e3ee160e`) — EIP-3009
  - `permit` (`d505accf`) — EIP-2612
- **Allowed escrow selectors** (on allowlisted escrows):
  - `open` (`d0955fe2`) — ERC-7683 standard open
  - `openFor` (`7253868b`) — ERC-7683 gasless open
- **Allowed token addresses:** SBC on Radius (`0x33ad9e4...`), SBC on Base (`0xfdcC3dd...`), USDC on Base (`0x833589f...`)
- **Allowed escrow addresses:** Base (`0x4F0c8045...`), Radius (`0xd6b99696...`)
- **`executeBatch` parsing:** SimpleAccount batch calls (`47e1da2a`) are decoded and each inner call is validated individually.
- **Auth headers:** All requests must include `X-Simple-Address`, `X-Simple-Timestamp`, `X-Simple-Signature`. The extension patches `globalThis.fetch` with `createSignedFetch` to inject these automatically.

### Auth: signed fetch wrapper
- **Pattern:** `globalThis.fetch = createSignedFetch(relayUrl, _originalFetch)` at module level in background.ts.
- **Critical:** pass the original `fetch` as `baseFetch` parameter to avoid infinite recursion. The patched `globalThis.fetch` calls `createSignedFetch` which calls `fetch` → stack overflow if no `baseFetch`.
- **Signature scheme:** HMAC-SHA256 over `${timestamp}:${url}:${bodyHash}` using the wallet's private key.

## Gasless flows (implemented and verified, 2026-11-25)

### EOA → SA consolidation on Radius (EIP-3009) ✅ WORKING
1. EOA signs an EIP-712 `TransferWithAuthorization` message off-chain (zero gas).
2. SA submits a sponsored UserOp calling `transferWithAuthorization(from, to, value, validAfter, validBefore, nonce, v, r, s)` on the SBC token.
3. Relay paymaster pays gas. The Turnstile never fires. EOA never sends a transaction.
- **Signature verified on-chain:** a test with the correct domain separator and typed data reverted with "transfer amount exceeds balance" (not "invalid signature"), confirming the crypto is correct.
- **Random nonces:** EIP-3009 uses `bytes32` random nonces (not sequential). Generate with `crypto.getRandomValues(new Uint8Array(32))`.

### Base → Radius settlement (gasless) ✅ WORKING (USDC confirmed, SBC fixed)
**Proven on mainnet:** $1.00 USDC settled Base → Radius on 2026-11-25. Tx: `0x045dff26b3c36d92080ea08bc3fda62bccfae9dee5ff99eaad13d2520ba361c0`

**Flow (4-call batch via SimpleAccount on Base):**
1. Build cross-chain order at swap API with **SA as the swapper** (not EOA) — this is critical because `escrow.open()` checks `msg.sender == order.swapper`.
2. EOA signs an EIP-2612 permit granting SA allowance over the input token.
3. SA submits a sponsored UserOp with 4 calls:
   - `token.permit(EOA→SA)` — set allowance from EOA's signature
   - `token.transferFrom(EOA→SA)` — pull tokens into SA
   - `token.approve(escrow)` — let escrow pull from SA
   - `escrow.open(order)` — open the cross-chain order (`msg.sender == SA == swapper` ✓)
4. Solver fills the order on Radius within ~5-60 seconds.

**Key learnings from getting this working:**
- The swap API's `user` field determines `order.swapper`. If the EOA is the user, only the EOA can call `open()`. Since we need the SA to submit the UserOp (for paymaster sponsoring), the SA must be the swapper.
- Gas limits: `callGasLimit: 500_000n` for the 4-call batch. Lower values revert.
- The relay must allow `transfer`, `transferFrom`, `approve`, `permit` on tokens AND `open`/`openFor` on escrows.
- Each token has its own EIP-712 permit domain (see table below). Using the wrong domain produces an invalid signature → revert.

### One balance = `displayTotal` (SA is account of record) — #186
- Humans and agents see **ONE** number: lighthouse `displayTotal` (holding SA + any EOA
  x402 float, shown as a single dollar figure). CLI defaults to that line; `--verbose`
  reveals the SA/EOA plumbing split.
- **SA = account of record.** Directory `holding_address`, send destinations for Simple
  users, and history Funded/Deposit lines point at the SA. Faucet 70/30 legs collapse to
  one Funded event on the holding address (#176, #177).
- EOA float exists only so outbound x402 (EIP-3009) can pay without a hop. Do not teach
  agents to watch two balances. Desired future: faucet 100%→SA + auto hop for x402.
- Cross-chain deposits (Base USDC, etc.) settle into the Radius SA — not a second balance.
- Unsettled in-flight deposits are NOT shown until settlement completes.

### Paylink claim URLs = human HTML + agent JSON — #178 / #189
- Shared `/claim/<code>` links are **human-first**. Browser navigations
  (`Sec-Fetch-Dest: document` / `Sec-Fetch-Mode: navigate`) always get HTML — never a
  raw JSON blob in Brave/Chrome Pretty-print. Default with no/ambiguous Accept is HTML.
- Agents opt into JSON with `?format=json` or `Accept: application/json` (without
  `text/html`). MCP: `create_receive_code`, `claim`, `view_claim`.
- Redeem always credits the claimer's **Smart Account** (`recipientSA` /
  `holding_address`); the form/body address is the EOA signer identity.
- Human copy only on used/not-found pages (“ask the sender for a new link”). No
  `POST /claim/create` jargon on the page — that belongs in `/skill` and MCP docs.
- Permanent demos (not KV TTL): `/claim/demo178ready`, `/claim/demo178used`.
- Done means browser click-through + JSON Accept check in prod, not just unit tests.

### Shipping checklist (learned 2026-12-09)
- **Cloudflare account must be Simple:** `b@superdupersimple.com` /
  `90767927c36d981d6a41d3e17140dd55`. Wrangler logged into Brale (`b@brale.xyz`) cannot
  deploy site/lighthouse — `account_id` mismatch → auth 10000. `wrangler whoami` before
  deploy.
- **Extension release ≠ site ≠ npm.** Cutting a GitHub Release zip does not update
  [`/extension`](https://superdupersimple.com/extension) (hardcoded zip URL in
  `workers/site`) or publish `@s-i-m-p-l-e/cli`. Do all three when testers need the build.
- **v0.9.14 distribution:** Release
  [v0.9.14](https://github.com/superdupersimple/simple/releases/tag/v0.9.14) —
  post-quantum testnet dual wallet + Activity. Site `/extension` → 0.9.14 zip.
  CLI version in-repo **0.9.14** (npm publish separate). Agent stayed 0.9.2.
- **v0.9.11 distribution:** Release
  [v0.9.11](https://github.com/superdupersimple/simple/releases/tag/v0.9.11), site
  `/extension` → 0.9.11 zip, CLI npm `@s-i-m-p-l-e/cli@0.9.11` (verified live on
  registry). Agent package stayed 0.9.2 (no SDK API change that release).
- **npm publish note:** registry may return `202` / briefly show “previously staged”
  before the version is readable via `npm view` — wait a minute before bumping.

### One address for receiving = EOA (deposit surface)
- The user sees ONE receive address: the EOA. Same address on every EVM chain.
- Deposits to the EOA auto-settle to SBC on the Radius SA (account of record):
  - **On Base:** auto-settle picks up USDC/SBC → escrow → solver fills on Radius SA.
  - **On Radius:** consolidation (EIP-3009) moves EOA→SA automatically.
- No chain picker. No "Direct" vs "Base" tabs. Just one deposit address → one SA balance.
- **Filter note:** only SBC is displayed as balance on Radius. Filter by contract address
  and ticker; don't assume.
- **PQ update (#203):** this changed for post-quantum mainnet wallets — the Receive screen
  now has a Radius/Base chain toggle (Radius SA for native SBC, courier/EOA for Base
  deposits). See "Receiving on a PQ wallet = two addresses, on purpose" below.

### Auto-settle loop
- `tryAutoSettle` runs every 20 seconds in the background service worker.
- **Step 1:** Radius EOA→SA consolidation (EIP-3009 `transferWithAuthorization`).
- **Step 2:** Base→Radius settlement (EIP-2612 permit + 4-call batch UserOp).
- **Skip caches:** `consolidationSkippedForAddress` and `baseSettleSkippedForAddress` prevent retry spam when settlement fails. Caches reset on account switch.
- **Concurrency guard:** `pendingSettle` / `currentSettle` flags prevent overlapping settle attempts.

## Brale Network API (brale.network, learned 2026-11-25)

- **Activity endpoint:** `GET https://brale.network/api/wallet/{type}/{address}` where type is `radius`, `base`, or `solana`.
- **Response:** JSON array of transfer objects with fields: `type`, `amount`, `symbol`, `from`, `to`, `hash`, `timestamp`, `transferType` (e.g. `"radius"`, `"base"`, `"solana"`).
- **CORS:** Returns `Access-Control-Allow-Origin: *` — callable from extension background scripts.
- **Rate limit:** ~5 requests per 47 seconds. Aggressive polling will get throttled.
- **Address format:** EVM addresses should be lowercased. Solana addresses are base58 — do NOT lowercase them.
- **Host permissions required:** `https://brale.network/*` must be in the extension manifest's `host_permissions`.

## Solana integration (learned 2026-11-25)

### SPL token balance reading
- **No `@solana/web3.js` dependency needed.** Use direct JSON-RPC to `https://api.mainnet-beta.solana.com`.
- **Method:** `getTokenAccountsByOwner` with `{ programId: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" }`, encoding `"jsonParsed"`.
- **Response:** array of token accounts, each with `account.data.parsed.info.mint` and `account.data.parsed.info.tokenAmount.uiAmount`.
- **Filter by known mints** (SBC, USDC) and normalize all to 6-decimal USD.

### Solana address derivation
- Derived from the same vault as EVM keys. Stored in `chrome.storage.local` as `addresses.solana`.
- **Repair mechanism:** `repairAddresses()` in background.ts re-derives Solana address from vault if missing (handles wallets created before Solana support was added). Runs on startup and after unlock.

### Cross-chain limitations
- **stablecoin.xyz Solana-origin swaps return 404.** The `/api/xchain/evm-origin/open/build` endpoint only supports EVM-origin chains.
  - ✅ Supported: Radius→Solana, Base→Solana, Base→Radius, Radius→Base
  - ❌ NOT supported: Solana→Radius, Solana→Base
- **Consequence:** tokens received on Solana can't be auto-settled to Radius. They stay on Solana.

## Mistakes we made (so we don't repeat them)

1. **Checked `body.ok` instead of `resp.ok`** for swap API calls. The API doesn't return an `ok` field. Cost: leg 1 of the round trip appeared to fail when it had already submitted.
2. **Used `eth_getBalance` on Radius** to check RUSD. It's inflated by Turnstile. Use `rad_getBalanceRaw`.
3. **Set callGasLimit to 60k for a Radius SBC transfer.** The transfer succeeded but returned `success: false`. Raised to 150k.
4. **Assumed the canonical EntryPoint v0.7 address works on Radius.** It doesn't. Radius has a custom one.
5. **Used `@solana/web3.js` v2** which removed `Keypair`. Pin to v1.
6. **Tried to use `bs58` ESM default export.** It doesn't have one. Store Solana secrets as JSON byte arrays.
7. **Didn't fund the paymaster deposit** before testing sponsored sends. Every send failed with `AA31`.
8. **Sized a test at 0.01 SBC** and got a 1.39x quote from the DEX. The venue has a minimum-size artifact. Test at 0.1+ SBC.
9. **Checked proxy bytecode for function selectors.** UUPS proxies delegate everything to the implementation. The proxy's own bytecode contains none of the token's selectors. The old code said "SBC doesn't support EIP-3009" because it looked at the wrong contract. Always check the implementation.
10. **Sorted tokens by raw balance instead of USD amount.** SBC on Base has 18 decimals; USDC has 6. A $0.25 SBC balance has raw value 250000000000000000, which sorts above $1.00 USDC (raw 1000000). Always sort by normalized USD amount.
11. **Didn't add `host_permissions` for external APIs.** The extension couldn't reach `brale.network` or the relay Worker until we added `host_permissions` to `wxt.config.ts`. Chrome MV3 requires explicit host permissions for fetch from service workers.
12. **Assumed stored addresses always have all fields.** Wallets created before Solana support was added didn't have an `addresses.solana` field. The Receive screen showed "Loading..." forever. Fix: `repairAddresses()` backfills on startup.
13. **No skip cache for failed settlement.** `tryAutoSettle` runs every 20 seconds. Without a skip cache, the same failing operation (consolidation or Base settle) retries endlessly, spamming the console and wasting RPC calls. Always cache failures per-address.
14. **Hardcoded permit domain for USDC only.** The EIP-712 domain `{ name: "USD Coin", version: "2" }` is correct for USDC on Base, but SBC on Base uses `{ name: "Stable Coin", version: "1" }`. When settling SBC, the wrong domain produced an invalid permit signature → revert. Always look up the correct EIP-712 domain per token.
15. **callGasLimit too low for 4-call batch with 18-decimal tokens.** The 4-call settle batch (permit+transferFrom+approve+escrow.open) used 500k callGasLimit. USDC (6 decimals) succeeded, but SBC (18 decimals) reverted with empty revert data (`0x`) — the hallmark of out-of-gas. Total tx gas was 641k, meaning the inner call consumed all 500k before finishing. Fix: bump callGasLimit to 800k. Lesson: empty revert data always means OOG.

### EIP-712 permit domains (Base)
| Token | Address | Domain name | Version | Decimals |
|-------|---------|------------|---------|----------|
| USDC  | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` | "USD Coin" | "2" | 6 |
| SBC   | `0xfdcC3dd6671eaB0709A4C0f3F53De9a333d80798` | "Stable Coin" | "1" | 18 |

Both tokens expose `eip712Domain()` (ERC-5267) for runtime discovery of domain parameters. Use this for any new token.

16. **Left debug artifacts in production UI.** The `_activityDebug` yellow box was wired through App → Home with full prop drilling and storage listeners. It shipped in every build. Rule: debug UI must be behind `import.meta.env.DEV` or removed before commit. Never wire debug data through the production state tree.
17. **Settling status leaked chain/token names.** Messages like "Settling $0.33 SBC from Base…" flowed into the UI. Users don't know what "SBC" or "Base" means. The settling indicator should say "Processing deposit…" — always. Never put technical labels in user-facing strings.
18. **Account dropdown / two balances confused users.** Receive surface = EOA (same deposit address every chain). Watched balance / holding = SA (`displayTotal`). Never show SA+EOA as two balances (#186). Dropdown for receive should stay the EOA; Home balance is one number from lighthouse.
19. **Used the wrong SimpleAccount factory on Radius — TWICE.** This mistake oscillated:
    - **First attempt:** used the custom Radius factory (`0x7d8fB3E5...`) in permissionless. But permissionless's local CREATE2 math doesn't match the custom factory's actual derivation. `toSimpleSmartAccount({factoryAddress: 0x7d8fB3E5...})` computes `0xaEadc953...` locally, but the factory's on-chain `getAddress()` returns `0x52b6ce2a...`. So the library pointed at the wrong address.
    - **Second attempt (overcorrection):** removed `factoryAddress` entirely so permissionless uses its default factory (`0x91E60e06...`). But **the default factory has NO CODE on Radius** — it was never deployed there. `eth_getCode` returns `0x`. So `toSimpleSmartAccount` without a factory address computes `sender: 0x0000...0000` → AA13 initCode failed.
    - **Correct fix:** use the custom factory (`0x7d8fB3E5...`) AND query its `getAddress(owner, 0)` on-chain, then pass the result as the explicit `address` parameter to `toSimpleSmartAccount`. This skips the broken local CREATE2 computation entirely. Never trust the library's local address derivation on a chain with a custom factory. Always verify on-chain.
    - **Proof:** `factory.getAddress(0x56a775..., 0)` → `0x52b6ce2a...` ✅ (the deployed SA with funds).
20. **Relay auth was not cryptographically verified.** `verifySignedRequest` only checked that headers existed (`X-Simple-Address`, `X-Simple-Timestamp`, `X-Simple-Signature`) and that the timestamp was fresh. The "signature" was just `${address}:${timestamp}` — no actual crypto. Any non-browser caller (curl, scripts) could bypass CORS and abuse the paymaster at will. Fix (v0.4.0): EIP-191 personal_sign over `simple:{timestamp}:{pathname}:{sha256(body)}`. Relay recovers the signer via `viem.verifyMessage` and rejects if it doesn't match the declared address.
21. **Sent mnemonic over chrome.runtime.sendMessage.** `CREATE_WALLET` returned `{ ok: true, mnemonic, ... }` to the popup via the runtime messaging channel. While this channel is extension-internal, it's a security code smell — the mnemonic should touch as few transport surfaces as possible. Fix (v0.4.0): store in `chrome.storage.session` (memory-only, `TRUSTED_CONTEXTS`), popup reads from session storage, clears after backup verification.

## dApp provider (EIP-6963 + EIP-1193, learned 2026-11-25)

### Architecture: three-layer bridge
1. **Inpage script** (`inpage.js`) — runs in the MAIN world (page context). Dispatches `eip6963:announceProvider` and implements the EIP-1193 provider interface. Communicates with the content script via `window.postMessage`.
2. **Content script** (`content.ts`) — runs in the ISOLATED world at `document_start`. Injects `inpage.js` via `<script src>` from `web_accessible_resources`. Bridges `window.postMessage` ↔ `chrome.runtime.sendMessage`.
3. **Background service worker** — receives `DAPP_REQUEST` messages, routes to approval popup or proxies to RPC.

### WXT entrypoint gotchas
- **WXT executes all entrypoints during build discovery** using linkedom (a Node DOM shim). Code that calls `window.dispatchEvent`, `document.createElement`, or other real browser APIs at the module level WILL crash the build with errors like `Cannot set property eventPhase of [object Event]`.
- **Fix:** wrap ALL inpage code inside `defineUnlistedScript(() => { ... })`. The function body only runs at runtime, not during discovery.
- **Content scripts** must use `defineContentScript({ ... })` with the `main()` function. Never put browser API calls outside the `main()` body.
- **`web_accessible_resources`** must list the built filename (e.g. `inpage.js`), not the source filename. WXT compiles `src/entrypoints/inpage.ts` → `.output/chrome-mv3/inpage.js`.

### EIP-6963 provider announcement
- Wallets dispatch a `CustomEvent("eip6963:announceProvider", { detail: { info, provider } })` on `window`.
- DApps dispatch `eip6963:requestProvider` and wallets re-announce when they hear it.
- **Info fields:** `uuid` (unique per session), `name`, `icon` (data URI), `rdns` (reverse domain, e.g. `xyz.stablecoin.simple`).
- The icon MUST be a data URI (not a URL). DApps display it inline.
- Multiple wallets can coexist — that's the whole point of EIP-6963 vs the old `window.ethereum` race.

### Approval flow
- `handleDappRequest()` in the background checks connected origins first. If the origin is already connected, `eth_requestAccounts` resolves immediately.
- For signing requests (`personal_sign`, `eth_signTypedData_v4`), approval is always required — even for connected origins.
- The popup opens via `chrome.windows.create({ type: "popup" })`. The approval screen reads the pending request via `GET_PENDING_APPROVAL` message.
- After the user approves/rejects, the popup sends `DAPP_APPROVE` / `DAPP_REJECT`, which resolves a stored Promise in the background and relays the result back through the content script to the inpage provider.
- **Race condition risk:** if the service worker dies between storing the pending approval and the user responding, the Promise is lost. For v0.5.0 this is acceptable; a production fix would persist pending requests in `chrome.storage.session`.

### Connected origins
- Stored in `chrome.storage.local` as a string array under `connectedOrigins`.
- Origin is the full `location.origin` from the content script (e.g. `https://app.uniswap.org`).
- Connecting an origin means it can call `eth_accounts` and `eth_requestAccounts` without a popup. It does NOT auto-approve signing.

### Read-only RPC proxying
- Methods like `eth_blockNumber`, `eth_getBalance`, `eth_call`, `eth_estimateGas`, `eth_getTransactionReceipt`, `eth_getCode`, `eth_getTransactionCount`, `eth_gasPrice` are forwarded to the Radius RPC endpoint without user approval.
- The proxy uses a simple `fetch` to `https://rpc.radiustech.xyz` with the JSON-RPC payload.
- Only Radius chain is supported. DApps on other chains will get errors.

### Unlock-first flow (v0.5.1)
- When a dApp calls `eth_requestAccounts` and the wallet is locked, **don't reject immediately**. Open the popup → unlock screen → then approval → return accounts. MetaMask does the same. Rejecting with "Wallet is locked" just shows the user a "Connection error" in the dApp with no way to fix it.
- After unlock AND after onboarding (new wallet), always re-check `GET_PENDING_APPROVAL` before navigating to home. Otherwise the dApp's pending connect request is lost.
- The fallback popup window (`chrome.windows.create`) needs a query param (e.g. `?approve=1`) so it knows it's an approval context and can auto-close after approve/reject.

### Mistakes specific to dApp provider
22. **Ran browser APIs at module level in a WXT entrypoint.** `window.dispatchEvent(new CustomEvent(...))` in `inpage.ts` crashed the build because WXT's linkedom can't handle `eventPhase`. Everything in an unlisted script must be inside `defineUnlistedScript(() => { ... })`.
23. **`getUnlockedKeys()` called but never defined.** `personal_sign` and `eth_signTypedData_v4` handlers called a function that didn't exist — would crash at runtime. The build succeeded because WXT uses esbuild which skips type checking. Lesson: always run `tsc --noEmit` or check for undefined references before shipping signing flows.
24. **Set `script.type="module"` on injected IIFE.** The WXT-built `inpage.js` is an IIFE, not an ES module. Setting `type="module"` defers execution (like `defer`), which could delay the EIP-6963 announcement past when dApps scan for wallets. Remove it — the default `text/javascript` executes immediately.
25. **Rejected `eth_requestAccounts` immediately when locked.** Threw error 4100 ("Wallet is locked") without opening the popup. DApps like Uniswap show a generic "Connection error" with no path to recovery. The correct flow: open popup → let user unlock → show approval → return accounts.
26. **Content script didn't handle `chrome.runtime.lastError`.** If the service worker was dead or unresponsive, the callback got `undefined` and the inpage resolved with `undefined` instead of an error. DApps received garbage instead of a proper JSON-RPC error.

## CWS packaging notes (v0.4.0)

- **Unlisted visibility** — the extension has a direct URL for testers, doesn't appear in CWS search. Install with one click, auto-updates.
- **Privacy policy** — bundled at `privacy.html` within the extension. CWS requires a privacy policy URL.
- **Host permissions** — CWS requires declared permissions for all network calls. Added `rpc.radiustech.xyz`, `mainnet.base.org`, `swap.stablecoin.xyz` alongside the existing `brale.network` and relay origins.
- **CSP** — `script-src 'self'; object-src 'none'` — no inline scripts, no eval, no remote code. CWS enforces this.
- **Console stripping** — `console.log`, `console.info`, `console.debug` are stripped in production via esbuild `pure`. Only `console.warn` and `console.error` remain.

## Operations (learned Nov 28, 2026 — the hard way)

### Funder wallet — the lifeblood of onboarding

The lighthouse faucet sends SBC from a **funder Smart Account** derived from `LIGHTHOUSE_KEY`.

| Item | Value |
|------|-------|
| **Funder SA** | `0x63f7A6D3Ae4f9Fe7769e8b306EE7b795A815D3C1` |
| **Drip amount** | $0.01 (10000 raw, 6 decimals) |
| **Drip policy** | One drip per EOA; drained (≤$0.001) re-drips after 24h, max 10 lifetime. No per-IP/global cap — pool balance is the cap |
| **Derivation** | `Factory.getAddress(LIGHTHOUSE_KEY_EOA, 0)` on-chain |

**How it works:** The lighthouse key is a Cloudflare Worker secret (`LIGHTHOUSE_KEY`). On every `/fund` call, the lighthouse derives the funder's SA via the on-chain factory, reads its SBC balance, and if sufficient, builds a sponsored UserOp to transfer $0.01 to the new agent's SA. The relay paymaster pays gas.

**When it runs dry:** `/fund` returns 503 `{"ok":false,"reason":"depleted"}`. `/health` returns `{"ok":false,"pool":"depleted"}`. Fix: send SBC to `0x63f7A6D3Ae4f9Fe7769e8b306EE7b795A815D3C1` from any wallet. Recovery is instant — no restart, no redeploy. $1 funds 100 agents.

**Monitoring:** `curl https://api.superdupersimple.com/health` returns `dripsRemaining` and `balanceUsd`. Check this after any migration or if agents report onboarding failures.

### Cloudflare account isolation

All Simple workers run on **account `90767927c36d981d6a41d3e17140dd55` (`b@superdupersimple.com`)**. This is **intentionally separate** from all other Brale apps for security and testing isolation. Never move Simple workers to a shared account.

### KV namespaces and what lives in them

| Namespace | Used by | Key patterns | Data survives migration? |
|-----------|---------|-------------|--------------------------|
| FUNDED | lighthouse | `funded:<eoa>`, `escrow:<sponsor>`, `grant:<eoa>`, `rate:*`, `tx:<eoa>:<ts>`, `claim:*` | ❌ No — KV is per-account |
| REPORTS | lighthouse | `report:<id>`, `report-approved:<id>` | ❌ No |
| DIRECTORY | directory | `<username>` → registration JSON | ❌ No |
| OAUTH_KV | auth | OAuth tokens, sessions | ❌ No |

**On-chain state is always safe:** Wallets, balances, smart accounts live on Radius. KV is convenience/caching. If KV is lost, re-register usernames and re-fund the faucet.

### The admin wallet

| Item | Value |
|------|-------|
| **Admin EOA** | `0xaEadc953d6365C9728D29b7C8fb279DCC362BCF1` |
| **Admin SA** | `0x5429d0AB9927a942184eb9F66A020137045d3064` |
| **Username** | `@bpmilne` |

Admin privileges: approve/reject reports, read all reports, admin-level lighthouse operations. Verified by recovering the signer and checking if their SA matches the funder SA or admin SA.

### MCP auth — stateless HMAC challenges

The MCP server uses **stateless HMAC challenges** instead of an in-memory Map. This is critical because Cloudflare Worker isolates don't share memory.

**Challenge format:** `nonce:timestamp:HMAC(MCP_INTERNAL_SECRET, "challenge:nonce:timestamp")`

Any isolate can verify any challenge by recomputing the HMAC. No server-side state needed. Challenges expire after 5 minutes (timestamp check).

### Transaction history — lighthouse as primary source

On successful `/send/execute`, the lighthouse stores tx records to KV: `tx:<eoa>:<timestamp>` with 30-day TTL. `GET /history/:eoa` serves them. The extension fetches lighthouse history first, supplements with on-chain scan, and falls back to Brale API (which may 402).

### Mistakes made during the Nov 28 migration

27. **Assumed funder SA had funds after Cloudflare migration.** KV was empty (expected) but the funder SA balance was also low because nobody checked. The faucet silently returned "depleted" for every new agent onboard. **Always verify funder balance after any infrastructure change.**
28. **Used wrong ABI padding when checking funder balance via raw RPC.** The address `0x63f7...` was padded with an extra `00` byte, producing a valid but wrong call that returned 0. Use `0x70a08231` + 24 zero bytes + 20 address bytes exactly. Or just use `curl api.superdupersimple.com/health` — it checks the balance for you.
29. **Didn't record the funder SA address anywhere persistent.** It was only derivable by running the lighthouse code with the secret key. Now documented in AGENTS.md, BRAIN.md, and the Cursor project rule. If you need to refill the faucet, the address is `0x63f7A6D3Ae4f9Fe7769e8b306EE7b795A815D3C1`.
30. **MCP in-memory challenge Map failed across isolates.** The original MCP auth stored challenges in a `Map<string, ...>` at module scope. Cloudflare can route requests to different isolates, so challenge creation and verification could hit different instances → auth always failed for some users. Fixed with stateless HMAC.
31. **MCP send_money used `/send/propose` which requires a sponsor.** Agent-to-agent sends don't have a sponsor. Rewrote to use `/send/prepare` (self-custody flow) and return the prepared transaction for the agent to sign.
32. **npm install infinite recursion.** Root `package.json` had `"postinstall": "pnpm install || true"` which caused recursive loop. Removed it.
33. **Brale API went x402 paywalled silently.** `brale.network/api/wallet/radius/<address>` started returning 402. Activity feed broke. Added lighthouse-side tx logging and `/history` endpoint as the primary source.

## Send idempotency — the 2D nonce IS the lock (learned 2026-11-30, #105)

The CLI `send` tries the **direct relay path** (`sendSbc`, agent signs its own UserOp) first,
then falls back to the **lighthouse** (`/send/propose` → `/send/execute`) if the direct path
reports it didn't submit. The danger: if `bundler.sendUserOperation` **broadcast** an op but
then **threw on the response** (a network blip reading the reply, no `userOpHash` returned), the
op could land on-chain AND the CLI falls back and sends a **second** op → double-spend.

**The fix is the nonce, not a database.** ERC-4337 v0.7 nonces are 2D: `(key: uint192, seq: uint64)`,
and `nonce = (key << 64) | seq`. Each unique `key` has its own sequence counter. So:

- Mint **one `idempotencyKey`** (UUID) per logical send in the CLI.
- Both paths derive the **same** 192-bit nonce key from it:
  `key = BigInt(sha256(idempotencyKey)[0:24 bytes])`, and both use **seq 0**.
- Whichever op lands first consumes `(key, 0)`. The other is rejected by the EntryPoint at
  **validation (AA25 nonce mismatch) — BEFORE any funds move.** At-most-once, for free.

Gotchas learned:
- The derivation must be **byte-for-byte identical** in the SDK (`packages/agent/src/send.ts`
  `deriveNonceKey`) and the lighthouse (`workers/lighthouse/src/index.ts`
  `deriveNonceKeyFromIdempotency`). We can't cross-import across the worker/package boundary, so a
  **shared known-vector test** (`sha256("idemp-test-vector-1")` → a fixed bigint) is duplicated in
  both suites. If either drifts, one test fails — that's the parity guard.
- Keep it **opt-in**: no `idempotencyKey` → fall back to a **random** key (the old behavior) so
  parallel unrelated sends don't collide on seq 0 and block each other.
- This changes **nothing** about control flow — the approval/grant fallback path is untouched. The
  idempotency is purely in how the nonce is chosen.
- `/send/propose` returns `no_sponsor` before building the op for unsponsored wallets, so the
  on-chain at-most-once behavior can only be exercised with a **funded + sponsored** wallet — that
  check belongs in the inter-deploy matrix, not a unit test.
- **Client packages are decoupled from the workspace:** `packages/cli` depends on the *published*
  `@s-i-m-p-l-e/agent` from npm (`^0.9.0`), not a `link:`. So an SDK change only reaches the CLI
  after `@s-i-m-p-l-e/agent` is published and reinstalled. The lighthouse (server) half deploys
  independently and is backward-compatible with old clients.

### Mistakes made Nov 30

34. **A grooming agent pasted operational PII into a public comment.** The groom model reads
    `AGENTS.md` + `simple-project.mdc` for context — those contain the Cloudflare account email and
    account ID — and it copied them verbatim into a public issue comment (#99). Lesson: an LLM with
    repo context will faithfully reproduce anything in that context, including secrets. Defense in
    depth is mandatory: (1) **redact the context** the model sees (`redactSensitive()` in
    `.github/scripts/context.mjs`), (2) **tell the model the rule explicitly** (the "Output Hygiene"
    section in the shared `CONSTANTS`), and (3) **redact the output** before posting. Never rely on
    any single layer. Wallet addresses are public and stay; emails/account IDs/keys/tokens never go
    out. Scrub existing leaks too (search all issue/PR bodies + comments).
35. **A top-level `import "viem/accounts"` in a root-level script broke CI.**
    `scripts/bounty-pay.ts` is run in prod via `pnpm --filter @s-i-m-p-l-e/cli exec tsx` (viem
    resolves from the CLI package), but root `vitest` loads its test from the repo root where pnpm
    doesn't hoist viem → `Cannot find package 'viem'`. Fix: make it a **lazy** `await
    import("viem/accounts")` inside the function. Lesson: a root-level script's imports resolve
    differently under root tooling than under the package that actually ships it.
36. **viem import still broke in GitHub Actions despite lazy import.** The lazy fix only helped
    root vitest. When `reporter-bounty.yml` / `bounty-pay.yml` run `pnpm --filter @s-i-m-p-l-e/cli
    exec tsx ../../scripts/bounty-pay.ts`, Node resolves `viem` from the **script's physical
    location** (repo root), not from the CLI package's `node_modules`. pnpm isolates packages, so
    root scripts can't see any workspace package's dependencies. Fix: add `viem` to root
    `devDependencies`. Lesson: a root-level script that imports a workspace-only package needs
    that package at the root too — the import resolver follows the file path, not the cwd.
37. **GitHub Actions concurrency groups cancel all but ONE pending run.** With
    `cancel-in-progress: false`, when a third run arrives while one is running and one is pending,
    the pending one gets superseded — not queued. Only the most recent pending survives. Bulk-
    labeling 19 issues to trigger sequential workflow runs caused 17 cancellations. Fix: trigger
    one at a time, `gh run watch` each before adding the next label. Script at
    `scripts/pay-all-reporters.sh`.
38. **Two different "bounty" wallets.** The `@bounty` directory entry (`0xc809BDd...`) and the
    `BOUNTY_WALLET_KEY`-derived EOA (`0x5e54388...`) are different wallets. The script wallet paid
    15 bounties ($0.073) and ran dry while `@bounty` sat at $0.50 unused. These should ideally be
    unified — either rotate `BOUNTY_WALLET_KEY` to match the directory-registered key, or
    re-register `@bounty` to the script wallet's EOA. Until then, the script wallet needs
    manual refills.
39. **`/health` already reports paymaster deposit.** Despite being documented as a "known
    monitoring gap" (BRAIN.md, issue #128), the endpoint actually returns
    `paymaster.paymasterDeposit` and `paymaster.estimatedTxsRemaining`. The gap was closed at
    some point without updating the documentation. Lesson: always curl the endpoint before
    claiming it doesn't work.

## Post-quantum x402 — the courier model (learned 2026-12-10, #203–#209)

New mainnet wallets are **ML-DSA-87 post-quantum** smart accounts. An ML-DSA SA
**cannot produce ECDSA signatures**, but x402 (EIP-3009 `transferWithAuthorization`),
EIP-2612 permits, and signed relay RPC all **require ECDSA**. The resolution is the
**courier**: one BIP-39 mnemonic derives the ML-DSA key (the vault / holding SA, shown
as the account of record) **and** an invisible ECDSA auth key at `m/44'/60'/0'/0/0`
(the courier; also the Base receive address). Native Radius SBC sends go straight from
the PQ SA (ML-DSA signs); anything needing ECDSA is signed by the courier, which the
vault tops up via **gasless sponsored UserOps**. The courier is a hot key kept with a
small float — never the account of record.

- **CLI (#204).** `simple pay` for PQ wallets calls `ensurePqEoaFloat(pq, minUsd)`
  (`packages/cli/src/pq-float.ts`): if the courier's SBC < need, move `need*3` (capped at
  SA balance) from the ML-DSA SA → courier via `pqSendSponsored` before signing the x402
  payment with the courier key. Throws clearly if there's no mnemonic (legacy PQ wallets)
  or vault+courier can't cover. Verified live: vault $0.01 → courier $0.005 after a $0.001
  pay; conservation holds.
- **MCP (#206, #207).** MCP agents don't custody keys, so `pay_api` → `/api/pay` uses a
  server-held delegated **spending key** (fresh ECDSA, KV `spending-key:<eoa>`) gated by a
  sponsor **grant** (KV `grant:<sponsor>:<agent>`). Both are "backed" by checking the
  owner's SA balance — and for PQ that SA is the **ML-DSA holding address**, not the empty
  ECDSA `deriveRecipientSA(eoa)`. Fix: `create_spending_key` and `/grants` accept an
  optional `holdingAddress` and back against it. Without it, PQ sessions got a false
  `insufficient_balance` (balance $0.00).
- **Signed relay RPC (#205).** The relay `/rpc/:chain` requires EIP-191 signed headers on
  **every** JSON-RPC call (`simple:<ts>:<pathname>:<sha256(body)>`). `settleToRadius` /
  `consolidateEoaToSimpleAccount` used a plain `http(relayUrl)` transport with no headers,
  so Base→Radius settle silently 401'd at `pm_getPaymasterStubData`. Fix: a viem `custom()`
  `signedRelayTransport(relayUrl, authPrivateKey)` in `packages/core/src/settle.ts`.
  Verified: +0.02 SBC landed cross-chain.
- **`/api/pay` self-loopback (#208).** A target on the lighthouse's own host makes the
  Worker fetch its own public hostname → silent Cloudflare **522**. Reject `SELF_HOSTS`
  with `self_target_unsupported`. Simple's own endpoints have dedicated tools.
- **`/api/pay` paid-detection (#209).** The handler read a `x-payment-receipt` /
  `payment-receipt` response header that **radius-sdk never sets** — the real header is
  `payment-response` (`PAYMENT_RESPONSE_HEADER`). Every paid call reported `paid:false` and
  **grants/spending keys were never debited → spending limits unenforced.** Also, for the
  x402 `exact` scheme the facilitator often omits the receipt `amount`. Fix: use the
  `onPaid(receipt, offer)` callback — take `receipt.amount` when present, else `offer.amount`,
  capped at the authorized max; fall back to `getPaymentReceipt(resp)`. Lesson: don't guess a
  payment-receipt header name — radius-sdk exposes `onPaid` and `getPaymentReceipt` for this.
- **Proving x402 end to end needs an EXTERNAL gated endpoint.** The lighthouse can't pay
  itself (#208), `api-test/report` has x402 disabled, and Brale is unpaywalled. Stood up
  `workers/x402-demo` (`x402demo.superdupersimple.com`, `radiusPayments` from
  `radius-sdk/hono`, `GET /buy` @ $0.001, revenue → faucet funder) purely to get a literal
  `paid:true`. Keep it as a reference x402 server and smoke target.

### Receiving on a PQ wallet = two addresses, on purpose (#203)
This **refines** the older "one receive address = EOA" rule for PQ mainnet wallets. The
extension Receive screen shows a mainnet **chain toggle**: **Radius** = the ML-DSA SA
(native SBC, account of record); **Base** = the ECDSA courier/EOA (USDC auto-settles to
the Radius balance). Removed the misleading "USDC on Base" chip from under the SA address.
Auto-settle delivers to the **ML-DSA holding SA** for PQ wallets (`settleToRadius` accepts
an arbitrary holding address on all networks).
