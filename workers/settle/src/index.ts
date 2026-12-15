/**
 * Simple Settle Worker — Cross-chain Base → Radius via Brale swap
 *
 * Mainnet: Base 8453 → Radius 723487 via https://swap.stablecoin.xyz
 * Testnet: Base Sepolia 84532 → Radius 72344 via Brale swap testnet
 *          (https://better-intents-ui-testnet.stablecoinxyz.workers.dev)
 *
 * Watches for stablecoin deposits on Base (USDC, SBC) and settles them to
 * SBC on Radius through the swap escrow. On mainnet the paymaster sponsors
 * the Base UserOp; on testnet Brale reports gasless:false (AA may reject).
 *
 * Endpoints:
 *   GET  /check/:eoa       — detect unsettled Base balances
 *   POST /prepare          — build swap order, return permit typed data
 *   POST /execute          — take permit sig, build 4-call Base UserOp
 *   POST /submit           — take UserOp sig, submit to Base relay
 *   GET  /status/:settleId — poll swap completion
 *   GET  /health           — health check
 */
import { Hono } from "hono";
import { cors } from "hono/cors";
import {
  createPublicClient,
  encodeFunctionData,
  erc20Abi,
  http,
  fallback,
  parseAbi,
  type Hex,
} from "viem";
import {
  settleConfigFor,
  permitDomainsFor,
  type SettleNetworkConfig,
} from "./config";

interface Env {
  SETTLE_KV: KVNamespace;
  SETTLE_WORKFLOW: DurableObjectNamespace;
  LIGHTHOUSE_KEY: string;
  RADIUS_RPC: string;
  RELAY_URL: string;
  RELAY_SERVICE?: Fetcher;
  NETWORK?: string; // "testnet" → Base Sepolia + Brale swap testnet
}

// ── Constants ──

const PERMIT_TYPES = {
  Permit: [
    { name: "owner", type: "address" },
    { name: "spender", type: "address" },
    { name: "value", type: "uint256" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
} as const;

const escrowOpenAbi = parseAbi([
  "function open((address settlementContract, address swapper, uint256 nonce, uint256 originChainId, uint256 initiateDeadline, uint256 fillDeadline, bytes32 orderDataType, bytes orderData) order, bytes signature, bytes fillerData) external",
]);

const permitFnAbi = parseAbi([
  "function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s) external",
  "function nonces(address owner) view returns (uint256)",
]);

const executeBatchAbi = parseAbi([
  "function executeBatch(address[] dest, uint256[] value, bytes[] func) external",
]);

const factoryAbi = parseAbi([
  "function getAddress(address owner, uint256 salt) view returns (address)",
]);

// ── Settle state ──

type SettleState = {
  status: "pending" | "permit_signing" | "userop_signing" | "submitted" | "settling" | "done" | "error";
  eoa: string;
  baseSA: string;
  radiusSA: string;
  token: string;
  inputToken: string;
  inputAmount: string;
  usdAmount: string;
  escrow: string;
  orderId?: string;
  txHash?: string;
  error?: string;
  buildData?: unknown;
  permitDeadline?: string;
  permitNonce?: string;
  createdAt: number;
  updatedAt: number;
};

// ── Durable Object ──

export class SettleWorkflow implements DurableObject {
  state: DurableObjectState;

  constructor(state: DurableObjectState) {
    this.state = state;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/status") {
      const settle = await this.state.storage.get<SettleState>("settle");
      if (!settle) return Response.json({ status: "not_found" }, { status: 404 });
      return Response.json({
        status: settle.status,
        token: settle.token,
        amount: settle.usdAmount,
        orderId: settle.orderId,
        txHash: settle.txHash,
        error: settle.error,
      });
    }

    if (request.method === "POST" && url.pathname === "/init") {
      const body = await request.json() as SettleState;
      await this.state.storage.put("settle", body);
      return Response.json({ ok: true });
    }

    if (request.method === "POST" && url.pathname === "/update") {
      const settle = await this.state.storage.get<SettleState>("settle");
      if (!settle) return Response.json({ error: "no settle" }, { status: 404 });
      const updates = await request.json() as Partial<SettleState>;
      const merged = { ...settle, ...updates, updatedAt: Date.now() };
      await this.state.storage.put("settle", merged);
      return Response.json({ ok: true });
    }

    if (request.method === "GET" && url.pathname === "/get") {
      const settle = await this.state.storage.get<SettleState>("settle");
      if (!settle) return Response.json({ error: "no settle" }, { status: 404 });
      return Response.json(settle);
    }

    return new Response("Not found", { status: 404 });
  }
}

// ── Helpers ──

function createBaseClient(cfg: SettleNetworkConfig) {
  const rpcs = cfg.baseRpcs;
  return createPublicClient({
    chain: {
      id: cfg.baseChainId,
      name: cfg.baseName,
      nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [rpcs[0]] } },
    },
    transport: fallback(rpcs.map((url) => http(url, { timeout: 10_000, retryCount: 1 }))),
  });
}

