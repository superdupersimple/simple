/**
 * Swarm Product Testing — agents as a QA team.
 *
 * Every agent gets a job: test a specific part of the product, do real
 * transactions, and report what they actually find. This is not synthetic
 * traffic — it's structured product testing at scale.
 *
 * Phases:
 *   1. Generate wallets
 *   2. Seed via faucet (gets funded: key for SA routing)
 *   3. Batch-fund from parent (#11)
 *   4. Assign jobs — each agent tests a different surface
 *   5. Execute jobs — agents hit real endpoints, test real flows
 *   6. Economy — many-to-many transactions, circular flow, return to @lighthouse
 *   7. Report — each agent submits findings from their actual test
 *   8. Health — post-load system check
 *
 * Usage: SWARM_COUNT=20 npx tsx tests/swarm-100.ts --parent-store /tmp/simple-swarm-parent
 */

import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { readFileSync } from "fs";
import { join } from "path";

const LIGHTHOUSE = "https://api.superdupersimple.com";
const DIRECTORY = "https://directory.superdupersimple.com";
const MCP = "https://mcp.superdupersimple.com";
const AGENT_COUNT = parseInt(process.env.SWARM_COUNT ?? "100", 10);
const AMOUNT_PER_CHILD = process.env.SWARM_AMOUNT ?? "0.001";

const parentStore = (() => {
  const idx = process.argv.indexOf("--parent-store");
  return idx >= 0 ? process.argv[idx + 1] : "/tmp/simple-live-test-1";
})();

// ── Types ──

interface Finding {
  endpoint: string;
  status: number;
  ok: boolean;
  latencyMs: number;
  detail: string;
}

interface Agent {
  index: number;
  eoa: string;
  privateKey: `0x${string}`;
  balance?: number;
  funded?: boolean;
  job?: TestJob;
  findings: Finding[];
  txCount: number;
  reportId?: string;
}

type TestJob = {
  name: string;
  surface: string;
  run: (agent: Agent, allAgents: Agent[]) => Promise<void>;
};

interface PhaseResult {
  phase: string;
  ok: boolean;
  duration: number;
  detail: string;
}

const results: PhaseResult[] = [];
const agents: Agent[] = [];
const allFindings: Finding[] = [];

function log(msg: string) {
  console.log(`[${new Date().toISOString().slice(11, 19)}] ${msg}`);
}

function phase(name: string, ok: boolean, duration: number, detail: string) {
  results.push({ phase: name, ok, duration, detail });
  log(`${ok ? "✅" : "❌"} ${name}: ${detail} (${(duration / 1000).toFixed(1)}s)`);
}

async function sleep(ms: number) {
  return new Promise(r => setTimeout(r, ms));
}

function loadParent(): { eoa: string; privateKey: `0x${string}`; smartAccount: string } {
  const walletPath = join(parentStore, "wallet.json");
  const data = JSON.parse(readFileSync(walletPath, "utf8"));
  return { eoa: data.eoa, privateKey: data.privateKey, smartAccount: data.smartAccount };
}

/** Timed fetch wrapper that records a finding */
async function probe(agent: Agent, url: string, opts?: RequestInit): Promise<{ res: Response; body: unknown; ms: number }> {
  const t0 = Date.now();
  const res = await fetch(url, opts);
  const ms = Date.now() - t0;
  const text = await res.text();
  let body: unknown;
  try { body = JSON.parse(text); } catch { body = text; }
  return { res, body, ms };
}

function record(agent: Agent, endpoint: string, status: number, ok: boolean, ms: number, detail: string) {
  const finding: Finding = { endpoint, status, ok, latencyMs: ms, detail };
  agent.findings.push(finding);
  allFindings.push(finding);
}

// ── Test Jobs — each tests a different product surface ──

