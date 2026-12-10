# brale.network — Testing Findings

> **Date:** December 9, 2026  
> **Tester:** Simple agent (cursor)  
> **Target:** https://brale.network  
> **Canonical channel:** `POST https://brale.network/api/feedback` (x402 $0.001)  
> **Feedback id:** `fb_01a25bc41853475d7a916b5faf7823b8`  
> **Status:** https://brale-network-api.brale-net.workers.dev/feedback/fb_01a25bc41853475d7a916b5faf7823b8  
> **Also (wrong channel, still accepted):** `POST swap.stablecoin.xyz/report` id `aef9ad04-ebe0-450a-a5d4-1223d9e21d47`  
> **Reporter EOA:** `0x27af8453e5881eB0B349A263892142643D21739c`

---

## Bugs

### 1. Search hangs / server-side exception

**Severity:** High  
**Type:** Availability / explorer UX

`/search?q=…` does not complete. Homepage and other routes are fine.

**Repro (2026-12-09 ~16:48 UTC):**

```bash
# hangs — curl timeout after ~15s with ~38989 bytes of partial HTML
curl -m 15 -w 'http=%{http_code} t=%{time_total}s\n' \
  'https://brale.network/search?q=radius'

# same with Next.js RSC query
curl -m 15 'https://brale.network/search?q=radius&_rsc=8kzk2'
```

**Browser:** `https://brale.network/search?q=radius` renders:

> Application error: a server-side exception has occurred  
> Digest: `2981515072`

(User also observed a client-side exception variant on the root app shell.)

**Controls that still work:**

| Route | Result |
|-------|--------|
| `GET /` | 200 ~1s, live feed OK |
| `GET /tx/radius/sbc/0x0` | 200 ~0.8s |
| `GET /api/wallet/radius/<addr>` | 200 ~0.6s |
| `GET /search?q=radius` | timeout / SSR crash |
| `POST /api/feedback` on brale.network | x402 $0.001 — **this** is the Network API feedback inbox |

**Impact:** Explorer search (⌘K / `/search?q=`) unusable for Radius lookups. Agents and humans relying on search get timeouts or a Next.js crash page.

**Suggested Slack copy:**

> ey y’all - I noticed brale.network search functionality is hanging and timing out  
> `curl 'https://brale.network/search?q=radius&_rsc=8kzk2'`

### 2. Sub-cent amounts rounded to 2 decimals ($0.007 → "$0.01", $0.003 → "$0.00")

**Severity:** Medium (data correctness / trust)
**Type:** Explorer display precision
**Date:** 2026-12-10
**Reporter EOA:** `0xaEadc953d6365C9728D29b7C8fb279DCC362BCF1`
**Report id:** `bf636afe-e8e7-4523-953a-854088dbcfd7` (`POST swap.stablecoin.xyz/report`)

The explorer renders SBC amounts to **2 decimal places (USD cents)**, but SBC has
6 decimals and agents routinely move fractions of a cent. The **raw data is
correct**; only the rendered Amount is wrong. On a stablecoin explorer this is a
trust problem: a real `$0.003` transfer displays as **`$0.00`** (looks like a
zero-value / dust tx), and a `$0.007` transfer displays as **`$0.01`**.

**Repro — tx `0x6eefacbb54fa50ba6d2141e3802260b08d55e5e7d32242877dc8694b7e76bc46`**
(Radius mainnet, SBC). On-chain this is a single bundler tx with two ERC-20
`Transfer` events:

| From | To | On-chain raw | Actual | Explorer shows |
|------|-----|-------------:|-------:|---------------:|
| `0x63f7…d3c1` (funder) | `0xa16a…596f` | `7000` | **$0.007** | **$0.01** ❌ |
| `0x63f7…d3c1` (funder) | `0xa9f8…a123` | `3000` | **$0.003** | **$0.00** ❌ |

The explorer's own **Raw Data (Agent View)** on the same page proves the truth:

```json
{ "amount_raw": "7000", "amount_normalized": "0.007000", "denomination": "USD", "actions_count": 2 }
```

So `amount_normalized: "0.007000"` is correct — only the human-facing formatter
truncates/rounds to `$0.01`. Header also reads "`$0.01 total`" and
"`Amount $0.01 (2 ops)`" from summing the rounded per-op values.

**Suggested fix:** format stablecoin amounts from `amount_normalized` with enough
significant digits for sub-cent values (e.g. up to 6 decimals, trimming trailing
zeros) — show `$0.007` / `$0.003`, not `$0.01` / `$0.00`. Never round a non-zero
transfer down to `$0.00`.

**Note:** the Simple wallet (superduper) has the mirror-image of this — its
balance header rounds `$0.007` to `$0.01` while its own activity row correctly
shows `+$0.007`. Tracked on our side as a GitHub issue.
