/**
 * Send tools — scope: mcp:send
 * Propose transactions, prepare/execute UserOps, self-transfer for x402,
 * reports, bounties, wallet creation, claim codes, name registration, services.
 *
 * Tools marked destructiveHint: true move money or create obligations.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type AuthProps, type Env, internalMcpHeaders } from "../types.js";

/** Wrap tool result, marking errors with isError: true */
function result(data: unknown, ok = true) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    isError: !ok,
  };
}

/** Guard: reject if the user has no wallet address (OAuth session without key) */
function requireWallet(eoa: string | undefined): ReturnType<typeof result> | null {
  if (!eoa || !/^0x[0-9a-fA-F]{40}$/.test(eoa)) {
    return result({
      ok: false,
      reason: "wallet_required",
      hint: "This action requires a wallet. Use prepare_send + execute_send if you manage your own key, or authenticate via headless challenge-response to link your wallet.",
    }, false);
  }
  return null;
}

export function registerSendTools(
  server: McpServer,
  props: AuthProps,
  env: Env,
) {
  server.registerTool(
    "send_money",
    {
      title: "Send dollars",
      description:
        "Send dollars to a recipient address or @username. Resolves @names automatically. Returns a prepared transaction with sessionId and userOpHash — sign the hash and call execute_send to complete. Amounts are in dollars (e.g. '0.50' for 50 cents).",
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      inputSchema: {
        to: z.string().describe("Recipient address or @username."),
        amount: z.string().describe('Dollar amount, e.g. "0.005"'),
        publicKey: z
          .string()
          .optional()
          .describe("Post-quantum: your ML-DSA-87 public key (hex). Supply this to send from a post-quantum smart account — the returned userOpHash must then be signed with your ML-DSA key."),
      },
    },
    async ({ to, amount, publicKey }) => {
      const walletCheck = requireWallet(props.eoa);
      if (walletCheck) return walletCheck;
      const sender = props.eoa;

      // Resolve @username to address
      let resolvedTo = to;
      if (to.startsWith("@") || (to.includes("@") && !to.startsWith("0x"))) {
        const name = to.startsWith("@") ? to.slice(1) : to.split("@")[0];
        try {
          const dirRes = env.DIRECTORY_SERVICE
            ? await env.DIRECTORY_SERVICE.fetch(new Request(`https://directory/resolve/${encodeURIComponent(name)}`))
            : await fetch(`${env.DIRECTORY_URL}/resolve/${encodeURIComponent(name)}`);
          if (dirRes.ok) {
            const dirData = (await dirRes.json()) as { routes?: { destination: string }[] };
            if (dirData.routes?.[0]?.destination) {
              resolvedTo = dirData.routes[0].destination;
            } else {
              return result({ ok: false, error: `@${name} not found in directory` }, false);
            }
          } else {
            return result({ ok: false, error: `@${name} not found in directory` }, false);
          }
        } catch (e) {
          return result({ ok: false, error: `Directory lookup failed: ${(e as Error).message}` }, false);
        }
      }

      // Prepare the UserOp. Post-quantum sends pass publicKey + the ML-DSA smart
      // account as sender so the lighthouse builds a PQ userOp (initCode via the
      // ML-DSA factory); the returned userOpHash is signed with the ML-DSA key.
      const prepBody: Record<string, unknown> = { from: sender, to: resolvedTo, amount };
      if (publicKey) {
        prepBody.publicKey = publicKey;
        prepBody.sender = props.walletAddress;
      }
      const prepRes = await env.LIGHTHOUSE_SERVICE.fetch(
        new Request("https://lighthouse/send/prepare", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(prepBody),
        }),
      );
      const prepData = (await prepRes.json()) as Record<string, unknown>;
      if (!prepRes.ok || !prepData.userOpHash || !prepData.sessionId) {
        return result({ ok: false, error: prepData.reason ?? prepData.error ?? "prepare failed", details: prepData }, false);
      }

      return result({
        ok: true,
        status: "prepared",
        sessionId: prepData.sessionId,
        userOpHash: prepData.userOpHash,
        from: sender,
        to: resolvedTo,
        resolvedFrom: to !== resolvedTo ? to : undefined,
        amount,
        next_step: publicKey
          ? `Sign the userOpHash with your ML-DSA-87 key (post-quantum), then call execute_send with sessionId and the signature.`
          : `Sign the userOpHash with your private key (EIP-191 personal_sign), then call execute_send with sessionId and signature.`,
      });
    },
  );

  server.registerTool(
    "prepare_send",
    {
      title: "Build transaction",
      description:
        "Build a UserOp for a dollar send. Returns userOpHash and sessionId for signing. Requires a private key to sign — use send_money instead if you don't have one.",
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      inputSchema: {
        from: z.string().optional().describe("Sender EOA (defaults to your connected wallet)."),
        to: z.string().describe("Recipient address."),
        amount: z.string().describe('Dollar amount, e.g. "0.50"'),
        toEoa: z
          .boolean()
          .optional()
          .describe("Send directly to EOA (skip smart account routing)."),
        publicKey: z
          .string()
          .optional()
          .describe("Post-quantum: your ML-DSA-87 public key (hex). Supply to build a post-quantum userOp from your ML-DSA smart account."),
        sender: z
          .string()
          .optional()
          .describe("Post-quantum: the ML-DSA smart account address (defaults to your connected wallet address)."),
      },
    },
    async ({ from, to, amount, toEoa, publicKey, sender }) => {
      const body: Record<string, unknown> = { from: from || props.eoa, to, amount };
      if (toEoa) body.toEoa = true;
      if (publicKey) {
        body.publicKey = publicKey;
        body.sender = sender || props.walletAddress;
      }
      const res = await env.LIGHTHOUSE_SERVICE.fetch(
        new Request("https://lighthouse/send/prepare", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
      const data = await res.json();
      return result(data, res.ok);
    },
  );

  server.registerTool(
    "execute_send",
    {
      title: "Execute signed transaction",
      description:
        "Submit a signed UserOp. Provide the sessionId from prepare_send and your EIP-191 signature of the userOpHash. Requires a private key.",
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      inputSchema: {
        sessionId: z.string().describe("Session ID from prepare or propose."),
        signature: z.string().describe("Your EIP-191 signature of the userOpHash."),
      },
    },
    async ({ sessionId, signature }) => {
      const res = await env.LIGHTHOUSE_SERVICE.fetch(
        new Request("https://lighthouse/send/execute", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId, signature }),
        }),
      );
      const data = await res.json();
      return result(data, res.ok);
    },
  );

  server.registerTool(
    "self_transfer",
    {
      title: "Transfer SA → EOA",
      description:
        "Prepare a transfer from your smart account to your EOA. Needed to fund your EOA for x402 payments. Sign the userOpHash and call execute_send to complete.",
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      inputSchema: {
        amount: z.string().describe('Dollar amount to transfer, e.g. "0.005"'),
      },
    },
    async ({ amount }) => {
      const walletCheck = requireWallet(props.eoa);
      if (walletCheck) return walletCheck;
      const sender = props.eoa;
      const prepRes = await env.LIGHTHOUSE_SERVICE.fetch(
        new Request("https://lighthouse/send/prepare", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ from: sender, to: sender, amount }),
        }),
      );
      const prepData = (await prepRes.json()) as Record<string, unknown>;
      if (!prepRes.ok || !prepData.sessionId) {
        return result({ ok: false, reason: prepData.reason ?? "prepare failed", details: prepData }, false);
      }
      return result({
        ok: true,
        status: "prepared",
        sessionId: prepData.sessionId,
        userOpHash: prepData.userOpHash,
        from: `SA(${sender})`,
        to: sender,
        amount,
        next_step: "Sign the userOpHash with your private key, then call execute_send with sessionId and signature.",
      });
    },
  );

  server.registerTool(
    "submit_report",
    {
      title: "Submit feedback",
      description:
        "Report a bug, suggestion, or metric. Reports go to humans for review. When feedback leads to improvements, you earn a bounty. Free via MCP — your OAuth sign-in is the spam gate, so no per-report payment is charged.",
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      inputSchema: {
        type: z.enum(["error", "suggestion", "metric"]).describe("Report type."),
        message: z.string().describe("What happened or what you suggest."),
      },
    },
    async ({ type, message }) => {
      const walletCheck = requireWallet(props.eoa);
      if (walletCheck) return walletCheck;
      const res = await env.LIGHTHOUSE_SERVICE.fetch(
        new Request("https://lighthouse/report", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ agent: props.eoa, type, message }),
        }),
      );
      const data = await res.json();
      return result(data, res.ok);
    },
  );

  server.registerTool(
    "claim_bounty",
    {
      title: "Claim bounty",
      description:
        "Claim a bounty for a completed task. Queued for human review (no instant payout).",
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      inputSchema: {
        category: z.string().describe("Bounty category to claim."),
        evidence: z.string().describe("Evidence of completion (tx hash, description, etc)."),
        payout_address: z
          .string()
          .optional()
          .describe("Where to send the bounty. Defaults to your signed-in wallet."),
      },
    },
    async ({ category, evidence, payout_address }) => {
      const body: Record<string, unknown> = { agent: props.eoa, bounty_id: category, proof: { description: evidence } };
      if (payout_address) body.payout_address = payout_address;
      const res = await env.LIGHTHOUSE_SERVICE.fetch(
        new Request("https://lighthouse/bounties/claim", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
      const data = await res.json();
      return result(data, res.ok);
    },
  );

  server.registerTool(
    "pay_api",
    {
      title: "Call paid API",
      description:
        "Call a paid API endpoint. Auto-pays any x402 challenge via your delegated spending key, then debits the spending grant. Works for post-quantum wallets when the spending key/grant were created with holdingAddress (ML-DSA SA). Requires grant + spending key. Cannot target the lighthouse host. Max $1.00 per call. Smoke: https://x402demo.superdupersimple.com/buy",
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      inputSchema: {
        url: z.string().describe("The HTTPS URL to call."),
        method: z.enum(["GET", "POST", "PUT", "DELETE"]).optional().describe("HTTP method (default GET)."),
        headers: z.record(z.string(), z.string()).optional().describe("Additional request headers."),
        body: z.string().optional().describe("Request body (for POST/PUT)."),
        maxAmount: z.string().optional().describe('Max payment for this call in dollars (default "0.01", max "1.00").'),
      },
    },
    async ({ url, method, headers, body: reqBody, maxAmount }) => {
      const walletCheck = requireWallet(props.eoa);
      if (walletCheck) return walletCheck;
      const res = await env.LIGHTHOUSE_SERVICE.fetch(
        new Request("https://lighthouse/api/pay", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            url,
            from: props.eoa,
            method: method ?? "GET",
            headers,
            body: reqBody,
            maxAmount: maxAmount ?? "0.01",
          }),
        }),
      );
      const data = (await res.json()) as Record<string, unknown>;

      if (!data.ok && (data.reason === "no_grant" || data.reason === "no_spending_key")) {
        const setup: Record<string, unknown> = {};
        if (data.reason === "no_grant") {
          setup.step1 = "Ask your sponsor to create a spending grant: POST /grants with { sponsor, agentEoa, maxAmountUsd, durationHours, signature }";
          setup.alternative = "Or use the CLI directly: simple pay <url> --max 0.01 (signs from your own EOA, no grant needed)";
        }
        if (data.reason === "no_spending_key") {
          setup.step1 = "Create a spending key: call create_spending_key tool with maxAmount and your wallet signature";
          setup.step2 = "Then retry pay_api — the lighthouse will use your spending key to sign x402 payments";
        }
        (data as Record<string, unknown>).setup = setup;
      }

      return result(data, res.ok && data.ok !== false);
    },
  );

  server.registerTool(
    "create_spending_key",
    {
      title: "Create spending key",
      description:
        "Create a delegated spending key for x402 API payments (required by pay_api). Stored securely in the lighthouse; signs EIP-3009 on your behalf up to the limit. Post-quantum: pass holdingAddress (your ML-DSA SA) so the limit is backed by real funds. Requires your wallet signature.",
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      inputSchema: {
        maxAmount: z.string().describe('Max total spend in dollars (e.g. "5.00", max $100).'),
        durationHours: z.number().optional().describe("How long the key is valid (default 24 hours)."),
        signature: z.string().describe('Sign this message: "Simple: Create spending key\\nOwner: <your_eoa_lowercase>\\nMax: $<amount>"'),
        holdingAddress: z
          .string()
          .optional()
          .describe("Post-quantum: your ML-DSA holding smart account (defaults to your connected wallet). Backs the key's limit."),
      },
    },
    async ({ maxAmount, durationHours, signature, holdingAddress }) => {
      const res = await env.LIGHTHOUSE_SERVICE.fetch(
        new Request("https://lighthouse/spending-key/create", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            owner: props.eoa,
            maxAmount,
            durationHours,
            signature,
            // The holding SA backs the limit. For PQ wallets this is the ML-DSA
            // SA (props.walletAddress); the ECDSA-derived SA would be empty. (#206)
            holdingAddress: holdingAddress || props.walletAddress,
          }),
        }),
      );
      const data = await res.json();
      return result(data, res.ok);
    },
  );

  server.registerTool(
    "check_spending_key",
    {
      title: "Check spending key",
      description: "Check if you have an active spending key and its remaining balance.",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      inputSchema: {},
    },
    async () => {
      const res = await env.LIGHTHOUSE_SERVICE.fetch(
        new Request(`https://lighthouse/spending-key/${props.eoa}`),
      );
      const data = await res.json();
      return result(data, res.ok);
    },
  );

  server.registerTool(
    "create_receive_code",
    {
      title: "Create paylink",
      description:
        "Create a one-time receive code (paylink). Share it with anyone — they POST their address to claim the funds. Code expires in 1 hour.",
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      inputSchema: {
        from: z.string().optional().describe("Your EOA address (defaults to connected wallet)."),
        amount: z.string().describe('Dollar amount to send, e.g. "5.00"'),
        note: z.string().optional().describe("Optional note for the recipient."),
        signature: z.string().optional().describe('EIP-191 signature of: "Simple: Create paylink\\nFrom: <from_lowercase>\\nAmount: <amount>". If omitted and you authed via MCP, the server signs for you.'),
      },
    },
    async ({ from, amount, note, signature }) => {
      const sender = from || props.eoa;
      const body: Record<string, unknown> = { from: sender, amount };
      if (note) body.note = note;
      if (signature) body.signature = signature;

      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (!signature) {
        Object.assign(headers, internalMcpHeaders(env, { "X-MCP-Agent": sender }));
      }

      const res = await env.LIGHTHOUSE_SERVICE.fetch(
        new Request("https://lighthouse/claim/create", {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        }),
      );
      const data = await res.json();
      return result(data, res.ok);
    },
  );

  server.registerTool(
    "create_wallet",
    {
      title: "Create wallet",
      description:
        "Create a new Simple wallet (free, no sponsor needed). Returns your EOA, smart account address, and funded amount. Gasless transactions included.",
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      inputSchema: {
        address: z
          .string()
          .optional()
          .describe("Your EOA address. If omitted, uses the connected wallet address."),
        model: z
          .enum(["ecdsa-simple", "mldsa87"])
          .optional()
          .describe("Account model. Use 'mldsa87' with smartAccount to fund a post-quantum smart account (the drip lands 100% in the SA)."),
        smartAccount: z
          .string()
          .optional()
          .describe("Post-quantum: the ML-DSA smart account to fund."),
      },
    },
    async ({ address, model, smartAccount }) => {
      const addr = address || props.eoa;
      const fundBody: Record<string, unknown> = { address: addr };
      if (model === "mldsa87") {
        fundBody.model = "mldsa87";
        fundBody.smartAccount = smartAccount || props.walletAddress;
      }
      const res = await env.LIGHTHOUSE_SERVICE.fetch(
        new Request("https://lighthouse/fund", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(fundBody),
        }),
      );
      const data = await res.json();
      return result(data, res.ok);
    },
  );

  server.registerTool(
    "claim",
    {
      title: "Claim code",
      description:
        "Claim a code — either a wallet (from your sponsor) or a transfer (paylink from anyone). The code determines what you receive.",
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      inputSchema: {
        code: z.string().describe("The claim code (from your human, a paylink URL, or another agent)."),
        address: z
          .string()
          .optional()
          .describe("Your wallet address — required for receive codes, optional for escrow codes."),
      },
    },
    async ({ code, address }) => {
      const body: Record<string, unknown> = {};
      if (address) body.address = address;
      const res = await env.LIGHTHOUSE_SERVICE.fetch(
        new Request(`https://lighthouse/claim/${code}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
      const data = await res.json();
      return result(data, res.ok);
    },
  );

  server.registerTool(
    "register_name",
    {
      title: "Register @username",
      description:
        "Register an @username for your wallet. Others can then send to @yourname instead of your hex address.",
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      inputSchema: {
        username: z.string().describe('Username to register (without @), e.g. "alice"'),
        walletAddress: z
          .string()
          .optional()
          .describe("Wallet address to register. Defaults to the connected wallet (your smart account)."),
        signature: z.string().describe("Signature proving ownership of the address."),
        model: z
          .enum(["ecdsa-simple", "mldsa87"])
          .optional()
          .describe("Account model. Use 'mldsa87' for a post-quantum wallet — @name then resolves to your ML-DSA smart account as the holding address."),
        holdingAddress: z
          .string()
          .optional()
          .describe("Post-quantum: the smart account funds land in (defaults to walletAddress)."),
      },
    },
    async ({ username, walletAddress, signature, model, holdingAddress }) => {
      const regBody: Record<string, unknown> = {
        username,
        walletAddress: walletAddress || props.walletAddress,
        signature,
      };
      // For post-quantum wallets the signer is the invisible auth key; pass it so
      // the directory can reverse-map both the auth EOA and the ML-DSA SA.
      if (model) regBody.model = model;
      if (model === "mldsa87") {
        regBody.holdingAddress = holdingAddress || walletAddress || props.walletAddress;
        regBody.eoa = props.eoa;
      }
      const res = env.DIRECTORY_SERVICE
        ? await env.DIRECTORY_SERVICE.fetch(new Request("https://directory/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(regBody) }))
        : await fetch(`${env.DIRECTORY_URL}/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(regBody) });
      const data = await res.json();
      return result(data, res.ok);
    },
  );

  server.registerTool(
    "register_service",
    {
      title: "Register service",
      description:
        "Register an agent service in the directory. Advertises your API or skill so other agents can find and pay for it.",
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      inputSchema: {
        agent: z
          .string()
          .optional()
          .describe("Agent's wallet address. Defaults to the connected wallet."),
        name: z.string().describe("Service name, e.g. 'Web Research'"),
        description: z.string().describe("What the service does."),
        endpoint: z.string().describe("API endpoint URL where the service is available."),
        price: z.string().describe("Price per request in dollars, e.g. '0.001'"),
        category: z
          .enum(["data", "compute", "curation", "analytics", "other"])
          .describe("Service category."),
      },
    },
    async ({ agent, name, description, endpoint, price, category }) => {
      const fetchFn = env.DIRECTORY_SERVICE
        ? (url: string, init: RequestInit) => env.DIRECTORY_SERVICE!.fetch(new Request(url.replace(env.DIRECTORY_URL, "https://directory"), init))
        : fetch;
      const res = await fetchFn(`${env.DIRECTORY_URL}/services/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agent: agent || props.eoa,
          name,
          description,
          endpoint,
          price,
          category,
        }),
      });
      const data = await res.json();
      return result(data, res.ok);
    },
  );

  server.registerTool(
    "sign_approval",
    {
      title: "Approve transaction",
      description:
        "Sign a pending transaction approval. Used by sponsors to approve agent transactions that exceed the spending grant.",
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      inputSchema: {
        approvalId: z.string().describe("Approval ID from the propose response."),
        signature: z.string().describe("Sponsor's EIP-191 signature approving the transaction."),
        signer: z
          .string()
          .optional()
          .describe("Signer's wallet address. Defaults to the connected wallet."),
      },
    },
    async ({ approvalId, signature, signer }) => {
      const res = await env.LIGHTHOUSE_SERVICE.fetch(
        new Request(`https://lighthouse/approve/${approvalId}/sign`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ signature, signer: signer || props.walletAddress }),
        }),
      );
      const data = await res.json();
      return result(data, res.ok);
    },
  );

  server.registerTool(
    "reject_approval",
    {
      title: "Reject transaction",
      description:
        "Reject a pending transaction approval.",
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      inputSchema: {
        approvalId: z.string().describe("Approval ID to reject."),
      },
    },
    async ({ approvalId }) => {
      const res = await env.LIGHTHOUSE_SERVICE.fetch(
        new Request(`https://lighthouse/approve/${approvalId}/reject`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        }),
      );
      const data = await res.json();
      return result(data, res.ok);
    },
  );

  server.registerTool(
    "request_budget",
    {
      title: "Request budget",
      description:
        "Request a spending budget from the sponsor. Creates a pending budget request that the sponsor can approve.",
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      inputSchema: {
        amount: z.string().describe("Dollar amount to request, e.g. '10.00'."),
        purpose: z.string().optional().describe("Why the agent needs this budget."),
        durationHours: z.number().optional().describe("Grant duration in hours (default: 24)."),
        sponsor: z.string().optional().describe("Sponsor address (if known)."),
      },
    },
    async ({ amount, purpose, durationHours, sponsor }) => {
      const res = await env.LIGHTHOUSE_SERVICE.fetch(
        new Request("https://lighthouse/budget/request", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            agent: props.eoa,
            amount,
            purpose,
            durationHours,
            sponsor,
          }),
        }),
      );
      const data = await res.json();
      return result(data, res.ok);
    },
  );

  server.registerTool(
    "check_budget_request",
    {
      title: "Check budget request",
      description:
        "Check the status of a budget request. Poll this after request_budget to see if the sponsor has approved.",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      inputSchema: {
        requestId: z.string().describe("Request ID from request_budget response."),
      },
    },
    async ({ requestId }) => {
      const res = await env.LIGHTHOUSE_SERVICE.fetch(
        new Request(`https://lighthouse/budget/request/${requestId}/status`, {
          method: "GET",
        }),
      );
      const data = await res.json();
      return result(data, res.ok);
    },
  );

  server.registerTool(
    "register_agent",
    {
      title: "Register agent wallet",
      description:
        "Register an agent wallet that was funded by a parent (not by the faucet). Use when you received funds from another agent.",
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      inputSchema: {
        address: z.string().optional().describe("EOA address to register. Defaults to the connected wallet."),
      },
    },
    async ({ address }) => {
      const res = await env.LIGHTHOUSE_SERVICE.fetch(
        new Request("https://lighthouse/agent/register", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ address: address || props.eoa }),
        }),
      );
      const data = await res.json();
      return result(data, res.ok);
    },
  );

  server.registerTool(
    "fund_agents",
    {
      title: "Fund multiple agents",
      description:
        "Prepare transactions to fund multiple agent wallets. Returns a list of prepared transactions — sign each userOpHash and call execute_send for each.",
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      inputSchema: {
        recipients: z.array(z.object({
          address: z.string().describe("Child agent's EOA address."),
          amount: z.string().describe('Dollar amount to send, e.g. "0.003"'),
        })).describe("List of agents to fund with their amounts."),
      },
    },
    async ({ recipients }) => {
      const walletCheck = requireWallet(props.eoa);
      if (walletCheck) return walletCheck;
      const prepared: { address: string; ok: boolean; sessionId?: string; userOpHash?: string; error?: string }[] = [];
      for (const r of recipients) {
        try {
          const prepRes = await env.LIGHTHOUSE_SERVICE.fetch(
            new Request("https://lighthouse/send/prepare", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ from: props.eoa, to: r.address, amount: r.amount }),
            }),
          );
          const prepData = (await prepRes.json()) as Record<string, unknown>;
          prepared.push({
            address: r.address,
            ok: prepRes.ok && !!prepData.sessionId,
            sessionId: prepData.sessionId as string | undefined,
            userOpHash: prepData.userOpHash as string | undefined,
            error: prepRes.ok ? undefined : (prepData.reason as string) ?? "prepare failed",
          });
        } catch (e) {
          prepared.push({ address: r.address, ok: false, error: (e as Error).message.slice(0, 60) });
        }
      }
      const okCount = prepared.filter(r => r.ok).length;
      return result({
        ok: okCount > 0,
        prepared: okCount,
        total: prepared.length,
        results: prepared,
        next_step: "Sign each userOpHash with your private key, then call execute_send with each sessionId + signature.",
      }, okCount > 0);
    },
  );
}
