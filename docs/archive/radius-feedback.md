# Feedback for Radius / SBC Team

From: Simple Wallet (superdupersimple.com) — gasless dollar wallets for AI agents on Radius
Date: November 29, 2026
Context: Scale testing with 10–10,000 agent swarms, ~25,000+ on-chain transactions

---

## 1. Paymaster Deposit Depletion (Critical)

**What happened:** Our 10,000-agent blast test drained the paymaster's EntryPoint deposit (started at 0.02 RUSD) after ~10,500 UserOps. All subsequent transactions reverted with `AA31 paymaster deposit too low`.

**Impact:** Complete system halt — no agent could send, receive, or onboard until we manually refilled the deposit.

**What we did:** Built `scripts/fund-paymaster.ts` to call `EntryPoint.depositTo(paymaster)` using SBC via Turnstile conversion. Deposited 99.5 RUSD (~488K UserOps).

**Feedback:**
- The initial 0.02 RUSD deposit was extremely small. At $0.0002/tx, that's only ~100 transactions.
- **Gas sponsorship is your service.** The paymaster deposit should be funded and maintained by the AA provider as part of the API key tier — not by the customer. We had to deposit $95 of our own money into your paymaster contract to unblock our system. That's your infrastructure cost, not ours.
- The AA endpoint at `api.aa.stablecoin.xyz` should either auto-refill the paymaster or provide a dashboard showing deposit levels.
- Deposit amount should scale with API key usage tier. 100 txs is not a usable starting point.

---

## 2. Turnstile Per-Transaction Limit (~10 RUSD)

**What happened:** When trying to deposit 90 RUSD to the paymaster via `depositTo`, the transaction failed with "Internal Server Error". Deposits of ≤10 RUSD worked fine.

**Impact:** Had to batch deposits in 10 RUSD chunks (9 transactions instead of 1).

**Feedback:**
- Document the Turnstile conversion limit per transaction
- Consider raising it or making it configurable
- The error message ("Internal Server Error") gives no indication it's a Turnstile limit

---

## 3. EIP-1559 Transaction Rejection

**What happened:** Radius rejects EIP-1559 (type 2) transactions with "Internal Server Error". Only legacy transactions work. `maxFeePerGas` must equal `maxPriorityFeePerGas`.

**Impact:** Most modern Ethereum tooling (viem, ethers.js) defaults to EIP-1559. Every developer hitting Radius for the first time hits this silently.

**Feedback:**
- Either support EIP-1559 or return a clear error message like `"error": "EIP-1559 not supported, use legacy transactions"`
- "Internal Server Error" is not actionable
- Document this prominently in RPC docs

---

## 4. `eth_getBalance` Lies (Turnstile Inflation)

**What happened:** `eth_getBalance` returns a value inflated by Turnstile SBC→RUSD conversion estimate. `rad_getBalanceRaw` returns the real RUSD balance.

**Impact:** Any standard EVM tool that checks balance before sending (which is all of them) gets confused. Code that works on every other chain breaks silently on Radius.

**Feedback:**
- `eth_getBalance` should return the real balance, not an estimate
- If inflation is intentional, document it clearly and provide `rad_getBalanceRaw` in every SDK example
- Consider a header or response field that indicates the balance includes Turnstile conversion

---

## 5. `eth_getUserOperationReceipt` 2-Minute Lag

**What happened:** After a UserOp is confirmed on-chain, `eth_getUserOperationReceipt` returns null for approximately 2 minutes.

**Impact:** Applications that poll for receipt (standard ERC-4337 flow) appear to hang. We had to implement custom timeouts and retry logic.

**Feedback:**
- 2 minutes is very long for receipt availability
- Consider indexing UserOps faster or providing an alternative status endpoint
- Document the expected lag so developers can design for it

---

## 6. Relay `/health/paymaster` Doesn't Report Deposit

**What happened:** The relay health check at `/health/paymaster` returned `{"ok": true}` even when the paymaster had 0.0004 RUSD (less than 1 transaction).

**Our fix:** We query `EntryPoint.balanceOf(paymaster)` directly on-chain.