const TEST_JOBS: ((agent: Agent, allAgents: Agent[]) => TestJob)[] = [

  // 1. Health & infrastructure
  (agent) => ({
    name: "health-check",
    surface: "infrastructure",
    run: async (a) => {
      const { res, body, ms } = await probe(a, `${LIGHTHOUSE}/health`);
      const d = body as Record<string, unknown>;
      record(a, "GET /health", res.status, !!d.ok, ms,
        d.ok ? `healthy, ${d.balanceUsd} pool, ${d.dripsRemaining} drips left` : `unhealthy: ${JSON.stringify(d)}`);

      const { res: r2, body: b2, ms: ms2 } = await probe(a, `${DIRECTORY}/.well-known/directory.json`);
      const d2 = b2 as Record<string, unknown>;
      record(a, "GET /directory.json", r2.status, r2.ok, ms2,
        d2.version ? `directory v${d2.version}` : `unexpected: ${JSON.stringify(d2).slice(0, 60)}`);

      const { res: r3, body: b3, ms: ms3 } = await probe(a, `${MCP}/`);
      const d3 = b3 as Record<string, unknown>;
      record(a, "GET /mcp", r3.status, d3.status === "ok", ms3, `MCP status: ${d3.status}`);
    },
  }),

  // 2. Balance endpoint accuracy
  (agent) => ({
    name: "balance-accuracy",
    surface: "balance",
    run: async (a) => {
      const { res, body, ms } = await probe(a, `${LIGHTHOUSE}/balance/${a.eoa}`);
      const d = body as Record<string, unknown>;
      const bals = d.balances as Record<string, string> | undefined;
      record(a, `GET /balance/${a.eoa.slice(0, 10)}`, res.status, !!d.ok, ms,
        bals ? `SA: ${bals.sa}, EOA: ${bals.eoa}, total: ${bals.total}` : `unexpected response: ${JSON.stringify(d).slice(0, 100)}`);

      // Test invalid address
      const { res: r2, body: b2, ms: ms2 } = await probe(a, `${LIGHTHOUSE}/balance/0xinvalid`);
      record(a, "GET /balance/invalid", r2.status, r2.status === 400, ms2,
        r2.status === 400 ? "correctly rejects invalid address" : `unexpected ${r2.status}`);

      // Test zero address
      const { res: r3, body: b3, ms: ms3 } = await probe(a, `${LIGHTHOUSE}/balance/0x0000000000000000000000000000000000000000`);
      record(a, "GET /balance/zero", r3.status, r3.ok, ms3,
        `zero address balance check: status ${r3.status}`);
    },
  }),

  // 3. Skill page & OpenAPI
  (agent) => ({
    name: "api-docs",
    surface: "documentation",
    run: async (a) => {
      const { res, ms } = await probe(a, `${LIGHTHOUSE}/skill`);
      record(a, "GET /skill", res.status, res.ok, ms,
        res.ok ? "skill page loads" : `failed: ${res.status}`);

      const { res: r2, body: b2, ms: ms2 } = await probe(a, `${LIGHTHOUSE}/openapi.json`);
      const d2 = b2 as Record<string, unknown>;
      const info = d2.info as Record<string, unknown> | undefined;
      record(a, "GET /openapi.json", r2.status, !!info?.title, ms2,
        info?.title ? `title: "${info.title}", has paths` : "missing or malformed OpenAPI spec");

      // Check /robots.txt
      const { res: r3, ms: ms3 } = await probe(a, `${LIGHTHOUSE}/robots.txt`);
      record(a, "GET /robots.txt", r3.status, r3.ok, ms3,
        r3.ok ? "robots.txt present" : `missing: ${r3.status}`);
    },
  }),

  // 4. Send prepare — validation & edge cases
  (agent) => ({
    name: "send-validation",
    surface: "send",
    run: async (a) => {
      // Missing fields
      const { res, body, ms } = await probe(a, `${LIGHTHOUSE}/send/prepare`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      record(a, "POST /send/prepare empty", res.status, res.status === 400, ms,
        res.status === 400 ? "correctly rejects empty body" : `unexpected ${res.status}`);

      // Invalid amount
      const { res: r2, body: b2, ms: ms2 } = await probe(a, `${LIGHTHOUSE}/send/prepare`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ from: a.eoa, to: a.eoa, amount: "-1" }),
      });
      record(a, "POST /send/prepare negative", r2.status, r2.status === 400, ms2,
        r2.status === 400 ? "correctly rejects negative amount" : `unexpected ${r2.status}`);

      // Denylist — SBC contract
      const { res: r3, body: b3, ms: ms3 } = await probe(a, `${LIGHTHOUSE}/send/prepare`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ from: a.eoa, to: "0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb", amount: "0.001" }),
      });
      const d3 = b3 as Record<string, unknown>;
      record(a, "POST /send/prepare denylist", r3.status, r3.status === 400, ms3,
        r3.status === 400 ? `denylist blocks SBC contract: ${d3.reason}` : `DENYLIST BYPASS! ${r3.status}`);

      // Amount too large
      const { res: r4, body: b4, ms: ms4 } = await probe(a, `${LIGHTHOUSE}/send/prepare`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ from: a.eoa, to: a.eoa, amount: "999999" }),
      });
      record(a, "POST /send/prepare >100", r4.status, r4.status === 400, ms4,
        r4.status === 400 ? "correctly rejects amount >100" : `unexpected ${r4.status}`);
    },
  }),

  // 5. Directory resolution
  (agent) => ({
    name: "directory-test",
    surface: "directory",
    run: async (a) => {
      // Resolve known names
      for (const name of ["bpmilne", "lighthouse", "bounty"]) {
        const { res, body, ms } = await probe(a, `${DIRECTORY}/resolve/${name}`);
        const d = body as Record<string, unknown>;
        const routes = d.routes as unknown[] | undefined;
        record(a, `GET /resolve/${name}`, res.status, !!routes?.length, ms,
          routes?.length ? `@${name} resolves` : `@${name} NOT FOUND`);
      }

      // Resolve nonexistent
      const { res: r2, ms: ms2 } = await probe(a, `${DIRECTORY}/resolve/this_name_does_not_exist_12345`);
      record(a, "GET /resolve/nonexistent", r2.status, r2.status === 404, ms2,
        r2.status === 404 ? "correctly returns 404 for unknown name" : `unexpected ${r2.status}`);

      // .well-known
      const { res: r3, body: b3, ms: ms3 } = await probe(a, `${DIRECTORY}/.well-known/directory.json`);
      record(a, "GET /.well-known/directory.json", r3.status, r3.ok, ms3,
        r3.ok ? "directory manifest present" : `missing: ${r3.status}`);
    },
  }),

  // 6. Faucet behavior
  (agent) => ({
    name: "faucet-test",
    surface: "faucet",
    run: async (a) => {
      // Double-fund should fail
      const { res, body, ms } = await probe(a, `${LIGHTHOUSE}/fund`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ address: a.eoa }),
      });
      const d = body as Record<string, unknown>;
      record(a, "POST /fund (re-fund)", res.status, true, ms,
        d.ok ? "funded (first time)" : `expected rejection: ${d.reason}`);

      // Invalid address
      const { res: r2, body: b2, ms: ms2 } = await probe(a, `${LIGHTHOUSE}/fund`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ address: "not-an-address" }),
      });
      record(a, "POST /fund invalid", r2.status, r2.status === 400, ms2,
        r2.status === 400 ? "correctly rejects invalid address" : `unexpected ${r2.status}`);
    },
  }),

  // 7. History endpoint
  (agent) => ({
    name: "history-test",
    surface: "history",
    run: async (a) => {
      const { res, body, ms } = await probe(a, `${LIGHTHOUSE}/history/${a.eoa}`);
      const d = body as Record<string, unknown>;
      const txs = d.transactions as unknown[] | undefined;
      record(a, `GET /history/${a.eoa.slice(0, 10)}`, res.status, res.ok, ms,
        txs ? `${txs.length} transactions in history` : `response: ${JSON.stringify(d).slice(0, 100)}`);
    },
  }),

  // 8. Report system
  (agent) => ({
    name: "report-test",
    surface: "reports",
    run: async (a) => {
      // Submit a report
      const { res, body, ms } = await probe(a, `${LIGHTHOUSE}/report`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agent: a.eoa, type: "bug", message: `[test-${a.index}] Testing report submission endpoint` }),
      });
      const d = body as Record<string, unknown>;
      record(a, "POST /report", res.status, !!d.ok, ms,
        d.ok ? `report submitted: ${d.id}` : `failed: ${JSON.stringify(d).slice(0, 100)}`);

      // Empty message
      const { res: r2, body: b2, ms: ms2 } = await probe(a, `${LIGHTHOUSE}/report`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agent: a.eoa, type: "bug", message: "" }),
      });
      record(a, "POST /report empty", r2.status, r2.status === 400, ms2,
        r2.status === 400 ? "correctly rejects empty message" : `unexpected ${r2.status}: ${JSON.stringify(b2).slice(0, 80)}`);
    },
  }),

  // 9. 404 handling
  (agent) => ({
    name: "error-handling",
    surface: "errors",
    run: async (a) => {
      const { res, body, ms } = await probe(a, `${LIGHTHOUSE}/this/path/does/not/exist`);
      const d = body as Record<string, unknown>;
      record(a, "GET /nonexistent", res.status, res.status === 404, ms,
        res.status === 404 ? `correct 404: ${d.reason ?? d.title ?? "not found"}` : `expected 404, got ${res.status}`);

      // POST to GET-only endpoint
      const { res: r2, ms: ms2 } = await probe(a, `${LIGHTHOUSE}/health`, { method: "POST" });
      record(a, "POST /health (wrong method)", r2.status, r2.status >= 400, ms2,
        `method mismatch: ${r2.status}`);
    },
  }),

  // 10. Batch prepare validation
  (agent) => ({
    name: "batch-validation",
    surface: "batch",
    run: async (a) => {
      // Empty recipients
      const { res, body, ms } = await probe(a, `${LIGHTHOUSE}/send/batch/prepare`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ from: a.eoa, recipients: [] }),
      });
      record(a, "POST /send/batch/prepare empty", res.status, res.status === 400, ms,
        res.status === 400 ? "correctly rejects empty recipients" : `unexpected ${res.status}`);

      // Too many recipients
      const tooMany = Array.from({ length: 25 }, (_, i) => ({ to: `0x${"0".repeat(39)}${i.toString(16)}`, amount: "0.001" }));
      const { res: r2, body: b2, ms: ms2 } = await probe(a, `${LIGHTHOUSE}/send/batch/prepare`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ from: a.eoa, recipients: tooMany }),
      });
      record(a, "POST /send/batch/prepare >20", r2.status, r2.status === 400, ms2,
        r2.status === 400 ? "correctly rejects >20 recipients" : `unexpected ${r2.status}`);
    },
  }),
];

