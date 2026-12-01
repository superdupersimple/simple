#!/usr/bin/env bash
# Pay all reporter bounties sequentially via GitHub Actions.
# Adds reporter-approved label → waits for workflow → moves to next.
set -euo pipefail

REPO="superdupersimple/simple"
ISSUES=(99 100 101 102 103 104 105 106 115 116 117 118 119 120 121 122 123 126 128)
TOTAL=${#ISSUES[@]}
PAID=0
FAILED=0

echo "══════════════════════════════════════════════════"
echo "  Reporter Bounty Payouts — $TOTAL issues"
echo "══════════════════════════════════════════════════"

for i in "${!ISSUES[@]}"; do
  ISSUE="${ISSUES[$i]}"
  IDX=$((i + 1))
  echo ""
  echo "[$IDX/$TOTAL] Issue #$ISSUE"
  
  # Add label to trigger workflow
  gh issue edit "$ISSUE" --repo "$REPO" --add-label "reporter-approved" >/dev/null 2>&1
  echo "  Label added. Waiting for workflow to start..."
  sleep 8
  
  # Find the latest non-completed run
  RUN_ID=""
  for _ in 1 2 3 4 5 6; do
    RUN_ID=$(gh run list --repo "$REPO" --workflow "reporter-bounty.yml" --limit 3 \
      --json databaseId,status \
      --jq '[.[] | select(.status != "completed")][0].databaseId' 2>/dev/null)
    [ -n "$RUN_ID" ] && break
    sleep 5
  done
  
  if [ -z "$RUN_ID" ]; then
    echo "  ⚠️ No workflow run found. Sleeping 90s as fallback..."
    sleep 90
    FAILED=$((FAILED + 1))
    continue
  fi
  
  echo "  Run $RUN_ID started. Watching..."
  
  # Watch blocks until the run completes
  if gh run watch "$RUN_ID" --repo "$REPO" --exit-status >/dev/null 2>&1; then
    echo "  ✅ #$ISSUE paid!"
    PAID=$((PAID + 1))
  else
    CONCLUSION=$(gh run view "$RUN_ID" --repo "$REPO" --json conclusion --jq '.conclusion' 2>/dev/null || echo "unknown")
    echo "  ❌ #$ISSUE failed ($CONCLUSION)"
    FAILED=$((FAILED + 1))
  fi
  
  # Brief pause before next to avoid rate limits
  sleep 2
done

echo ""
echo "══════════════════════════════════════════════════"
echo "  Results: $PAID paid, $FAILED failed / $TOTAL total"
echo "══════════════════════════════════════════════════"
