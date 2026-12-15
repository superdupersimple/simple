/**
 * ANALYZE — Two-tier review process for feedback reports.
 *
 * Tier 1 (Haiku — fast, cheap):
 *   - Is this noise or signal?
 *   - Is it a duplicate of an existing issue?
 *   - What category and severity?
 *   - Does it need deeper analysis?
 *
 * Tier 2 (Sonnet/Opus — only when escalated):
 *   - What is the root cause?
 *   - What is the suggested outcome? (concrete fix, with files and approach)
 *   - What are the acceptance criteria?
 *   - What's the confidence level?
 *
 * The fast model decides whether escalation is worth the cost.
 * Most noise/duplicates never reach the deep model.
 */

import type { Env } from "../index.js";
import { claude } from "../claude.js";
import { github } from "../github.js";

/** Tier 1 output — fast classification */
interface Triage {
  signal: boolean;
  severity: "critical" | "high" | "medium" | "low" | "noise";
  category: "bug" | "enhancement" | "security" | "dx" | "docs" | "noise";
  title: string;
  isDuplicate: boolean;
  duplicateOf?: number;
  needsDeepReview: boolean;
  escalationReason?: string;
  quickSummary: string;
}

/** Tier 2 output — deep outcome suggestion */
interface Outcome {
  rootCause: string;
  suggestedFix: {
    approach: string;
    affectedFiles: string[];
    pseudocode?: string;
    testStrategy: string;
  };
  acceptanceCriteria: string[];
  risks: string[];
  confidence: "high" | "medium" | "low";
  estimatedEffort: "trivial" | "small" | "medium" | "large";
  alternativeApproaches?: string[];
}

interface AnalyzeResult {
  action: string;
  processed: number;
  filed: number;
  skipped: number;
  escalated: number;
  issues: Array<{ number: number; title: string; escalated: boolean; models: string[] }>;
}

