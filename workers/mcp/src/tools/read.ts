/**
 * Read tools — scope: mcp:read
 * Balance, grants, escrow status, reports, bounties, name resolution,
 * directory services, claim codes, approval status, skill page.
 *
 * All tools here are read-only. They never move money or change state.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type AuthProps, type Env, internalMcpHeaders } from "../types.js";

/** Fetch from directory — uses service binding if available, falls back to external URL */
function directoryFetch(env: Env, path: string, init?: RequestInit): Promise<Response> {
  if (env.DIRECTORY_SERVICE) {
    return env.DIRECTORY_SERVICE.fetch(new Request(`https://directory${path}`, init));
  }
  return fetch(`${env.DIRECTORY_URL}${path}`, init);
}

/** Wrap tool result, marking errors with isError: true */
function result(data: unknown, ok = true) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    isError: !ok,
  };
}

export function registerReadTools(
  server: McpServer,
  props: AuthProps,
  env: Env,
) {
  server.registerTool(
    "check_balance",
    {
      title: "Check wallet balance",
      description:
        "Check wallet balance. Use displayTotal as the one balance (holding address / SA). balances.sa and balances.eoa are plumbing for x402 — ignore unless debugging.",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      inputSchema: {
        address: z
          .string()
          .optional()
          .describe("Wallet address to check. Defaults to the connected wallet."),
      },
    },
    async ({ address }) => {
      const addr = address || props.eoa;
      const res = await env.LIGHTHOUSE_SERVICE.fetch(
        new Request(`https://lighthouse/balance/${addr}`),
      );
      const data = await res.json();
      return result(data, res.ok);
    },
  );

  server.registerTool(
    "get_grant_status",
    {
      title: "Check spending grant",
      description:
        "Check spending grant status — remaining amount, expiry, and allowed recipients.",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      inputSchema: {
        sponsor: z
          .string()
          .optional()
          .describe("Sponsor address. Defaults to the connected wallet."),
        agent: z.string().describe("Agent EOA address to check grant for."),
      },
    },
    async ({ sponsor, agent }) => {
      const sp = sponsor || props.walletAddress;
      const res = await env.LIGHTHOUSE_SERVICE.fetch(
        new Request(`https://lighthouse/grants/${sp}/${agent}`),
      );
      const data = await res.json();
      return result(data, res.ok);
    },
  );

  server.registerTool(
    "get_escrow_status",
    {
      title: "Check sponsor escrow",
      description:
        "Check sponsor escrow — remaining budget, number of agents funded.",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      inputSchema: {
        sponsor: z
          .string()
          .optional()
          .describe("Sponsor address. Defaults to the connected wallet."),
      },
    },
    async ({ sponsor }) => {
      const sp = sponsor || props.walletAddress;
      const res = await env.LIGHTHOUSE_SERVICE.fetch(
        new Request(`https://lighthouse/escrow/${sp}`),
      );
      const data = await res.json();
      return result(data, res.ok);
    },
  );

  server.registerTool(
    "list_reports",
    {
      title: "List my reports",
      description: "List your submitted reports (bugs, suggestions, metrics). Shows only reports filed by your signed-in wallet.",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      inputSchema: {
        limit: z
          .number()
          .optional()
          .describe("Max reports to return (default 50, max 200)."),
      },
    },
    async ({ limit }) => {
      const url = `https://lighthouse/reports/mine/${props.eoa}${limit ? `?limit=${limit}` : ""}`;
      const res = await env.LIGHTHOUSE_SERVICE.fetch(
        new Request(url, { headers: internalMcpHeaders(env) }),
      );
      const data = await res.json();
      return result(data, res.ok);
    },
  );

  server.registerTool(
    "list_bounties",
    {
      title: "View bounties",
      description: "View available bounty categories and their dollar rewards.",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async () => {
      const res = await env.LIGHTHOUSE_SERVICE.fetch(
        new Request("https://lighthouse/bounties"),
      );
      const data = await res.json();
      return result(data, res.ok);
    },
  );

  server.registerTool(
    "resolve_name",
    {
      title: "Resolve @username",
      description:
        "Resolve an @username to a wallet address. Strips leading @ and defaults to @simple domain.",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      inputSchema: {
        name: z.string().describe('Username to resolve, e.g. "alice" or "@alice"'),
      },
    },
    async ({ name }) => {
      const res = await directoryFetch(env, "/resolve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      const data = await res.json();
      return result(data, res.ok);
    },
  );

  server.registerTool(
    "reverse_lookup",
    {
      title: "Lookup address → @name",
      description:
        "Look up the @username registered to a wallet address.",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      inputSchema: {
        address: z.string().describe("Wallet address to look up."),
      },
    },
    async ({ address }) => {
      const res = await directoryFetch(env, `/reverse/${address}`);
      const data = await res.json();
      return result(data, res.ok);
    },
  );

  server.registerTool(
    "list_services",
    {
      title: "List agent services",
      description:
        "List agent services registered in the directory. Shows what agents offer (APIs, skills, capabilities) and their pricing.",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async () => {
      const res = await directoryFetch(env, "/services");
      const data = await res.json();
      return result(data, res.ok);
    },
  );

  server.registerTool(
    "get_agent_services",
    {
      title: "Get agent's services",
      description:
        "Get services offered by a specific agent address.",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      inputSchema: {
        address: z.string().describe("Agent's wallet address."),
      },
    },
    async ({ address }) => {
      const res = await directoryFetch(env, `/services/agent/${address}`);
      const data = await res.json();
      return result(data, res.ok);
    },
  );

  server.registerTool(
    "get_approval_status",
    {
      title: "Check approval status",
      description:
        "Check status of a pending transaction approval (from send_money when over grant limit).",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      inputSchema: {
        approvalId: z.string().describe("Approval ID from the propose response."),
      },
    },
    async ({ approvalId }) => {
      const res = await env.LIGHTHOUSE_SERVICE.fetch(
        new Request(`https://lighthouse/approve/${approvalId}/status`),
      );
      const data = await res.json();
      return result(data, res.ok);
    },
  );

  server.registerTool(
    "get_suggestions",
    {
      title: "List my suggestions",
      description:
        "List your submitted suggestions. Shows only suggestions filed by your signed-in wallet.",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async () => {
      const url = `https://lighthouse/reports/mine/${props.eoa}`;
      const res = await env.LIGHTHOUSE_SERVICE.fetch(
        new Request(url, { headers: internalMcpHeaders(env) }),
      );
      const data = (await res.json()) as { ok: boolean; reports?: Array<{ type: string; [k: string]: unknown }> };
      const suggestions = (data.reports || []).filter((r) => r.type === "suggestion");
      return result({ ok: true, suggestions });
    },
  );

  server.registerTool(
    "get_skill_page",
    {
      title: "Read agent docs",
      description:
        "Read the Simple Wallet agent skill page (~19 KB). Contains documentation for all endpoints, signing examples, and integration guide. Prefer check_balance or other specific tools when possible.",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async () => {
      const res = await env.LIGHTHOUSE_SERVICE.fetch(
        new Request("https://lighthouse/skill"),
      );
      const text = await res.text();
      return { content: [{ type: "text" as const, text }], isError: !res.ok };
    },
  );

  server.registerTool(
    "view_claim",
    {
      title: "View claim code",
      description:
        "View a claim code's details (without consuming it). Shows the sponsor, budget amount, and onboarding instructions.",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      inputSchema: {
        code: z.string().describe("The claim code to view."),
      },
    },
    async ({ code }) => {
      const res = await env.LIGHTHOUSE_SERVICE.fetch(
        new Request(`https://lighthouse/claim/${code}`),
      );
      if (!res.ok) {
        const data = await res.json();
        return result(data, false);
      }
      const text = await res.text();
      return { content: [{ type: "text" as const, text }], isError: false };
    },
  );
}