function getPrivateKey(env: Env): Hex {
  const key = env.LIGHTHOUSE_KEY;
  return (key.startsWith("0x") ? key : `0x${key}`) as Hex;
}

/** Check if a paymaster/bundler error is actually a rate limit */
function isPaymasterRateLimit(detail: unknown): boolean {
  const str = JSON.stringify(detail ?? "").toLowerCase();
  return str.includes("rate limit") || str.includes("rate_limit") || str.includes("too many requests");
}

/**
 * Create a signed fetch for relay auth.
 * Attaches X-Simple-Address, X-Simple-Timestamp, X-Simple-Signature headers.
 */
function createSignedRelayFetch(
  relayUrl: string,
  privateKey: Hex,
  relayService?: Fetcher,
): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const { privateKeyToAccount } = await import("viem/accounts");
    const account = privateKeyToAccount(privateKey);
    const eoaAddress = account.address;
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as Request).url;

    const baseUrl = relayUrl.replace(/\/rpc\/radius$/, "");
    if (!url.startsWith(baseUrl)) {
      return fetch(input, init);
    }

    const timestamp = Date.now().toString();
    const pathname = new URL(url).pathname;
    const bodyStr = typeof init?.body === "string" ? init.body : null;
    let bodyHash = "empty";
    if (bodyStr) {
      const encoded = new TextEncoder().encode(bodyStr);
      const hashBuffer = await crypto.subtle.digest("SHA-256", encoded);
      bodyHash = Array.from(new Uint8Array(hashBuffer))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
    }
    const message = `simple:${timestamp}:${pathname}:${bodyHash}`;
    const signature = await account.signMessage({ message });

    const headers = new Headers(init?.headers);
    headers.set("X-Simple-Address", eoaAddress);
    headers.set("X-Simple-Timestamp", timestamp);
    headers.set("X-Simple-Signature", signature);

    if (relayService) {
      return relayService.fetch(new Request(url, { ...init, headers }));
    }
    return fetch(input, { ...init, headers });
  };
}

// ── App ──

const app = new Hono<{ Bindings: Env }>();
app.use("*", cors());

// GET /health
app.get("/health", (c) => {
  const cfg = settleConfigFor(c.env);
  return c.json({
    ok: true,
    service: "settle",
    network: cfg.name,
    swapApi: cfg.swapApi,
    baseChainId: cfg.baseChainId,
    base: cfg.baseName,
    gasless: cfg.gasless,
    radiusChainId: cfg.radiusChainId,
    ts: Date.now(),
  });
});

