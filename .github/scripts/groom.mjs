/**
 * GROOM — Deep review of an issue to suggest a concrete outcome.
 *
 * Triggered by: `agent:groom` label on an issue
 *
 * Two-tier:
 *   1. Haiku identifies which source files are relevant
 *   2. Sonnet reads the code and suggests a concrete outcome
 *
 * Context: reads AGENTS.md, README.md, project rules, and the file
 * tree so Claude knows all addresses, conventions, and actual paths.
 *
 * Human comments on the issue are read and override the original body.
 *
 * Posts a structured comment with root cause, fix approach,
 * pseudocode, acceptance criteria, and risks.
 */

import { getOctokit, getRepo, buildSystemContext, CONSTANTS, redactSensitive } from "./context.mjs";
import { fast, deep } from "./claude.mjs";

const octokit = getOctokit();
const { owner, repo } = getRepo();
const issueNumber = parseInt(process.env.ISSUE_NUMBER);

async function main() {
  console.log(`Grooming issue #${issueNumber}...`);

  // 1. Read the issue AND all comments
  const { data: issue } = await octokit.issues.get({ owner, repo, issue_number: issueNumber });
  console.log(`Issue: ${issue.title}`);

  const { data: comments } = await octokit.issues.listComments({ owner, repo, issue_number: issueNumber });
  const humanComments = comments.filter(c => !c.user?.login?.includes("[bot]") && !c.body?.startsWith("## 🔍") && !c.body?.startsWith("## 🧠"));
  const feedbackComments = comments.filter(c => c.body?.startsWith("## 🧠 Agent Feedback"));
  const commentContext = humanComments
    .map(c => `@${c.user?.login} (${c.created_at}): ${c.body}`)
    .join("\n\n");
  console.log(`Comments: ${comments.length} total, ${humanComments.length} human, ${feedbackComments.length} feedback`);

  // 2. Load codebase context (AGENTS.md, README, file tree, constants, lessons, fix patterns)
  console.log("Loading codebase context + lessons learned...");
  const systemContext = await buildSystemContext(octokit, owner, repo, {
    includeLessons: true,
    includeFixPatterns: true,
  });

  // 3. Collect past feedback so the agent learns from mistakes
  const feedbackContext = feedbackComments
    .map(c => c.body)
    .join("\n\n");

  // 4. Haiku: identify relevant files
  console.log("Tier 1: Identifying relevant files...");
  const { result: fileScan } = await fast(
    `You scan issue descriptions to find relevant source files in the Simple Wallet repo.

${CONSTANTS}

IMPORTANT: Only suggest files that ACTUALLY EXIST. Here is the real file tree.
For extension issues: ALWAYS include Settings.tsx, Home.tsx, background.ts, and App.tsx — the groomer needs the full UI context to avoid missing existing components.
Return JSON: { "files": ["path/to/file.ts", ...] } (max 8 files, must be from the tree below)`,
    `Which files are relevant to this issue?

Title: ${issue.title}
Body: ${issue.body?.slice(0, 2000)}
Labels: ${issue.labels?.map(l => l.name).join(", ")}
${commentContext ? `\nHuman comments (read these — they may redirect the approach):\n${commentContext.slice(0, 1000)}` : ""}
${feedbackContext ? `\nPast agent feedback (learn from these mistakes):\n${feedbackContext.slice(0, 1000)}` : ""}

File tree (only suggest paths from this list):
${systemContext.split("## File Tree")[1]?.slice(0, 4000) ?? "(unavailable)"}`,
  );

  console.log(`Files identified: ${fileScan.files.join(", ")}`);

  // 5. Read those files from the repo
  const fileContents = {};
  for (const path of fileScan.files.slice(0, 8)) {
    try {
      const { data } = await octokit.repos.getContent({ owner, repo, path });
      if (data.content) {
        fileContents[path] = Buffer.from(data.content, "base64").toString().slice(0, 4000);
      }
    } catch {
      console.log(`  File not found: ${path}`);
    }
  }
  console.log(`Read ${Object.keys(fileContents).length} files`);

  // 6. Sonnet: deep analysis with full codebase context
  console.log("Tier 2: Deep analysis...");
  const { result: outcome, response } = await deep(
    `You are a senior engineer reviewing an issue for Simple Wallet — gasless dollar wallets for AI agents on Radius (chain 723487).

${systemContext}
${feedbackContext ? `\n## Past Agent Feedback (LEARN FROM THESE — do not repeat the same mistakes)\n${feedbackContext}` : ""}

Source code for relevant files:
${Object.entries(fileContents).map(([p, c]) => `\n━━━ ${p} ━━━\n${c}`).join("\n")}

Analyze the issue and suggest a concrete outcome.

BEFORE writing your analysis, apply the Deep Analysis Framework:
1. READ the actual functions in the source code above — do NOT suggest adding code that already exists
2. If the fix touches a function, verify what that function CURRENTLY does before proposing changes
3. Check if a similar issue was already fixed (see fix patterns and lessons above)
4. Name the SPECIFIC test command or curl that would prove your fix works
5. If you can't name the proof, you don't understand the fix well enough — say so
6. ONLY use function/variable names that appear in the source code above — NEVER invent function names. If you need a function that doesn't exist yet, explicitly say "new function" in your pseudocode.
7. If the issue contains direct questions from the reporter (e.g. "can X happen?", "where did Y go?"), ANSWER each question explicitly in your understanding section. Don't just analyze the root cause — address what the reporter asked.
8. Before proposing new UI, CHECK if related UI already exists in the same file or screen. The source code is above — search it for similar components, sections, or patterns.

Be specific about root cause, which files change, and include pseudocode.
Use ONLY addresses and constants from the documentation above — NEVER use canonical/default addresses.
Only reference files that exist in the file tree above.
Respond with JSON only.`,
    `Issue #${issueNumber}: ${issue.title}

${issue.body?.slice(0, 3000)}

Labels: ${issue.labels?.map(l => l.name).join(", ")}
${commentContext ? `\n## Human Comments (IMPORTANT — these override the original issue if they redirect the approach)\n${commentContext.slice(0, 2000)}` : ""}

Return JSON:
{
  "understanding": "restate the problem",
  "rootCause": "what causes this",
  "approach": "step-by-step fix approach",
  "affectedFiles": [{"path":"file.ts","change":"what changes"}],
  "pseudocode": "code sketch of the fix",
  "acceptanceCriteria": ["criterion 1", "criterion 2"],
  "verification": "exact command(s) to prove the fix works — e.g. npx vitest run, curl endpoint, on-chain read",
  "risks": ["potential risk"],
  "confidence": "high|medium|low",
  "effort": "trivial|small|medium|large",
  "recommendation": "implement|needs_discussion|wont_fix|needs_more_info",
  "recommendationReason": "why this recommendation"
}`,
    { maxTokens: 16384 },
  );

  console.log(`Outcome: ${outcome.recommendation} (${outcome.confidence} confidence)`);

  // 7. Post the outcome as a comment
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
${outcome.affectedFiles.map(f => `- \`${f.path}\` — ${f.change}`).join("\n")}

