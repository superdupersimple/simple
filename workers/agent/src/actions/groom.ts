/**
 * GROOM — Deep review of an issue to suggest a concrete outcome.
 *
 * Single Claude call with codebase context. Reads the issue,
 * fetches relevant files, and asks the deep model for:
 *   - Root cause analysis
 *   - Concrete fix approach with pseudocode
 *   - Acceptance criteria
 *   - Risks and alternatives
 *
 * Posts the result as a structured GitHub comment.
 */

import type { Env } from "../index.js";
import { claude } from "../claude.js";
import { github } from "../github.js";

export async function groom(issueNumber: number, env: Env): Promise<any> {
  const ai = claude(env);
  const gh = github(env);

  const issue = await gh.getIssue(issueNumber);
  if (!issue) return { error: "issue not found" };

  // Read a small set of key files for context (keep it fast)
  const keyFiles = ["AGENTS.md", "workers/lighthouse/src/index.ts"];
  const fileContents: Record<string, string> = {};
  for (const path of keyFiles) {
    const file = await gh.getFile(path);
    if (file?.content) {
      fileContents[path] = atob(file.content).slice(0, 2000);
    }
  }

  // Single deep model call — full analysis
  const { result: outcome, response } = await ai.deep<{
    understanding: string;
    rootCause: string;
    approach: string;
    affectedFiles: Array<{ path: string; change: string }>;
    pseudocode: string;
    acceptanceCriteria: string[];
    risks: string[];
    confidence: "high" | "medium" | "low";
    effort: "trivial" | "small" | "medium" | "large";
    recommendation: "implement" | "needs_discussion" | "wont_fix" | "needs_more_info";
    recommendationReason: string;
  }>(
    `You are a senior engineer reviewing an issue for Simple Wallet — gasless dollar wallets for AI agents on Base.
Stack: TypeScript, Cloudflare Workers (Hono), vitest, ERC-4337.

Source context:
${Object.entries(fileContents).map(([p, c]) => `--- ${p} ---\n${c}`).join("\n\n")}

Analyze the issue and suggest a concrete outcome. Be specific about root cause, which files change, and pseudocode.
Respond with JSON only.`,
    `Issue #${issueNumber}: ${issue.title}

${issue.body?.slice(0, 3000)}

Labels: ${issue.labels?.map((l: any) => l.name).join(", ")}

Return JSON:
{
  "understanding": "restate the problem",
  "rootCause": "what causes this",
  "approach": "step-by-step fix",
  "affectedFiles": [{"path":"file.ts","change":"what changes"}],
  "pseudocode": "code sketch",
  "acceptanceCriteria": ["criterion"],
  "risks": ["risk"],
  "confidence": "high|medium|low",
  "effort": "trivial|small|medium|large",
  "recommendation": "implement|needs_discussion|wont_fix|needs_more_info",
  "recommendationReason": "why"
}`,
  );

  // Post the outcome
  const ci = { high: "🟢", medium: "🟡", low: "🔴" }[outcome.confidence];
  const ri = { implement: "✅", needs_discussion: "💬", wont_fix: "🚫", needs_more_info: "❓" }[outcome.recommendation];

  const comment = `## 🔍 Suggested Outcome

${ri} **${outcome.recommendation}** — ${outcome.recommendationReason}
${ci} Confidence: **${outcome.confidence}** · Effort: **${outcome.effort}**

### Understanding
${outcome.understanding}

### Root Cause
${outcome.rootCause}

### Fix Approach
${outcome.approach}

### Affected Files
${outcome.affectedFiles.map((f) => `- \`${f.path}\` — ${f.change}`).join("\n")}

### Pseudocode
\`\`\`typescript
${outcome.pseudocode}
\`\`\`

### Acceptance Criteria
${outcome.acceptanceCriteria.map((c) => `- [ ] ${c}`).join("\n")}

### Risks
${outcome.risks.map((r) => `- ⚠️ ${r}`).join("\n")}

---
*Reviewed by simple-agent (${response.model}). Apply \`agent:developer\` to implement.*`;

  await gh.commentOnIssue(issueNumber, comment);

  await gh.removeLabel(issueNumber, "agent:groom");
  await gh.addLabels(issueNumber, ["groomed"]);
  if (outcome.recommendation === "implement" && outcome.confidence !== "low") {
    await gh.addLabels(issueNumber, ["ready"]);
  }

  return {
    action: "groom",
    issue: issueNumber,
    recommendation: outcome.recommendation,
    confidence: outcome.confidence,
    effort: outcome.effort,
    model: response.model,
  };
}