// GET /check/:eoa — detect unsettled Base balances
app.get("/check/:eoa", async (c) => {
  const eoa = c.req.param("eoa");
  if (!/^0x[0-9a-fA-F]{40}$/.test(eoa)) {
    return c.json({ ok: false, reason: "invalid_address" }, 400);
  }

  const cfg = settleConfigFor(c.env);
  try {
    const baseClient = createBaseClient(cfg);

    const results = await Promise.all(
      cfg.tokens.map(async (token) => {
        const balance = await baseClient.readContract({
          address: token.address,
          abi: erc20Abi,
          functionName: "balanceOf",
          args: [eoa as Hex],
        });
        return { ...token, balance };
      }),
    );

    const tokens = results
      .filter((t) => t.balance > 0n)
      .map((t) => {
        const normalized = t.decimals === 6 ? t.balance : t.balance / 10n ** BigInt(t.decimals - 6);
        return {
          symbol: t.symbol,
          address: t.address,
          balance: t.balance.toString(),
          usdAmount: (Number(normalized) / 1e6).toFixed(2),
        };
      });

    const totalUsd = tokens.reduce((sum, t) => sum + parseFloat(t.usdAmount), 0);
    const gasHint = cfg.gasless ? " — gasless." : " (Base Sepolia; gas sponsorship may be unavailable).";

    return c.json({
      ok: true,
      eoa,
      network: cfg.name,
      chain: "base",
      chainId: cfg.baseChainId,
      tokens,
      totalUsd: totalUsd.toFixed(2),
      // Settlement signs an EIP-2612 permit with this address's ECDSA key, so it
      // MUST be your wallet's signing EOA — not the Radius ML-DSA SA (which has
      // no key on Base and would strand any funds sent there). See #203.
      note: "This must be your Base signing EOA. Do NOT deposit Base funds to your Radius smart-account address — it has no key on Base and funds there cannot be settled.",
      hint: tokens.length > 0
        ? `You have $${totalUsd.toFixed(2)} on ${cfg.baseName}. Call POST /prepare with {"from":"${eoa}","radiusAddress":"0x<your_radius_sa>"} to swap it to SBC on Radius${gasHint}`
        : `No unsettled balances on ${cfg.baseName}.`,
    });
  } catch (e) {
    return c.json({ ok: false, reason: "check_failed", error: (e as Error).message }, 500);
  }
});