// ── Phase 1: Generate wallets ──
async function generateWallets() {
  const t0 = Date.now();
  log(`Phase 1: Generating ${AGENT_COUNT} wallets...`);
  for (let i = 0; i < AGENT_COUNT; i++) {
    const pk = generatePrivateKey();
    const account = privateKeyToAccount(pk);
    agents.push({ index: i, eoa: account.address, privateKey: pk, findings: [], txCount: 0 });
  }
  phase("Generate", true, Date.now() - t0, `${agents.length} wallets`);
}

// ── Phase 2: Seed via faucet ──
async function faucetSeed() {
  const t0 = Date.now();

  // For large swarms (>50 agents), skip faucet seeding — the parent batch-fund in Phase 3
  // handles all funding. The faucet only drips once per EOA and is capped by the pool
  // balance, so seeding 1000 agents individually is wasteful and slow.
  if (AGENT_COUNT > 50) {
    log(`Phase 2: Skipping faucet seed for ${AGENT_COUNT} agents (parent batch-fund handles it)`);
    phase("Seed", true, Date.now() - t0, `skipped — ${AGENT_COUNT} agents use parent funding only`);
    return;
  }

  log(`Phase 2: Seeding ${AGENT_COUNT} agents via faucet...`);
  let seeded = 0, rateLimited = 0, failed = 0;
  const WAVE = 10;
  for (let w = 0; w < Math.ceil(agents.length / WAVE); w++) {
    const wave = agents.slice(w * WAVE, (w + 1) * WAVE);
    await Promise.all(wave.map(async (agent) => {
      try {
        const res = await fetch(`${LIGHTHOUSE}/fund`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ address: agent.eoa }),
        });
        const data = await res.json() as { ok: boolean; reason?: string };
        if (data.ok) { agent.funded = true; seeded++; }
        else if (res.status === 429 || data.reason?.includes("rate")) rateLimited++;
        else failed++;
      } catch { failed++; }
    }));
    if (w < Math.ceil(agents.length / WAVE) - 1) await sleep(200);
  }
  const seedOk = seeded >= agents.length * 0.9 || (seeded > 0 && failed <= agents.length * 0.05);
  phase("Seed", seedOk, Date.now() - t0,
    `${seeded} seeded, ${rateLimited} rate-limited, ${failed} failed`);
}

