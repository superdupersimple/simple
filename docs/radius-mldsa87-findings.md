# Radius testnet — ML-DSA-87 post-quantum dogfood findings

Protocol-level findings from dogfooding Radius's ML-DSA-87 (FIPS-204) precompile
and ERC-4337 post-quantum accounts on Radius testnet (chain `72344`). These go
upstream to Radius via the vendor loop (Slack `#the-future`, `docs/radius-feedback.md`),
not only as Simple GitHub issues.

| Item | Value |
|------|-------|
| Chain | Radius testnet `72344` |
| RPC | `https://rpc.testnet.radiustech.xyz` |
| ML-DSA-87 precompile | `0xeC97cF6eE789a751B948eB92758a7cbA929E8F22` |
| EntryPoint (v0.7) | `0x0000000071727De22E5E9d8BAf0edAc6f37da032` |
| Signature lib | `@noble/post-quantum@0.4.1` (`ml_dsa87`) |
| Key sizes | public 2592 B · secret 4896 B · signature 4627 B |

Reproduce any finding below with: `node scripts/e2e-testnet.mjs` (offline) /
`LIVE_PRECOMPILE=1 node scripts/e2e-testnet.mjs` (live precompile).

---

## ✅ F1 — Live precompile accepts @noble ML-DSA-87 signatures (interop confirmed)

**Status:** green · **Date:** 2026-12-09 · **Protocol:** radius-mldsa87

Signatures produced by the audited JS library `@noble/post-quantum`'s `ml_dsa87`
are accepted by the live Radius precompile, and tampered messages are rejected.

- Input layout that works: `publicKey(2592) || signature(4627) || message(32)`,
  empty context, called via `eth_call` to the precompile.
- Valid signature → output ends `…0001`.
- Tampered message (flip one bit) → output ends `…0000`.
- The precompile **does not revert** on an invalid signature (returns `…00`),
  matching the EIP-8355-style contract. Round-trip latency ~600 ms via public RPC.

This proves Simple can generate PQ signatures client-side with a standard,
audited library and have them validated on-chain by Radius — no custom signer
service required for the crypto itself.

```
✓ live precompile — valid→0001 tampered→0000 (610ms)
```

Impact: unblocks the Simple testnet account model (ML-DSA-87 only). The
`MLDSAAccount.validateUserOp` splits the UserOp signature into `publicKey || sig`
and calls this precompile with `publicKey || sig || userOpHash`.

---

## Open topics to raise upstream (seeded from the Dec 9 overview)

Tracked here as we hit them during the testnet build-out:

1. **Public bundler + ~7KB signatures.** The UserOp signature is `publicKey ||
   signature` = **7219 bytes**. No public Radius bundler yet accepts sigs this
   large, so the lighthouse self-submits `handleOps`. Ask: roadmap for a public
   bundler / mempool that tolerates ML-DSA-sized signatures.
2. **ERC-7562 vs precompile-in-validation.** Calling the precompile inside
   `validateUserOp` is a staticcall to a fixed address — confirm this is within
   the allowed validation-phase opcode/precompile rules.
3. **`eth_estimateGas` 21k lie.** Estimation reportedly under-reports for
   precompile-heavy validation. Capture actual gas once handleOps lands.
4. **UA / 403 on RPC.** Note any user-agent/403 gating on the public testnet RPC.
5. **EntryPoint receipt lag.** Note delay between inclusion and receipt.
6. **Address stability of the precompile vs EIP-8355 `0x14`.** Confirm the
   precompile address is stable across testnet resets.

---

## ✅ F2 — First live PQ wallet on Radius testnet (factory + handleOps)

**Status:** green · **Date:** 2026-12-09 · **Protocol:** radius-mldsa87

Deployed `MLDSAAccountFactory` at `0xd2f3f79699d0bbb5c3ce24328cfacb87b08e6dc5`
(Anvil0 dogfood deployer). End-to-end via CLI:

```
simple onboard --network testnet   # ML-DSA-87 keygen + fund $0.02 SBC + 0.01 RUSD
simple balance --network testnet   # reads PQ SA only
simple send 0xf39F… 0.005 --network testnet  # self-handleOps, first-deploy via initCode
```

