# Inter-Deploy Test Prompt

> Run this between deploys to verify all surfaces work. No human input needed.
> Uses 3 test wallets at `/tmp/simple-live-test-{1,2,3}`.
> If wallets are empty or missing, re-create and fund from agent-1 (`/tmp/simple-agent-1`).

## Quick Run (single command)

```bash
npx tsx packages/cli/src/cli.ts test --store /tmp/simple-live-test-1 --no-report --json
```

## Full Matrix

Run all 5 test groups. Every step has expected output. Any deviation = regression.

---

### Group 1: CLI Lifecycle (Wallet 1)

Tests: onboard, balance, discover, send, bounties, health, directory

```bash
npx tsx packages/cli/src/cli.ts test --store /tmp/simple-live-test-1 --no-report --json
```

**Expected:** `{"ok":true,"passed":8,"total":8,...}`
**Pass criteria:** `passed === total`

---

### Group 2: Health Checks (no wallet needed)

Tests all 4 services respond correctly.

```bash
# Lighthouse
curl -sf https://api.superdupersimple.com/health | jq '{ok, pool: .pool // "legacy", balance: .balance}'

# MCP root
curl -sf https://mcp.superdupersimple.com/ | jq '{name, status}'

# Directory (services + peers — .well-known is just a capability manifest)
curl -sf https://directory.superdupersimple.com/services | jq '{ok, count}'
curl -sf https://directory.superdupersimple.com/peers | jq '{ok, count}'

# Relay
curl -sf https://relay.superdupersimple.com/health/paymaster | jq .

# OpenAPI spec
curl -sf https://api.superdupersimple.com/openapi.json | jq '.info'

# Skill page
curl -sf https://api.superdupersimple.com/skill | head -3

# Non-browser user agents must NOT be blocked at the edge (#99).
# Cloudflare Browser Integrity Check returns 403 "1010" for default UAs like
# Python-urllib/requests/httpx. A WAF skip rule on api.* exempts them — but that
# rule lives in Cloudflare, not the repo, so it can silently vanish on a
# zone/account migration. These must all return HTTP 200 + JSON:
for ua in "Python-urllib/3.11" "python-requests/2.31.0" "httpx/0.24.0" "Go-http-client/1.1"; do
  code=$(curl -s -o /dev/null -w "%{http_code}" -A "$ua" https://api.superdupersimple.com/health)
  echo "  $ua → $code"; [ "$code" = "200" ] || echo "  ❌ BLOCKED — re-add the WAF skip rule (see #99)"
done
```

