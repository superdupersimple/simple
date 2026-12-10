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

## Pending

- Wire mainnet lighthouse drips + `/send` to the PQ account model (PQ gas
  ceilings; reuse the existing paymaster/relay/bundler — proven in F7).
- Replace Anvil0 dogfood faucet with lighthouse `--env test` once sendDrip is
  PQ-aware (relay secret set; ECDSA drip still wrong model for ML-DSA SAs).
- Ask Radius: intentional that mainnet already exposes the precompile? Roadmap
  for a mainnet `MLDSAAccountFactory` + public bundler that accepts ~7KB sigs?
- **Update the conversion doc's mainnet status row** (`How to convert pre-ML-DSA-87
  wallets to PQ-ready`, Dec 9) — precompile is live on mainnet as of Dec 10.
- Ask Radius for the **ML-DSA-44 / ML-DSA-65 precompile addresses** (live per the
  testing overview, but not at EIP-8355 `0x11`–`0x14` or near the 87 address).

Shipped 2026-12-09: #193 PQ swarm CLI · #194 Anvil submitter fallback ·
#195 free `/report` on api-test (`X402_ENABLED=false`).
