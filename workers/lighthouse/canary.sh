#!/usr/bin/env bash
# Post-deploy canary — runs real transactions against production
# with a dedicated canary wallet. Verifies:
#   1. Onboard (wallet generation + funding)
#   2. Balance check
#   3. Send propose + execute
#   4. Sweep (consolidate prepare)
#   5. Budget request
#   6. CLI command (simple info --json)
#
# Usage: bash workers/lighthouse/canary.sh [--store <path>]
# Requires: npx tsx available, @superdupersimple/agent importable
#
# The canary wallet is stored at ~/.simple-canary/ (override with --store).
# It costs $0.001 per run (the test send amount).

set -euo pipefail

STORE="${1:-$HOME/.simple-canary}"
CLI="npx tsx packages/cli/src/cli.ts"
BASE="https://api.superdupersimple.com"
PASS=0
FAIL=0
TOTAL_START=$(date +%s)

cd "$(git rev-parse --show-toplevel 2>/dev/null || echo "$(dirname "$0")/../..")"

canary_check() {
  local name="$1"
  local ok="$2"
  if [ "$ok" = "true" ] || [ "$ok" = "0" ]; then
    echo "  ✅ $name"
    PASS=$((PASS + 1))
  else
    echo "  ❌ $name"
    FAIL=$((FAIL + 1))
  fi
}

echo "=== Simple Post-Deploy Canary ==="
echo "Store: $STORE"
echo "Target: $BASE"
echo ""

# 1. Onboard (or reuse existing)
echo "[1/7] Onboard..."
ONBOARD=$($CLI onboard --store "$STORE" --json 2>&1 || true)
EOA=$(echo "$ONBOARD" | jq -r '.eoa // empty' 2>/dev/null || true)
if [ -n "$EOA" ]; then
  canary_check "Onboard" "true"
  echo "       EOA: $EOA"
else
  canary_check "Onboard" "false"
  echo "       Output: $ONBOARD"
  echo ""
  echo "=== Canary FAILED at onboard — cannot continue ==="
  exit 1
fi

# 2. Balance
echo "[2/7] Balance..."
BALANCE=$($CLI balance --store "$STORE" --json 2>&1 || true)
BAL_OK=$(echo "$BALANCE" | jq -r '.ok // empty' 2>/dev/null || true)
canary_check "Balance" "$BAL_OK"
DISPLAY=$(echo "$BALANCE" | jq -r '.displayTotal // "?"' 2>/dev/null || true)
echo "       Balance: $DISPLAY"

# 3. Info (CLI works)
echo "[3/7] CLI info..."
INFO=$($CLI info --store "$STORE" --json 2>&1 || true)
INFO_OK=$(echo "$INFO" | jq -r '.ok // empty' 2>/dev/null || true)
canary_check "CLI info --json" "$INFO_OK"

# 4. Send propose + execute ($0.001 to lighthouse funder)
echo "[4/7] Send $0.001..."
SEND=$($CLI send --store "$STORE" 0xcD86E7e0204D9Dd8e90913bc2C50815c30765f2b 0.001 --desc "canary test" --json 2>&1 || true)
SEND_OK=$(echo "$SEND" | jq -r '.ok // empty' 2>/dev/null || true)
TX=$(echo "$SEND" | jq -r '.txHash // "none"' 2>/dev/null || true)
METHOD=$(echo "$SEND" | jq -r '.method // "unknown"' 2>/dev/null || true)
canary_check "Send $0.001" "$SEND_OK"
echo "       Tx: $TX (method: $METHOD)"

# 5. Consolidate prepare (checks the sweep path without executing)
echo "[5/7] Sweep prepare..."
SWEEP_BODY=$(curl -s -X POST "$BASE/consolidate/prepare" \
  -H "Content-Type: application/json" \
  -d "{\"from\":\"$EOA\"}")
SWEEP_OK=$(echo "$SWEEP_BODY" | jq -r '.ok // empty' 2>/dev/null || true)
SWEEP_REASON=$(echo "$SWEEP_BODY" | jq -r '.reason // .hint // "ok"' 2>/dev/null || true)
# "no_balance" or "insufficient" is fine — it means the endpoint works
if [ "$SWEEP_OK" = "true" ] || [ "$SWEEP_REASON" = "no_balance" ] || [ "$SWEEP_REASON" = "insufficient_balance" ]; then
  canary_check "Sweep prepare" "true"
else
  canary_check "Sweep prepare" "false"
fi
echo "       Result: $SWEEP_REASON"

# 6. Budget request
echo "[6/7] Budget request..."
BUDGET_BODY=$(curl -s -X POST "$BASE/budget/request" \
  -H "Content-Type: application/json" \
  -d "{\"agent\":\"$EOA\",\"amount\":\"1.00\",\"purpose\":\"Canary test\"}")
REQ_ID=$(echo "$BUDGET_BODY" | jq -r '.requestId // empty' 2>/dev/null || true)
if [ -n "$REQ_ID" ]; then
  canary_check "Budget request" "true"
  echo "       Request ID: $REQ_ID"
else
  canary_check "Budget request" "false"
fi

# 7. Doctor
echo "[7/7] Doctor..."
DOCTOR=$($CLI doctor --store "$STORE" --json 2>&1 || true)
DOC_PASSED=$(echo "$DOCTOR" | jq -r '.passed // 0' 2>/dev/null || true)
DOC_TOTAL=$(echo "$DOCTOR" | jq -r '.total // 0' 2>/dev/null || true)
if [ "$DOC_PASSED" = "$DOC_TOTAL" ] && [ "$DOC_TOTAL" != "0" ]; then
  canary_check "Doctor $DOC_PASSED/$DOC_TOTAL" "true"
else
  canary_check "Doctor $DOC_PASSED/$DOC_TOTAL" "false"
fi

# Summary
TOTAL_END=$(date +%s)
DURATION=$((TOTAL_END - TOTAL_START))

echo ""
echo "─────────────────────────────────────────"
echo "  Canary: $PASS passed, $FAIL failed (${DURATION}s)"
echo "─────────────────────────────────────────"

if [ "$FAIL" -gt 0 ]; then
  exit 1
fi
