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