Proof tx: `0xd2a612feecf66f617b3479ff0d9f3332134c633775d1241297497a78dcd3068d`
· userOpHash `0x2907d3492e2588e2a4c1a86763b7e86f214d05eee9442df92266d0b4b16f99a3`
· SA `0x36920E950e85BC124B94ef4625B69Bf9Af7481a0` · ~1.4s

Lessons learned during bring-up:
1. `verificationGasLimit` for first UserOp must be ≥ ~1.2M (createAccount alone
   ~633k + ML-DSA validate ~300k) or EntryPoint returns **AA13**.
2. PQ SA needs native **RUSD** for EntryPoint prefund or EntryPoint returns
   **AA21** — SBC alone is not enough. ~0.01 RUSD is comfortable for high gas.
3. Radius requires **legacy** (type-0) txs; EIP-1559 sends can revert silently.
4. EntryPoint checksum is `0x0000000071727De22E5E9d8BAf0edAc6f37da032`
   (`BAf`, not `BAF`) — viem rejects the wrong casing.

Reproduce: `npx tsx scripts/pq-smoke.mjs` or the CLI commands above.

## ✅ F3 — Mini PQ swarm (3 agents, cross-sends)

**Status:** green · **Date:** 2026-12-09 · **Protocol:** radius-mldsa87

