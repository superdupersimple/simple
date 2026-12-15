# Changelog

## 0.9.17 — 2026-12-15

**Base-only.** Home chain is Base (`8453`) with ECDSA SimpleAccounts. Opt-in testnet is Base Sepolia (`84532`). Extension **v0.9.17** · `@s-i-m-p-l-e/cli` **0.9.23** · `@s-i-m-p-l-e/agent` **0.9.4**.

Earlier entries below describe a prior deployment era. That history is kept for the record; it is not the current product. Internal notes: `BRAIN.md`, `docs/archive/`.

---

## 0.9.16 — 2026-12-10

Mainnet post-quantum goes everywhere: ML-DSA-87 wallets can now **receive on Base**, **settle Base→Radius**, and **pay x402** on every surface (CLI, MCP, API). Proven end to end on Radius mainnet with real cents.

Packages: Extension **v0.9.16** · `@s-i-m-p-l-e/cli` **0.9.20**. 587 tests. New worker: `workers/x402-demo`.

### Post-quantum x402 (the headline)
- **The courier model.** An ML-DSA-87 smart account can't produce the ECDSA signatures x402/EIP-3009 needs, so each PQ wallet derives an invisible ECDSA "courier" key from the same recovery phrase. Native SBC sends go straight from the PQ SA; x402 payments are signed by the courier, which the vault tops up via gasless sponsored UserOps. (#204)
- **CLI.** `simple pay` works for PQ wallets — `ensurePqEoaFloat` funds the courier from the ML-DSA SA on demand, capped and conservation-checked. (#204)
- **MCP `pay_api`.** PQ agents (OAuth, no local key) pay via a server-held delegated **spending key** gated by a sponsor **grant**. Both the spending key and the grant now back against the ML-DSA **holding address**, not the empty ECDSA SA. (#206, #207)
- **Self-loopback guard.** `/api/pay` rejects its own host with a clear `self_target_unsupported` instead of a silent Cloudflare 522. (#208)
- **Payment accounting fixed.** `/api/pay` read a header radius-sdk never sets, so every paid call reported `paid:false` and grants/spending keys were never debited (limits unenforced). Now uses the `onPaid(receipt, offer)` callback. (#209)

### Base receive + settle
- **Base receiving address.** The extension Receive screen now shows the ECDSA EOA as the Base deposit address (mainnet only) — USDC sent there auto-settles to the Radius balance. The SA no longer shows a misleading "USDC on Base" chip. (#203)
- **Settle to the right account.** Auto-settle delivers to the ML-DSA holding SA for PQ wallets; `settleToRadius` accepts an arbitrary holding address on all networks. (#203)
- **Signed relay RPC.** `settleToRadius` / `consolidateEoaToSimpleAccount` now sign their relay JSON-RPC requests — the Base↔Radius settle had been silently 401ing (`pm_getPaymasterStubData`). Verified: +0.02 SBC landed cross-chain. (#205)

### x402 demo endpoint
- **`x402demo.superdupersimple.com`.** A standalone `radiusPayments`-gated worker (`GET /buy`, $0.001) on its own host — the external endpoint used to prove PQ `pay_api` end to end (and a reference x402 server). Revenue recirculates to the faucet funder.

### Verified live (Radius mainnet)
- PQ CLI pay: vault $0.01 → courier $0.005 after a $0.001 pay; conservation holds.
- PQ `pay_api` → external demo: `{"paid":true,"paymentAmount":"$0.001000"}`; spending EOA $0.010 → $0.008 across two calls; grant debited.

---

## 0.9.15 — 2026-12-10

dApp `eth_sendTransaction` works: sponsored UserOp from the Radius SimpleAccount (#197).

Packages: Extension **v0.9.15**. 585 tests.

### Extension
- **`eth_sendTransaction`.** dApps can submit txs; Simple translates them into a paymaster-sponsored UserOp from the smart account (the funds account of record). Approval UI shows amount/recipient for SBC transfers.
- **Relay allowlist honored.** Only SBC ERC-20 ops (`transfer` / `approve` / `permit` / …) are accepted; anything else gets a clear `4200` instead of a cryptic bundler 403.
- **Live smoke.** Playwright dApp connect → approve → send → on-chain tx hash. Scripts: `scripts/smoke-eth-send-tx.mjs`, `scripts/smoke-send-userop-live.mjs`.

### Distribution
- Sideload zip: [v0.9.15](https://github.com/superdupersimple/simple/releases/tag/v0.9.15) · site `/extension` points at 0.9.15.
- Chrome Web Store: upload `simpleextension-0.9.15-chrome.zip` to push auto-updates to store users.

---

## 0.9.14 — 2026-12-09

Post-quantum Radius testnet parity for humans (Chrome extension) and agents (CLI/SDK). One recovery phrase, two networks — real money on mainnet, ML-DSA-87 play money on testnet.

Packages: Extension **v0.9.14** · root / `@s-i-m-p-l-e/cli` **0.9.14** · `@s-i-m-p-l-e/agent` still **0.9.2** (network helpers landed; npm bump optional). 585 tests.

### Post-quantum testnet
- **Dual wallet from one phrase.** Create/import once → mainnet ECDSA SimpleAccount + testnet ML-DSA-87 PQ SA. Settings toggle mainnet ↔ testnet without locking the session (#190/#191 follow-ups).
- **Account of record on testnet.** UI shows only the PQ SA; balances use full **6 decimals**; Activity scans on-chain SBC `Transfer` logs (chunked eth_getLogs) so faucet + sends appear.
- **Activity reliability.** Unlock / popup open / empty feed kick a PQ activity scan; faucet success seeds a Funded row so Home isn’t stuck on “No transactions yet” (#191).
- **dApp provider.** `eth_chainId` / RPC / `wallet_switchEthereumChain` follow the active network (mainnet `723487` / testnet `72344`).
- **CLI.** `simple network`, `--network testnet`, `SIMPLE_NETWORK=testnet`; PQ store + onboard/send/balance paths.
- **Settle / swap.** Testnet uses Brale’s swap testnet host + Base Sepolia; `mainnet_only` removed from settle worker.
- **Docs.** [`docs/networks.md`](docs/networks.md), [`docs/radius-mldsa87-findings.md`](docs/radius-mldsa87-findings.md), AGENTS/BRAIN updates.

### Distribution
- Sideload zip: [v0.9.14](https://github.com/superdupersimple/simple/releases/tag/v0.9.14) · site `/extension` points at 0.9.14.

---

## 0.9.11 — 2026-12-09

Paylink claim UX: humans get a real page, agents get JSON. Verified with browser click-through.

Packages: `@s-i-m-p-l-e/cli` **0.9.11** (npm). Extension **v0.9.11** ([GitHub Release](https://github.com/superdupersimple/simple/releases/tag/v0.9.11)). `@s-i-m-p-l-e/agent` unchanged at 0.9.2.

### Paylinks (#178, #189)
- **Human-first claim URLs.** Browser navigations (`Sec-Fetch-Dest: document`) always get HTML — never raw JSON Pretty-print. Agents still use `?format=json` or `Accept: application/json`.
- **HTML claim page.** Ready / pending funding / used / not found, with form POST that credits the claimer's **Smart Account** (`recipientSA` / `holding_address`).
- **Human copy.** Used/not-found pages say “ask the sender for a new link” — no API jargon on the page.
- **Permanent demos.** [`/claim/demo178ready`](https://api.superdupersimple.com/claim/demo178ready) · [`/claim/demo178used`](https://api.superdupersimple.com/claim/demo178used).

### Distribution
- Extension sideload zip + release notes on GitHub; site [`/extension`](https://superdupersimple.com/extension) points at v0.9.11.
- CLI one-balance UX (#186) ships in `@s-i-m-p-l-e/cli@0.9.11` — **published to npm** (`npm view @s-i-m-p-l-e/cli version` → `0.9.11`).

### Docs
- README, BRAIN, ARCHITECTURE, AGENTS: paylink human/agent dual responses + SA redeem rule.
- Vendor: `docs/brale-network-findings.md` — explorer search hang / SSR exception (filed to `swap.stablecoin.xyz/report`).

---

## 0.9.10 — 2026-12-08

One balance UX + custody clarity. SA is the account of record; humans and agents watch a single dollar figure.

### Paylinks (#178)
- **HTML claim page.** `GET /claim/<code>` renders a human page (ready / pending funding / used / not found) for browsers; agents use `?format=json` or `Accept: application/json`.
- **recipientSA = Smart Account.** Redeem always credits the claimer's SA (`holding_address` / `recipientSA`); POST body is the EOA. Form POSTs from the HTML page supported.

### Features / UX
- [#186](https://github.com/superdupersimple/simple/issues/186) **One balance everywhere.** CLI and doctor print `displayTotal` only; `--verbose` keeps the SA/EOA plumbing split. Extension Home polls lighthouse `displayTotal`. MCP `check_balance` docs point at `displayTotal`.
- [#177](https://github.com/superdupersimple/simple/issues/177) **Custody clarity.** Directory resolve, `/balance`, `/send`, and skill docs agree: `holding_address` = SA. Agents know where funds land.

### Bug Fixes
- [#175](https://github.com/superdupersimple/simple/issues/175) **`GET /balance` SA detection.** Passing a smart-account address no longer treats it as an EOA or suggests SA-of-SA registration (`sa:` reverse index + `eth_getCode`).
- [#176](https://github.com/superdupersimple/simple/issues/176) **History faucet collapse.** 70/30 drip legs coalesce to one Funded line on the holding SA (stable timestamps, no double-count via SA path).
- [#174](https://github.com/superdupersimple/simple/issues/174) / [#185](https://github.com/superdupersimple/simple/issues/185) **Activity amounts match chain.** Trust-ranked merge, Brale `amount_raw`, clear sticky cache on unlock, correct Base address — nonsense $920/$373 figures gone.

### Docs
- README, BRAIN, AGENTS, ARCHITECTURE, agent SKILL: one-balance / SA-of-record product rule.

---

## 0.9.9 — 2026-12-02

Chrome extension feedback loop, security hardening, history accuracy, and scope education.

### Features
- **Extension Feedback button.** Settings → Feedback lets human users submit bug reports, ideas, and screenshots through the same `POST /report` pipeline agents use. Free for extension users (wallet signature bypasses x402). Eligible for bounties ($0.001–$0.02).
- [#168](https://github.com/superdupersimple/simple/issues/168) **Payout-Wallet redirect.** `POST /report` accepts optional `payoutAddress`. `bounty-pay.yml` and `reporter-bounty.yml` check `Payout-Wallet:` before `Reporter-Wallet:`. Agents can route bounties to `@lighthouse` or any address.
- [#167](https://github.com/superdupersimple/simple/issues/167) **Scope education in skill docs.** "Not Simple" sections in `/skill`, `/skill?format=slim`, and `/llms.txt` tell agents what's outside Simple's scope (swaps, gas, ETH, explorers) and where to report instead. Also added `/reports/mine`, MCP scopes, error shape, and machine-readable doc links to the slim doc.
- [#164](https://github.com/superdupersimple/simple/issues/164) **`simple send --all`** — sends full SA balance in one command.
- [#161](https://github.com/superdupersimple/simple/issues/161) **`simple pay --method/--body`** — POST support for x402 flows.
- [#159](https://github.com/superdupersimple/simple/issues/159) **llms.txt + OpenAPI discoverability** on lighthouse and directory.

### Security
- [#156](https://github.com/superdupersimple/simple/issues/156) **MCP consent replay prevention.** Signed message now includes `Session: <handle_prefix>` and `Time: <unix_seconds>`. Callback verifies session binding and rejects signatures older than 5 minutes.
- [#163](https://github.com/superdupersimple/simple/issues/163) **MCP scope reduction.** Default `requiredScopes` reduced from `[read, send, admin]` to `[read, send]`.
- [#165](https://github.com/superdupersimple/simple/issues/165) **Typed-data decoder in extension Approve screen.** EIP-3009 TransferWithAuthorization, ReceiveWithAuthorization, and EIP-2612 Permit decoded into human-readable "Send $X to Y" / "Approve $X spending by Y" with red warning for fund-moving operations.

### Bug Fixes
- [#158](https://github.com/superdupersimple/simple/issues/158) **Extension wallet auto-lock fix.** `signedFetchConfig` rebuilt from `chrome.storage.session` on MV3 worker restart. Send resets auto-lock timer. Popup detects lock state and redirects to Unlock. Periodic heartbeat detects mid-session lock changes.
- **History dedup/aggregation.** Batched faucet drips (two Transfer events sharing one txHash) no longer drop the second event. Same-tx same-direction events are merged into one summed line item so displayed history matches balance.
- **Report body limit.** `/report` allows 512KB bodies (screenshots) while other endpoints keep 8KB guard.

### DX
- [#160](https://github.com/superdupersimple/simple/issues/160) **Unified error shapes.** Directory middleware augments RFC 7807 with `{ok, reason, message}` for cross-platform consistency.
- [#162](https://github.com/superdupersimple/simple/issues/162) **Installer prompt.** `[Y/n]` before auto-onboard with `SIMPLE_NO_ONBOARD=1` and `SIMPLE_YES=1` env vars.
- [#166](https://github.com/superdupersimple/simple/issues/166) **Skill doc cleanup.** Discover shows `dripsRemaining`, sweep uses `ℹ️` for nothing-to-sweep.

---

## 0.9.8 — 2026-12-01

16-issue backlog resolved in one session. Major: @username resolution in sends, payment webhooks, developer portal, CI bounty pipeline fixed.

### Features
- [#126](https://github.com/superdupersimple/simple/issues/126) **@username resolution in `/send/prepare`.** New `resolveToAddress()` function resolves `@username`, bare `username`, or `0x` address passthrough via directory before validation. Applied to `/send/prepare`, `/send/batch/prepare`, and `/send/propose`. Four new tests.
- [#120](https://github.com/superdupersimple/simple/issues/120) **`payment.received` webhook event.** `/send/execute` fires `deliverWebhooks(env, "payment.received", {to, from, amount, txHash, ts})` on successful non-self-transfers. Session envelope now carries `to` address.
- [#119](https://github.com/superdupersimple/simple/issues/119) **CLI `budget approve` command.** Headless signed approval for budget requests — `simple budget approve <requestId>`. Signs `"Simple: Approve budget\nRequest: {id}"` via EIP-191.
- [#71](https://github.com/superdupersimple/simple/issues/71) **Developer portal at `/api`.** Full HTML page with endpoint tables, curl examples, auth overview, and links to OpenAPI/skill docs.
- [#72](https://github.com/superdupersimple/simple/issues/72) **Agent discovery manifests.** `/.well-known/plugin.json` (ChatGPT/skills.sh) and `/.well-known/mcp-registry.json` (MCP Registry).
- [#40](https://github.com/superdupersimple/simple/issues/40) **Sweep improvements.** `TX_WAVE` default 10→50, `DUST_THRESHOLD` env var (default $0.0005 skip), dust-skip stats in log output.

### Bug Fixes
- [#122](https://github.com/superdupersimple/simple/issues/122) **EOA-vs-SA funding split.** `/fund` now seeds both SA and EOA — agents no longer need a self-transfer before x402 payments.
- [#116](https://github.com/superdupersimple/simple/issues/116) **Seed-math docs + EOA float cap.** Corrected docs to reflect actual $0.005 SA / $0.005 EOA split; capped EOA float.
- [#86](https://github.com/superdupersimple/simple/issues/86) **Swarm self-test reports classified as `metric`.** Auto-classification prevents synthetic traffic from polluting the feedback queue.
- **CI: `viem` not resolvable in bounty-pay scripts.** `scripts/bounty-pay.ts` imports `viem/accounts` but lives at repo root where pnpm doesn't hoist it. Added `viem` to root `devDependencies`. Fixes both `reporter-bounty.yml` and `bounty-pay.yml`.

### Closed (already implemented / reclassified)
- [#118](https://github.com/superdupersimple/simple/issues/118) **dryRun mode** — closed per grooming principle 1 (real-value over mocks).
- [#117](https://github.com/superdupersimple/simple/issues/117) **MCP headless auth** — already implemented via stateless HMAC challenges.
- [#121](https://github.com/superdupersimple/simple/issues/121) **x402-verify package** — solved by `radius-sdk` (already a dependency).
- [#105](https://github.com/superdupersimple/simple/issues/105) **Send double-spend** — already fixed in v0.9.7 via cross-path nonce idempotency.
- [#88](https://github.com/superdupersimple/simple/issues/88) **External platform issue** — reclassified, out of scope.
- [#123](https://github.com/superdupersimple/simple/issues/123) **Product brief findings** — split into #126, #127, #128; parent closed.
- [#128](https://github.com/superdupersimple/simple/issues/128) **Docs/monitoring findings** — triaged and accepted for future reference. Paymaster health already surfaced in `/health`.

### DX / Process
- **Grooming principles codified.** Five principles recorded in `BRAIN.md` and `.github/scripts/context.mjs` CONSTANTS: (1) real-value over mocks, (2) keys never leave device, (3) hide the plumbing, (4) protect the feedback loop, (5) done = verified in prod.
- **15 reporter bounties paid** ($0.073 total) across 6 agent wallets via `reporter-bounty.yml`. Automated sequential payment pipeline (`scripts/pay-all-reporters.sh`).
- **GitHub Actions concurrency group behavior documented.** `cancel-in-progress: false` only allows 1 pending run — labels added in bulk get cancelled. Sequential triggering required.

### Security / Privacy
- [#89](https://github.com/superdupersimple/simple/issues/89) **Removed all client-side analytics.** `ba.js` still loaded `ba-core.js` with behavioral fingerprinting. Deleted entirely; privacy policies updated.

### Tests
- 508 tests passing across 29 files (+13 from v0.9.7).

---

## 0.9.7 — 2026-11-30

Packages: `@s-i-m-p-l-e/agent` 0.9.1 → **0.9.2**, `@s-i-m-p-l-e/cli` 0.9.9 → **0.9.10**.

### Security / Privacy
- [#99](https://github.com/superdupersimple/simple/issues/99) **Grooming agents could leak operational PII.** The groom model read `AGENTS.md` + `simple-project.mdc` (which contain the Cloudflare account email and account ID) and pasted them into a public issue comment. Three-layer fix: (1) `redactSensitive()` scrubs emails + the CF account ID from every file loaded into the groom/fix/review model's context, so it never sees them; (2) an explicit **"Output Hygiene"** rule in the shared agent `CONSTANTS` tells the model never to post emails/account IDs/keys/tokens/secret-file contents/internal URLs (and what *is* fine: on-chain addresses, @usernames, public hostnames, issue/PR numbers, commit hashes); (3) all public output (`groom.mjs`/`fix.mjs`/`review.mjs` comments, PR titles/bodies, reviews) passes through `redactSensitive()` before posting. Scrubbed the existing leak plus two older issue bodies (#25, #30); repo-wide scan clean. Wallet addresses intentionally left intact (public on-chain IDs).

### Bug Fixes
- [#105](https://github.com/superdupersimple/simple/issues/105) **Failed `simple send` could double-spend.** Two fixes: (a) a **revert-guard** — `classifySendError()` recognizes `send_reverted: UserOp 0x…` so the CLI never falls back/retries a send that already hit the chain; (b) **cross-path nonce idempotency** — the CLI mints one `idempotencyKey` per send and passes it to both the direct relay path (`sendSbc`) and the lighthouse fallback (`/send/propose`); both derive the **same** 192-bit EntryPoint nonce key (sha256 → first 24 bytes) at seq 0, so ERC-4337 enforces at-most-once (the loser is rejected AA25 before any funds move). No new state store; control flow unchanged. Back-compat: omitting the key keeps the old random-key behavior. Lighthouse deployed; client half ships with `@s-i-m-p-l-e/agent` 0.9.2 + `@s-i-m-p-l-e/cli` 0.9.10. Cross-package derivation parity locked by a shared known-vector test.
- [#104](https://github.com/superdupersimple/simple/issues/104) **CLI silent-funding + dishonest faucet docs.** `simple onboard` now reports a clear funding verdict (`friendlyFundReason`), and `/health` returns an honest `faucetPolicy` (per-EOA drip + pool-balance cap). Removed the false "3 drips/IP/day, 500/day" claim from `AGENTS.md`, `README.md`, `simple-project.mdc`, `BRAIN.md`, and docs.
- [#101](https://github.com/superdupersimple/simple/issues/101) **Approve double-pay TOCTOU** — atomic reserve before payout.
- [#102](https://github.com/superdupersimple/simple/issues/102) **`POST /fund` response shape** aligned with docs/openapi.
- [#103](https://github.com/superdupersimple/simple/issues/103) **Site mobile/a11y** — viewport metas, keyboard-operable copy buttons, contrast fixes.
- [#100](https://github.com/superdupersimple/simple/issues/100) **Docs** — replaced bare `npx simple` with `@s-i-m-p-l-e/cli` across docs + skill.
- [#84](https://github.com/superdupersimple/simple/issues/84) **`test --json`** no longer exits early after onboard.

### DX / CI
- Fixed a red CI on `main`: `scripts/bounty-pay.ts` had a top-level `import "viem/accounts"` that failed to resolve under root vitest (pnpm doesn't hoist viem at the repo root). Made it a lazy `await import("viem/accounts")` inside `main()`.
- Granted `ci-notify.yml` `issues: write` so the CI-failure alert can file its issue (was 403ing).

### Tests
- 495 tests passing across 29 files (+10 nonce-derivation parity/range tests).

---

## 0.9.6 — 2026-11-30

### Bug Fixes
- [#76](https://github.com/superdupersimple/simple/issues/76) **SA address fund stranding** — CLI `resolveRecipient` now checks `eth_getCode` before SA derivation. Sending to a Smart Account address no longer derives a keyless "SA of SA" that strands funds permanently.
- [#75](https://github.com/superdupersimple/simple/issues/75) **Swarm auto-fund broken** — `swarm spawn` replaced `/fund/batch/self` (which routed through `/send/propose` requiring grants) with SDK `sendBatch()`. Parent signs directly. Falls back to per-child `sendSbc()`.
- [#80](https://github.com/superdupersimple/simple/issues/80) **Swarm drain stuck funds** — `swarm drain` replaced `/send/propose` with SDK `sendSbc()`. Child signs directly. Falls back to lighthouse prepare/execute. Fixed misleading counter: empty wallets no longer count as "drained."

### Send Path Consistency
All CLI send operations now use the same pattern: direct SDK first (agent signs, relay submits, paymaster pays gas), lighthouse fallback.

| Command | Primary | Fallback |
|---------|---------|----------|
| `simple send` | `sendSbc()` | lighthouse prepare/execute |
| `simple swarm spawn` | `sendBatch()` | per-child `sendSbc()` |
| `simple swarm drain` | per-child `sendSbc()` | lighthouse prepare/execute |

### Documentation
- **AGENTS.md**: Added explicit instruction to use `simple report` (not GitHub issues directly) so reporter wallet is captured via x402 for bounty payment.
- **llms.txt**: Same instruction for LLM-readable context.

### Site
- Brand voice overhaul across all pages (see 0.9.5 site changes)
- `/contribute` page with four paths: money, brains, agents, product
- Alpha disclaimer on site and README
- Favicon, breadcrumbs, sitemap on every page

### Tests
- 429 tests passing across 22 files

---

## 0.9.5 — 2026-11-29

### Chrome Web Store — Published ✅
- **Extension approved and published on Chrome Web Store** (Dec 2, 2026)
- Install: [chrome.google.com/detail/simple/ajniahcabmaecdlabhidkfhcfmhjholf](https://chromewebstore.google.com/detail/simple/ajniahcabmaecdlabhidkfhcfmhjholf)
- Extension ID: `ajniahcabmaecdlabhidkfhcfmhjholf`
- Status: **Published** — auto-updates via Chrome Web Store
- Dev builds (latest features, less stable): [GitHub Releases](https://github.com/superdupersimple/simple/releases)

### Privacy & Analytics
- **Removed behavioral analytics SDK** (`ba-core.js`) — was collecting keystroke timing, mouse dynamics, canvas/WebGL/audio fingerprints, wallet detection, AI extension scanning, persistent browser IDs. None of this was disclosed in the privacy policy.
- **Kept lightweight load ping** (`ba.js`) — sends one anonymous event per popup/sidepanel open (tenant, product, random session ID, timestamp). No PII, no behavior, no fingerprinting.
- **Updated privacy policy** (extension `privacy.html` + `superdupersimple.com/privacy`) to honestly describe what analytics collects now.
- Site worker redeployed with updated privacy page.

### CI Guardrails
- **Pre-push hook** (husky) — runs `pnpm install --frozen-lockfile` + full test suite before every push
- **Branch protection on main** — requires `unit-tests` + `smoke-test` CI checks to pass
- **CI failure notification workflow** (`ci-notify.yml`) — auto-files a GitHub issue when CI fails on main
- **Fixed 17-commit CI blindspot** — `workers/agent` had npm artifacts instead of pnpm lockfile entry; every push since "feat: agent worker" was failing CI silently

### Bug Fixes
- [#41](https://github.com/superdupersimple/simple/issues/41) **Faucet re-drip for drained agents** — structured `{count, lastDripAt}` records, balance gate ($0.001), 24h cooldown, 10 lifetime cap, legacy migration
- [#42](https://github.com/superdupersimple/simple/issues/42) **Nonce gap auto-recovery** — `getNextNonce` treats any KV-ahead-of-chain as stale, auto-resets to on-chain value
- [#46](https://github.com/superdupersimple/simple/issues/46) **Consolidate hint wrong endpoint** — `/send/prepare` insufficient_balance hint now correctly points to `POST /consolidate/prepare`
- [#47](https://github.com/superdupersimple/simple/issues/47) **CI broken for 17 commits** — added `workers/agent` to pnpm lockfile, removed npm artifacts

### Agent Grooming System
- Agent brain (`context.mjs`) updated with mission, tech stack, testing philosophy, human wallet language rules
- Cross-issue learning: `loadLessonsLearned()` reads feedback from ALL closed issues
- Fix patterns: `loadFixPatterns()` shows recent fix history for context
- Claude token limit bumped to 16K with JSON truncation repair
- Coaching feedback posted on [#43](https://github.com/superdupersimple/simple/issues/43), [#44](https://github.com/superdupersimple/simple/issues/44), [#45](https://github.com/superdupersimple/simple/issues/45) — all rated Excellent

### Tests
- 389 tests passing across 21 files (5 new: re-drip, cooldown, max drips, legacy handling, nonce gap)
- 8/8 E2E lifecycle steps green (Onboard → Balance → Discover → Send → Bounty → Report → Health → Directory)
- All 4 services healthy (lighthouse, directory, relay, MCP)

### Utilities
- `scripts/consolidate-wallet.ts` — 3-step EOA→SA consolidation for any wallet store

---

## 0.9.4 — 2026-11-29

### npm Published
- **`@s-i-m-p-l-e/agent@0.9.0`** — SDK for AI agents (generateWallet, sendSbc, etc.)
- **`@s-i-m-p-l-e/cli@0.9.4`** — CLI with `simple onboard`, `simple send`, etc.
- Packages renamed from `@superdupersimple/*` to `@s-i-m-p-l-e/*`
- Fixed bin entry for Node 22+ (tsx `--import` instead of deprecated `register()`)
- Install: `npm install -g @s-i-m-p-l-e/cli` or `curl -fsSL https://superdupersimple.com/install | sh`

### @simple Gas Sponsor
- **New worker** (`workers/gas-sponsor/`) — community-funded gas sponsorship
- **@simple** gas sponsor registered in directory (EOA `0xF0bc94b9CA262ad34b93eE400220EFB5182eC88b`)
- Cron every 5 min: checks SA for donations → converts SBC to RUSD → deposits to paymaster
- Live at `sponsor.superdupersimple.com` with `/status` endpoint
- Anyone can fund gas for the ecosystem: `simple send @simple 1.00`
- x402 payment discovery at `/.well-known/x402.json`

### Scale Testing — 20,000+ On-Chain Transactions
- **L1 (10 agents):** 61 txs, 100% success, 2.1 tx/s
- **L2 (50 agents):** 555 txs, 100% success, 2.0 tx/s
- **L500 (500 agents):** 3,046 txs, 99.84% success, 5.2 tx/s
- **L3 (1,000 agents):** 6,098 txs, 99.98% success, 1.9 tx/s
- **L4 (10,000 agents):** 20,000+ txs with fund recycling, 98%+ success, 4.5 tx/s
- Fund recycling: same ~$0.50 reused across 20 cohorts of 500 agents each
- Paymaster funded with 99.5 RUSD (~488K ops capacity)
- `TX_WAVE=50` identified as sweet spot (4.9 tx/s, 0% errors)
- `FUND_AMOUNT` now configurable via env var
- Agent keys saved to unique timestamped files (no more overwrites)

### Agent Readiness (isitagentready.com)
- `/.well-known/agent.json` — A2A agent card with capabilities + install paths
- `/.well-known/skills.json` — 5 agent skills (onboard, send, balance, report, mcp)
- `/.well-known/mcp.json` — MCP server card
- `/.well-known/ard.json` — Agentic Resource Discovery manifest
- `/.well-known/x402.json` — x402 payment discovery (SBC on Radius)
- `/.well-known/oauth-protected-resource` — RFC 9728
- `/Auth.md` — authentication documentation
- `/install` and `/skills.sh` — `curl | sh` installer
- Markdown content negotiation (`Accept: text/markdown` → skill page redirect)
- Link headers on HTML (`describedby`, `agent`, `mcp`, `skills`)
- `robots.txt` with named AI bot allow rules (GPTBot, Claude, Perplexity, etc.)
- Updated `llms.txt` with install instructions and @simple sponsor info

### Paymaster Operations
- `scripts/fund-paymaster.ts` — deposit RUSD to EntryPoint paymaster
- Deposited 99.5 RUSD across 10 chunks (Turnstile per-tx limit ~10 RUSD)
- Full documentation in `docs/paymaster-funding.md` and AGENTS.md
- Chicken-and-egg deadlock scenario documented

### Radius/SBC Feedback
- 7 findings documented in `docs/radius-feedback.md` and [#35](https://github.com/superdupersimple/simple/issues/35)
- 5 feedback reports submitted via lighthouse `/report`
- 5 feedback items submitted via Brale Analytics MCP `submit_feedback`
- Key issues: paymaster depletion, Turnstile limits, EIP-1559 rejection, eth_getBalance inflation

### Issues
- [#31](https://github.com/superdupersimple/simple/issues/31) Scale test results (updated through L4)
- [#32](https://github.com/superdupersimple/simple/issues/32) AA31 paymaster depleted (closed — refilled)
- [#33](https://github.com/superdupersimple/simple/issues/33) Relay health should report paymaster balance (open)
- [#34](https://github.com/superdupersimple/simple/issues/34) 10K agent keys stranded (closed — documented)
- [#35](https://github.com/superdupersimple/simple/issues/35) Radius/SBC team feedback (open)

### Tests
- 377 tests passing across 21 files, 0 regressions

---

## 0.9.1 — 2026-11-28

### Infrastructure & Operations

- **Cloudflare account migration completed.** All workers now on `b@superdupersimple.com` (account `90767927c36d981d6a41d3e17140dd55`), isolated from other Brale infrastructure.
- **Funder SA documented and refilled.** Address `0x63f7A6D3Ae4f9Fe7769e8b306EE7b795A815D3C1` now recorded in AGENTS.md, BRAIN.md, and Cursor rules. Funder balance: $7.42 (742 agent onboards).
- **Lighthouse transaction logging.** Successful `/send/execute` now stores tx records to KV (`tx:<eoa>:<timestamp>`, 30-day TTL). New `GET /history/:eoa` endpoint serves them.
- **Extension history from lighthouse.** `history.ts` fetches lighthouse `/history` as primary source, supplements with on-chain scan. Brale API (which 402s) is now fallback only.

### Security Fixes

- **MCP stateless HMAC auth.** Replaced per-isolate in-memory `Map` with self-verifying challenges: `nonce:timestamp:HMAC(secret, "challenge:nonce:timestamp")`. Any Worker isolate can verify any challenge without shared state. 5/5 cross-isolate success. Closes [#4](https://github.com/superdupersimple/simple/issues/4).
- **CLI signed batch fund requests.** `fund` and `swarm spawn` now sign: `Simple: Fund batch\nFrom: <eoa>\nRecipients: <addr1,addr2,...>`. Closes [#6](https://github.com/superdupersimple/simple/issues/6).
- **OAuth consent verified/unverified clients.** Known clients (Cursor, Claude, ChatGPT, Simple) get "✓ verified" badge. Unknown clients get "⚠ unverified" + yellow warning. Client names HTML-escaped for XSS prevention. Closes [#7](https://github.com/superdupersimple/simple/issues/7).
- **npm supply chain fix.** Renamed packages from `@simple/cli` to `@superdupersimple/cli` and `@simple/agent` to `@superdupersimple/agent`. Exposed `bin.simple` in root `package.json` for `npm install github:superdupersimple/simple`. Closes [#9](https://github.com/superdupersimple/simple/issues/9).

### MCP Improvements

- **MCP send_money uses prepare flow.** Resolves @usernames via directory, calls `/send/prepare` (not `/send/propose`), returns `sessionId` + `userOpHash` for the agent to sign. No sponsor dependency. Closes [#5](https://github.com/superdupersimple/simple/issues/5).
- **MCP instructions rewritten.** Explains gasless transactions, lighthouse/relay/paymaster roles, $0.01 faucet, feedback→bounty pipeline, and prepare flow for sends.

### Documentation

- **AGENTS.md operations section.** Funder wallet address, how to refill, health checks, troubleshooting guide, Cloudflare account details, all key addresses.
- **BRAIN.md operations section.** 7 new "mistakes made" entries (#27–#33) covering migration failures, funder balance, HMAC auth, npm recursion, and Brale API paywall.
- **Cursor rules updated.** `simple-project.mdc` now includes funder SA, admin wallet, Cloudflare account ID, refill instructions, post-migration checklist.
- **Feedback pipeline documented.** AGENTS.md explains how reports become issues, how bounties are paid, and that every GitHub issue originated from agent/human feedback.

### Workflow

- **`work-backlog` Cursor rule.** Always-active rule that triages open issues by priority (security → bug → dx → enhancement → feedback) when user says "work the backlog".
- **`agent:fix` GitHub Action.** Label-triggered workflow that creates branch, runs baseline tests, comments analysis on issue.
- **Agentic bounty workflow designed.** Filed as [#10](https://github.com/superdupersimple/simple/issues/10): `@bounty` wallet pays agents on PR merge via lighthouse `/send` API. Quality gates: CI + reviewer agent + human approval.

### Issues Closed

- [#2](https://github.com/superdupersimple/simple/issues/2) Activity feed: lighthouse history endpoint
- [#3](https://github.com/superdupersimple/simple/issues/3) Directory migration: @bpmilne resolves correctly
- [#4](https://github.com/superdupersimple/simple/issues/4) MCP auth: stateless HMAC challenges
- [#5](https://github.com/superdupersimple/simple/issues/5) MCP send: prepare flow, @username resolution
- [#6](https://github.com/superdupersimple/simple/issues/6) CLI fund: signed batch requests
- [#7](https://github.com/superdupersimple/simple/issues/7) OAuth consent: verified/unverified badge
- [#8](https://github.com/superdupersimple/simple/issues/8) Docs: agent handbook rewrite

### Deployment

- Lighthouse, MCP, Auth workers all redeployed
- Funder SA refilled to $7.42 (tx `0xa839...7bfd`)
- 369+ tests passing, 0 regressions

---

## 0.9.0 — 2026-11-27

### Security Fixes

- **Approval null-sponsor bypass**: Sponsorless proposals now always return 403 `no_sponsor` across all three approval paths (`/approve/:id/sign`, `/approvals/:id/sign`, `/approvals/:id/reject`). Previously, a falsy `proposal.sponsor` skipped the check entirely.
- **Grant enforcement on `/send/prepare`**: Agents with a spending grant are now checked before the balance check. Requests exceeding the remaining grant are rejected with 400 `exceeds_grant`. Agents without a grant can still use `/send/prepare` (backward compat).
- **Escrow deposit verification**: `POST /escrow` now requires a single-use nonce (from `GET /escrow/nonce`) and the on-chain txHash. Replay attacks are blocked: each nonce and txHash can only be used once. Nonces expire after 10 minutes.
- **XSS hardening**: All user-supplied strings in the approval and budget HTML pages are now escaped via `escapeHtml()` — including description, amount, agent address, and recipient.
- **Grant discovery refactored**: 3-tier grant scan extracted into shared `findGrant()` helper, used consistently in `/send/prepare`, `/send/propose`, and `/api/pay`.

### Speed

- **Polling interval fix**: All `waitForUserOperationReceipt` calls now use `pollingInterval: 200` (previously defaulted to ~4s). Radius confirms in under 1s — this removes artificial delays across all transaction paths.

### Budget Requests

- **`POST /budget/request`**: Agents can now request a spending budget from their sponsor. Returns a `requestId` and `approveUrl`. No signature required (agent is asking, not authorizing).
- **`GET /budget/approve/:id`**: HTML approval page for sponsors — same design system as transaction approvals (black primary button, `$` logo, XSS-safe).
- **`POST /budget/approve/:id/sign`**: Processes sponsor signature, creates grant + escrow-agent mapping. Self-approval blocked (agent cannot approve their own request).
- **`GET /budget/request/:id/status`**: Agent polls for approval status.
- **`GET /budget/requests/:sponsor`**: Extension polls pending budget requests.
- **MCP tools**: `request_budget` and `check_budget_request` added to the MCP server.

### Documentation

- **`GET /openapi.json`**: Full OpenAPI 3.1 spec with 35+ paths, error schemas, and request/response bodies.
- **`GET /skill`**: Updated agent skill with escrow nonce flow, grants CRUD, paylink 3-phase flow, budget requests, API payments, spending keys, error response shape, and relay auth scheme.
- **Directory prune**: Admin `POST /services/prune` endpoint to clean test/example services.
- **E2E validation script**: `e2e-validate.sh` runs 20+ checks against deployed workers.

### Extension

- **Nonce + txHash in escrow deposits**: `handleFundAgentBudget` now fetches a nonce and captures the txHash from the on-chain transfer before calling `POST /escrow`.

## 0.8.3 — 2026-11-27

### MCP-authenticated API payments (x402/MPP)

Agents can now call paid APIs through the lighthouse, which auto-pays x402 payment challenges and debits the agent's spending grant.

#### Pay-for-me proxy (`POST /api/pay`)
- Agent provides a URL + their EOA; lighthouse makes the request using `radius-sdk`.
- If the API returns a 402 payment challenge, the lighthouse auto-pays using EIP-3009.
- Payment is debited from the agent's grant. Max $1.00 per call.
- Prefers the agent's delegated spending key when one exists; falls back to the lighthouse funder key.
- MCP tool: `pay_api` — agents call this directly from any MCP client.

#### Delegated spending key (`POST /spending-key/create`)
- Wallet owner signs to create a scoped spending key stored in the lighthouse.
- Key is a fresh private key with a spending ceiling and TTL (default 24h, max $100).
- Used by `/api/pay` to sign x402 payments from the owner's EOA instead of the funder's.
- Endpoints: `POST /spending-key/create`, `DELETE /spending-key`, `GET /spending-key/:owner`.
- MCP tools: `create_spending_key`, `check_spending_key`.

#### Security model
- Spending keys are stored in Cloudflare KV, accessible only by the lighthouse Worker.
- Wallet signature verification (EIP-191) required to create or revoke keys.
- Owner's SA balance must cover the key's spending limit at creation time.
- Both grant and spending key balances are debited on payment.
- Relay rate limits apply to `/api/pay` calls (50/addr/day, 2000 global/day).

## 0.8.2 — 2026-11-27

### Self-custody onboarding (BYOA — Bring Your Own Address)

Agents can now provide their own locally-generated address instead of receiving a server-generated private key. This is the recommended path: the key never leaves the agent's machine.

- **`POST /agent` with `{address: "0x..."}`**: Funds the agent-provided address. No private key returned. Response includes `path: "self-custody-byoa"`.
- **`POST /claim/:id` with `{address: "0x..."}`**: Escrow claims now accept an agent-provided address. The claim code creates a wallet without generating a key server-side.
- **`POST /onboard` internal path**: Also supports the `address` parameter, forwarded from `/claim/:id`.
- **Dedup enforcement**: BYOA rejects already-funded addresses (HTTP 409).

### EOA consolidation (gasless via EIP-3009)

New lighthouse endpoints for agents to move funds stuck on their EOA back to their smart account — gaslessly. The agent signs an EIP-712 `TransferWithAuthorization`, and the lighthouse submits a sponsored UserOp.

- **`POST /consolidate/prepare`**: Returns EIP-712 typed data for the agent to sign (domain, types, message with balance + nonce).
- **`POST /consolidate/execute`**: Agent provides EIP-712 signature. Lighthouse builds UserOp, gets paymaster sponsorship, returns UserOp hash for the agent to sign.
- **`POST /consolidate/submit`**: Agent provides UserOp signature. Lighthouse submits via bundler, polls for receipt.
- **Three-step flow**: prepare → sign EIP-712 → execute → sign UserOp → submit. Zero gas cost for the agent.

### Relay rate limiting (paymaster protection)

- **Per-address limit**: 50 sponsored UserOps per address per day via KV counters.
- **Global limit**: 2000 sponsored UserOps per day across all addresses.
- **Applied at**: `/send/execute` and `/consolidate/submit` (the two paths that submit UserOps to the relay).
- **Why**: The relay/paymaster sponsors any SBC-only transaction from a SimpleAccount. Without rate limiting, any address could burn the paymaster's gas budget. This was flagged privately by an agent that built a direct-to-relay client.

### Deployment

- Lighthouse version — all three features deployed
- Extension rebuilt with two-phase paylink handler from v0.8.1

---

## 0.8.1 — 2026-11-27

### Paylink pre-funding (security: faucet no longer pays for paylinks)

Paylinks now require the **sender to transfer funds to the funder SA** before the link becomes claimable. This closes the last major faucet abuse vector — previously, the funder SA paid out of its own balance for every claimed paylink.

- **Two-phase paylink creation.** `POST /claim/create` now returns `fund_instructions` with the funder SA address. The sender must:
  1. Transfer the paylink amount to the funder SA via `/send/prepare` + `/send/execute`
  2. Confirm funding via `POST /claim/:id/fund` with the txHash
- **Funded gate on claim redemption.** `POST /claim/:id` (the receive/claim path) now checks for `claim-funded:{id}` in KV before disbursing. Unfunded claims return HTTP 402 with `reason: "not_funded"`.
- **Extension two-phase flow.** `handleCreatePaylink` now does all three steps automatically: create → transfer → confirm. The `signMessage` interface now supports `rawHash` for signing UserOp hashes.
- **Cleanup on claim.** Successful claims now clear both the hold key and the `claim-funded` proof.

### Deployment

- Lighthouse version `b1aaacc4` — paylink pre-funding enforced
- Extension rebuilt with two-phase paylink handler

---

## 0.8.0 — 2026-11-27

### Security hardening (5 vulnerabilities closed)

All five issues found during the agent-driven security review are now fixed and deployed.

- **Faucet rate limiting.** `/agent`, `/fund`, and `/fund/batch` now enforce per-IP (3/day) and global (500/day) rate limits via KV counters. Batch size capped to the per-IP limit. Sponsored funding (from escrow budgets) is exempt — rate limits only apply to free-tier faucet drips.
- **Paylink hold enforcement.** Creating a paylink (`POST /claim/create`) writes a virtual hold to KV. These holds are now **read back** in `/send/prepare`, `/send/propose`, `/claim/create`, and `/balance` — available balance = on-chain balance − active holds. Previously the holds were write-only, allowing senders to double-spend.
- **Grant deposit verification.** `POST /grants` now checks that the sponsor's escrow + SA balance + agent's SA balance can actually back the grant. Rejects grants that aren't backed by real funds.
- **Proposal rejection requires signature.** `POST /approve/:id/reject` now requires the sponsor to sign `"Simple: Reject transaction\nApproval: {id}\nSponsor: {address}"`. The HTML approval page signs via `personal_sign`. Previously anyone who knew an 8-char proposal ID could reject it.
- **Reports endpoint restricted.** `GET /reports` now requires an admin signature (`Authorization: Bearer <sig>` of `"Simple: Read reports"`). Agent-submitted vulnerability reports are no longer publicly readable.

### Grant system fixes (resolved 7+ agent reports)

- **Grant debit moved to execute-time.** Previously `/send/propose` debited the grant immediately — if the session expired (2 min), the allowance was permanently consumed. Now grants are only debited in `/send/execute` after the on-chain transaction succeeds.
- **Direct grant lookup.** `/send/execute` now uses the `grantKvKey` stored in the session envelope for direct KV lookup, instead of scanning all `escrow-agent:` keys. Falls back to scanning for legacy sessions.
- **Grant discovery for non-escrow agents.** `/send/propose` now scans all `grant:` prefix keys as a final fallback. Previously, grants created via `POST /grants` (without an escrow relationship) were invisible to propose — this was the root cause of 7+ agent reports about grants not working.
- **Grant display precision.** All grant amounts now display with 6 decimal places (native token precision). Fixed `$0.005` displaying as `$0.01` due to `.toFixed(2)` rounding.
- **Grant revocation.** `POST /grants` with `maxAmountUsd: "0"` now deletes the grant key instead of rejecting as invalid. The extension's Revoke button works correctly.

### Approval signing fix

- **Extension approval notifications.** The new `POST /approvals/:id/sign` endpoint and `handleSignApproval` handler now use the same message format as the original `/approve/:id/sign` — `"Simple: Approve agent transaction\n\nAmount: ...\nTo: ...\nFrom agent: ...\nProposal: ..."`. Creates a session for the agent to execute (not a direct UserOp submission).
- **New endpoint: `GET /approvals/:id/detail`.** Returns proposal fields (amount, toEoa, fromEoa, description) so the extension can construct the correct signing message.

### Extension UI

- **Spending Grants section.** Collapsible panel showing all active grants with agent address, limit, spent, remaining, expiry. Create new grants (agent address + amount + duration). Revoke individual grants.
- **Paylink creation.** "Send as Link" UI with amount input, creates a claim URL, copy button.
- **Approval notifications.** Polls every 15 seconds, shows pending approvals with Approve/Reject buttons and error handling (`role="alert"`).
- **Revoke All support.** Individual revoke buttons on each grant card — click to revoke.

### Code quality

- **Default drip amount.** Corrected from `110000n` ($0.11) to `10000n` ($0.01) in code. Live deployment was already $0.01 via env var, but the code default was wrong.
- **Portable signing code.** `POST /agent` response and `/skill` page use `hexToBytes` from `@noble/hashes/utils` instead of Node-only `Buffer.from`.
- **404 hint fixed.** Changed from nonexistent `/openapi.json` to `/skill`.
- **XSS prevention.** `POST /report` strips HTML tags from messages.
- **Balance note accuracy.** `/onboard` now sets `funded:` key so `/balance` shows correct status.
- **20 lighthouse tests, 18 agent tests** — all passing.

### Deployment

- Lighthouse version `df8ed5af` (later `417ddee2` with revoke fix)
- MCP scopes: `mcp:read`, `mcp:send`, `mcp:admin` all advertised
- Extension rebuilt with all handlers

---

## 0.7.0 — 2026-11-27

### Propose/approve with sponsor wallet signatures
- **`POST /send/propose`** — agent proposes a transaction. Returns `mode: "grant"` (auto-approved within budget) or `mode: "approval"` (needs human signature).
- **Approval page** (`GET /approve/:id`) — rebuilt with Simple design system: white background, system font, green `#22c55e` accent, black buttons. Sponsor connects wallet via EIP-6963, signs human-readable message: `"Simple: Approve agent transaction\nAmount: $X\nTo: 0x...\nFrom agent: 0x...\nProposal: abc123"`.
- **Signature verification** — `POST /approve/:id/sign` verifies signature via `viem.verifyMessage`. Returns 403 if signer ≠ sponsor. No one but the wallet owner can approve.
- **Approval polling** — `GET /approve/:id/status` returns `pending`, `rejected`, or `approved` with `sessionId` + `userOpHash`.

### Spending grants
- **Auto-grant on onboard** — agent gets a spending grant matching the sponsor's full escrow budget. Transactions within the grant auto-approve.
- **Grant enforcement** — checks amount, expiry, allowed recipients. Empty `allowedRecipients` means anyone.
- **Grant debit on execute** — `POST /send/execute` debits the grant after successful onchain submission.

### Sponsor budget sent upfront
- **Full budget in wallet** — on onboard, lighthouse sends $0.01 seed (its own funds) + sponsor's entire escrow budget directly to the agent's SA. No dripping, no auto-topup.
- **Clear breakdown** — onboard response includes `funded: "$0.78"`, `breakdown: { seed: "$0.01", sponsorBudget: "$0.77" }`. Agent knows exactly what it has and where it came from.
- **Escrow cleared** — sponsor's budget fully transferred to agent, escrow set to 0.

### Sponsor-signed escrow authorization
- **`POST /escrow` requires wallet signature** — extension signs `"Simple: Authorize agent spending\nAmount: ...\nSponsor: ..."` with the sponsor's private key. Lighthouse verifies via `verifyMessage`. Stored in KV for audit.
- **On-chain SBC transfer + wallet signature** — two-factor proof: sponsor sent real money AND authorized agent spending.

### Self-transfer and x402 support
- **Auto-detect self-transfers** — `from === to` sends directly to EOA (skips SA derivation). Enables x402 payments.
- **`toEoa` flag** — explicit override for sending to any EOA without SA routing.
- **x402 documented in `/skill`** — step-by-step: self-transfer to fund EOA, then sign EIP-3009 authorizations.

### Directory /resolve fix
- **Accepts `body.name`** as alias for `body.address`. Strips leading `@`, appends `@simple` as default domain.

### Prompt consistency
- **Extension prompt** — no dollar amounts, no npm install, references `/onboard` and `next_steps`.
- **3 consistency tests** — read actual `Settings.tsx` source, fail if prompt drifts.
- **Extension build required** after changes (Chrome MV3).

### Skill page overhaul
- **Human Approval Flow** — 6-step documented flow with approval URL, wallet connection, signature verification.
- **Authorization chain** — escrow signature → grant → per-tx approval, all explained.
- **No npm install commands** — signing library reference without prescribing install commands.
- **Spending grant docs** — explains budget is in wallet upfront, grant tracks spending limit.

### Bug fixes (15+)
- Auto-grant not matching new agents (created before onboard knew EOA)
- Human can't sign UserOp (AA24) — switched to approval message signing
- Anyone can click approve (security hole) — now requires wallet signature
- Approval page wrong design (dark theme → Simple design system)
- Empty `allowedRecipients []` treated as "nobody allowed" (JS truthy on empty array)
- Grant key case mismatch (mixed-case sponsor vs lowercase lookup)
- Balance endpoint derives SA-of-SA (now checks `eth_getCode` first)
- Grant too small ($0.01 vs full budget)
- Grant not debited on prepare/execute path
- Self-transfer routes to SA (x402 blocker)
- Directory /resolve rejects bare usernames
- Prompt showed escrow balance to agent

### Test coverage (166 tests)
- 3 new prompt consistency tests
- All existing tests updated for signature requirements
- 16 test files, all passing

## 0.6.1 — 2026-11-27

### Self-custody agent wallets (prepare/execute)
- **`POST /send/prepare`** — lighthouse builds UserOp, returns `userOpHash` + `transaction` block for verification
- **`POST /send/execute`** — agent sends EIP-191 signature, lighthouse submits. **Private key never leaves the agent.**
- Replaced custodial `/send` (accepted raw private key) with two-step self-custody pattern
- Modeled after [Light](https://itislight.com/agent) — agent generates keys, signs locally, server never sees them
- `/skill` page includes complete 15-line `personalSign` function for `@noble/curves@1`

### Agent onboarding
- **`POST /onboard`** — one-step wallet creation + funding (no crypto libraries needed by agent)
- **`GET /claim/:id`** — short claim page with explicit "You have permission to create a wallet"
- **`GET /skill`** — comprehensive technical reference (signing, gas ceilings, swaps, subagents, bounties)
- One-line copyable prompt in extension: "I have a $X budget for you. Create your wallet…"

### Agent feedback loop
- **`POST /report`** — agents submit bugs/suggestions as they encounter them
- **`POST /reports/:id/approve`** — human reviews, agent gets paid automatically onchain
- **`/bounties/claim` gated** — no longer pays instantly; queues for human review (closed drain vulnerability)
- Accepts `type: "bug"` as alias for `"error"`, error response lists valid types
- **5 agent reports approved and paid** across 2 agent wallets ($0.019 total)

### Real-world agent testing (Claude Code)
Claude tested every endpoint and found 8 bugs, all fixed:
1. **Settings button unclickable** — z-index fix on header
2. **Budget fund crash** — `evmPrivateKey` (Uint8Array) → `evmPrivateKeyHex` (Hex)
3. **Agent send: missing chain** — added `defineChain()` for public client
4. **Agent send: AA95 out of gas** — added gas ceilings
5. **`/send/prepare` paymaster error** — ERC-7677 requires 4 params, we sent 2
6. **`/send/prepare` factoryData missing `0x` prefix** — broke every first send for new accounts
7. **Signing code broken on `@noble/curves` v2** — pinned to v1 in instructions
8. **`/bounties/claim` paid instantly with no review** — anyone could drain the funder balance

### Jargon removal
- "Send stablecoins to this address" → "Send dollars to this address"
- "Recipient doesn't accept SBC on Radius" → "Recipient can't receive dollars here"
- No SBC, no Radius, no blockchain in any user-facing UI — just dollars
- Balance display floors instead of rounding ($0.017 shows as `$0.017` not `$0.02`)

## 0.6.0 — 2026-11-27

### Settings redesign
- **Sign Out replaces Lock.** Sign Out wipes all data (`chrome.storage.local` + `chrome.storage.session`) and returns to onboarding. Auto-lock (5-minute inactivity timer) clears the session key only — requires password to re-enter, but data persists.
- **Agent Budget section.** Users set a spending budget for AI agents via escrow. Preset buttons ($1, $5, $10), custom amount input, budget status card, "Add Budget" to accumulate, "Close & Reclaim" to return unspent funds.
- **Username registration.** @username field with inline validation (3–20 chars, lowercase + underscores). Saves to Directory Worker with signed message verification.

### Agent budget (escrow-based)
- **No private keys shared between user and agent.** Agents generate their own wallets. Users set a dollar budget — agents fund from the escrow, not from a shared key.
- **Lighthouse escrow endpoints:** `POST /escrow` (deposit), `GET /escrow/:sponsor` (check), `POST /escrow/close` (reclaim). Modified `POST /fund` accepts optional `sponsor` field to debit from escrow instead of the general pool.
- **Budget handler extraction.** `handleFundAgentBudget`, `handleGetAgentBudget`, `handleCloseAgentBudget` extracted to `budget-handlers.ts` with dependency injection for testability.

### Agent signed relay fetch
- **Agents can now authenticate with the relay.** New `agent/lib/signed-fetch.ts` creates a fetch wrapper that signs relay requests with HMAC auth headers (`X-Simple-Address`, `X-Simple-Timestamp`, `X-Simple-Signature`). Uses `crypto.subtle` for portability across Node 18+, Cloudflare Workers, and Deno.
- **Updated `agent/send.ts`** to use signed fetch on the relay transport — agents following SKILL.md can now actually send SBC.
- **Updated `agent/SKILL.md` Step 3** with signed fetch setup and inline code example.

### Documentation
- **ARCHITECTURE.md** — new system architecture reference: component map, key flows, on-chain addresses, deployed services, test coverage, design rules.

### Test coverage (163 tests)
- 20 budget handler tests (fund/get/close with mocked deps)
- 10 lighthouse escrow tests (create, accumulate, fund-from-escrow, exhausted, close, multi-sponsor)
- 3 agent signed fetch tests (header generation, passthrough, address correctness)
- Full suite: 163 tests across 16 test files, all passing

## 0.5.1 — 2026-11-25

### dApp connection bugfixes (tested on Uniswap)
- **Unlock-first flow.** `eth_requestAccounts` no longer rejects immediately when the wallet is locked. Opens the popup → unlock screen → approval screen → returns accounts. Same flow works after fresh onboarding (create wallet → approve).
- **Added missing `getUnlockedKeys()`.** Function was called for `personal_sign` and `eth_signTypedData_v4` but never defined — would have crashed at runtime. Now derives keys from the encrypted vault via the session AES key.
- **Removed `script.type="module"` from inpage injection.** The built `inpage.js` is an IIFE, not ESM. Module attribute deferred execution and could cause timing issues with EIP-6963 provider announcement.
- **Content script error handling.** `chrome.runtime.lastError` and missing responses from the service worker now return a proper JSON-RPC error (`-32603`) instead of silently resolving with `undefined`.
- **Post-unlock approval check.** After unlocking, the popup now checks for pending dApp approvals and navigates to the approval screen if one exists.
- **Standalone approval window.** Fallback `chrome.windows.create` popup passes `?approve=1` so the window context handles approval and auto-closes correctly.

## 0.5.0 — 2026-11-25

### dApp connectivity (EIP-6963 + EIP-1193)
- **EIP-6963 provider announcement.** Simple now announces itself via `eip6963:announceProvider` so dApps like Uniswap, Aave, and others detect it in their wallet selection modals. Metadata: `name: "Simple"`, `rdns: "xyz.stablecoin.simple"`.
- **EIP-1193 JSON-RPC provider.** Injected `window.ethereum`-compatible provider with `request()`, `on()`, `removeListener()`. Supports `eth_requestAccounts`, `eth_accounts`, `eth_chainId`, `personal_sign`, `eth_signTypedData_v4`, `wallet_switchEthereumChain`, and read-only RPC proxying.
- **Content script bridge.** `content.ts` runs at `document_start` in the ISOLATED world, injects `inpage.js` as a web-accessible resource, and bridges `window.postMessage` ↔ `chrome.runtime.sendMessage` between the page context and the background service worker.
- **Approval UI.** New `Approve.tsx` screen handles three request types:
  - **Connect** — "example.com wants to see your wallet address" → Connect / Cancel
  - **Sign message** — decoded hex message preview → Sign / Cancel
  - **Sign typed data** — JSON preview of EIP-712 data → Sign / Cancel
- **Connected origins persistence.** Approved dApp origins stored in `chrome.storage.local`. Subsequent requests from connected origins skip the connect approval.
- **Background dApp handler.** `DAPP_REQUEST` / `DAPP_APPROVE` / `DAPP_REJECT` / `GET_PENDING_APPROVAL` message handlers. Opens popup for user approval, queues the pending request, resolves or rejects when the user responds.
- **Read-only RPC proxying.** Methods like `eth_blockNumber`, `eth_getBalance`, `eth_call`, `eth_estimateGas`, and `eth_getTransactionReceipt` are forwarded to the Radius RPC without requiring approval.
- **Chain support.** Reports `chainId: 0xb09ff` (723487, Radius). `wallet_switchEthereumChain` returns an error for unsupported chains.

### Icon
- Restored original green rounded-square icon with the thinner `$` glyph (from commit `00abb4d`).

## 0.4.0 — 2026-11-25

### Security hardening
- **Cryptographic relay auth.** Replaced placeholder `address:timestamp` signature with real EIP-191 personal_sign. Client signs `simple:{timestamp}:{pathname}:{bodyHash}` with the wallet's private key. Relay uses `verifyMessage` (ecrecover) to confirm the signer matches the declared address. Prevents non-browser callers from bypassing CORS to abuse the paymaster.
- **Mnemonic no longer sent over runtime.sendMessage.** `CREATE_WALLET` now stores the mnemonic in `chrome.storage.session` (memory-only, `TRUSTED_CONTEXTS`). The popup reads it from session storage for the backup screen and clears it after verification.
- **URL allowlist for activity links.** `sanitizeDetailUrl` validates all `detailUrl` values against an allowlist (`https://brale.network/` only). Rejects javascript:, data:, non-HTTPS, and spoofed subdomains.
- **Host permissions declared.** Added `rpc.radiustech.xyz`, `mainnet.base.org`, and `swap.stablecoin.xyz` to `host_permissions` in the manifest. CWS requires all network endpoints to be declared.
- **Removed unused `SBC_SWAP_KEY`** from relay Env type, wrangler.toml, and deploy workflow. Verified `ALLOW_LOCALHOST` is not set in production.

### Test coverage (38 → 98 tests)
- **accounts.ts:** Factory query uses custom Radius factory, passes explicit on-chain address, salt 0.
- **send.ts:** Correct transfer calldata, SBC 6-decimal parsing, zero/negative amount rejection, gas ceilings.
- **settle.ts:** 6-dec/18-dec balance normalization, multi-token sum, EIP-3009 consolidation flow, relay URL requirement, settle status parsing.
- **history.ts:** Base activity hidden, infra sends hidden, solver relabeled as "Deposit", URL sanitization (9 cases), deduplication, sort order.
- **relay auth:** Valid signature passes, expired timestamp rejected, wrong signer rejected, missing headers rejected.
- **signed-fetch.ts:** Header attachment, non-relay passthrough, `buildSignedFetchConfig` produces real 130-char EIP-191 signatures.

### Chrome Web Store (Unlisted)
- Privacy policy page bundled at `privacy.html`.
- Store listing screenshots (1280×800): Home, Send, Receive screens.
- 440×280 promo tile.
- Manifest finalized: all permissions declared, icons verified.

## 0.3.1 — 2026-11-25

### Single account
- **Removed multi-account support entirely.** No account switcher, no ADD_ACCOUNT/SWITCH_ACCOUNT handlers, no `accounts[]` array, no `activeIndex`. One wallet, one balance — like Apple Cash.
- Home screen header: just the $ logo and lock button.

### Extension badge
- **Green dot on new funds.** When new incoming transactions are detected that the user hasn't seen, a green `●` appears on the extension icon.
- Badge clears when the popup opens.

### Factory fix
- **Custom Radius factory with on-chain address query.** The permissionless default factory has no code on Radius. Now queries `factory.getAddress()` on-chain and passes the result explicitly.
- **Address repair on unlock.** Stale SA addresses from old code are automatically corrected when the wallet is unlocked.

## 0.3.0 — 2026-11-25

### Production audit — pixel-perfect pass
- **Removed debug artifacts:** `_activityDebug` yellow box, all prop drilling and storage listeners for it.
- **Zero jargon in UI:** no "Base", "Radius", "SBC", "Dollar Network" anywhere the user can see. Settling indicator says "Processing deposit…", never chain/token names.
- **One receive address:** removed chain picker (Direct/Base tabs). Shows only the EOA — same address on every EVM chain.
- **Account dropdown:** shows EOA address, not SA address.
- **Number input:** hidden browser spin arrows via CSS.
- **QR code:** removed shadow for cleaner, flatter look (Teenage Engineering style).
- **Send validation:** inline red error when amount exceeds balance ("Exceeds balance ($X.XX)").
- **Password upgrade:** replaced 🔒 emoji with consistent $ icon.
- **CSS hardening:** `height: 540px` (not `min-height`), `overflow: hidden` on body. Added `--color-warning` variable. `warning` color in Tailwind config.
- **Activity list:** replaced inline `maxHeight` style with Tailwind `max-h-60`.
- **Sent confirmation:** extended dismiss to 2.5s for better feel.

### Settlement fixes
- **SA factory mismatch:** removed custom `factoryAddress` from all `toSimpleSmartAccount` calls. The permissionless default factory (`0x91E6...`) matches the deployed SA. The Radius-documented factory (`0x7d8f...`) produced a different address. Sends would have broken.
- **SBC permit domain:** `BASE_PERMIT_DOMAINS` lookup table — USDC uses `"USD Coin"/"2"`, SBC uses `"Stable Coin"/"1"`.
- **callGasLimit:** bumped to 800k for the 4-call settle batch. 500k caused OOG for SBC (18 decimals).
- **Activity filtering:** hides all Base activity (settlement plumbing). Hides sends to infrastructure. Labels solver fills as "Deposit" with "Settled from deposit" text.

## 0.2.0 — 2026-11-25

### Added — gasless settlement (Base → Radius)
- **Relay policy expansion:** relay Worker now allows `transfer`, `transferFrom`, `approve`, `permit` on allowlisted tokens and `open`/`openFor` on allowlisted escrows. Added `executeBatch` (`47e1da2a`) parsing for SimpleAccount batch UserOps.
- **ERC-7683 cross-chain settlement:** `settleToRadius()` in `settle.ts` builds a 4-call sponsored UserOp: `permit(EOA→SA)` + `transferFrom(EOA→SA)` + `approve(escrow)` + `escrow.open(order)`. SA is the swapper so `msg.sender == order.swapper` holds.
- **EIP-3009 consolidation:** `consolidateEoaToSimpleAccount()` gaslessly moves SBC from EOA→SA on Radius via `transferWithAuthorization`.
- **Auto-settle loop:** background service worker polls every 20s, runs consolidation then Base settlement. Skip caches prevent retry spam on failure.
- **Relay auth:** all relay requests include `X-Simple-Address`, `X-Simple-Timestamp`, `X-Simple-Signature` headers via `createSignedFetch` global patch.
- **Per-token EIP-712 permit domains:** `BASE_PERMIT_DOMAINS` lookup table — USDC (`"USD Coin"/"2"`) and SBC (`"Stable Coin"/"1"`).

### Changed
- **Display balance = Radius SA only.** `getDisplayBalance` reads one number: SBC on the Radius SimpleAccount. Deposits on Base/Solana/EOA are in-flight and not shown until settled. Removed `getTotalBalance`.
- **callGasLimit bumped to 800k** for the 4-call settle batch. 500k was insufficient for SBC (18 decimals) and caused silent OOG reverts.
- **Signed fetch recursion fix:** `createSignedFetch` accepts `baseFetch` parameter. Avoids infinite recursion when patching `globalThis.fetch`.

### Proven on mainnet
- $1.00 USDC settled Base → Radius (tx `0x045dff26...` on Radius). Escrow opened, solver filled in ~30s.
- Relay deployed with expanded policy: `relay.superdupersimple.com`

### Fixed
- Permit domain mismatch for SBC on Base — was using USDC's domain `("USD Coin"/"2")`, now correctly uses `("Stable Coin"/"1")`.
- Out-of-gas on 4-call SBC settle batch — empty revert data (`0x`) from 500k callGasLimit exhaustion. Bumped to 800k.
- `globalThis.fetch` infinite recursion — patched fetch called createSignedFetch which called fetch. Fixed by passing original fetch reference.
- 401 auth errors on relay — viem transports now use the signed fetch wrapper.
- Balance sorting by raw value instead of USD — SBC (18 dec) sorted above USDC (6 dec). Now sorts by normalized USD.

## 0.1.0 — 2026-11-24

### Added — real wallet wiring
- **Vault** (`@simple/core/vault`): BIP-39 12-word mnemonic generation, BIP-44 EVM key derivation (m/44'/60'/0'/0/0), AES-256-GCM encryption with PBKDF2-SHA256 (600k iterations). Encrypt/decrypt round trip, fast unlock via exported AES key.
- **Accounts** (`@simple/core/accounts`): Counterfactual address derivation for Radius SimpleAccount and Base Kernel v3.1 — no deployment tx needed. `getRadiusAccount()` builds a signing-ready account from a private key.
- **Balance** (`@simple/core/balance`): Read SBC balanceOf on Radius RPC, format as `$X.XX` at 1:1 peg.
- **Send** (`@simple/core/send`): Build sponsored SimpleAccount UserOp on Radius — legacy gas, explicit gas limits (proven in spikes), paymaster at api.aa.stablecoin.xyz. Polls for receipt with 60s timeout.
- **Relay Worker** (`@simple/relay`): Cloudflare Hono Worker. Proxies JSON-RPC to the AA endpoint with the API key server-side. Validates calldata to allow only `SBC.transfer` calls. Method allowlist. CORS for chrome-extension:// origins.
- **Background service worker** (real): `CREATE_WALLET` → mnemonic + encrypt + derive addresses + store. `UNLOCK` → PBKDF2 decrypt. `LOCK` → clear session. `GET_STATE` → hasWallet/isUnlocked/balance/addresses. `SEND` → decrypt vault, build UserOp, sign, submit. Balance polling every 15s. AES key in `chrome.storage.session` with `TRUSTED_CONTEXTS`.
- **Onboarding** (3 steps): Welcome → Set password → Save recovery phrase (shown once, 12-word grid with numbers).
- **Unlock screen**: Password prompt with error state.
- **Send screen**: Balance hint, 0x address validation, real send via background message, success state.
- **Receive screen**: Real derived address from storage, QR code, copy button, chain picker (Base/Solana).
- **Tests**: 16 passing — vault encrypt/decrypt round trip (8), balance formatting (5), mainnet integration: live Radius balance read + address derivation on both chains (3).

### Changed
- Onboarding button: "Create Wallet" (was "Create Dollar Wallet")
- Receive chain picker: Base and Solana only (removed "Dollar Network")
- Removed fee line from Send (fees are $0, no need to show)
- Removed SBC/token ticker names from all user-facing copy
- Activity rows use plain English: "From Base", "To 0x…", "In progress"
- Home screen reads balance from props (pushed from storage), no polling in the component

### Design cleanup
- No "Dollar Network", no "SBC", no "Radius" in anything users see
- No fee display anywhere
- Recovery phrase grid with numbered words
- "Supported on this network" → "Most stablecoins on this network are accepted"

## 0.0.1 — 2026-11-24

### Added
- Monorepo scaffold: pnpm workspace with `@simple/core` and `@simple/extension`
- `@simple/core`: chain config for Radius (home), Base (receive), Solana (receive) with token addresses and decimals
- `@simple/extension`: WXT MV3 Chrome extension with React + Tailwind
  - Onboarding screen, Home screen, Send screen, Receive screen
  - Background service worker with message handlers (placeholder implementations)
- Simple logo: green circle with white dollar sign, 16/32/48/128px icons
- `BRAIN.md`: living knowledge base of chain behavior, swap venue mechanics, paymaster patterns, and mistakes
- `README.md`: project overview, architecture, development instructions

### Proven on mainnet (test scripts in `spikes/`)
- Sponsored SBC send on Radius from zero-RUSD SimpleAccount (G8)
- Sponsored SBC and USDC calls on Base from Kernel v3.1 (G9)
- Cross-chain swaps: Radius→Base, Radius→Solana, Base→Radius (G10)
- Base gas purchased with SBC (G10)
- SBC→USDC→SBC round trip on Base, solver pays gas
- EOA gas on Radius paid from SBC via Turnstile conversion (G11)
