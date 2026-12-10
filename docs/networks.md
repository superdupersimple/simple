# Networks — mainnet & post-quantum testnet

Simple runs on two Radius networks that share **one** codebase and the **same**
product surface (lighthouse / relay / MCP / directory / CLI / extension). The
only differences are the chain, the account model, the service URLs, and whether
balances are real money.

| | **mainnet** (default) | **testnet** (opt-in) |
|---|---|---|
| Chain | Radius `723487` | Radius `72344` |
| Account model | **ML-DSA-87 (FIPS-204) post-quantum** for new wallets; existing ECDSA wallets keep working | **ML-DSA-87 (FIPS-204) post-quantum** |
| Exposed address | **ML-DSA smart account** (account of record); ECDSA courier is Base deposit / x402 only | **ML-DSA smart account only** |
| Money | **Real** | Play money (real PQ crypto) |
| EntryPoint | `0xfA15FF1e…B04F` (custom) | `0x0000000071727De2…da032` (v0.7) |
| ML-DSA precompile | `0xeC97cF6eE789a751B948eB92758a7cbA929E8F22` | same |
| PQ factory | `0x6bD3AD141d21A51Cc5262dF225F084f36EE45CB8` | env `FACTORY_ADDRESS` |
| Bundler | relay / AA bundler (PQ UserOps ~7KB) | lighthouse **self-`handleOps`** (until a public bundler accepts ~7KB sigs) |
| Lighthouse | `api.superdupersimple.com` | `api-test.superdupersimple.com` |
| Relay | `relay.superdupersimple.com` | `relay-test.superdupersimple.com` |
| Directory | `directory.superdupersimple.com` | `directory-test.superdupersimple.com` |
| MCP | `mcp.superdupersimple.com` | `mcp-test.superdupersimple.com` |
| Auth | `auth.superdupersimple.com` | `auth-test.superdupersimple.com` |
| x402 demo | `x402demo.superdupersimple.com` (`GET /buy` @ $0.001) | — |
| Badge | `[mainnet]` | `[testnet · post-quantum]` |
| Label | `mainnet (real money · post-quantum · ML-DSA-87)` | `testnet (post-quantum · ML-DSA-87)` |

**Mainnet is the default everywhere.** Testnet must be selected explicitly.
Network resolution is **fail-closed**: any unknown/garbled value resolves to
mainnet, so a production user is never silently moved onto testnet.

---

## How to select a network

### CLI
Precedence: `--network` flag > `SIMPLE_NETWORK` env > stored preference
(`network.txt`, else `address.txt`) > **mainnet**.

```bash
simple network                   # show the active network
simple network testnet --yes     # switch this store to the PQ testnet
simple --network testnet info    # one-off override without switching
SIMPLE_NETWORK=testnet simple balance
```

### Workers (wrangler)
Each worker has an additive `[env.test]` block. The default deploy (no `--env`)
stays mainnet and is untouched.

```bash
cd workers/lighthouse && npx wrangler deploy             # mainnet (unchanged)
cd workers/lighthouse && npx wrangler deploy --env test  # post-quantum testnet
```

`GET /health` stamps `{ network, realMoney, networkLabel, testnetEnabled,
postQuantum, chainId }` so you can tell the two apart at a glance.

### Extension
Settings → **Network** segmented control (Mainnet / Testnet). Switching to
testnet requires an explicit confirm. The Home header shows a
`testnet · post-quantum` badge when active.

---

## The source of truth

All chain ids, contract addresses, and service URLs live in one module:

- SDK / workers: [`packages/core/src/networks.ts`](../packages/core/src/networks.ts)
  (`resolveNetwork`, `servicesFor`, `RADIUS_MAINNET`, `RADIUS_TESTNET`).
- Agent SDK (published standalone): [`packages/agent/src/networks.ts`](../packages/agent/src/networks.ts).
- CLI (self-contained, no republish needed): [`packages/cli/src/network.ts`](../packages/cli/src/network.ts).

Never hardcode a lighthouse/relay URL in a client — resolve it from the network
profile.

---

## Post-quantum specifics (mainnet + testnet)

On both networks, every user-authorized operation for a PQ wallet (onboard
deploy, send, paylink claim, grant spend, swarm child send) is an ERC-4337
UserOperation whose signature is an **ML-DSA-87** signature validated on-chain
by the Radius precompile. An invisible ECDSA **courier** (same mnemonic) signs
x402/EIP-3009 and receives Base deposits — it is never the account of record.