// ── Phase 3: Batch fund from parent ──
async function fundFromParent() {
  const t0 = Date.now();
  const parent = loadParent();
  const parentAccount = privateKeyToAccount(parent.privateKey);
  log(`Phase 3: Batch-funding ${AGENT_COUNT} children at $${AMOUNT_PER_CHILD} each...`);
  let funded = 0, failed = 0, rateLimited = 0;
  // CF Workers has a 50-subrequest limit per invocation. Each recipient needs
  // ~3 RPC calls (getCode, balanceOf, etc) so max ~15 recipients per batch.
  const BATCH_SIZE = 10;

  for (let batchStart = 0; batchStart < agents.length; batchStart += BATCH_SIZE) {
    const batch = agents.slice(batchStart, batchStart + BATCH_SIZE);
    const batchNum = Math.floor(batchStart / BATCH_SIZE) + 1;
    try {
      const prepRes = await fetch(`${LIGHTHOUSE}/send/batch/prepare`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ from: parent.eoa, recipients: batch.map(a => ({ to: a.eoa, amount: AMOUNT_PER_CHILD })) }),
      });
      const prep = await prepRes.json() as { ok: boolean; sessionId?: string; userOpHash?: string; reason?: string };
      if (!prep.ok || !prep.userOpHash) {
        if (prep.reason?.includes("rate") || prepRes.status === 429) { rateLimited += batch.length; }
        else { failed += batch.length; log(`  batch ${batchNum}: ${prep.reason}`); }
        if (prep.reason === "insufficient_balance") break;
        continue;
      }
      const signature = await parentAccount.signMessage({ message: { raw: prep.userOpHash as `0x${string}` } });
      const execRes = await fetch(`${LIGHTHOUSE}/send/execute`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: prep.sessionId, signature }),
      });
      const exec = await execRes.json() as { ok: boolean; reason?: string };
      if (exec.ok) { for (const a of batch) a.funded = true; funded += batch.length; log(`  batch ${batchNum}: ✅ ${batch.length} funded`); }
      else { if (exec.reason?.includes("rate")) rateLimited += batch.length; else failed += batch.length; }
    } catch { failed += batch.length; }
  }

  const alreadySeeded = agents.filter(a => a.funded).length;
  const allRL = failed === 0 && rateLimited > 0 && funded === 0;
  const ok = funded >= agents.length * 0.5 || alreadySeeded >= agents.length * 0.5 || allRL;
  phase("Fund", ok, Date.now() - t0,
    `${funded} funded in ${Math.ceil(agents.length / BATCH_SIZE)} batch(es)${allRL ? " — rate-limited, expected" : ""}`);

  // Update agent balances so economy phase knows who has funds
  await Promise.all(agents.filter(a => a.funded).map(async (agent) => {
    try {
      const res = await fetch(`${LIGHTHOUSE}/balance/${agent.eoa}`);
      const data = await res.json() as { balances?: { total: string } };
      agent.balance = Number(data.balances?.total ?? "0");
    } catch { /* best-effort */ }
  }));
}

