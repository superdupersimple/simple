# Radius 30k TPS probe — direct SBC path

**Question:** can Radius include ~30,000 SBC transfers per second?

**Metric:** on-chain **inclusions per wall-clock second** — *not* submit rate, and
*not* ERC-4337 UserOps. This probe deliberately strips Simple's relay /
paymaster / bundler layer (which tops out ~4.5 UserOps/s, see
`docs/radius-feedback.md` §"Scale Test Results") and measures the chain + RPC
directly.

Harness: [`tests/swarm/radius-tps.ts`](../tests/swarm/radius-tps.ts).

---

## Design

1. **Wallet pool** — BIP-39 HD-derive N plain EOAs from one seed
   (`deriveKeys(mnemonic, offset+i)`), persisted to `/tmp/radius-tps-seed/`.
2. **Fund** — a parent EOA sends SBC to each child via direct legacy
   `SBC.transfer` (SBC *is* gas on Radius via Turnstile, so one token covers
   both the dust value and gas). For very large N, run multiple funder
   processes with disjoint `--offset` ranges.
3. **Pre-sign** — for each child, pre-sign a queue of legacy
   `SBC.transfer(peer, 1 raw)` txs with sequential nonces (ring topology).
   Signing is CPU-bound, so it happens *before* the timed window — the blast is
   pure network I/O.
4. **Open-loop blast** — a dispatcher fires pre-signed raw txs via
   `eth_sendRawTransaction` at a ramping target TPS (`--schedule tps:sec,...`),
   round-robin across children (preserving per-child nonce order), with an
   in-flight backpressure cap.
5. **Inclusion scanner** — see below.
6. **Sweep** — best-effort return of child SBC to the parent; sub-dust
   (<$0.001) is written off.

### Telemetry (`/tmp/radius-tps-<runId>/`)

- `events.jsonl` — every submit: `{ok, txHash|code|error, eoa, tSubmitMs, phase, tps}`
- `inclusions.jsonl` — per-second inclusion deltas from nonce advancement
- `gauges.jsonl` — 1 Hz: `{submitAcceptedPerS, submitRejectedPerS, inclusionPerS, inflight, codes}`
- `summary.json` — peak sustained inclusion TPS (5s/10s windows), submit +
  inclusion-lag percentiles, %included-of-accepted, first failure mode, codes.

**Pass:** ≥30,000 inclusions/s sustained over ≥10s, ≥95% of submitted included.

---

## Key finding: how you measure inclusions on Radius

The obvious approach — scan each block and count our txs — **does not work on
Radius.** Direct RPC probing (`rpc.radiustech.xyz`) shows:

- **Block cadence ≈ 1,150 blocks/second.** `eth_blockNumber` advances by
  ~1,150 per wall-second even with zero activity (empty blocks minted
  continuously). Block time ≈ **0.87 ms**.
- **Block number is a huge, non-sequential counter** (~`1.8e12`), not a small
  height. `latest` block: `number: 0x1a2636…`, `transactions: []`, `gasUsed:
  0`.

Scanning block-by-block would need ~1,150 `eth_getBlockByNumber` round trips
per wall-second just to observe — infeasible and self-saturating.

**Solution adopted:** measure inclusions as the sum of per-agent **nonce
advancement** (`latest nonce − start nonce`), polled via **batched JSON-RPC**
(Radius supports JSON-RPC batch arrays — confirmed). Thousands of nonces per
HTTP round trip; a mined tx is exactly one nonce step, so this is an *exact*
inclusion count at negligible observer cost. Inclusion lag is estimated from a
bounded receipt sample.

---

## Results so far

### DRY calibration (no spend) — ✅

Validates the full pipeline against live Radius read endpoints without
submitting: HD derivation, legacy tx signing (**2,200 txs signed in 0.4 s**,
~5,500/s on one core), `eth_gasPrice` (~1.18 gwei), `eth_blockNumber`,
`eth_getTransactionCount`, batch RPC, and all telemetry/summary files.

```bash
npx tsx tests/swarm/radius-tps.ts --agents 50 --schedule 100:2,1000:2
```

### LIVE submit calibration (zero spend, unfunded EOAs) — ✅ and revealing

Submitting real signed txs from **unfunded** EOAs (`--live --no-fund`) exercises
the live submit path and RPC behavior at no cost (txs can't be included —
no gas — so inclusions stay 0, which the nonce-scanner correctly reports):

```bash
PARENT_KEY=0x…01 npx tsx tests/swarm/radius-tps.ts --live --no-fund \
  --agents 40 --schedule 100:3,500:3,2000:3
```