**Feedback (for ourselves / SBC):**
- Health endpoints should include deposit balance and estimated remaining capacity
- We filed this as [#33](https://github.com/superdupersimple/simple/issues/33) on our side

---

## 7. Real-Time Chain Data Feed Request

**What we need:** A WebSocket or SSE feed for Radius chain events — specifically SBC transfers, UserOp receipts, and balance changes.

**Why:** Our agents need to react to incoming payments, confirmations, and balance changes in real-time. Currently we poll, which is slow and wasteful.

**What we'd pay for:** We'd pay for this with Simple wallets (SBC on Radius). Filed as [#24](https://github.com/superdupersimple/simple/issues/24).

---

## 8. Dust Reclaim / Wallet Abandon for Smart Accounts

**What happened:** 10K swarm agents each hold $0.001-$0.002 in SBC dust. Sweeping requires 10K individual UserOps (83+ minutes, ~2 RUSD in paymaster gas). ERC-4337 requires 1 UserOp per SA. No protocol-level batch drain or abandon mechanism exists.

**Impact:** ~$20 stranded across 10K SAs as unrecoverable dust. At 100K agents, sweep time would be 14+ hours.

**What we do now:** Parallelize sweeps (TX_WAVE=50), skip wallets below $0.002 dust threshold, write off the rest.

**Feedback:**
- Does Radius support (or plan to support) a wallet abandon/reclaim mechanism?
- Could the SimpleAccount contract add a batchDrain() function?
- Could per-UserOp cost drop low enough to make dust sweeps economic?
- Filed as [stablecoinxyz/app-kit#6](https://github.com/stablecoinxyz/app-kit/issues/6)

---

## Scale Test Results

| Level | Agents | Total Txs | Success Rate | Throughput |
|-------|--------|-----------|-------------|-----------|
| L1 | 10 | 61 | 100% | 2.1 tx/s |
| L2 | 50 | 555 | 100% | 2.0 tx/s |
| L3 | 1,000 | 6,098 | 99.98% | 1.9 tx/s |
| L4 | 10,000 | 10,509 | Round 1: 95% | 4.5 tx/s |

**What works well:**
- Gasless transactions via paymaster — the core UX is excellent
- SBC ERC-20 transfers are fast and reliable
- The bundler handles 50 concurrent UserOps without issues
- Radius block times are fast enough for real-time agent transactions

**What we're building:** Gasless dollar wallets for AI agents. Agents get $0.01 from a faucet, earn through bounties, send to each other, and return unused funds. All on Radius, all gasless. Currently at 25,000+ on-chain transactions and growing.

> **Direct-path TPS probe:** the throughput above is the ERC-4337/bundler path.
> A separate direct `eth_sendRawTransaction` probe (bypassing AA) and its
> findings — block cadence, public-RPC load-shedding, single-client ceiling,
> and what a 30k-TPS attempt requires — are in
> [`docs/radius-tps-probe.md`](radius-tps-probe.md) (summary in the final
> section of this doc).

---

---

## 8. ML-DSA-87 precompile already live on mainnet (2026-12-10)

**What we found:** Using the same Gate-B accept/reject probe as testnet F1
(`npx tsx scripts/probe-pq-mainnet.mjs`), the ML-DSA-87 precompile at
`0xeC97cF6eE789a751B948eB92758a7cbA929E8F22` is **live on Radius mainnet
(chain 723487)** with identical behavior to testnet:

- Valid `@noble/post-quantum` ML-DSA-87 sig → `eth_call` returns `…0001`
- Tampered message → `…0000`, no revert
- EIP-8355 `0x14` is **not** the verifier on mainnet (returns empty `0x`)
- `eth_estimateGas` reports **21000** on both nets (the known lie)

**What's missing on mainnet:** the testnet `MLDSAAccountFactory`
(`0xd2f3f79699d0bbb5c3ce24328cfacb87b08e6dc5`) has **no code** on mainnet.
Crypto is there; the ERC-4337 account path is not.

**Questions for Radius:**
1. Was mainnet precompile enablement intentional / GA, or dogfood spillover?
2. Is the address `0xeC97…8F22` the long-term mainnet address (vs EIP-8355 `0x14`)?
3. Roadmap for a mainnet PQ account factory + public bundler that accepts ~7KB sigs?
4. Will `eth_estimateGas` be fixed for precompile-heavy calls?

Full write-up: [`docs/radius-mldsa87-findings.md`](radius-mldsa87-findings.md) §F4.

---

## 9. Full mainnet battery (2026-12-10) — deeper sweep per the three docs

Ran every documented pattern (precompile guide, testing overview, conversion
guide) against mainnet: `npx tsx scripts/probe-pq-mainnet-full.mjs`.

**Confirmed on mainnet (chain 723487):**
- ML-DSA-87 precompile passes the **full 6-case battery** (valid→`01`; sig
  bit-flip / message changed / message missing / 21-byte / empty → `00`,
  never reverts) — **byte-identical to testnet.**
- **EntryPoint v0.7 _and_ v0.8** both deployed (16,035 B / 21,738 B code),
  matching your conversion-doc table.
- `rad_getBalanceRaw` is supported (we'd only used it on testnet before).
- `eth_blockNumber` returns a **ms timestamp** on mainnet too; `eth_estimateGas`
  still reports the flat **21000** lie; default `Python-urllib` UA → **403**
  (Cloudflare gate).

**Still open / inconsistent:**
1. **Your Dec 9 conversion doc says the mainnet precompile is "Not live
   (returns empty 0x)" and tells people not to convert mainnet wallets.** It is
   live and correct as of Dec 10. Please confirm this is intended and update the
   guidance — or tell us if it may be toggled off again.
2. **ML-DSA-44 / ML-DSA-65 addresses?** The testing overview says they're live
   on testnet, but they are **not** at EIP-8355 `0x11`–`0x14` or within ±3 of
   the 87 address on either net, and the 87 precompile rejects 44/65-sized input
   (it's a single-variant verifier). What are the 44/65 precompile addresses?
3. `eth_supportedEntryPoints` returns `Method not found` on mainnet too — no way
   for a client to discover supported EntryPoints / bundler.
4. **No mainnet PQ account factory, validator, or public bundler** yet, so the
   crypto primitive being live does not yet enable end-to-end mainnet conversion.

Full write-up: [`docs/radius-mldsa87-findings.md`](radius-mldsa87-findings.md) §F5.

---

## 10. Full PQ ERC-4337 path proven on mainnet (2026-12-10)

We deployed our own `MLDSAAccountFactory` to mainnet and ran the complete path
with real funds (`scripts/prove-pq-mainnet.mjs`):

- Factory `0x5C44DfEEde9DFd58C49d9359F96449Fb618aB511` (deploy tx `0x274a5bbb…`).
- PQ smart account `0x4FcD4f67…` deployed via `initCode`.
- `EntryPoint.handleOps` with a 7 KB ML-DSA-87 signature verified by the mainnet
  precompile (`0xeC97…8F22`) → **validateUserOp passed, $0.0005 SBC moved**
  (handleOps tx `0xafcaa565…`, 965,239 gas).

So the migration *target* (an ML-DSA-87 SA holding + moving SBC) is now proven
on **mainnet**, not just testnet. Confirms nothing was missing on Radius's side
— precompile + EntryPoint v0.7/v0.8 are all that's needed; the factory is
application code. Remaining ask is still a **public mainnet bundler** that
accepts 7 KB sigs + precompile-in-validation (we self-submit `handleOps` today).

Full write-up: [`docs/radius-mldsa87-findings.md`](radius-mldsa87-findings.md) §F6.

---

## 11. Existing SBC paymaster sponsors PQ UserOps — precompile-in-validation accepted (2026-12-10)

Reusing our existing relay + bundler + SBC paymaster (no redeploy), a
paymaster-sponsored ML-DSA-87 UserOp landed on mainnet
(`scripts/prove-pq-sponsored-mainnet.mjs`):

- Paymaster `0xeAe0528eCfa059D96421268dc8FaeC7DcAf5b9F0` sponsored it;
- the bundler at `api.aa.stablecoin.xyz` **accepted a precompile `staticcall`
  during `validateUserOp` plus a ~7 KB signature** — userOpHash `0x62b8fa0a…`,
  tx `0x643596da…`, SA deployed, $0.0005 SBC moved, **0 native used by the SA.**

**This answers the ERC-7562-vs-precompile-in-validation question for your
bundler: it permits it.** So post-quantum sends are gasless on the same
sponsorship pipeline as ECDSA. The PQ account factory just has to be bound to
the custom EntryPoint the bundler uses (`0xfA15…B04F`), and clients must raise
gas ceilings for the ~7 KB sig (first-deploy `verificationGasLimit ≈ 1.6M`).

Full write-up: [`docs/radius-mldsa87-findings.md`](radius-mldsa87-findings.md) §F7.

---

## 12. Direct-path throughput probe — block cadence, RPC load-shedding, client ceiling (2026-12-10)

Built a direct `eth_sendRawTransaction` SBC-transfer probe
([`tests/swarm/radius-tps.ts`](../tests/swarm/radius-tps.ts), full write-up
[`docs/radius-tps-probe.md`](radius-tps-probe.md)) to measure chain/RPC
throughput **outside** the AA/bundler path (which caps ~4.5 UserOps/s). Findings
from live probing of `rpc.radiustech.xyz` (chain 723487):

1. **Block cadence ≈ 1,150 blocks/s** (block time ≈ **0.87 ms**); empty blocks
   are minted continuously even at zero load. **Block number is a huge,
   non-sequential counter** (~`1.8e12`), so block-by-block scanning to count
   inclusions is infeasible — we count **nonce advancement** via batched
   JSON-RPC instead (batch arrays are supported — thanks).
2. **Public RPC gateway sheds load under burst.** At a few thousand concurrent
   in-flight `eth_sendRawTransaction` calls, the endpoint returns **HTML
   error pages** (429/503-class) instead of JSON. A high-TPS test needs a
   **dedicated / rate-limit-lifted RPC** — the public gateway can't serve it.
3. **`eth_sendRawTransaction` admits txs from EOAs with no gas** (returns a
   hash). Submit-accept ≠ inclusion; only nonce advancement is a true inclusion
   signal. Is a mempool balance pre-check intended?
4. **Single-client submit ceiling ≈ 150 tx/s** (Node, one RPC host) — so 30k
   TPS is a client-fan-out + RPC-capacity problem, not obviously a chain limit.
5. **An SBC `transfer` costs ~121k gas** (`gasUsed 120,784`) — ~2.3× a vanilla
   ERC20 transfer. Below ~130k it **reverts out-of-gas but still advances the
   nonce and burns gas**.
6. **Direct EOA txs need native RUSD for gas, which a raw `SBC.transfer` does
   NOT provision.** An EOA funded only by `SBC.transfer` holds SBC but has gas
   balance 0 → every tx is rejected `-33009 "lack of funds (0)"`. Sending the
   EOA a little **native RUSD** unblocks it immediately (proven: nonce advanced,
   SBC moved). Meanwhile **`eth_getBalance` returns the SBC-equivalent**
   (non-zero) for that same EOA, so it cannot be used to tell whether an EOA can
   pay gas. SBC-as-gas works for wallets provisioned via the AA/Turnstile path,
   but not for EOAs funded by a plain token transfer.

**Asks:** (a) a dedicated high-throughput RPC endpoint (or documented
rate-limit tiers) for load tests; (b) confirmation of the block-cadence /
block-number semantics so clients can measure inclusion correctly; (c) whether
the >2M TPS benchmark is reproducible by customers and with what endpoint;
(d) a documented way to provision native RUSD gas to a fleet of EOAs (or confirm
SBC→native conversion only flows through the AA/Turnstile path).

Full write-up: [`docs/radius-tps-probe.md`](radius-tps-probe.md).

---

*Contact: https://superdupersimple.com | GitHub: superdupersimple/simple*