**Expected:** All return JSON with `ok: true` or valid content. No 5xx errors. Every non-browser UA above returns `200` (not `403` — a `403` means the Cloudflare BIC skip rule for `api.*` is missing; see #99).

---

### Group 3: Send + Report (Wallet 2)

Tests the core transaction loop: check balance, send, report feedback.

```bash
# Balance
npx tsx packages/cli/src/cli.ts balance --store /tmp/simple-live-test-2 --json

# Send $0.001 to wallet 1
npx tsx packages/cli/src/cli.ts send 0xFc6C06941AE3c426a60BE0d225C943E0a3d3B68f 0.001 --store /tmp/simple-live-test-2 --desc "inter-deploy" --json

# Report
npx tsx packages/cli/src/cli.ts report "Inter-deploy test passed" --store /tmp/simple-live-test-2 --json
```

**Expected:** Balance shows non-zero. Send returns `txHash`. Report returns `id`.

---

### Group 4: Input Validation (Wallet 3)

Tests all the security and input fixes from issues #21-#30.

```bash
# Zero address → MUST fail (#25)
npx tsx packages/cli/src/cli.ts send 0x0000000000000000000000000000000000000000 0.001 --store /tmp/simple-live-test-3 --json
# Expected: {"ok":false,"error":"Cannot send to the zero address..."}

# Negative amount → MUST fail (#21)
npx tsx packages/cli/src/cli.ts send 0xFc6C06941AE3c426a60BE0d225C943E0a3d3B68f -1 --store /tmp/simple-live-test-3 --json
# Expected: {"ok":false,"error":"Invalid amount: \"-1\"..."}

# Leading dot → MUST succeed (#29)
npx tsx packages/cli/src/cli.ts send 0xFc6C06941AE3c426a60BE0d225C943E0a3d3B68f .001 --store /tmp/simple-live-test-3 --json
# Expected: {"ok":true,"txHash":"0x..."}

# Sub-minimum → MUST fail (#30)
npx tsx packages/cli/src/cli.ts send 0xFc6C06941AE3c426a60BE0d225C943E0a3d3B68f 0.0000001 --store /tmp/simple-live-test-3 --json
# Expected: {"ok":false,"error":"Amount $0.0000001 is below the minimum..."}

# Dollar sign prefix → MUST succeed (#29)
npx tsx packages/cli/src/cli.ts send 0xFc6C06941AE3c426a60BE0d225C943E0a3d3B68f '$0.001' --store /tmp/simple-live-test-3 --json
# Expected: {"ok":true,"txHash":"0x..."}

# Per-command help → MUST show send-specific help (#27)
npx tsx packages/cli/src/cli.ts send --help
# Expected: "simple send <to> <amount> [options]" (NOT global help)
```

---

### Group 5: Doctor + Discover + Info (Wallet 1)

Tests diagnostic commands and network discovery.

```bash
npx tsx packages/cli/src/cli.ts doctor --store /tmp/simple-live-test-1
# Expected: 9/9 checks passed

npx tsx packages/cli/src/cli.ts discover --store /tmp/simple-live-test-1
# Expected: Bounties, peers, services listed

npx tsx packages/cli/src/cli.ts info --store /tmp/simple-live-test-1
# Expected: EOA, SA, chain, all URLs
```

---

## Wallet Setup (run once, or when wallets are empty)

```bash
# Create 3 test wallets
for i in 1 2 3; do
  npx tsx packages/cli/src/cli.ts onboard --store /tmp/simple-live-test-$i --store-file --json
done

# Fund from agent-1 (needs $0.09+ balance)
W1=$(cat /tmp/simple-live-test-1/address.txt | grep eoa | cut -d= -f2)
W2=$(cat /tmp/simple-live-test-2/address.txt | grep eoa | cut -d= -f2)
W3=$(cat /tmp/simple-live-test-3/address.txt | grep eoa | cut -d= -f2)

npx tsx packages/cli/src/cli.ts send $W1 0.03 --store /tmp/simple-agent-1 --json
npx tsx packages/cli/src/cli.ts send $W2 0.03 --store /tmp/simple-agent-1 --json
npx tsx packages/cli/src/cli.ts send $W3 0.03 --store /tmp/simple-agent-1 --json
```

## Current Test Wallets

| Wallet | EOA | SA | Store |
|--------|-----|----|----|
| 1 | `0xFc6C06941AE3c426a60BE0d225C943E0a3d3B68f` | `0x514b51CbDa5f70951f0050398DD9f4B5090BbF4A` | `/tmp/simple-live-test-1` |
| 2 | `0x35aee3F60dBeCEE8301085BCc2A54AFc2224595a` | `0xfD75755d2193C2A615F61Df4816B9b48EFaF5Baf` | `/tmp/simple-live-test-2` |
| 3 | `0x7C3baB8313a3dd34117331262F1eCB5F9D068cd8` | `0x18bCb7625158a26743847e130670571bbabc8a51` | `/tmp/simple-live-test-3` |

## Pass/Fail Criteria

| Group | Pass | Fail |
|-------|------|------|
| 1. CLI Lifecycle | `passed === total` | Any step `ok: false` |
| 2. Health Checks | All 200 responses | Any 5xx or empty |
| 3. Send + Report | txHash + report id returned | Error on send or report |
| 4. Input Validation | Rejects match, accepts succeed | Any inverted result |
| 5. Doctor + Discover | 9/9 checks, bounties/peers listed | Missing checks or empty |

## Post-Deploy Checklist

After deploying, also verify these new features are live:

- [ ] `GET /health` returns `pool`, `dripsRemaining`, `dailyUsage` fields (#15)
- [ ] `GET /health` returns `200` under non-browser UAs (`Python-urllib`, `requests`, `httpx`, `Go-http-client`) — not `403` (#99)
- [ ] `GET /resolve/bpmilne` on directory works (#24)
- [ ] `GET /` on MCP returns JSON health (#13)
- [ ] `/report` entries persist (no TTL) — check `/reports/mine/<eoa>` (#8)
- [ ] `/send/prepare` with `to: 0x000...0` returns 400 (#25)
- [ ] `/api/pay` OpenAPI spec shows `from` not `agentEoa` (#16)