### Pseudocode
\`\`\`typescript
${outcome.pseudocode}
\`\`\`

### Acceptance Criteria
${outcome.acceptanceCriteria.map(c => `- [ ] ${c}`).join("\n")}

### Verification
\`\`\`bash
${outcome.verification || "npx vitest run"}
\`\`\`

### Risks
${outcome.risks.map(r => `- ⚠️ ${r}`).join("\n")}

---
*Reviewed by simple-agent (${response.model}). Context: AGENTS.md, README.md, file tree, ${Object.keys(fileContents).length} source files, ${humanComments.length} human comments, ${feedbackComments.length} past feedback items.*
*Apply \`agent:developer\` to implement, or discuss in comments.*`;

  // Defense in depth: scrub any operational PII before posting publicly (#99).
  await octokit.issues.createComment({ owner, repo, issue_number: issueNumber, body: redactSensitive(comment) });
  console.log("Posted outcome comment");

  // 7b. Validate Reporter-Wallet attribution (#49)
  const hasReporterWallet = /Reporter-Wallet:\s*0x[0-9a-fA-F]{40}/i.test(issue.body ?? "");
  const isZeroWallet = /Reporter-Wallet:\s*0x0{40}/i.test(issue.body ?? "");
  const isFeedback = issue.labels?.some(l => l.name === "feedback" || l.name === "bug" || l.name === "security");
  if (isFeedback && (!hasReporterWallet || isZeroWallet)) {
    const walletWarning = isZeroWallet
      ? "⚠️ **Reporter-Wallet is the zero address** (template default). Update it with the reporter's real EOA for bounty attribution."
      : "⚠️ **Missing Reporter-Wallet** — this issue has no `Reporter-Wallet: 0x...` line. Add one so the reporter can receive their bounty when the finding is accepted.";
    await octokit.issues.createComment({ owner, repo, issue_number: issueNumber, body: walletWarning });
    await octokit.issues.addLabels({ owner, repo, issue_number: issueNumber, labels: ["needs-wallet"] });
    console.log("Flagged: missing Reporter-Wallet");
  }

  // 8. Update labels
  try { await octokit.issues.removeLabel({ owner, repo, issue_number: issueNumber, name: "agent:groom" }); } catch {}
  await octokit.issues.addLabels({ owner, repo, issue_number: issueNumber, labels: ["groomed"] });
  if (outcome.recommendation === "implement" && outcome.confidence !== "low") {
    await octokit.issues.addLabels({ owner, repo, issue_number: issueNumber, labels: ["ready"] });
  } else if (outcome.recommendation === "needs_discussion") {
    await octokit.issues.addLabels({ owner, repo, issue_number: issueNumber, labels: ["needs-discussion"] });
  }

  console.log("Done.");
}

main().catch(e => { console.error(e); process.exit(1); });