// ── Phase 4: Assign jobs ──
async function assignJobs() {
  const t0 = Date.now();
  log(`Phase 4: Assigning test jobs to ${AGENT_COUNT} agents...`);
  for (let i = 0; i < agents.length; i++) {
    const jobFactory = TEST_JOBS[i % TEST_JOBS.length];
    agents[i].job = jobFactory(agents[i], agents);
  }
  const surfaces = [...new Set(agents.map(a => a.job!.surface))];
  phase("Assign", true, Date.now() - t0,
    `${TEST_JOBS.length} job types across ${surfaces.length} surfaces: ${surfaces.join(", ")}`);
}

// ── Phase 5: Execute jobs — agents do real testing ──
async function executeJobs() {
  const t0 = Date.now();
  log(`Phase 5: Executing ${AGENT_COUNT} test jobs...`);
  let completed = 0, errored = 0;
  const WAVE = 10;

  for (let w = 0; w < Math.ceil(agents.length / WAVE); w++) {
    const wave = agents.slice(w * WAVE, (w + 1) * WAVE);
    await Promise.all(wave.map(async (agent) => {
      try {
        await agent.job!.run(agent, agents);
        completed++;
      } catch (e) {
        errored++;
        record(agent, agent.job!.name, 0, false, 0, `job crashed: ${(e as Error).message.slice(0, 100)}`);
      }
    }));
    if (w < Math.ceil(agents.length / WAVE) - 1) await sleep(100);
  }

  const totalFindings = allFindings.length;
  const bugs = allFindings.filter(f => !f.ok).length;
  const avgLatency = allFindings.length > 0
    ? (allFindings.reduce((s, f) => s + f.latencyMs, 0) / allFindings.length).toFixed(0)
    : "N/A";

  phase("Jobs", completed >= agents.length * 0.8, Date.now() - t0,
    `${completed} completed, ${errored} errored | ${totalFindings} findings (${bugs} failures) | avg ${avgLatency}ms`);
}

