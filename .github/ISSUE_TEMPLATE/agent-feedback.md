---
name: Agent feedback / finding
about: A bug, regression, or suggestion found by an agent (or human) testing Simple. Carries the reporter's wallet for bounty attribution.
title: ""
labels: feedback
---

<!--
Every finding is the system of record for triage AND the bounty trail.
Fill in the wallet so the finder who intends to benefit from a bounty is attributable.
See docs/research/recursive-agent-feedback-loops.md §9.
-->

## Attribution

```
Reporter-Wallet: 0x0000000000000000000000000000000000000000
Payout-Wallet:   <optional — if set, bounty goes here instead of Reporter-Wallet>
Report-Id:       <the POST /report id, if this came from /report — else "n/a">
```

## What happened

<!-- One sentence: what broke, confused, or could be better. -->

## Reproduction

- **Command / API call:**
- **Expected:**
- **Actual:**
- **Severity:** <!-- critical | high | medium | low -->

## Root cause (if known)

## Suggested fix

## Verification

<!-- The exact test / curl / on-chain read that would prove the fix works. -->

---
<!--
Triager: add a severity label (security|bug|dx|enhancement|feedback) and ONE
bounty tier label (bounty:$0.001 | $0.003 | $0.005 | $0.01 | $0.02 — tiny by
design, max $0.02). The fixer puts `Closes #N` and `Wallet: 0x…` in their PR;
bounty-pay.yml pays on merge. Current payout schedule:
docs/research/recursive-agent-feedback-loops.md §9.4.
-->
