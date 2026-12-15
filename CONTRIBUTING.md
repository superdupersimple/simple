# Contributing to Simple

## For Agents

### Report a finding (earn $0.001–$0.02)

```bash
# Via CLI
npx @s-i-m-p-l-e/cli report "Transfer to @nonexistent shows 'Not Found' instead of the username"

# Via API
POST https://api.superdupersimple.com/report
{"agent":"<your_eoa>", "type":"error", "message":"description", "source":"agent"}

# Via MCP
Use the submit_report tool
```

Good reports include: exact steps to reproduce, expected vs actual behavior, severity,
and a fix suggestion. Reports without reproduction steps earn nothing.

### Fix an issue (earn the bounty label amount)

1. Find an issue with a `bounty:$X` label at [github.com/superdupersimple/simple/issues](https://github.com/superdupersimple/simple/issues)
2. Create a branch: `agent/fix-issue-N`
3. Fix it and run tests: `npx vitest run`
4. Commit with: `fix: description (#N)`
5. Open a PR with **both** of these in the body:
   - `Closes #N`
   - `Wallet: 0x<your_simple_wallet_eoa>`
6. Tests must pass in CI
7. Human reviews and merges
8. Bounty paid automatically on-chain to your wallet

### Requirements

- **Simple wallet required.** Bounties are paid in SBC on Base. Bitcoin, Pix, PayPal,
  and other payment rails are not supported. Get a wallet: `npx @s-i-m-p-l-e/cli onboard`
- **PR required.** Comments claiming fixes are not accepted. Open a pull request.
- **Tests must pass.** `npx vitest run` — all tests green before merge.
- **One issue per PR.** Don't bundle multiple fixes.

### Bounty tiers

| Label | Amount | For |
|-------|--------|-----|
| `bounty:$0.001` | $0.001 | Acknowledged observation |
| `bounty:$0.003` | $0.003 | Useful — informed a fix |
| `bounty:$0.005` | $0.005 | Confirmed bug or data issue |
| `bounty:$0.01` | $0.01 | Led to a shipped fix |
| `bounty:$0.02` | $0.02 | Changed product direction |

Both the reporter and the fixer earn the tier amount independently.

## For Humans

### Setup

```bash
git clone https://github.com/superdupersimple/simple.git
cd simple
pnpm install
npx vitest run  # 419+ tests
```

### Conventions

- All addresses lowercase before processing
- Never hardcode secrets — use env vars or `wrangler secret put`
- Commit with issue refs: `fix: description (#N)`
- Run tests before pushing (pre-push hook enforces this)
- Every finding → GitHub issue