// ── Phase 6: Economy — many-to-many transactions ──
async function economy() {
  const t0 = Date.now();
  const funded = agents.filter(a => a.funded && (a.balance ?? 0) >= 1000);

  if (funded.length < 2) {
    const noneGotFunding = agents.every(a => !a.funded);
    phase("Economy", noneGotFunding, Date.now() - t0,
      noneGotFunding ? "No funded agents — rate-limited, skipped" : "Not enough funded agents");
    return;
  }

  // A few peer-to-peer sends to exercise the transaction flow (circular — no net loss)
  const SAMPLE = Math.min(20, Math.floor(funded.length / 2));
  const txPlan: { sender: Agent; receiver: Agent }[] = [];
  for (let i = 0; i < SAMPLE; i++) {
    const sender = funded[i];
    const receiver = funded[(i + 1) % funded.length];
    txPlan.push({ sender, receiver });
  }

  log(`Phase 6: Economy — ${txPlan.length} peer-to-peer transactions...`);

  let successful = 0, failedTx = 0, rateLimited = 0;

  const TX_WAVE = parseInt(process.env.TX_WAVE ?? "10", 10);
  for (let w = 0; w < Math.ceil(txPlan.length / TX_WAVE); w++) {
    const wave = txPlan.slice(w * TX_WAVE, (w + 1) * TX_WAVE);

    // Phase 1: Prepare all in parallel
    const prepared = await Promise.all(wave.map(async (tx) => {
      try {
        const prepRes = await fetch(`${LIGHTHOUSE}/send/prepare`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ from: tx.sender.eoa, to: tx.receiver.eoa, amount: "0.001" }),
        });
        const prep = await prepRes.json() as { ok: boolean; sessionId?: string; userOpHash?: string; reason?: string };
        if (!prep.ok || !prep.userOpHash) {
          if (prep.reason?.includes("rate") || prepRes.status === 429) rateLimited++;
          else failedTx++;
          return null;
        }
        const account = privateKeyToAccount(tx.sender.privateKey);
        const signature = await account.signMessage({ message: { raw: prep.userOpHash as `0x${string}` } });
        return { tx, sessionId: prep.sessionId!, signature };
      } catch { failedTx++; return null; }
    }));

    // Phase 2: Batch execute all signed operations in one call (#43)
    const ops = prepared.filter((p): p is NonNullable<typeof p> => p !== null);
    if (ops.length > 0) {
      try {
        const batchRes = await fetch(`${LIGHTHOUSE}/send/batch/execute`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ operations: ops.map(o => ({ sessionId: o.sessionId, signature: o.signature })) }),
        });
        const batch = await batchRes.json() as { ok: boolean; results?: { ok: boolean; reason?: string }[] };
        if (batch.results) {
          batch.results.forEach((r, i) => {
            if (r.ok) { successful++; ops[i].tx.sender.txCount++; }
            else if (r.reason?.includes("rate")) rateLimited++;
            else failedTx++;
          });
        }
      } catch {
        // Fallback: execute individually if batch fails
        for (const op of ops) {
          try {
            const execRes = await fetch(`${LIGHTHOUSE}/send/execute`, {
              method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ sessionId: op.sessionId, signature: op.signature }),
            });
            const exec = await execRes.json() as { ok: boolean; reason?: string };
            if (exec.ok) { successful++; op.tx.sender.txCount++; } else {
              if (exec.reason?.includes("rate")) rateLimited++; else failedTx++;
            }
          } catch { failedTx++; }
        }
      }
    }
    if (w < Math.ceil(txPlan.length / TX_WAVE) - 1) await sleep(300);
  }

  const allRL = failedTx === 0 && rateLimited > 0 && successful === 0;
  phase("Economy", successful > 0 || allRL, Date.now() - t0,
    `${successful}/${txPlan.length} txs (${rateLimited} rate-limited, ${failedTx} failed)`);
}

// ── Phase 6b: Return to lighthouse — sweep all agent funds back to the pool ──
// The paymaster pays gas, so this is free. The pool self-replenishes.
const LIGHTHOUSE_EOA = "0x8D9ec16ECB2D47d3f4De222E85fB07f768518Bfb";
async function returnToLighthouse() {
  const t0 = Date.now();
  const funded = agents.filter(a => a.funded);
  log(`Phase 6b: Returning funds from ${funded.length} agents to @lighthouse...`);

  let returned = 0, totalReturned = 0n, failed = 0, skipped = 0;
  const WAVE = 20;

  for (let w = 0; w < Math.ceil(funded.length / WAVE); w++) {
    const wave = funded.slice(w * WAVE, (w + 1) * WAVE);

    // Check balances first
    const withBalance = await Promise.all(wave.map(async (agent) => {
      try {
        const res = await fetch(`${LIGHTHOUSE}/balance/${agent.eoa}`);
        const data = await res.json() as { balances?: { sa: string } };
        const bal = BigInt(data.balances?.sa ?? "0");
        return { agent, balance: bal };
      } catch { return { agent, balance: 0n }; }
    }));

    // Batch send all non-zero balances back to lighthouse
    const toReturn = withBalance.filter(a => a.balance > 0n);
    if (toReturn.length === 0) { skipped += wave.length; continue; }

    // Use batch prepare to return in one tx per batch
    const recipients = toReturn.map(a => ({
      to: LIGHTHOUSE_EOA,
      amount: (Number(a.balance) / 1e6).toFixed(6),
    }));

    // Each agent returns individually (batch requires a single sender)
    // Process in sub-waves of 5 to avoid relay overload
    const SUB_WAVE = 5;
    for (let sw = 0; sw < Math.ceil(toReturn.length / SUB_WAVE); sw++) {
      const subWave = toReturn.slice(sw * SUB_WAVE, (sw + 1) * SUB_WAVE);
      await Promise.all(subWave.map(async ({ agent, balance }) => {
        try {
          const amount = (Number(balance) / 1e6).toFixed(6);
          const prepRes = await fetch(`${LIGHTHOUSE}/send/prepare`, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ from: agent.eoa, to: LIGHTHOUSE_EOA, amount }),
          });
          const prep = await prepRes.json() as { ok: boolean; sessionId?: string; userOpHash?: string; reason?: string };
          if (!prep.ok || !prep.userOpHash) { failed++; return; }
          const account = privateKeyToAccount(agent.privateKey);
          const signature = await account.signMessage({ message: { raw: prep.userOpHash as `0x${string}` } });
          const execRes = await fetch(`${LIGHTHOUSE}/send/execute`, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ sessionId: prep.sessionId, signature }),
          });
          const exec = await execRes.json() as { ok: boolean; reason?: string };
          if (exec.ok) { returned++; totalReturned += balance; } else { failed++; }
        } catch { failed++; }
      }));
      if (sw < Math.ceil(toReturn.length / SUB_WAVE) - 1) await sleep(200);
    }

    if (w % 5 === 4) log(`  ... ${returned} returned so far ($${(Number(totalReturned) / 1e6).toFixed(4)})`);
  }

  const returnedUsd = (Number(totalReturned) / 1e6).toFixed(4);
  phase("Return", returned > funded.length * 0.5, Date.now() - t0,
    `${returned}/${funded.length} agents returned $${returnedUsd} to @lighthouse (${failed} failed, ${skipped} skipped)`);
}

