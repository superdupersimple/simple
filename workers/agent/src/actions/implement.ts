/**
 * IMPLEMENT — Create a branch and PR with a fix for an issue.
 *
 * Triggered by: `agent:developer` label on an issue
 *
 * 1. Read the issue + grooming comment
 * 2. Read affected files from the repo
 * 3. Claude generates the fix
 * 4. Create branch `agent/issue-{N}`
 * 5. Commit the changes
 * 6. Open a draft PR
 * 7. Remove `agent:developer`, add `agent:review`
 *
 * LIMITATION: This runs in a CF Worker (no git clone).
 * We use the GitHub Contents API to read/write individual files.
 * This works for small/medium fixes. Large refactors need a full agent.
 */

import type { Env } from "../index.js";
import { claude } from "../claude.js";
import { github } from "../github.js";

export async function implement(issueNumber: number, env: Env): Promise<any> {
  const ai = claude(env);
  const gh = github(env);

  const issue = await gh.getIssue(issueNumber);
  if (!issue) return { error: "issue not found" };

  // Find grooming comment (from groom action)
  const comments = await gh.api(`/issues/${issueNumber}/comments`);
  const groomComment = comments?.find((c: any) => c.body?.includes("Agent Grooming"));

  // Parse affected files from grooming
  const affectedFiles: string[] = [];
  if (groomComment?.body) {
    const fileMatches = groomComment.body.matchAll(/`([a-zA-Z0-9_/.-]+\.(ts|tsx|js|mjs|json|toml|md))`/g);
    for (const m of fileMatches) affectedFiles.push(m[1]);
  }

  // Read the affected files
  const fileContents: Record<string, { content: string; sha: string }> = {};
  for (const path of affectedFiles.slice(0, 10)) {
    const file = await gh.getFile(path);
    if (file?.content) {
      fileContents[path] = { content: atob(file.content), sha: file.sha };
    }
  }

  if (Object.keys(fileContents).length === 0) {
    // Can't implement without knowing what files to change
    await gh.commentOnIssue(issueNumber, "⚠️ Agent could not determine which files to modify. Please add `agent:groom` first or specify affected files in the issue body.");
    return { action: "implement", error: "no files to modify" };
  }

  // Ask Claude for the implementation
  const impl = await ai.askJson<{
    changes: Array<{ path: string; content: string; action: "modify" | "create" }>;
    commitMessage: string;
    prBody: string;
    testInstructions: string;
  }>(
    `You are a developer agent for the Simple Wallet project.

Simple is a gasless dollar wallet for AI agents on Base (chain 8453).
Monorepo with TypeScript. Workers are Cloudflare Workers using Hono.
Tests use vitest. All addresses must be lowercase. Never hardcode secrets.

Current file contents:
${Object.entries(fileContents)
  .map(([path, { content }]) => `--- ${path} ---\n${content}`)
  .join("\n\n")}

IMPORTANT: Return the COMPLETE file content for each modified file, not just the diff.
Respond with JSON only.`,
    `Implement a fix for this issue:

Title: ${issue.title}
Body: ${issue.body}
${groomComment ? `\nGrooming notes:\n${groomComment.body}` : ""}

Return JSON:
{
  "changes": [
    { "path": "path/to/file.ts", "content": "full file content", "action": "modify|create" }
  ],
  "commitMessage": "fix: concise description (#${issueNumber})",
  "prBody": "PR description with what changed and why",
  "testInstructions": "how to verify the fix"
}`,
    { maxTokens: 8192 },
  );

  // Create branch from main
  const mainRef = await gh.getRef("heads/main");
  const branchName = `agent/issue-${issueNumber}`;
  const branchRef = `refs/heads/${branchName}`;

  try {
    await gh.createRef(branchRef, mainRef.object.sha);
  } catch (e: any) {
    // Branch might already exist — that's OK if we're responding to review feedback
    if (!e.message.includes("Reference already exists")) throw e;
  }

  // Commit changes
  for (const change of impl.changes) {
    const existing = fileContents[change.path];
    await gh.createOrUpdateFile(
      change.path,
      impl.commitMessage,
      change.content,
      branchName,
      existing?.sha,
    );
  }

  // Open draft PR
  const pr = await gh.createPR(
    `fix: ${issue.title} (#${issueNumber})`,
    branchName,
    "main",
    `${impl.prBody}

## Test Instructions
${impl.testInstructions}

---
Closes #${issueNumber}

*Implemented by simple-agent.*`,
  );

  // Update labels
  await gh.removeLabel(issueNumber, "agent:developer");
  await gh.addLabels(pr.number, ["agent:review"]);

  return {
    action: "implement",
    issue: issueNumber,
    pr: pr.number,
    branch: branchName,
    filesChanged: impl.changes.map((c) => c.path),
  };
}