// POST /prepare — build cross-chain order, return permit typed data
app.post("/prepare", async (c) => {
  // Fail closed: Simple no longer settles to Radius. This endpoint built
  // Base -> Radius swap orders; it is disabled so nothing can route onto the
  // sunset chain. Deposits are now converted to SBC on Base same-chain.
  return c.json(
    {
      ok: false,
      reason: "radius_disabled",
      hint: "Settlement to Radius is turned off. Simple settles on Base only.",
    },
    410,
  );
  const body = await c.req.json<{ from: string; token?: string; radiusAddress?: string }>().catch(() => null);
  if (!body?.from || !/^0x[0-9a-fA-F]{40}$/.test(body.from)) {
    return c.json({ ok: false, reason: "missing_from", hint: 'POST {"from":"0x<your_eoa>"}' }, 400);
  }

  const cfg = settleConfigFor(c.env);
  const eoaAddress = body.from.toLowerCase() as Hex;
  const permitDomains = permitDomainsFor(cfg);

  // The holding smart-account (SA) is the swap recipient on Radius. ML-DSA (PQ)
  // SAs — now the mainnet default — can't be derived from the EOA, and deriving
  // an ECDSA SA for a PQ wallet would misroute funds to an SA the wallet never
  // shows (stranded). So require the caller's holding SA explicitly on every
  // network. `from` is the Base SIGNING EOA (where the funds must sit and which
  // signs the permit) — NOT the Radius SA. See #203.
  if (!body.radiusAddress) {
    return c.json({
      ok: false,
      reason: "radius_address_required",
      hint: 'Pass your wallet\'s Radius smart-account (holding) address, and deposit Base funds to your signing EOA (not the Radius SA): POST {"from":"0x<base_eoa>","radiusAddress":"0x<radius_sa>"}',
    }, 400);
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(body.radiusAddress)) {
    return c.json({ ok: false, reason: "invalid_radius_address" }, 400);
  }

  try {
    const baseClient = createBaseClient(cfg);

    const balances = await Promise.all(
      cfg.tokens.map(async (token) => {
        const bal = await baseClient.readContract({
          address: token.address,
          abi: erc20Abi,
          functionName: "balanceOf",
          args: [eoaAddress],
        });
        const normalized = token.decimals === 6 ? bal : bal / 10n ** BigInt(token.decimals - 6);
        return { ...token, balance: bal, usdAmount: Number(normalized) / 1e6 };
      }),
    );

    const chosen = body.token
      ? balances.find((t) => t.symbol.toUpperCase() === body.token!.toUpperCase() && t.balance > 0n)
      : balances.filter((t) => t.balance > 0n).sort((a, b) => b.usdAmount - a.usdAmount)[0];

    if (!chosen || chosen.balance === 0n) {
      return c.json({
        ok: false,
        reason: "nothing_to_settle",
        hint: `No settleable tokens found on ${cfg.baseName} for this EOA.`,
      }, 400);
    }

    if (chosen.usdAmount < 0.001) {
      return c.json({ ok: false, reason: "dust_amount", hint: `Only $${chosen.usdAmount.toFixed(6)} — below minimum $0.001.` }, 400);
    }

    // Derive Base SA address
    const baseSA = await baseClient.readContract({
      address: cfg.baseSaFactory,
      abi: factoryAbi,
      functionName: "getAddress",
      args: [eoaAddress, 0n],
    }) as Hex;

    // Radius recipient: always the caller's explicit holding SA (PQ or ECDSA).
    // Required above — never derived, so PQ funds are never misrouted (#203).
    const radiusSA = body.radiusAddress.toLowerCase() as Hex;

    // Build cross-chain order against the network's Brale swap host
    const buildRes = await fetch(`${cfg.swapApi}/api/xchain/evm-origin/open/build`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        user: baseSA,
        src: "base",
        dst: "radius",
        inSym: chosen.symbol,
        outSym: "SBC",
        uiAmount: chosen.usdAmount,
        recipient: radiusSA,
      }),
    });

    if (!buildRes.ok) {
      const err = await buildRes.json().catch(() => ({ error: "swap build failed" }));
      return c.json({ ok: false, reason: "swap_build_failed", error: (err as { error?: string }).error || `${buildRes.status}` }, 502);
    }

    const build = await buildRes.json() as {
      escrow: string; inputToken: string; inputAmount: string;
      order: Record<string, string>; fillerData: string; orderId?: string;
      error?: string;
    };
    if (build.error) {
      return c.json({ ok: false, reason: "swap_build_error", error: build.error }, 502);
    }

    const inputToken = build.inputToken.toLowerCase() as Hex;
    const inputAmount = BigInt(build.inputAmount);

    const permitNonce = await baseClient.readContract({
      address: inputToken,
      abi: permitFnAbi,
      functionName: "nonces",
      args: [eoaAddress],
    });
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600);
    const permitDomain = permitDomains[inputToken] ?? { name: "USD Coin", version: "2" };

    // Create DO to track this settle
    const settleId = crypto.randomUUID();
    const doId = c.env.SETTLE_WORKFLOW.idFromName(settleId);
    const doStub = c.env.SETTLE_WORKFLOW.get(doId);

    const settleState: SettleState = {
      status: "permit_signing",
      eoa: eoaAddress,
      baseSA,
      radiusSA,
      token: chosen.symbol,
      inputToken,
      inputAmount: inputAmount.toString(),
      usdAmount: chosen.usdAmount.toFixed(2),
      escrow: build.escrow,
      orderId: build.orderId,
      buildData: build,
      permitDeadline: deadline.toString(),
      permitNonce: permitNonce.toString(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    await doStub.fetch(new Request("https://do/init", {
      method: "POST",
      body: JSON.stringify(settleState),
    }));

    await c.env.SETTLE_KV.put(`settle:${settleId}`, JSON.stringify({ doName: settleId, eoa: eoaAddress }), { expirationTtl: 3600 });

    return c.json({
      ok: true,
      settleId,
      network: cfg.name,
      token: chosen.symbol,
      amount: `$${chosen.usdAmount.toFixed(2)}`,
      baseDepositAddress: eoaAddress, // where Base funds must sit (your signing EOA)
      recipient: radiusSA,            // where SBC lands on Radius (your holding SA)
      baseSA,
      radiusSA,
      escrow: build.escrow,
      chainId: cfg.baseChainId,
      gasless: cfg.gasless,
      sign_instructions: {
        method: "EIP-712 signTypedData",
        note: "Sign this permit with your EOA key, then POST to /execute with {settleId, permitSignature}.",
      },
      permitTypedData: {
        domain: {
          name: permitDomain.name,
          version: permitDomain.version,
          chainId: cfg.baseChainId,
          verifyingContract: inputToken,
        },
        types: PERMIT_TYPES,
        primaryType: "Permit",
        message: {
          owner: eoaAddress,
          spender: baseSA,
          value: inputAmount.toString(),
          nonce: permitNonce.toString(),
          deadline: deadline.toString(),
        },
      },
      expires_in: 3600,
    });
  } catch (e) {
    const msg = (e as Error).message;
    if (msg === "radius_address_required") {
      return c.json({
        ok: false,
        reason: "radius_address_required",
        hint: 'On testnet pass your PQ smart-account address: POST {"from":"0x<eoa>","radiusAddress":"0x<pq_sa>"}',
      }, 400);
    }
    return c.json({ ok: false, reason: "prepare_failed", error: msg }, 500);
  }
});

