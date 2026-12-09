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

## Pending

- Replace Anvil0 dogfood faucet with lighthouse `--env test` once sendDrip is
  PQ-aware (relay secret set; ECDSA drip still wrong model for ML-DSA SAs).

Shipped 2026-12-09: #193 PQ swarm CLI · #194 Anvil submitter fallback ·
#195 free `/report` on api-test (`X402_ENABLED=false`).
