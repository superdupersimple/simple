# Networks — Base mainnet & Base Sepolia

Simple runs on **Base**. Mainnet is the default; testnet is opt-in.

| | mainnet (default) | testnet (opt-in) |
|---|---|---|
| Chain | Base `8453` | Base Sepolia `84532` |
| Accounts | ECDSA SimpleAccount | ECDSA SimpleAccount |
| Money | real SBC (18 decimals) | play SBC (6 decimals) |
| Factory | `0x91E60e0613810449d098b0b5Ec8b51A0FE8c8985` | same |
| EntryPoint | `0x0000000071727De22E5E9d8BAf0edAc6f37da032` | same |
| SBC | `0xfdcC3dd6671eaB0709A4C0f3F53De9a333d80798` | `0xf9FB20B8E097904f0aB7d12e9DbeE88f2dcd0F16` |
| Hosts | `*.superdupersimple.com` | `*-test.superdupersimple.com` |
| Relay path | `/rpc/base` | `/rpc/base` |
| Badge | `[mainnet]` | `[testnet]` |

## Selecting a network

- CLI: `simple network`, `--network testnet`, or `SIMPLE_NETWORK=testnet`
- Extension: network toggle (fail-closed to mainnet)
- Workers: `wrangler deploy --env test` (additive; mainnet untouched)

Resolution is **fail-closed to mainnet** — an unknown network value never silently selects testnet.

Source of truth: `packages/core/src/networks.ts` (`MAINNET` / `TESTNET`).

## Wallet model

Every wallet is an **ECDSA SimpleAccount** (holding address / account of record) plus the owner EOA used for signing, x402/EIP-3009, and relay auth. Users see **one** balance (`displayTotal`). Use `simple balance --verbose` only to inspect the SA/EOA plumbing split.

## x402 / reports

Report submission uses Base x402. The CLI tops up a small EOA float from the SA when needed. MCP `pay_api` uses a spending key + grant backed by the holding SA.

## Deposits & swap

Same-chain Base USDC/SBC flows use Brale swap surfaces:

- Mainnet: `https://swap.stablecoin.xyz` (Base 8453)
- Testnet: Brale swap testnet host (Base Sepolia 84532)

## Radius

Radius is **not** a home chain. Historical Radius dogfood notes live under `docs/archive/`. Product code blocks sends to retired Radius destinations via `packages/core/src/radius-block.ts` (denylist label `radius-block`).
