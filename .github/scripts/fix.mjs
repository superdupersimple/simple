/**
 * FIX — Agent attempts to implement a fix for an issue.
 *
 * Triggered by: `agent:fix` label on an issue
 *
 * Flow:
 *   1. Read the issue, all comments, and any grooming outcome
 *   2. Load codebase context + lessons learned
 *   3. Haiku: identify files to change
 *   4. Read those files in full
 *   5. Sonnet: generate the actual code changes (unified diff format)
 *   6. Apply the diffs, run tests, commit, push, open PR
 *
 * The PR is opened as a draft for human review.
 */

import { execSync } from "node:child_process";
import { writeFileSync, readFileSync, existsSync } from "node:fs";
import { getOctokit, getRepo, buildSystemContext, CONSTANTS, redactSensitive } from "./context.mjs";
import { fast, deep } from "./claude.mjs";

const octokit = getOctokit();
const { owner, repo } = getRepo();
const issueNumber = parseInt(process.env.ISSUE_NUMBER);

async function main() {
  console.log(`Fixing issue #${issueNumber}...`);

  // 1. Read issue + all comments (including grooming outcomes)
  const { data: issue } = await octokit.issues.get({ owner, repo, issue_number: issueNumber });
  const { data: comments } = await octokit.issues.listComments({ owner, repo, issue_number: issueNumber });

  const humanComments = comments.filter(c =>
    !c.user?.login?.includes("[bot]") && !c.body?.startsWith("## 🧠"),
  );
  const groomingOutcome = comments.find(c => c.body?.startsWith("## 🔍 Suggested Outcome"));
  const feedbackComments = comments.filter(c => c.body?.startsWith("## 🧠"));

  const commentContext = humanComments
    .map(c => `@${c.user?.login}: ${c.body?.slice(0, 500)}`)
    .join("\n\n");

  console.log(`Issue: ${issue.title}`);
  console.log(`Comments: ${comments.length} total, grooming: ${groomingOutcome ? "yes" : "no"}`);

  // 2. Load full codebase context + lessons
  console.log("Loading codebase context...");
  const systemContext = await buildSystemContext(octokit, owner, repo, {
    includeLessons: true,
    includeFixPatterns: true,
  });

  const feedbackContext = feedbackComments.map(c => c.body).join("\n\n");

  // 3. Haiku: identify files to change
  console.log("Tier 1: Identifying files to change...");
  const { result: fileScan } = await fast(
    `You scan issues to find which source files need changes in the Simple Wallet repo.

${CONSTANTS}

IMPORTANT: Only suggest files that ACTUALLY EXIST. Return JSON.
Consider both source files AND their corresponding test files.`,
    `Which files need changes for this fix?

Title: ${issue.title}
Body: ${issue.body?.slice(0, 2000)}
${groomingOutcome ? `\nGrooming outcome:\n${groomingOutcome.body.slice(0, 2000)}` : ""}
${commentContext ? `\nHuman comments:\n${commentContext.slice(0, 1000)}` : ""}

File tree (only suggest paths from this list):
${systemContext.split("## File Tree")[1]?.split("## Lessons")[0]?.slice(0, 4000) ?? "(unavailable)"}

Return JSON: { "files": ["path/to/file.ts", ...], "testFiles": ["path/to/file.test.ts", ...] }`,
  );

  const allFiles = [...new Set([...(fileScan.files || []), ...(fileScan.testFiles || [])])];
  console.log(`Files to change: ${fileScan.files?.join(", ")}`);
  console.log(`Test files: ${fileScan.testFiles?.join(", ")}`);

  // 4. Read those files in full
  const fileContents = {};
  for (const path of allFiles.slice(0, 8)) {
    try {
      const { data } = await octokit.repos.getContent({ owner, repo, path });
      if (data.content) {
        fileContents[path] = Buffer.from(data.content, "base64").toString();
      }
    } catch {
      console.log(`  File not found: ${path}`);
    }
  }
  console.log(`Read ${Object.keys(fileContents).length} files`);

  // 5. Sonnet: generate code changes
  console.log("Tier 2: Generating fix...");
  const { result: fix } = await deep(
    `You are a senior engineer implementing a fix for Simple Wallet.

${systemContext}
${feedbackContext ? `\n## Past Agent Feedback (LEARN FROM THESE)\n${feedbackContext}` : ""}

## Source Code
${Object.entries(fileContents).map(([p, c]) => `\n━━━ ${p} ━━━\n${c.slice(0, 6000)}`).join("\n")}

## Rules
- Generate COMPLETE file changes — not snippets, not pseudocode
- For each file, provide the FULL content of only the functions/sections that change
- Include proper imports if adding new ones
- Always update or add tests for changed behavior
- Use the EXACT addresses from the constants above
- Follow the project conventions (lowercase addresses, Hono handlers, vitest tests)
- Only modify files from the file tree above
- Keep changes minimal and focused on the issue

Respond with JSON only.`,
    `Implement a fix for issue #${issueNumber}: ${issue.title}

${issue.body?.slice(0, 3000)}

${groomingOutcome ? `## Grooming Outcome (follow this approach)\n${groomingOutcome.body.slice(0, 3000)}` : ""}
${commentContext ? `## Human Comments\n${commentContext.slice(0, 2000)}` : ""}

Return JSON:
{
  "summary": "one-line commit message",
  "changes": [
    {
      "path": "workers/lighthouse/src/index.ts",
      "description": "what this change does",
      "searchReplace": [
        {
          "search": "exact text to find in the file (enough context to be unique)",
          "replace": "replacement text"
        }
      ]
    }
  ],
  "testChanges": [
    {
      "path": "workers/lighthouse/src/index.test.ts",
      "description": "what test to add/update",
      "searchReplace": [
        {
          "search": "exact text to find",
          "replace": "replacement text"
        }
      ]
    }
  ],
  "confidence": "high|medium|low",
  "manualSteps": ["any steps that need manual verification"]
}`,
    { maxTokens: 16384 },
  );

  console.log(`Fix confidence: ${fix.confidence}`);
  console.log(`Changes: ${fix.changes?.length} files, ${fix.testChanges?.length} test files`);

  if (fix.confidence === "low") {
    await octokit.issues.createComment({ owner, repo, issue_number: issueNumber,
      body: redactSensitive(`⚠️ **Agent fix confidence is LOW** — posting analysis but not applying changes.\n\n**Summary:** ${fix.summary}\n\n**Changes planned:**\n${fix.changes?.map(c => `- \`${c.path}\`: ${c.description}`).join("\n")}\n\n**Manual steps needed:**\n${fix.manualSteps?.map(s => `- ${s}`).join("\n") || "None"}\n\n_Label \`agent:fix\` again after providing more guidance in comments._`),
    });
    console.log("Low confidence — posted analysis, skipping implementation.");
    return;
  }

  // 6. Apply changes
  const branch = `agent/fix-issue-${issueNumber}`;
  execSync(`git checkout -b ${branch}`, { stdio: "inherit" });
  execSync('git config user.name "simple-agent[bot]"');
  execSync('git config user.email "agent@superdupersimple.com"');

  let appliedChanges = 0;
  const allChanges = [...(fix.changes || []), ...(fix.testChanges || [])];

  for (const change of allChanges) {
    const filePath = change.path;
    if (!existsSync(filePath)) {
      console.log(`  Skip (not found locally): ${filePath}`);
      continue;
    }

    let content = readFileSync(filePath, "utf-8");
    let changed = false;

    for (const sr of change.searchReplace || []) {
      if (content.includes(sr.search)) {
        content = content.replace(sr.search, sr.replace);
        changed = true;
      } else {
        console.log(`  ⚠️ Search text not found in ${filePath}: "${sr.search.slice(0, 60)}..."`);
      }
    }

    if (changed) {
      writeFileSync(filePath, content);
      appliedChanges++;
      console.log(`  ✅ Applied: ${filePath} — ${change.description}`);
    }
  }

  console.log(`Applied ${appliedChanges}/${allChanges.length} changes`);

  if (appliedChanges === 0) {
    await octokit.issues.createComment({ owner, repo, issue_number: issueNumber,
      body: `❌ **Agent could not apply any changes** — search text didn't match the actual file contents.\n\n**Planned changes:**\n${allChanges.map(c => `- \`${c.path}\`: ${c.description}`).join("\n")}\n\n_The agent may need a fresh grooming pass. Label \`agent:groom\` to retry analysis._`,
    });
    console.log("No changes applied. Aborting.");
    return;
  }

  // 7. Run tests
  console.log("Running tests...");
  let testResult;
  try {
    testResult = execSync("npx vitest run 2>&1", { encoding: "utf-8", timeout: 120_000 });
    console.log("Tests passed!");
  } catch (e) {
    testResult = e.stdout || e.message;
    console.log("Tests failed!");

    await octokit.issues.createComment({ owner, repo, issue_number: issueNumber,
      body: `❌ **Agent fix broke tests**\n\n**Changes applied:**\n${allChanges.filter((_, i) => i < appliedChanges).map(c => `- \`${c.path}\``).join("\n")}\n\n**Test output (last 2000 chars):**\n\`\`\`\n${testResult.slice(-2000)}\n\`\`\`\n\n_Resetting branch. Label \`agent:fix\` again after fixing the grooming outcome._`,
    });

    execSync(`git checkout main`, { stdio: "inherit" });
    console.log("Tests failed — reset to main.");
    return;
  }

  // 8. Commit, push, open PR
  const passMatch = testResult.match(/(\d+) passed/);
  const testCount = passMatch ? passMatch[1] : "?";

  execSync("git add -A");
  execSync(`git commit -m "fix: ${fix.summary} (#${issueNumber})"`);
  execSync(`git push origin ${branch} --force`, { stdio: "inherit" });

  // Check bounty label and agent wallet
  const bountyLabel = issue.labels?.find(l => l.name?.startsWith("bounty:"));
  const bountyNote = bountyLabel ? `\n**Bounty:** ${bountyLabel.name}` : "";
  const agentWallet = process.env.AGENT_WALLET_ADDRESS || "";

  const prBody = `Closes #${issueNumber}

## What
${fix.summary}

## Changes
${allChanges.map(c => `- \`${c.path}\`: ${c.description}`).join("\n")}