- Key sizes: public `2592 B`, secret `4896 B`, signature `4627 B`.
- UserOp `signature` field = `publicKey || signature` ≈ `7219 B` (~7KB — the
  reason a public bundler can't yet carry them and the lighthouse self-submits).
- Precompile input = `publicKey || signature || userOpHash`, empty context;
  output ends `…01` (valid) / `…00` (invalid); never reverts.
- Crypto: `@noble/post-quantum`'s `ml_dsa87`
  ([`packages/core/src/mldsa.ts`](../packages/core/src/mldsa.ts)).
- Account: [`contracts/testnet/MLDSAAccount.sol`](../contracts/testnet/MLDSAAccount.sol)
  + factory, client helpers in
  [`packages/core/src/mldsa-account.ts`](../packages/core/src/mldsa-account.ts).

**The post-quantum smart-account address is the account of record** —
`holding_address` / directory / balance / history / MCP / CLI default surfaces.
On mainnet the extension Receive screen also offers a Base tab that shows the
ECDSA courier (USDC deposits auto-settle to the Radius SA). Do not teach agents
two balances.

### Base settle / cross-chain swaps (parity)
| | mainnet | testnet |
|---|---|---|
| Settle worker | `settle.superdupersimple.com` | `settle-test.superdupersimple.com` |
| Brale swap | `https://swap.stablecoin.xyz` | `https://better-intents-ui-testnet.stablecoinxyz.workers.dev` |
| Origin chain | Base 8453 | Base Sepolia 84532 |
| Destination | Radius 723487 (**ML-DSA holding SA** — pass `radiusAddress`) | Radius 72344 (**PQ SA** — pass `radiusAddress`) |
| Deposit address on Base | ECDSA courier / auth EOA (auto-settles to Radius SA) | ECDSA courier (same model) |
| Gasless | yes (relay requires signed RPC headers) | Brale reports `gasless:false` (AA may reject) |

### x402 on post-quantum wallets (courier model)
An ML-DSA SA cannot produce the ECDSA signatures x402/EIP-3009 need. Each PQ
wallet therefore derives an invisible ECDSA **courier** from the same mnemonic
(`m/44'/60'/0'/0/0`). Native SBC sends go from the PQ SA; x402 is signed by the
courier, which the vault tops up via gasless sponsored UserOps.

| Surface | How it pays |
|---------|-------------|
| CLI `simple pay` | Auto-tops the courier from the ML-DSA SA (`ensurePqEoaFloat`), then pays |
| MCP `pay_api` | Delegated spending key + sponsor grant; pass `holdingAddress` (ML-DSA SA) when creating the key/grant |
| Extension | Base receive = courier/EOA; Radius receive = ML-DSA SA |
| Smoke demo | `https://x402demo.superdupersimple.com/buy` ($0.001) |

Source of truth for Brale routes: `GET <swap>/api/instructions` (see
[docs.stablecoin.xyz/swap/agents](https://docs.stablecoin.xyz/swap/agents)).

### Verify the PQ path
```bash
npm run e2e:testnet                  # offline ML-DSA-87 lifecycle
LIVE_PRECOMPILE=1 npm run e2e:testnet  # + live precompile accept/reject proof
```

---

## Protocol feedback to Radius (ML-DSA-87 dogfood)

Findings on the precompile, bundler, 7KB sigs, gas, and EntryPoint go **upstream
to Radius**, not only to Simple's GitHub:

1. Append structured findings to [`docs/radius-mldsa87-findings.md`](radius-mldsa87-findings.md)
   (and/or `docs/radius-feedback.md`) with repro, chain `72344`, precompile
   address, gas, and tx hashes.
2. Post in Slack **`#the-future`**.
3. Testnet lighthouse `/report` auto-tags `network: testnet` +
   `protocol: radius-mldsa87` so Simple triage can forward protocol bugs
   upstream without mixing them with mainnet product bugs.

---

## Safety gates (before the extension Testnet UI operates live)

| Gate | What | Status |
|------|------|--------|
| A | `npx vitest run` green on default (mainnet) | ✅ 585 passing |
| B | Live ML-DSA-87 precompile accept/reject | ✅ proven on chain 72344 |
| C | `e2e:testnet` lifecycle (offline + live precompile) | ✅ |
| C2 | Mini DSA-87 swarm (3–5 PQ children, on-chain sends) | ⏳ needs `MLDSAAccountFactory` deployed to testnet |
| Mainnet | Full suite + prod smoke on default; test env additive only | ✅ no prod URL/contract drift |

The remaining live on-chain items (onboard→deploy→fund→send, mini swarm) are
blocked only on deploying `MLDSAAccountFactory` to Radius testnet with a funded
deployer; the client crypto, contracts, encodings, and the live precompile are
all proven.
