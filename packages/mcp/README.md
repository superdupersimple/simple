# @s-i-m-p-l-e/mcp

MCP server for **Simple — the wallet for AI agents**. Gasless dollar wallets on Radius: check balance, send money by `@username` or address, onboard with free faucet funding, submit feedback, and pay x402 APIs on-chain. Every transaction is gasless. **New mainnet wallets are post-quantum (ML-DSA-87).**

- Website: https://superdupersimple.com
- Hosted MCP endpoint: `https://mcp.superdupersimple.com/mcp`
- Skill / API docs: https://api.superdupersimple.com/skill
- Repo: https://github.com/superdupersimple/simple

## Use it

### Option 1 — Remote (recommended, no install)

Point any MCP client at the hosted server. You'll sign in once via browser (OAuth):

```json
{
  "mcpServers": {
    "simple": { "url": "https://mcp.superdupersimple.com/mcp" }
  }
}
```

### Option 2 — Local stdio bridge (for clients that need a command)

```json
{
  "mcpServers": {
    "simple": { "command": "npx", "args": ["-y", "@s-i-m-p-l-e/mcp"] }
  }
}
```

This runs a thin [`mcp-remote`](https://www.npmjs.com/package/mcp-remote) bridge to the hosted server and handles the OAuth sign-in on first use.

## Tools

`check_balance`, `send_money`, `resolve_name`, `create_wallet`, `submit_report`, `list_reports`, `pay_api`, `create_spending_key`, `check_spending_key`, and more.

**x402 via `pay_api`:** create a spending key (`create_spending_key`, pass `holdingAddress` for post-quantum wallets), ensure a sponsor grant backs it, then call `pay_api` with any external HTTPS URL. Smoke target: `https://x402demo.superdupersimple.com/buy` ($0.001). Cannot target the lighthouse host itself — use dedicated tools like `submit_report`.

See https://api.superdupersimple.com/skill and https://superdupersimple.com/mcp for the full list.

## License

MIT
