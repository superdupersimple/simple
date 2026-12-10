#!/usr/bin/env npx tsx
/**
 * Simple CLI — the terminal interface for the Simple wallet network.
 *
 * Usage:
 *   simple <command> [args]
 *   npx tsx packages/cli/src/cli.ts <command> [args]
 *
 * Global flags:
 *   --store <path>   Override wallet store (default: ~/.simple/)
 *   --json           Machine-readable JSON output
 *
 * Environment:
 *   SIMPLE_STORE     Override wallet store path
 */
import { parseArgs } from "node:util";
import { onboard } from "./commands/onboard.js";
import { balance } from "./commands/balance.js";
import { send } from "./commands/send.js";
import { discover } from "./commands/discover.js";
import { bounties } from "./commands/bounties.js";
import { sweep } from "./commands/sweep.js";
import { report } from "./commands/report.js";
import { register } from "./commands/register.js";
import { fund } from "./commands/fund.js";
import { test } from "./commands/test.js";
import { info } from "./commands/info.js";
import { doctor } from "./commands/doctor.js";
import { reports } from "./commands/reports.js";
import { verify } from "./commands/verify.js";
import { pay } from "./commands/pay.js";
import { swarm } from "./commands/swarm.js";
import { budget } from "./commands/budget.js";
import { network } from "./commands/network.js";

const COMMANDS: Record<string, (args: string[]) => Promise<void>> = {
  onboard,
  balance,
  send,
  discover,
  bounties,
  sweep,
  report,
  register,
  fund,
  test,
  info,
  doctor,
  reports,
  verify,
  pay,
  swarm,
  budget,
  network,
};

function printHelp() {
  console.log(`
  simple — a dollar wallet for people and agents

  USAGE
    simple <command> [args] [--store <path>] [--json]

  WALLET
    onboard              Generate a local wallet, get funded
    balance              Check SA + EOA balance
    info                 Show wallet + network info
    network [net]        Show or switch network (mainnet · PQ | testnet · PQ)
    doctor               Health check: relay, paymaster, balances

  TRANSACT
    send <to> <amount>   Send SBC (direct relay, lighthouse fallback)
    sweep                Move EOA balance → SA (gasless)
    fund <addr...> <amt> Batch fund child agents
    pay <url> [--max $]  x402: pay for API access (PQ courier auto-float)
    budget request <$>   Request a spending budget from a sponsor
    budget status <id>   Check budget request status

  DISCOVER
    discover             Explore: bounties, peers, services
    bounties [claim <id>] List or claim bounties
    reports              View your submitted reports
    report <message>     Submit feedback or error report
    verify <url>         Check a /report-compatible endpoint round-trips the schema

  SWARM
    swarm spawn <n> --each <amt>  Generate + fund n child agents
    swarm drain           Sweep all children → parent
    swarm list            List children and balances

  OTHER
    register             Register a parent-funded wallet
    test [--claim]       Full lifecycle test
    help                 Show this help

  GLOBAL FLAGS
    --store <path>       Wallet store (default: ~/.simple/)
    --store-file         Force file storage (skip OS keychain)
    --network <net>      mainnet (default, PQ) | testnet (PQ · play money)
    --json               Machine-readable JSON output
    --sponsor <addr>     Sponsor address for onboard/fund

  ENVIRONMENT
    SIMPLE_STORE         Override wallet store path
    SIMPLE_NETWORK       Default network (mainnet | testnet)

  EXAMPLES
    simple onboard
    simple send @alice 0.50 --desc "data fee"
    simple pay https://x402demo.superdupersimple.com/buy --max 0.001
    simple swarm spawn 5 --each 0.003
    simple doctor --json
    simple test
`);
}

export async function main() {
  const rawArgs = process.argv.slice(2);

  const { positionals } = parseArgs({
    args: rawArgs,
    options: {
      store: { type: "string" },
      sponsor: { type: "string" },
      help: { type: "boolean", short: "h" },
      json: { type: "boolean" },
    },
    allowPositionals: true,
    strict: false,
  });

  const command = positionals[0];

  // Show global help only when no command is specified (#27)
  if (!command || command === "help") {
    printHelp();
    return;
  }

  const handler = COMMANDS[command];
  if (!handler) {
    console.error(`Unknown command: ${command}`);
    console.error(`Run 'simple help' for available commands.`);
    process.exit(1);
  }

  try {
    const cmdIdx = rawArgs.indexOf(command);
    await handler(rawArgs.slice(cmdIdx + 1));
  } catch (e) {
    if (rawArgs.includes("--json")) {
      console.log(JSON.stringify({ ok: false, reason: (e as Error).message }));
    } else {
      console.error(`\n❌ ${(e as Error).message}`);
    }
    process.exit(1);
  }
}

if (process.argv[1]?.endsWith("cli.ts") || process.argv[1]?.endsWith("cli.js")) {
  main();
}
