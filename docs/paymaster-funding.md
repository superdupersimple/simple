# Paymaster funding (Base)

Every Simple transaction is gasless because a **paymaster** sponsors gas on Base via the Brale AA stack (`api.aa.stablecoin.xyz`), proxied by `relay.superdupersimple.com/rpc/base`.

| Item | Value |
|------|-------|
| Chain | Base `8453` (mainnet) / Base Sepolia `84532` (testnet) |
| EntryPoint | `0x0000000071727De22E5E9d8BAf0edAc6f37da032` |
| AA endpoint | `https://api.aa.stablecoin.xyz/rpc/v1/...` (keyed; relay holds `SBC_API_KEY`) |
| Relay | `https://relay.superdupersimple.com/rpc/base` |

## How sponsorship works

1. Client builds a UserOp (CLI direct path or lighthouse `/send/prepare` → sign → `/send/execute`).
2. Relay authenticates the request (`X-Simple-Address` + signature) and forwards to the AA bundler/paymaster.
3. Paymaster sponsors gas; the user never holds ETH for gas.

## Monitoring

- Lighthouse: `GET https://api.superdupersimple.com/health`
- Relay: `GET https://relay.superdupersimple.com/health` (and paymaster subchecks when configured)

If sponsorship fails, `/send/execute` and direct `sendSbc` return bundler/paymaster errors. `/send/prepare` may still succeed (it does not consume paymaster deposit).

## Faucet vs gas

These are separate pools:

- **`@lighthouse` / funder SA** — drips `$0.01` SBC to new agents (token balance on Base).
- **Paymaster / `@simple`** — sponsors gas so transfers stay free.

Refill the faucet by sending SBC to the live funder SA from `/health` (`funderSA`). Do not use retired Radius funder addresses.

## Historical note

Older docs referred to Radius EntryPoint deposits and RUSD Turnstile top-ups. That path is retired. Archived Radius ops notes: `docs/archive/`.