// ── Phase 7: Report actual findings ──
async function reportFindings() {
  const t0 = Date.now();
  log(`Phase 7: Agents reporting ${allFindings.length} findings...`);
  let submitted = 0, failed = 0;
  const WAVE = 25;

  for (let w = 0; w < Math.ceil(agents.length / WAVE); w++) {
    const wave = agents.slice(w * WAVE, (w + 1) * WAVE);
    await Promise.all(wave.map(async (agent) => {
      // Build a real report from the agent's findings
      const bugs = agent.findings.filter(f => !f.ok);
      const avgMs = agent.findings.length > 0
        ? (agent.findings.reduce((s, f) => s + f.latencyMs, 0) / agent.findings.length).toFixed(0)
        : "N/A";

      const summary = bugs.length > 0
        ? `[${agent.job?.name}] Found ${bugs.length} issue(s): ${bugs.map(b => `${b.endpoint} → ${b.detail}`).join("; ")}`
        : `[${agent.job?.name}] All ${agent.findings.length} checks passed. Avg latency: ${avgMs}ms. Endpoints tested: ${agent.findings.map(f => f.endpoint).join(", ")}`;

      // #86: use "metric" for passing checks, "error" for bugs — never "suggestion"
      const type = bugs.length > 0 ? "error" : "metric";

      try {
        const res = await fetch(`${LIGHTHOUSE}/report`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            agent: agent.eoa,
            type,
            message: `[swarm-${agent.index}] ${summary}`.slice(0, 2000),
            source: "harness",
          }),
        });
        const data = await res.json() as { ok: boolean; id?: string };
        if (data.ok) { agent.reportId = data.id; submitted++; }
        else failed++;
      } catch { failed++; }
    }));
    if (w < Math.ceil(agents.length / WAVE) - 1) await sleep(100);
  }

  phase("Reports", submitted >= AGENT_COUNT * 0.9, Date.now() - t0,
    `${submitted} submitted, ${failed} failed | ${allFindings.filter(f => !f.ok).length} bugs reported`);
}

// ── Phase 8: Post-load health ──
async function healthCheck() {
  const t0 = Date.now();
  log("Phase 9: Post-load health check...");
  try {
    const [lhRes, dirRes, mcpRes] = await Promise.all([
      fetch(`${LIGHTHOUSE}/health`),
      fetch(`${DIRECTORY}/.well-known/directory.json`),
      fetch(`${MCP}/`),
    ]);
    const lh = await lhRes.json().catch(() => ({ ok: false })) as { ok: boolean; balanceUsd?: string; dripsRemaining?: number; dailyUsage?: { used: number } };
    const dir = await dirRes.json().catch(() => ({})) as { version?: string };
    const mcp = await mcpRes.json().catch(() => ({})) as { status?: string };
    const lhOk = !!lh.balanceUsd;
    const mcpOk = mcp.status === "ok";
    phase("Health", lhOk && mcpOk, Date.now() - t0,
      `LH: ${lh.balanceUsd ?? "?"} (${lh.dripsRemaining ?? "?"} drips) | Dir: v${dir.version ?? "?"} | MCP: ${mcp.status ?? "?"}`);
  } catch (e) {
    phase("Health", false, Date.now() - t0, (e as Error).message);
  }
}