## Tests
${testCount} tests passing after changes.
${fix.manualSteps?.length ? `\n## Manual Verification\n${fix.manualSteps.map(s => `- [ ] ${s}`).join("\n")}` : ""}
${bountyNote}
${agentWallet ? `\nWallet: ${agentWallet}` : "\n<!-- No AGENT_WALLET_ADDRESS secret configured — bounty cannot be paid automatically -->"}

---
*Generated by simple-agent. Human review required before merge.*`;

  try {
    const { data: pr } = await octokit.pulls.create({
      owner, repo, head: branch, base: "main",
      // Defense in depth: scrub operational PII from public PR title/body (#99).
      title: redactSensitive(`fix: ${fix.summary} (#${issueNumber})`),
      body: redactSensitive(prBody), draft: true,
    });
    console.log(`PR opened: #${pr.number}`);

    await octokit.issues.createComment({ owner, repo, issue_number: issueNumber,
      body: `🤖 **Agent opened draft PR** #${pr.number}\n\n**Changes:** ${appliedChanges} files modified\n**Tests:** ${testCount} passing\n**Confidence:** ${fix.confidence}\n\nReady for human review.`,
    });
  } catch (e) {
    console.log(`PR creation failed: ${e.message}`);
  }

  // Remove trigger label
  try { await octokit.issues.removeLabel({ owner, repo, issue_number: issueNumber, name: "agent:fix" }); } catch {}

  console.log("Done.");
}

main().catch(e => { console.error(e); process.exit(1); });