export async function analyze(env: Env): Promise<AnalyzeResult> {
  const ai = claude(env);
  const gh = github(env);
  const result: AnalyzeResult = {
    action: "analyze",
    processed: 0,
    filed: 0,
    skipped: 0,
    escalated: 0,
    issues: [],
  };

  // Load existing issues for duplicate detection
  const existingIssues = await gh.listIssues("per_page=100");
  const issueIndex = existingIssues.map((i: any) => ({
    number: i.number,
    title: i.title,
    labels: i.labels?.map((l: any) => l.name),
    body: i.body?.slice(0, 300),
  }));

  // Fetch unprocessed reports from lighthouse
  const reportsResp = await fetch(`${env.LIGHTHOUSE_URL}/reports/pending`, {
    headers: { "X-Agent-Name": env.AGENT_NAME },
  }).catch(() => null);

  if (!reportsResp?.ok) {
    return { ...result, action: "analyze:no_pending_endpoint" };
  }

  const reports = (await reportsResp.json()) as any[];
  if (!reports?.length) return { ...result, action: "analyze:empty" };

  const TRIAGE_SYSTEM = `You are a fast triage agent for Simple Wallet — gasless dollar wallets for AI agents on Radius.

Your job: quickly classify feedback. Be ruthless about filtering noise.
Most reports are low-value. Only escalate reports that describe a real, reproducible problem
or a concrete improvement that needs deeper analysis to design a solution.

Existing open issues (check for duplicates by meaning, not exact title):
${issueIndex.map((i: any) => `#${i.number}: ${i.title} [${i.labels?.join(",")}]`).join("\n")}

Respond with JSON only.`;

  const OUTCOME_SYSTEM = `You are a senior engineer analyzing a bug or feature request for Simple Wallet.

Simple Wallet is a gasless dollar wallet for AI agents on Base (chain 8453).
Monorepo: packages/cli, packages/agent, packages/core, packages/extension,
workers/ (lighthouse, relay, mcp, directory, auth, gas-sponsor, site, agent).

Your job: suggest a **concrete outcome**. Not just "fix the bug" — tell us:
- What is the root cause?
- Which files need to change and how?
- What does the fix look like (pseudocode or approach)?
- How do we test it?
- What could go wrong?

Be specific. A human will review your suggestion before anyone implements it.
Respond with JSON only.`;

  for (const report of reports.slice(0, 10)) {
    result.processed++;

    // ── Tier 1: Fast triage ──
    const { triage, outcome, escalated, models } = await ai.tiered<Triage, Outcome>({
      triageSystem: TRIAGE_SYSTEM,
      triagePrompt: `Classify this feedback report:

Agent: ${report.agent}
Type: ${report.type}
Message: ${report.message}
Timestamp: ${report.timestamp}
${report.context ? `Context: ${JSON.stringify(report.context).slice(0, 500)}` : ""}

Return JSON:
{
  "signal": true/false (is this worth tracking at all?),
  "severity": "critical|high|medium|low|noise",
  "category": "bug|enhancement|security|dx|docs|noise",
  "title": "concise issue title",
  "isDuplicate": true/false,
  "duplicateOf": issue_number_or_null,
  "needsDeepReview": true/false (does this need a more capable model to suggest a fix?),
  "escalationReason": "why escalate (if needsDeepReview is true)",
  "quickSummary": "one sentence summary"
}`,
      shouldEscalate: (t) => t.signal && !t.isDuplicate && t.needsDeepReview,

      // ── Tier 2: Deep outcome suggestion (only if escalated) ──
      outcomeSystem: OUTCOME_SYSTEM,
      outcomePrompt: (t) => `A feedback report has been triaged. Suggest a concrete outcome.

Triage summary:
- Title: ${t.title}
- Severity: ${t.severity}
- Category: ${t.category}
- Summary: ${t.quickSummary}

Original report:
Agent: ${report.agent}
Type: ${report.type}
Message: ${report.message}
${report.context ? `Context: ${JSON.stringify(report.context).slice(0, 1000)}` : ""}

Return JSON:
{
  "rootCause": "what is likely causing this",
  "suggestedFix": {
    "approach": "step-by-step fix approach",
    "affectedFiles": ["path/to/file.ts"],
    "pseudocode": "optional pseudocode for the fix",
    "testStrategy": "how to verify the fix"
  },
  "acceptanceCriteria": ["criterion 1", "criterion 2"],
  "risks": ["potential risk or side effect"],
  "confidence": "high|medium|low",
  "estimatedEffort": "trivial|small|medium|large",
  "alternativeApproaches": ["alternative approach if any"]
}`,
      outcomeMaxTokens: 4096,
    });

    // Skip noise and duplicates
    if (!triage.signal || triage.isDuplicate) {
      if (triage.isDuplicate && triage.duplicateOf) {
        // Comment on the existing issue to note the duplicate signal
        await gh.commentOnIssue(
          triage.duplicateOf,
          `📡 Additional feedback received: "${report.message?.slice(0, 200)}" (agent: \`${report.agent?.slice(0, 10)}...\`)`,
        ).catch(() => null);
      }
      result.skipped++;
      continue;
    }

    if (escalated) result.escalated++;

    // ── File the issue ──
    const issueBody = buildIssueBody(report, triage, outcome ?? null, models);
    const labels = [triage.category === "noise" ? "feedback" : triage.category];

    const issue = await gh.createIssue(triage.title, issueBody, labels);
    result.filed++;
    result.issues.push({ number: issue.number, title: triage.title, escalated, models });
  }

  return result;
}

/** Build structured issue body with triage and (optionally) deep outcome */
function buildIssueBody(
  report: any,
  triage: Triage,
  outcome: Outcome | null,
  models: string[],
): string {
  let body = `## Report

**Agent:** \`${report.agent}\`
**Type:** ${report.type}
**Severity:** ${triage.severity}
**Message:** ${report.message}

## Triage

${triage.quickSummary}`;

  if (outcome) {
    body += `

## Suggested Outcome

**Root Cause:** ${outcome.rootCause}

### Fix Approach
${outcome.suggestedFix.approach}

**Affected Files:**
${outcome.suggestedFix.affectedFiles.map((f) => `- \`${f}\``).join("\n")}

${outcome.suggestedFix.pseudocode ? `**Pseudocode:**\n\`\`\`\n${outcome.suggestedFix.pseudocode}\n\`\`\`` : ""}

**Test Strategy:** ${outcome.suggestedFix.testStrategy}

### Acceptance Criteria
${outcome.acceptanceCriteria.map((c) => `- [ ] ${c}`).join("\n")}

### Risks
${outcome.risks.map((r) => `- ⚠️ ${r}`).join("\n")}

**Confidence:** ${outcome.confidence} · **Effort:** ${outcome.estimatedEffort}

${outcome.alternativeApproaches?.length ? `### Alternatives\n${outcome.alternativeApproaches.map((a) => `- ${a}`).join("\n")}` : ""}`;
  } else {
    body += `

> ℹ️ Fast triage only — not escalated to deep review.
> Apply \`agent:groom\` to request a detailed outcome suggestion.`;
  }

  body += `

---
*Analyzed by simple-agent · models: ${models.join(" → ")}*`;

  return body;
}