Manual 3-agent dogfood (`charlie` / `alpha` / `bravo`) — `simple swarm` is still
mainnet-only (#193). After topping Anvil0 submitter gas from Anvil1 (#194):

| hop | amount | ms | firstDeploy | tx |
|-----|--------|-----|-------------|-----|
| charlie → alpha | $0.004 | 721 | yes | `0xb09e779d…736ee` |
| charlie → bravo | $0.004 | 682 | no | `0x9c62a91a…5a59b` |
| alpha → bravo | $0.003 | 860 | yes | `0x87e4931f…24698` |
| bravo → charlie | $0.002 | 682 | yes | `0x5fdec248…796f9` |

Final balances: charlie `$0.014` · alpha `$0.011` · bravo `$0.015` (conserved).
Stores under `/tmp/simple-pq-swarm/{charlie,alpha,bravo}`.

Extra lessons:
5. **Submitter gas** — Anvil0 must hold native RUSD for ~2.5M-gas `handleOps`;
   SBC/native on the PQ SA is not enough. Failure mode: raw `Exec Failed`.
6. **`simple report` / api-test x402** — PQ agents cannot pay mainnet x402 (#195).

## ✅ F4 — ML-DSA-87 precompile is LIVE on Radius MAINNET (same address)

**Status:** green · **Date:** 2026-12-10 · **Protocol:** radius-mldsa87 · **Chain:** `723487`

Used the same Gate-B pattern as F1 (`LIVE_PRECOMPILE` in `e2e-testnet.mjs`) against
`https://rpc.radiustech.xyz`. Control run on testnet first to prove encoding/RPC.

| Probe | testnet `72344` | mainnet `723487` |
|-------|-----------------|------------------|
| `0xeC97cF6eE789a751B948eB92758a7cbA929E8F22` valid → `…01` | ✅ | ✅ |
| same addr tampered → `…00` (no revert) | ✅ | ✅ |
| EIP-8355 `0x14` accept/reject | — | ❌ empty `0x` (not the verifier) |
| `eth_estimateGas` on valid call | **21000 (lie)** | **21000 (lie)** |
| Testnet `MLDSAAccountFactory` `0xd2f3…6dc5` has code | ✅ 3691 B | ❌ empty |
| Canonical EP v0.7 has code | ✅ | ✅ |
| Mainnet custom EP + Simple factory | ✅ | ✅ |

Reproduce:

```bash
npx tsx scripts/probe-pq-mainnet.mjs
```

**Impact / open questions for Radius:**
1. Precompile address is **stable across mainnet + testnet** (`0xeC97…8F22`), not EIP-8355 `0x14`.
2. Mainnet still has **no PQ account factory** — crypto is there; the ERC-4337 account
   path (factory + handleOps for 7KB sigs) is not.
3. The `eth_estimateGas` 21k lie is **also on mainnet** for this precompile.
4. Product: Simple mainnet `accountModel` stays `ecdsa-simple` until a mainnet PQ
   factory + bundler path exists. The precompile address can be recorded on
   `RADIUS_MAINNET` for discovery without flipping the product model.

## ✅ F5 — Full doc battery on MAINNET: 87 verifier is fully live; contradicts Dec 9 conversion doc

**Status:** green · **Date:** 2026-12-10 · **Protocol:** radius-mldsa87 · **Chain:** `723487`

Ran every pattern from the three internal docs (precompile guide, testing
overview, conversion guide) against mainnet, using `@noble/post-quantum`
(same FIPS-204 empty-context interop proven on testnet). Control run on
testnet first.

Reproduce:

```bash
npx tsx scripts/probe-pq-mainnet-full.mjs
```

### A. ML-DSA-87 precompile — full 6-case battery (`0xeC97…8F22`)

| case | input | testnet | mainnet | want |
|------|-------|---------|---------|------|
| valid signature | pk‖sig‖msg | `…01` | `…01` | 1 |
| sig bit flipped | tamper sig byte | `…00` | `…00` | 0 |
| message changed | tamper last msg byte | `…00` | `…00` | 0 |
| message missing | pk‖sig (no msg) | `…00` | `…00` | 0 |
| 21-byte input | garbage | `…00` | `…00` | 0 |
| empty input | `0x` | `…00` | `…00` | 0 |

**Mainnet behaviour is byte-identical to testnet.** Never reverts; always
returns 32 bytes; low byte is the verdict.

> ⚠️ **This contradicts the Dec 9 conversion doc**, whose status table says the
> mainnet precompile is *"Not live (returns empty 0x)"* and warns *"Do not
> convert or migrate mainnet wallets until the precompile is live there."* As
> of **2026-12-10** it **is** live and correct on mainnet. The precompile went
> live on mainnet between Dec 9 and Dec 10. **The conversion doc's hard gate
> should be revisited** — but see the caveat in "What's still missing" below
> before anyone acts on it.

### B. ML-DSA-44 / ML-DSA-65 discovery — still unknown

Probed EIP-8355 `0x11`–`0x14` and `0xeC97…8F22 ± 3` on **both** nets with real
44/65 keypairs. No separate verifier found. The `0xeC97…` precompile returns
`…00` (invalid) for 44/65-sized valid sigs on both nets — i.e. it is a
**single-variant ML-DSA-87 verifier, not a multi-variant dispatcher**. The
44/65 addresses the testing overview says are "live" on testnet remain
**undiscovered by address-guessing** → concrete question for Radius.

### C–G. Other mainnet confirmations

| check | mainnet result | note |
|-------|----------------|------|
| EntryPoint v0.7 `0x0000…da032` | ✅ 16,035 B code | matches conversion-doc table |
| EntryPoint **v0.8** `0x4337…Ff108` | ✅ 21,738 B code | **newly confirmed** (we'd only checked v0.7) |
| `eth_supportedEntryPoints` | ❌ `Method not found` | same gap as testnet; no bundler introspection |
| `rad_getBalanceRaw` | ✅ supported (returned `0x0`) | custom method present on mainnet |
| `eth_blockNumber` | `0x1a2608977b6` (1.79e12) | **ms timestamp**, not a height — on mainnet too |
| default `Python-urllib` UA | ❌ HTTP 403 | Cloudflare UA gate present on mainnet RPC |
| testnet test contracts (vault / 4337 acct / Path B acct / MLDSA factory) | ✅ all absent | no PQ accounts on mainnet yet |

### What's still missing on mainnet (why this is NOT "ship it")

The *crypto primitive* is live, but the *account path* is not:
- **No ML-DSA account factory, validator module, or upgradeable impl** deployed
  on mainnet (all four testnet test contracts are absent).
- **No public bundler** that accepts ~7 KB sigs + a precompile call in validation.

So a mainnet wallet still cannot be converted/migrated end-to-end today, and the
conversion doc's warning ("an ML-DSA wallet on mainnet today would read every
signature as invalid and lock its funds") is no longer true for the *precompile*
reason, but the *missing factory/bundler* reason still makes mainnet conversion
premature. Simple's mainnet `accountModel` stays `ecdsa-simple`.

## ✅ F6 — Full PQ ERC-4337 path PROVEN on Radius MAINNET (real funds)

**Status:** green · **Date:** 2026-12-10 · **Protocol:** radius-mldsa87 · **Chain:** `723487`

Answering "is the PQ account path really missing on mainnet, or did we miss
it?" — the answer is that **the factory was never a Radius artifact; it is our
own contract** (`contracts/testnet/MLDSAAccountFactory.sol`). Everything Radius
must provide is already live on mainnet (precompile + EntryPoint v0.7/v0.8), so
we deployed our factory to mainnet and ran the whole path end-to-end.

Reproduce: `FACTORY=0x5C44… npx tsx scripts/prove-pq-mainnet.mjs`

| step | result | tx / gas |
|------|--------|----------|
| Deploy `MLDSAAccountFactory(EntryPoint v0.7)` on mainnet | ✅ `0x5C44DfEEde9DFd58C49d9359F96449Fb618aB511` | `0x274a5bbb…aefe4d` · 850,823 gas |
| Compute counterfactual PQ SA from factory `getAddress()` | ✅ `0x4FcD4f6725cF8Ffb6a4B8A699341881876Caaea2` | — |
| Fund PQ SA: real ERC-20 SBC (via lighthouse) + native prefund | ✅ $0.001 SBC + 0.0035 RUSD | `0xf2772386…` |
| `EntryPoint.handleOps`: deploy SA via `initCode` + **ML-DSA-87 `validateUserOp`** + SBC transfer | ✅ 7 KB sig verified by mainnet precompile | `0xafcaa565…9057e3` · 965,239 gas |
| Verify: SA deployed (2,415 B code) + SBC moved out | ✅ $0.0005 moved, exact | — |

**Gas model proven:** on Radius an EOA's SBC folds into native RUSD, so a
faucet-funded EOA pays mainnet gas (no separate gas token). A **Smart Account**,
however, holds SBC as real ERC-20 (not folded) — so the PQ SA must be funded
with SBC from another SA (sponsored lighthouse send), while the submitter EOA
pays `handleOps` gas from its folded native. No public bundler is needed; we
self-submit `handleOps` (the submitter only delays/censors, never steals —
the ML-DSA sig is required to move funds).

**What this means:**
1. **Nothing was missing on Radius's side.** Precompile + EntryPoint v0.7/v0.8
   are live on mainnet; the only thing absent was *our* factory, which is a
   one-tx deploy in our control (now proven).
2. The conversion doc's gate ("don't convert mainnet wallets until the
   precompile is live") is lifted on the precompile reason — and now the
   migration *target* (an ML-DSA-87 SA that holds + moves SBC) is **proven on
   mainnet**, not just testnet.
3. The remaining product gap is operational, not cryptographic: a mainnet
   **public bundler** that accepts 7 KB sigs + precompile-in-validation (we
   bypass it with self-submitted `handleOps`), and wiring the PQ account model
   into the lighthouse/CLI for mainnet. Simple's default mainnet `accountModel`
   stays `ecdsa-simple` until that product work ships.

## ✅ F7 — Existing SBC paymaster sponsors PQ UserOps (GASLESS) on MAINNET

**Status:** green · **Date:** 2026-12-10 · **Protocol:** radius-mldsa87 · **Chain:** `723487`

The PQ account path reuses **all existing infra** — the same relay, bundler, and
SBC paymaster that sponsor ECDSA sends — with **no redeploy**. Proven live:

Reproduce: `npx tsx scripts/prove-pq-sponsored-mainnet.mjs`

| step | result |
|------|--------|
| Factory bound to the **relay's custom EntryPoint** `0xfA15…B04F` | ✅ `0x70f9EE3E6CA4797eb74FDeC167eB32C3f9E4dcb3` (850,871 gas) |
| PQ SA funded with **SBC only** (no native prefund) | ✅ `0x2F2182c677185301eE50ABcDB5E6532ff170339B` |
| `pm_getPaymasterData` via relay → existing paymaster sponsors | ✅ `0xeAe0528eCfa059D96421268dc8FaeC7DcAf5b9F0` |
| Relay calldata allowlist passes PQ `execute(SBC.transfer)` | ✅ `execute` selector `0xb61d27f6` is shared with SimpleAccount |
| **Bundler accepts precompile-in-validation + 7 KB sig** | ✅ accepted, userOpHash `0x62b8fa0a…` |
| `handleOps` lands, gas paid by paymaster | ✅ tx `0x643596da…`, success, SA deployed, **$0.0005 moved, 0 native used by the SA** |

**This resolves the headline open question** (ERC-7562 vs precompile-in-validation):
the Radius bundler at `api.aa.stablecoin.xyz` **permits a precompile `staticcall`
during `validateUserOp` and a ~7 KB signature.** PQ sends are therefore gasless
through exactly the pipeline we already run.

**Two requirements for the PQ factory/account (not infra changes):**
1. The factory must be constructed with the **custom EntryPoint the relay uses**
   (`0xfA15…B04F`), not canonical v0.7. (Our F6 factory used v0.7 and is
   incompatible with the relay bundler; F7's factory uses the custom EP.)
2. The **client** gas ceilings must allow PQ sizes — a first-deploy PQ UserOp
   needs `verificationGasLimit ≈ 1.6M` (createAccount ~633k + ML-DSA validate
   ~300k). The relay/bundler imposed no server-side cap, but
   `packages/core/src/send.ts` clamps to 600k (`GENERIC_GAS_CEILINGS`); PQ needs
   a higher PQ-specific ceiling. No paymaster/relay redeploy.

**What's left is product wiring, not protocol:** make the lighthouse faucet drip
and `/send` PQ-aware on mainnet (derive the ML-DSA SA, build/submit the sponsored
UserOp with PQ gas ceilings), and surface the PQ account model in CLI/extension.
The crypto, the paymaster, the relay, and the bundler are all proven.

## ✅ F8 — ML-DSA-44 and ML-DSA-65 are live too (addresses found in Radius docs)

**Status:** green · **Date:** 2026-12-10 · **Chains:** `72344` + `723487`

Radius documents all three precompiles (docs.radiustech.xyz → Reference → ML-DSA precompile), same address on both nets:

| Set | Address | pk / sig | Documented gas |
|-----|---------|----------|----------------|
| ML-DSA-44 | `0xD848510e37b683F272c9F78d059f04247b5aC376` | 1,312 / 2,420 B | 6,500 + 6/word |
| ML-DSA-65 | `0x955A26C0040dCE3bab432D7BA987aEE9db98a4DA` | 1,952 / 3,309 B | 9,000 + 6/word |
| ML-DSA-87 | `0xeC97cF6eE789a751B948eB92758a7cbA929E8F22` | 2,592 / 4,627 B | 13,500 + 6/word |

Battery per set, on **both** nets: 60 random valid + 60 random one-bit corruptions, a non-empty-context signature,
a cross-variant signature (87 sig sent to the 44/65 address), and every NIST ACVP pure + HashML-DSA vector →
**152/152 correct for each set on each net.** Resolves the "ask Radius for the 44/65 addresses" item below.

## ✅ F9 — Conformance: NIST ACVP vectors + 829-case differential stress (both nets)

**Status:** green · **Date:** 2026-12-10

- **NIST ACVP** (usnistgov/ACVP-Server @ `c719d09`, ML-DSA-87 sigVer + keyGen): the precompile matched NIST on
  30/30 external vectors on both nets — every context-bearing and HashML-DSA vector is correctly rejected (the
  precompile is pure ML-DSA, empty context). `@noble/post-quantum@0.4.1` passes **55/55** (sigVer external +
  internal, keyGen) — pass the context positionally (`verify(pk, msg, sig, ctx)`); an options object is ignored.
- **Differential stress** (precompile on testnet + mainnet vs. a reference verifier): 400 random valid, 400 random
  bit-flips anywhere in pk/sig/msg, messages 0 B → 64 KB, context strings, deterministic vs hedged signing,
  all-zero/all-0xff keys and sigs, z forced out of range, and **6 malformed hint encodings** (non-zero padding,
  count > ω, decreasing counts, swapped/duplicate indices) → **829/829 agree, 0 disagreements.** No signature
  malleability observed.
- **Interop:** same 32-byte seed → identical ML-DSA-87 public key in noble (JS) and dilithium-py (Python); each
  verifies the other's signatures. A future library swap will not strand funds.
- Gotcha for anyone using `dilithium-py` server-side: its `verify` is **not thread-safe** (false "invalid" under
  concurrent threads; serial re-verify is correct).

## ✅ F10 — Gas model: bytes, not crypto, set the price

**Status:** green · **Date:** 2026-12-10 · **Chain:** testnet `72344`

- Inside a contract the ML-DSA-87 precompile costs **~17.4k gas** (16k + ~1 gas/message byte incl. call
  overhead) — **identical for valid, forged, malformed-hint, wrong-key and all-zero-key inputs** (no gas side
  channel). Same numbers on mainnet.
- Radius enforces the **EIP-7623 calldata floor** (~40 gas per non-zero byte): `eth_call` below it fails with
  `gas floor (N) exceeds the gas limit`. A 7.2 KB `pk‖sig` alone pins a verification at ~308k — that floor *is*
  the "~312k per transfer" everyone measured; the precompile is ~6% of it.
- **Storing the public key once as contract code** (SSTORE2 / `EXTCODECOPY`, 5.4k to load) instead of shipping it
  in every op: **311,200 → 207,300 gas (−33%)** per verification
  ([key in calldata](https://testnet.radiustech.xyz/tx/0x603e276ebd37c1ffce2f6a71c323e5f5105dd924b70112a51e014742b89dc30f) ·
  [key stored](https://testnet.radiustech.xyz/tx/0x42651151ee7438df2c354bc945e46269e9a5f4bbd68ac06a467f5b9c969ebc7a)). Radius's docs recommend
  the same. The F2 note "storing the key would cost more" is not borne out.
- **Batching doesn't amortize:** 8 and 24 ML-DSA UserOps in one `handleOps` cost ~300k *per op*
  ([8 ops](https://testnet.radiustech.xyz/tx/0xa6f8adc8098da0e08103ce8048d0aefa63cd6330a9d68e5ea020b5c0fc58f243) ·
  [24 ops, 186 KB tx](https://testnet.radiustech.xyz/tx/0x1b7cd56519ccff57bba3d25963ef77fe7604d7cadaff5d5fbfce170c8f4b3354)). Radius accepted
  the 186 KB transaction (above the common 128 KB node limit).
- **Throughput:** 20 back-to-back ML-DSA txs from one EOA confirmed ~100 ms apart, one per block, 1.8 s first →
  last. The limit hit first was the public RPC's **HTTP 429** rate limit, not the chain.
- A SBC `transfer` executed from a contract needs **>80k** gas on Radius (~85–100k) — size `callGasLimit` accordingly.

## ✅ F11 — Edge behaviour & safety properties of the precompile

**Status:** green · **Date:** 2026-12-10 · **Chains:** both (run as simulated contract creations — no deploys)

| Probe | Result |
|---|---|
| STATICCALL with too little gas | call fails, **no return data** — never a false "valid" (contracts must require 32-byte output, as `MLDSAAccount` does) |
| CALL / DELEGATECALL instead of STATICCALL | same verdicts |
| pk‖sig‖msg boundary shifted by 1 byte | rejected |
| Same UserOp on testnet vs mainnet | different `userOpHash` on both EntryPoints (`0x0000…da032`, `0xfA15…B04F`) → a testnet signature is rejected on mainnet even with the same mnemonic/key/SA address |
| `eth_call` state overrides | **ignored** by Radius RPC (bundler simulators that inject code/balances via overrides won't work) |
| `debug_traceCall`, `eth_supportedEntryPoints` | not supported (both nets) — standard ERC-7562 tracing bundlers can't run against the public RPC |

## ⚠️ F12 — `MLDSAAccount` (v1) properties worth knowing

**Status:** amber · **Date:** 2026-12-10

1. **AA21 masks signature errors.** `validateUserOp` pays `missingAccountFunds` only on a *valid* signature, so a
   bad signature on a self-funded op reports `AA21 didn't pay prefund`, not `AA24` (reproduced on a funded account
   against the relay EntryPoint). Rejections are still correct; only the code is misleading. Sponsored ops
   (paymaster pays) are unaffected.
2. **Not upgradeable.** Existing PQ SAs can never gain ERC-1271, key rotation or a cheaper key layout — any
   improvement means a new SA and moving funds.
3. **No ERC-1271** → the x402 courier (0.9.16). Funds parked in the courier EOA are protected by **ECDSA only**,
   i.e. outside the post-quantum guarantee. F13 shows the PQ SA can sign EIP-3009 itself.
4. **No key rotation / recovery.**

## ✅ F13 — MLDSAAccountV2 proven on testnet: cheaper, ERC-1271 x402, in-place migration

**Status:** green · **Date:** 2026-12-10 · **Chain:** testnet `72344` · all via the relay EntryPoint `0xfA15…B04F`

An account built from F10–F12 (any of 44/65/87; key stored once as code; prefund paid even on a bad signature so
EntryPoint reports AA24; ERC-1271 with the signature bound to `hash ‖ account ‖ chainId`; UUPS-compatible):

| Test | Result | tx |
|---|---|---|
| ML-DSA-44 wallet, first transfer | 262,318 gas (−24% vs ~344k) | [tx](https://testnet.radiustech.xyz/tx/0xac7745c0eed907b3822731c483f39f15ccaf57f0de2bed21d7a4d6af01f91897) |
| ML-DSA-65 wallet, first transfer | 280,090 gas (−19%) | [tx](https://testnet.radiustech.xyz/tx/0xfa154abcb611a297f67ab02d0bb5b5609ff6125b6aeedae6da0c5987e5c6c090) |
| ML-DSA-87 wallet (key stored), first transfer | 306,761 gas (−11%) | [tx](https://testnet.radiustech.xyz/tx/0xec04c9900a9d34effaa2b300f3b3450ccb98cfa342d6f4c314e2fd8b7d4f6d0d) |
| Bit-flipped signature, each set | `AA24 signature error` | eth_call |
| **PQ SA pays via EIP-3009 + ERC-1271** (relayer submits `transferWithAuthorization(…, bytes sig)`; SA pays no gas, no UserOp) | payee +$0.001 | [tx](https://testnet.radiustech.xyz/tx/0x55f51615018b1072ca276a5d40b282891a6469e74d07dac2c5612ed23a8db26b) |
| SBC rejects: changed amount / sig bound to another account / expired / replay | `invalid signature` / `invalid signature` / `authorization is expired` / `authorization is used` | eth_call |
| **Migration:** SA from the production ECDSA factory `0x7d8f…0b03` (byte-identical on both nets) used with ECDSA … | works | [tx](https://testnet.radiustech.xyz/tx/0x61ee1511b31b907ad07d5984f442b013e9d37895ba50bf65179f0921ddab3e43) |
| … one ECDSA-signed UserOp: `execute(self, upgradeToAndCall(V2, initMLDSA(pk44)))` | same address, same funds, key stored | [tx](https://testnet.radiustech.xyz/tx/0xf938a1f38252bbb9793194a67e902035e28eef70e5c5896bec1d4a2e78472b63) |
| … afterwards the old ECDSA key: signs a UserOp / calls `execute` / upgrades back | `AA24` / `not entrypoint` / `only self via proxy` | eth_call |
| … the new ML-DSA key moves funds from the same SA | works (207,939 gas) | [tx](https://testnet.radiustech.xyz/tx/0x80a313ee99357ee53296bcdb447307a7b5f63157f0ae943bd158d2b53ef1d91d) |

So every existing **ECDSA** mainnet SimpleAccount (UUPS) can become post-quantum **in place** with one signature —
no new address, no fund movement. Also proven: a hybrid ECDSA+ML-DSA account (both required) with ML-DSA key
rotation ([send](https://testnet.radiustech.xyz/tx/0x1f4fc91d128e907819e801d6acf433ff42a11094422ea2b5f117797ea1c548a8) ·
[rotate](https://testnet.radiustech.xyz/tx/0xcce7bb16729291cfade31f7d4c6cae8147e7b678c8ab59965e363f80d91f9ac6)).

**Re-proved end to end from this repo's TypeScript** (`scripts/prove-pq-v2-testnet.mjs`, ML-DSA-44, 10/11 — the one
miss is F15): implementation `0xDB23c12fa34F53F543da9b8B550C4EF673922F2b`, factory
`0xDad4587D15EF42e849c08282d7bDC6C16353b0F9`.

| Test | Result | tx |
|---|---|---|
| New SA deployed by its **first UserOp's initCode** (factory `createAccount`) + send | UserOp success, 705,961 gas | [tx](https://testnet.radiustech.xyz/tx/0x4790c9c822674dfff1d6fc5e8fce6d6c321c589e761b3959f4e8f36d13dbaed2) |
| Steady-state send (UserOp `signature` = 2,420 B ML-DSA only) | **207,909 gas** (UserOp 169,115) — ~40% under v1's ~344k | [tx](https://testnet.radiustech.xyz/tx/0xed5237d386212db49afe94d34e68977bad6247e6a5feb3b479884cc9e559b5ee) |
| Bit-flipped signature | `AA24 signature error` | eth_call |
| `createPqTypedDataSigner` → `transferWithAuthorization(…, bytes)` relayed directly to SBC | merchant +$0.001 | [tx](https://testnet.radiustech.xyz/tx/0x855e49d737d30b69dcba776bb56f13df45c2832d9905a22533cc9abd76a1c676) |
| Production-factory ECDSA SA → in-place upgrade → old key `AA24` / new ML-DSA key sends | all as above | [upgrade](https://testnet.radiustech.xyz/tx/0xf5ff2f6fa96925de397ea776539898c6aa50a9252057fd0ae8fe97106d0bc265) · [send](https://testnet.radiustech.xyz/tx/0x3736b3df673a95cd4e6a13b74bbd453075d729f3ad08fcfe0fda7c45321d1ea4) |

## 📊 F14 — Mainnet PQ health, first ~4 h after the factory went live

**Status:** info · **Date:** 2026-12-10 · read-only scan of `AccountCreated` (factory `0x6bD3…5CB8`) and
`UserOperationEvent` (EntryPoint `0xfA15…B04F`)

- **305** ML-DSA SAs created, **1,291** UserOps, median ~492k gas per sponsored op (PVG 300k included).
- **43 failed (3.3%)**, across 12 SAs: 31 × `ERC20: transfer amount exceeds balance` (sponsored even though they
  could not succeed — a pre-flight balance check in relay/CLI would save the paymaster the gas) and 12 ×
  out-of-gas `executeBatch` (fixed since by #200).
- Paymaster spend 0.79 RUSD total, 0.034 on the failed ops.

## ⚠️ F15 — Radius's hosted x402 facilitator rejects smart-account (ERC-1271) signatures that SBC accepts

**Status:** blocker for courier-free PQ x402 via the hosted facilitator · **Date:** 2026-12-11 · **Chain:** testnet `72344`

The V2 SA from F13 signed one EIP-3009 `TransferWithAuthorization` (2,420-byte ML-DSA-44 signature, ERC-1271) and
posted it to `https://facilitator.testnet.radiustech.xyz`:

- `/verify` with the amount changed → `isValid:false, "Invalid signature"` (correct).
- `/verify` with the **unchanged** payload → `isValid:false, "Invalid signature"`, `payer` = the SA.
- The **same signature and authorization**, submitted straight to SBC as `transferWithAuthorization(…, bytes)`,
  settled: [tx](https://testnet.radiustech.xyz/tx/0x855e49d737d30b69dcba776bb56f13df45c2832d9905a22533cc9abd76a1c676).

So the signature is valid on-chain; the hosted facilitator only validates EOA (65-byte `v,r,s`) signatures, matching its
docs. Until it calls `isValidSignature` (as open-source `@x402/evm` 2.32 already does for non-65-byte signatures), a PQ
wallet paying x402 through Radius's facilitator still needs an ECDSA courier — or the merchant/relayer self-settles as above.

## Pending

- Wire mainnet lighthouse drips + `/send` to the PQ account model (PQ gas
  ceilings; reuse the existing paymaster/relay/bundler — proven in F7).
- Replace Anvil0 dogfood faucet with lighthouse `--env test` once sendDrip is
  PQ-aware (relay secret set; ECDSA drip still wrong model for ML-DSA SAs).
- Ask Radius: intentional that mainnet already exposes the precompile? Roadmap
  for a mainnet `MLDSAAccountFactory` + public bundler that accepts ~7KB sigs?
- **Update the conversion doc's mainnet status row** (`How to convert pre-ML-DSA-87
  wallets to PQ-ready`, Dec 9) — precompile is live on mainnet as of Dec 10.
- ~~Ask Radius for the ML-DSA-44 / ML-DSA-65 precompile addresses~~ — documented; see F8.
- Testnet: the PQ `handleOps` submitter is Anvil account #0 (its key is public) and was down to ~0.003 RUSD;
  `relay-test` returns a userOpHash for valid **and** bad-signature ops on existing SAs but never lands them, and
  rejects first-deploy ops with `AA13`.
- **Ask Radius: ERC-1271 (`bytes` signature) support in the hosted x402 facilitator** — confirmed missing on testnet
  (F15): it rejects a PQ SA signature that SBC itself settles. `@x402/evm` 2.32 already handles this path.

Shipped 2026-12-09: #193 PQ swarm CLI · #194 Anvil submitter fallback ·
#195 free `/report` on api-test (`X402_ENABLED=false`).