| Observation | Value |
|---|---|
| Peak submit rate, **single client/process** | **~149 tx/s** before saturation |
| Submit latency under load | p50 123 ms · p95 2.5 s · p99 3.9 s |
| First failure code | `-33009` (first tx per unfunded EOA) |
| Behavior at high in-flight (~4,000) | public RPC gateway returns **HTML error pages** (load-shedding), then a reject storm |
| Inclusions | 0 (expected — unfunded) |

**Bottlenecks hit first (before the chain):**

1. **Single-client submit ceiling ≈ 150 tx/s.** One Node process against one
   RPC host saturates on HTTP concurrency / socket limits around 150 submits/s;
   pushing the target higher just grows the in-flight queue and collapses
   throughput. To approach 30k you need **~200+ parallel client machines**, each
   owning a disjoint `--offset` range of one shared seed.
2. **Public RPC gateway sheds load.** Under a burst of a few thousand in-flight
   requests, `rpc.radiustech.xyz` returned HTML (429/503-class) rather than
   JSON. A 30k-TPS attempt **requires a dedicated, rate-limit-lifted RPC
   endpoint** coordinated with Radius — the public gateway will not serve it.
3. **Submit-accept ≠ inclusion.** The node returned a tx hash for txs from
   EOAs with no gas. `eth_sendRawTransaction` success is a mempool admit, not an
   inclusion — confirming why the headline metric must be nonce advancement.

### LIVE funded micro-run — the decisive gas finding

Funding 6 children with real SBC and blasting produced **0 inclusions** even
though every child held SBC. Isolating one child surfaced the gate:

```
eth_sendRawTransaction → code -33009 "Exec Failed":
  "lack of funds (0) for max fee (147899822400000)"
```

Confirmed on-chain:

- **An SBC `transfer` on Radius costs ~121k gas** (`gasUsed 0x1d7d0 = 120,784`)
  — ~2.3× a vanilla ERC20 transfer (Turnstile gas machinery). Below ~130k it
  **reverts out-of-gas while still advancing the nonce and burning gas**. The
  harness default is now 150k.
- **A Radius EOA pays gas from a real native RUSD balance, which a raw
  `SBC.transfer` does NOT provision.** The funded children had SBC (ERC20) but
  native gas balance 0 → every direct tx was rejected `lack of funds (0)`.
- **`eth_getBalance` is misleading here:** it returned the SBC-equivalent
  (`0.0015`) for a child while the gas pre-check saw `0`. Do not use
  `eth_getBalance` to decide whether an EOA can pay gas.
- **Proven fix:** sending a child **0.0003 native RUSD** (a plain value tx)
  immediately unblocked it — its nonce advanced and it sent SBC normally. So the
  parent could send all along only because *its* SBC arrived via the
  AA/Turnstile (relay) path, which provisioned native gas; children funded by a
  raw transfer did not.

**Implication for the probe:** you cannot bootstrap a gas-paying EOA fleet with
`SBC.transfer` alone. A real direct-path 30k test must **provision native RUSD
to every blaster EOA** (value transfers from a native-funded parent, or a
documented SBC→native conversion), *then* blast. The harness funding step
should send native RUSD, not SBC, to children — tracked as a follow-up.

### The 30k attempt — gated on ops (not yet run)

A full funded ramp to 30k is intentionally **not** executed from one dev box.
Per the findings above it requires, as prerequisites:

- a **dedicated / rate-limit-lifted Radius RPC** (the public gateway sheds load);
- **native RUSD on every blaster EOA** (raw `SBC.transfer` doesn't provision
  gas — see the gas finding above);
- a **gas budget** — at ~$0.0002/tx, 30k TPS × 10 s ≈ 300k txs ≈ **~$60 of
  SBC gas** per run;
- **client fan-out** — ~200+ machines sharing one `--seed`, partitioned by
  `--offset`, since one client caps at ~150 submits/s.

Command (per machine, once the above are in place):

```bash
PARENT_KEY=0x<funded> npx tsx tests/swarm/radius-tps.ts --live \
  --seed /shared/seed.json --offset <machineIndex*150> --agents 150 \
  --schedule 5000:20,10000:20,20000:20,30000:20
```

Aggregate `summary.json` across machines: sum the per-machine inclusion TPS over
a common 10 s window.

---

## Out of scope

- Lighthouse / relay / paymaster UserOp throughput (that's `pq-blast.ts` /
  `blast.ts`; capped ~4.5 UserOps/s by the bundler, not the chain).
- PQ ML-DSA-87 UserOps (7 KB sigs — a separate probe).
- Marketing TPS claims. This measures what *we* can reproduce and log.