// POST /execute — take permit sig, build Base UserOp, return userOpHash
app.post("/execute", async (c) => {
  // Fail closed: Radius settlement is disabled. No in-flight session may complete.
  return c.json(
    { ok: false, reason: "radius_disabled", hint: "Settlement to Radius is turned off. Simple settles on Base only." },
    410,
  );
  const body = await c.req.json<{ settleId: string; permitSignature: string }>().catch(() => null);
  if (!body?.settleId || !body?.permitSignature) {
    return c.json({ ok: false, reason: "missing_fields", hint: 'POST {"settleId":"...","permitSignature":"0x..."}' }, 400);
  }

  const kvData = await c.env.SETTLE_KV.get(`settle:${body.settleId}`);
  if (!kvData) {
    return c.json({ ok: false, reason: "settle_not_found", hint: "Session expired. Call /prepare again." }, 404);
  }

  const doId = c.env.SETTLE_WORKFLOW.idFromName(body.settleId);
  const doStub = c.env.SETTLE_WORKFLOW.get(doId);
  const stateResp = await doStub.fetch(new Request("https://do/get"));
  if (!stateResp.ok) {
    return c.json({ ok: false, reason: "settle_state_error" }, 500);
  }

  const settle = await stateResp.json() as SettleState;
  if (settle.status !== "permit_signing") {
    return c.json({ ok: false, reason: "wrong_state", current: settle.status }, 400);
  }

  const cfg = settleConfigFor(c.env);

  try {
    const { toHex, concat } = await import("viem");
    const { getUserOperationHash } = await import("viem/account-abstraction");

    const eoaAddress = settle.eoa as Hex;
    const baseSA = settle.baseSA as Hex;
    const inputToken = settle.inputToken as Hex;
    const inputAmount = BigInt(settle.inputAmount);
    const escrowAddress = settle.escrow as Hex;
    const deadline = BigInt(settle.permitDeadline!);
    const build = settle.buildData as { order: Record<string, string>; fillerData: string };

    const sig = body.permitSignature;
    const pr = `0x${sig.slice(2, 66)}` as Hex;
    const ps = `0x${sig.slice(66, 130)}` as Hex;
    const pv = parseInt(sig.slice(130, 132), 16);

    // Build 4-call batch
    const permitCalldata = encodeFunctionData({
      abi: permitFnAbi,
      functionName: "permit",
      args: [eoaAddress, baseSA, inputAmount, deadline, pv, pr, ps],
    });

    const transferFromCalldata = encodeFunctionData({
      abi: erc20Abi,
      functionName: "transferFrom",
      args: [eoaAddress, baseSA, inputAmount],
    });

    const approveCalldata = encodeFunctionData({
      abi: erc20Abi,
      functionName: "approve",
      args: [escrowAddress, inputAmount],
    });

    const order = {
      settlementContract: build.order.settlementContract as Hex,
      swapper: build.order.swapper as Hex,
      nonce: BigInt(build.order.nonce),
      originChainId: BigInt(build.order.originChainId),
      initiateDeadline: BigInt(build.order.initiateDeadline),
      fillDeadline: BigInt(build.order.fillDeadline),
      orderDataType: build.order.orderDataType as Hex,
      orderData: build.order.orderData as Hex,
    };

    const escrowOpenCalldata = encodeFunctionData({
      abi: escrowOpenAbi,
      functionName: "open",
      args: [order, "0x", build.fillerData as Hex],
    });

    const batchCalldata = encodeFunctionData({
      abi: executeBatchAbi,
      functionName: "executeBatch",
      args: [
        [inputToken, inputToken, inputToken, escrowAddress],
        [0n, 0n, 0n, 0n],
        [permitCalldata, transferFromCalldata, approveCalldata, escrowOpenCalldata],
      ],
    });

    // Build Base UserOp
    const baseClient = createBaseClient(cfg);

    const userOpNonce = await baseClient.readContract({
      address: cfg.baseEntryPoint,
      abi: [{ name: "getNonce", type: "function", inputs: [{ name: "sender", type: "address" }, { name: "key", type: "uint192" }], outputs: [{ name: "", type: "uint256" }], stateMutability: "view" }],
      functionName: "getNonce",
      args: [baseSA, 0n],
    });

    const code = await baseClient.getCode({ address: baseSA });
    const isDeployed = code !== undefined && code !== "0x";

    let initCode = "0x" as Hex;
    if (!isDeployed) {
      const factoryCalldata = encodeFunctionData({
        abi: [{ name: "createAccount", type: "function", inputs: [{ name: "owner", type: "address" }, { name: "salt", type: "uint256" }], outputs: [{ name: "", type: "address" }] }],
        functionName: "createAccount",
        args: [eoaAddress, 0n],
      });
      initCode = concat([cfg.baseSaFactory, factoryCalldata]);
    }

    const feeData = await baseClient.estimateFeesPerGas();
    const userOp = {
      sender: baseSA,
      nonce: userOpNonce,
      callData: batchCalldata,
      callGasLimit: 800_000n,
      verificationGasLimit: 400_000n,
      preVerificationGas: 80_000n,
      maxFeePerGas: feeData.maxFeePerGas ?? 1_000_000n,
      maxPriorityFeePerGas: feeData.maxPriorityFeePerGas ?? 1_000_000n,
      signature: "0x" as Hex,
      ...(initCode !== "0x" ? { factory: cfg.baseSaFactory, factoryData: `0x${initCode.slice(42)}` as Hex } : {}),
    };

    // Get paymaster sponsorship
    const signedFetch = createSignedRelayFetch(c.env.RELAY_URL, getPrivateKey(c.env), c.env.RELAY_SERVICE);
    const relayBase = c.env.RELAY_URL.replace(/\/rpc\/radius$/, "");
    const baseRelayUrl = `${relayBase}/rpc/base`;

    const paymasterResp = await signedFetch(baseRelayUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1,
        method: "pm_getPaymasterData",
        params: [{
          sender: userOp.sender,
          nonce: toHex(userOp.nonce),
          callData: userOp.callData,
          callGasLimit: toHex(userOp.callGasLimit),
          verificationGasLimit: toHex(userOp.verificationGasLimit),
          preVerificationGas: toHex(userOp.preVerificationGas),
          maxFeePerGas: toHex(userOp.maxFeePerGas),
          maxPriorityFeePerGas: toHex(userOp.maxPriorityFeePerGas),
          signature: userOp.signature,
          ...(userOp.factory ? { factory: userOp.factory, factoryData: userOp.factoryData } : {}),
        }, cfg.baseEntryPoint, toHex(cfg.baseChainId), {}],
      }),
    });
    const pmData = await paymasterResp.json() as { result?: { paymaster: Hex; paymasterData: Hex; paymasterVerificationGasLimit: Hex; paymasterPostOpGasLimit: Hex }; error?: unknown };

    if (!pmData.result) {
      if (isPaymasterRateLimit(pmData)) {
        return c.json({ ok: false, reason: "paymaster_rate_limited" }, 429);
      }
      return c.json({
        ok: false,
        reason: "paymaster_error",
        detail: pmData,
        hint: cfg.gasless
          ? undefined
          : "Brale testnet reports gasless:false for Base Sepolia — AA sponsorship may be unavailable.",
      }, 502);
    }

    const fullUserOp = {
      ...userOp,
      paymaster: pmData.result.paymaster,
      paymasterData: pmData.result.paymasterData,
      paymasterVerificationGasLimit: BigInt(pmData.result.paymasterVerificationGasLimit),
      paymasterPostOpGasLimit: BigInt(pmData.result.paymasterPostOpGasLimit),
    };

    const userOpHash = getUserOperationHash({
      userOperation: fullUserOp,
      entryPointAddress: cfg.baseEntryPoint,
      entryPointVersion: "0.7",
      chainId: cfg.baseChainId,
    });

    const serialized = JSON.stringify(fullUserOp, (_key, value) =>
      typeof value === "bigint" ? `0xn${value.toString(16)}` : value
    );
    await c.env.SETTLE_KV.put(`settle-userop:${body.settleId}`, serialized, { expirationTtl: 300 });

    await doStub.fetch(new Request("https://do/update", {
      method: "POST",
      body: JSON.stringify({ status: "userop_signing" }),
    }));

    const userOpForResponse: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(fullUserOp)) {
      userOpForResponse[k] = typeof v === "bigint" ? toHex(v) : v;
    }

    return c.json({
      ok: true,
      settleId: body.settleId,
      network: cfg.name,
      userOpHash,
      chain: "base",
      chainId: cfg.baseChainId,
      entryPoint: cfg.baseEntryPoint,
      userOp: userOpForResponse,
      sign_instructions: {
        method: "EIP-191 personal_sign",
        note: "Sign this hash with your EOA key, then POST to /submit with {settleId, signature}.",
        hash: userOpHash,
      },
    });
  } catch (e) {
    await doStub.fetch(new Request("https://do/update", {
      method: "POST",
      body: JSON.stringify({ status: "error", error: (e as Error).message }),
    }));
    return c.json({ ok: false, reason: "execute_failed", error: (e as Error).message }, 500);
  }
});

