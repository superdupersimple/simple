/**
 * REVIEW — Two-tier PR review.
 *
 * Tier 1 (Haiku): Quick scan — does the diff look reasonable?
 * Tier 2 (Sonnet): Deep review — only if Tier 1 found concerns.
 *
 * Context: reads AGENTS.md, README.md, project rules, constants,
 * file tree, human comments, and past agent feedback.
 */

import { getOctokit, getRepo, buildSystemContext, CONSTANTS, redactSensitive } from "./context.mjs";
import { tiered } from "./claude.mjs";

const octokit = getOctokit();
const { owner, repo } = getRepo();
const prNumber = parseInt(process.env.PR_NUMBER);

async function main() {
  console.log(`Reviewing PR #${prNumber}...`);

  const { data: pr } = await octokit.pulls.get({ owner, repo, pull_number: prNumber });
  const { data: files } = await octokit.pulls.listFiles({ owner, repo, pull_number: prNumber });

  // Read PR comments — human feedback guides the review
  const { data: prComments } = await octokit.issues.listComments({ owner, repo, issue_number: prNumber });
  const humanComments = prComments.filter(c => !c.user?.login?.includes("[bot]") && !c.body?.startsWith("## 🔍"));
  const commentContext = humanComments
    .map(c => `@${c.user?.login}: ${c.body?.slice(0, 500)}`)
    .join("\n\n");
  console.log(`PR comments: ${prComments.length} total, ${humanComments.length} human`);

  // Load codebase context + lessons from past reviews
  console.log("Loading codebase context + lessons...");
  const systemContext = await buildSystemContext(octokit, owner, repo, {
    includeLessons: true,
  });

  const diffSummary = files.map(f =>
    `--- ${f.filename} (${f.status}, +${f.additions}/-${f.deletions}) ---\n${f.patch?.slice(0, 2000) ?? "(binary)"}`,
  ).join("\n\n");

  // Find linked issue context
  const issueMatch = pr.body?.match(/Closes #(\d+)/);
  let issueContext = "";
  if (issueMatch) {
    try {
      const { data: issue } = await octokit.issues.get({ owner, repo, issue_number: parseInt(issueMatch[1]) });
      issueContext = `Linked Issue #${issue.number}: ${issue.title}\n${issue.body?.slice(0, 1000)}`;
    } catch {}
  }

  console.log(`PR: ${pr.title} (${files.length} files changed)`);

  // Two-tier review
  const { triage, outcome, escalated, models } = await tiered({
    triageSystem: `You quickly scan PR diffs for the Simple Wallet project.

${CONSTANTS}

Check for: obvious bugs, security issues, missing error handling, hardcoded secrets,
wrong addresses (must match the constants above), missing lowercase normalization.
If it looks clean, say so. Only escalate if something actually concerns you.
Respond with JSON only.`,
    triagePrompt: `Quick scan this PR:

Title: ${pr.title}
${issueContext}
${commentContext ? `\nHuman comments on this PR (read these first):\n${commentContext.slice(0, 1000)}` : ""}

Diff:
${diffSummary.slice(0, 6000)}

Return JSON:
{"looksClean":boolean,"concerns":["concern"],"securityFlags":["flag"],"escalate":boolean,"quickVerdict":"approve|comment|escalate"}`,
    shouldEscalate: (t) => t.escalate || t.securityFlags?.length > 0,

    outcomeSystem: `You are a senior code reviewer for Simple Wallet.

${systemContext}

Be constructive. Approve if solid. Request changes only for real issues.
Respond with JSON only.`,
    outcomePrompt: (t) => `Deep review needed. Quick scan flagged: ${t.concerns?.join("; ")}
${t.securityFlags?.length ? `Security flags: ${t.securityFlags.join("; ")}` : ""}

PR: ${pr.title}
${issueContext}
${commentContext ? `\nHuman comments:\n${commentContext.slice(0, 1000)}` : ""}

Full diff:
${diffSummary.slice(0, 10000)}

Return JSON:
{"summary":"paragraph","verdict":"approve|request_changes|comment","findings":[{"severity":"critical|warning|nit|praise","file":"path","description":"...","suggestedFix":"..."}],"securityAnalysis":"...","testAssessment":"..."}`,
  });

  console.log(`Escalated: ${escalated}, Models: ${models.join(" → ")}`);

  let reviewBody, event;

  if (!escalated) {
    if (triage.quickVerdict === "approve") {
      reviewBody = `✅ Quick review — looks good.\n\n---\n*Reviewed by simple-agent (${models[0]}) — fast path*`;
      event = "APPROVE";
    } else {
      reviewBody = `💬 Quick scan notes:\n${triage.concerns?.map(c => `- ${c}`).join("\n")}\n\n---\n*Reviewed by simple-agent (${models[0]}) — fast path*`;
      event = "COMMENT";
    }
  } else {
    const deep = outcome;
    const findings = deep.findings?.map(f => {
      const icon = { critical: "🔴", warning: "🟡", nit: "💅", praise: "✅" }[f.severity];
      let line = `${icon} **${f.severity}** · \`${f.file}\`\n${f.description}`;
      if (f.suggestedFix) line += `\n> 💡 ${f.suggestedFix}`;
      return line;
    }).join("\n\n") ?? "";

    reviewBody = `## 🔍 Deep Review

${deep.summary}

### Findings
${findings || "No specific findings."}

### Security
${deep.securityAnalysis}

### Tests
${deep.testAssessment}

---
*Reviewed by simple-agent (${models.join(" → ")}) — escalated from quick scan*`;
    event = { approve: "APPROVE", request_changes: "REQUEST_CHANGES", comment: "COMMENT" }[deep.verdict] ?? "COMMENT";
  }

  // Defense in depth: scrub operational PII before posting the public review (#99).
  await octokit.pulls.createReview({ owner, repo, pull_number: prNumber, body: redactSensitive(reviewBody), event });
  try { await octokit.issues.removeLabel({ owner, repo, issue_number: prNumber, name: "agent:review" }); } catch {}

  console.log(`Review posted: ${event}`);
}

main().catch(e => { console.error(e); process.exit(1); });