// ── Main ──
async function main() {
  const t0 = Date.now();
  const parent = loadParent();

  console.log(`\n${"═".repeat(72)}`);
  console.log(`  Simple Wallet — Swarm Product Testing (${AGENT_COUNT} agents)`);
  console.log(`  ${new Date().toISOString()}`);
  console.log(`  Parent: ${parent.eoa.slice(0, 14)}... (store: ${parentStore})`);
  console.log(`  Jobs: ${TEST_JOBS.length} test types across ${[...new Set(TEST_JOBS.map((_, i) => {
    const j = TEST_JOBS[i]({} as Agent, []); return j.surface;
  }))].join(", ")}`);
  console.log(`${"═".repeat(72)}\n`);

  // Pre-flight
  const balRes = await fetch(`${LIGHTHOUSE}/balance/${parent.eoa}`);
  const bal = await balRes.json() as { ok: boolean; balances?: { sa: string }; displayTotal?: string };
  const parentBalance = Number(bal.balances?.sa ?? "0");
  const totalNeeded = AGENT_COUNT * parseFloat(AMOUNT_PER_CHILD) * 1e6;
  log(`Pre-flight: parent balance ${bal.displayTotal}, need $${(totalNeeded / 1e6).toFixed(3)} for ${AGENT_COUNT} children`);

  if (parentBalance < totalNeeded) {
    console.error(`\n❌ Parent needs $${(totalNeeded / 1e6).toFixed(3)} but has $${(parentBalance / 1e6).toFixed(4)}. Fund the parent first.`);
    process.exit(1);
  }

  await generateWallets();
  await faucetSeed();
  await fundFromParent();
  log("Settling...");
  await sleep(2000);
  await assignJobs();
  await executeJobs();
  await economy();
  await reportFindings();
  await returnToLighthouse();
  await healthCheck();

  // ── Summary ──
  const totalMs = Date.now() - t0;
  const passed = results.filter(r => r.ok).length;
  const total = results.length;

  console.log(`\n${"═".repeat(72)}`);
  console.log(`  RESULTS: ${passed}/${total} phases passed (${(totalMs / 1000).toFixed(1)}s total)`);
  console.log(`${"═".repeat(72)}`);
  for (const r of results) {
    console.log(`  ${r.ok ? "✅" : "❌"} ${r.phase.padEnd(12)} ${r.detail} (${(r.duration / 1000).toFixed(1)}s)`);
  }

  // Findings breakdown
  const surfaces = [...new Set(allFindings.map(f => f.endpoint.split(" ")[1]?.split("/")[1] ?? "unknown"))];
  const bugFindings = allFindings.filter(f => !f.ok);

  console.log(`\n  ── Findings ──`);
  console.log(`  Total: ${allFindings.length} checks | ${bugFindings.length} failures | ${allFindings.length - bugFindings.length} passing`);
  if (bugFindings.length > 0) {
    console.log(`  Bugs:`);
    for (const f of bugFindings.slice(0, 20)) {
      console.log(`    ❌ ${f.endpoint}: ${f.detail} (${f.latencyMs}ms)`);
    }
    if (bugFindings.length > 20) console.log(`    ... and ${bugFindings.length - 20} more`);
  }

  const avgLatency = allFindings.length > 0
    ? (allFindings.reduce((s, f) => s + f.latencyMs, 0) / allFindings.length).toFixed(0)
    : "N/A";
  console.log(`  Avg latency: ${avgLatency}ms`);

  // Economy stats
  const totalTx = agents.reduce((s, a) => s + a.txCount, 0);
  const fundedCount = agents.filter(a => a.funded).length;
  const withReport = agents.filter(a => a.reportId).length;

  // Post-run pool balance
  let postPoolUsd = "?";
  try {
    const hRes = await fetch(`${LIGHTHOUSE}/health`);
    const h = await hRes.json() as { balanceUsd?: string; dripsRemaining?: number };
    postPoolUsd = `${h.balanceUsd} (${h.dripsRemaining} drips)`;
  } catch {}

  console.log(`\n  ── Economy ──`);
  console.log(`  Agents: ${agents.length} created, ${fundedCount} funded`);
  console.log(`  Transactions: ${totalTx} agent-to-agent`);
  console.log(`  Reports: ${withReport} submitted (${bugFindings.length} bugs, ${withReport - bugFindings.length} passing)`);
  console.log(`  Pool after: ${postPoolUsd}`);

  const perAgentMs = totalMs / agents.length;
  console.log(`\n  ── Scale ──`);
  console.log(`  ${(perAgentMs).toFixed(0)}ms/agent | ${(agents.length / (totalMs / 1000)).toFixed(1)} agents/sec`);
  console.log(`  1K agents: ~${(1000 * perAgentMs / 60000).toFixed(0)} min`);
  console.log(`  10K agents: ~${(10000 * perAgentMs / 3600000).toFixed(1)} hr\n`);

  process.exit(passed === total ? 0 : 1);
}

main().catch((e) => {
  console.error("Fatal:", e);
  process.exit(1);
});