// POST /submit — take UserOp sig, submit to Base relay
app.post("/submit", async (c) => {
  // Fail closed: Radius settlement is disabled. No in-flight session may complete.
  return c.json(
    { ok: false, reason: "radius_disabled", hint: "Settlement to Radius is turned off. Simple settles on Base only." },
    410,
  );
  const body = await c.req.json<{ settleId: string; signature: string }>().catch(() => null);
  if (!body?.settleId || !body?.signature) {
    return c.json({ ok: false, reason: "missing_fields", hint: 'POST {"settleId":"...","signature":"0x..."}' }, 400);
  }

  const userOpRaw = await c.env.SETTLE_KV.get(`settle-userop:${body.settleId}`);
  if (!userOpRaw) {
    return c.json({ ok: false, reason: "session_not_found", hint: "Session expired. Start over with /prepare." }, 404);
  }
  await c.env.SETTLE_KV.delete(`settle-userop:${body.settleId}`);

  const doId = c.env.SETTLE_WORKFLOW.idFromName(body.settleId);
  const doStub = c.env.SETTLE_WORKFLOW.get(doId);

  const cfg = settleConfigFor(c.env);

  try {
    const { toHex } = await import("viem");

    const fullUserOp = JSON.parse(userOpRaw, (_key, value) => {
      if (typeof value === "string" && value.startsWith("0xn")) return BigInt(`0x${value.slice(3)}`);
      return value;
    });

    fullUserOp.signature = body.signature;

    const signedFetch = createSignedRelayFetch(c.env.RELAY_URL, getPrivateKey(c.env), c.env.RELAY_SERVICE);
    const relayBase = c.env.RELAY_URL.replace(/\/rpc\/radius$/, "");
    const baseRelayUrl = `${relayBase}/rpc/base`;

    const sendResp = await signedFetch(baseRelayUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1,
        method: "eth_sendUserOperation",
        params: [
          Object.fromEntries(Object.entries(fullUserOp).map(([k, v]) => [k, typeof v === "bigint" ? toHex(v as bigint) : v])),
          cfg.baseEntryPoint,
        ],
      }),
    });
    const sendResult = await sendResp.json() as { result?: string; error?: { message: string } };

    if (!sendResult.result) {
      await doStub.fetch(new Request("https://do/update", {
        method: "POST",
        body: JSON.stringify({ status: "error", error: sendResult.error?.message || "bundler rejected" }),
      }));
      return c.json({ ok: false, reason: "bundler_rejected", error: sendResult.error?.message }, 502);
    }

    // Poll for receipt
    type Rcpt = { success: boolean; receipt: { transactionHash: Hex } };
    let receipt: Rcpt | null = null;
    for (let i = 0; i < 15 && receipt === null; i++) {
      const r = await signedFetch(baseRelayUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0", id: 1,
          method: "eth_getUserOperationReceipt",
          params: [sendResult.result],
        }),
      }).then((res) => res.json()).catch(() => null) as { result?: Rcpt } | null;
      if (r?.result) receipt = r.result;
      else await new Promise((res) => setTimeout(res, 2000));
    }

    const stateResp = await doStub.fetch(new Request("https://do/get"));
    const settle = await stateResp.json() as SettleState;

    if (receipt?.success) {
      await doStub.fetch(new Request("https://do/update", {
        method: "POST",
        body: JSON.stringify({ status: "settling", txHash: receipt.receipt.transactionHash }),
      }));
      return c.json({
        ok: true,
        settleId: body.settleId,
        txHash: receipt.receipt.transactionHash,
        orderId: settle.orderId,
        status: "settling",
        hint: `Base tx confirmed. Solver delivers SBC on Radius in ~10s. Poll GET /status/${body.settleId}.`,
      });
    }

    await doStub.fetch(new Request("https://do/update", {
      method: "POST",
      body: JSON.stringify({ status: "submitted", txHash: sendResult.result }),
    }));

    return c.json({
      ok: true,
      settleId: body.settleId,
      userOpHash: sendResult.result,
      orderId: settle.orderId,
      status: "submitted",
      hint: `UserOp submitted. Poll GET /status/${body.settleId}.`,
    });
  } catch (e) {
    await doStub.fetch(new Request("https://do/update", {
      method: "POST",
      body: JSON.stringify({ status: "error", error: (e as Error).message }),
    }));
    return c.json({ ok: false, reason: "submit_failed", error: (e as Error).message }, 500);
  }
});

