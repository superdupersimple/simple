# Historical — Radius ML-DSA-87 scale results

Archived from README during Base cutover. Not part of the Base product.

### Post-quantum (ML-DSA-87) scale — historical (prior Radius deployment)

> Historical. Post-quantum ML-DSA-87 wallets were a Radius-only capability and
> are **not** part of the Base product (Base has no PQ precompile). Kept here as
> a record of what the prior deployment demonstrated.

Same fund-recycling methodology, but every agent was a **ML-DSA-87 (FIPS-204)
post-quantum smart account** and every UserOp carried a ~7.2 KB PQ signature
(`publicKey‖sig`). All gas was paymaster-sponsored; the circulating SBC was
recycled back to the parent (on-chain conservation verified exactly after each
run).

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