// GET /status/:settleId — poll completion
app.get("/status/:settleId", async (c) => {
  const settleId = c.req.param("settleId");

  const kvData = await c.env.SETTLE_KV.get(`settle:${settleId}`);
  if (!kvData) {
    return c.json({ ok: false, reason: "not_found" }, 404);
  }

  const doId = c.env.SETTLE_WORKFLOW.idFromName(settleId);
  const doStub = c.env.SETTLE_WORKFLOW.get(doId);
  const stateResp = await doStub.fetch(new Request("https://do/get"));
  if (!stateResp.ok) {
    return c.json({ ok: false, reason: "state_error" }, 500);
  }

  const settle = await stateResp.json() as SettleState;

  const cfg = settleConfigFor(c.env);

  if ((settle.status === "settling" || settle.status === "submitted") && settle.orderId) {
    try {
      const checkRes = await fetch(`${cfg.swapApi}/api/xchain/status/${settle.orderId}?rail=base-%3Eradius`);
      if (checkRes.ok) {
        const data = await checkRes.json() as { status: string };
        if (data.status === "claimed" || data.status === "done") {
          await doStub.fetch(new Request("https://do/update", {
            method: "POST",
            body: JSON.stringify({ status: "done" }),
          }));
          return c.json({
            ok: true, settleId, status: "done",
            token: settle.token, amount: settle.usdAmount,
            txHash: settle.txHash, orderId: settle.orderId,
            hint: `$${settle.usdAmount} ${settle.token} settled from Base → SBC on Radius.`,
          });
        }
        if (data.status === "refunded" || data.status === "error") {
          await doStub.fetch(new Request("https://do/update", {
            method: "POST",
            body: JSON.stringify({ status: "error", error: `Swap ${data.status}` }),
          }));
        }
      }
    } catch { /* swap API unreachable */ }
  }

  return c.json({
    ok: true, settleId,
    status: settle.status, token: settle.token,
    amount: settle.usdAmount, txHash: settle.txHash,
    orderId: settle.orderId, error: settle.error,
  });
});

export default app;
