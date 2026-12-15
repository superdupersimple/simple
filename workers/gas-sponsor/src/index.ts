/**
 * Gas Sponsor Worker — the @simple gas sponsor
 *
 * Runs on a cron trigger every 5 minutes:
 * 1. Checks @simple SA balance for incoming SBC donations
 * 2. Calls lighthouse /send/prepare + /send/execute to move SBC from SA → parent EOA
 * 3. Calls EntryPoint.depositTo(paymaster) with Turnstile-converted RUSD
 *
 * Anyone can send SBC to @simple and it automatically becomes gas budget
 * for the entire Simple ecosystem.
 *
 * Crypto signing uses the noble-secp256k1 primitives available in CF Workers.
 */

import { Hono } from "hono";

type Env = {
  SIMPLE_KEY: string;      // Private key (hex, with 0x prefix)
  SIMPLE_EOA: string;      // EOA address derived from SIMPLE_KEY
  SIMPLE_SA: string;       // Smart Account address
  BASE_RPC: string;
  LIGHTHOUSE_URL: string;
  ENTRYPOINT: string;
  PAYMASTER: string;
  SBC_TOKEN: string;
  RESERVE_SBC: string;     // Keep this much in SA (raw, 6 decimals) for future UserOp fees
  MIN_CONVERT: string;     // Minimum SBC above reserve to trigger conversion
  MAX_DEPOSIT_PER_TX: string; // Max RUSD per depositTo (Turnstile limit ~10)
};

const app = new Hono<{ Bindings: Env }>();

// ── RPC helpers ──

async function rpcCall(rpc: string, method: string, params: any[]): Promise<any> {
  const r = await fetch(rpc, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", method, params, id: 1 }),
  });
  const d = (await r.json()) as any;
  if (d.error) throw new Error(`RPC ${method}: ${d.error.message || JSON.stringify(d.error)}`);
  return d.result;
}

async function getSbcBalance(rpc: string, sbc: string, address: string): Promise<bigint> {
  const lower = address.slice(2).toLowerCase();
  const data = `0x70a08231000000000000000000000000${lower}`;
  const result = await rpcCall(rpc, "eth_call", [{ to: sbc, data }, "latest"]);
  return BigInt(result);
}

async function getPaymasterDeposit(rpc: string, entryPoint: string, paymaster: string): Promise<bigint> {
  const lower = paymaster.slice(2).toLowerCase();
  const data = `0x70a08231000000000000000000000000${lower}`;
  const result = await rpcCall(rpc, "eth_call", [{ to: entryPoint, data }, "latest"]);
  return BigInt(result);
}

// ── Signing (uses Web Crypto + secp256k1 via lighthouse) ──

async function lighthousePrepareAndSign(
  env: Env,
  from: string,
  to: string,
  amount: string,
): Promise<{ ok: boolean; txHash?: string; error?: string }> {
  // Step 1: Prepare
  const prepResp = await fetch(`${env.LIGHTHOUSE_URL}/send/prepare`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ from, to, amount }),
  });
  const prepData = (await prepResp.json()) as any;
  if (!prepData.ok) return { ok: false, error: `prepare: ${prepData.reason}` };

  // Step 2: Sign the userOpHash
  // We use the noble-curves secp256k1 available in Cloudflare Workers
  const { secp256k1 } = await import("@noble/curves/secp256k1");
  const { keccak_256 } = await import("@noble/hashes/sha3");

  const hashBytes = hexToBytes(prepData.userOpHash);
  // Ethereum personal_sign: keccak256("\x19Ethereum Signed Message:\n32" + hash)
  const prefix = new TextEncoder().encode("\x19Ethereum Signed Message:\n32");
  const prefixed = new Uint8Array(prefix.length + hashBytes.length);
  prefixed.set(prefix);
  prefixed.set(hashBytes, prefix.length);
  const digest = keccak_256(prefixed);

  const privKeyBytes = hexToBytes(env.SIMPLE_KEY);
  const sig = secp256k1.sign(digest, privKeyBytes);
  const r = sig.r.toString(16).padStart(64, "0");
  const s = sig.s.toString(16).padStart(64, "0");
  const v = sig.recovery + 27;
  const signature = `0x${r}${s}${v.toString(16).padStart(2, "0")}`;

  // Step 3: Execute
  const execResp = await fetch(`${env.LIGHTHOUSE_URL}/send/execute`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId: prepData.sessionId, signature }),
  });
  const execData = (await execResp.json()) as any;
  if (!execData.ok) return { ok: false, error: `execute: ${execData.reason} ${execData.error || ""}` };

  return { ok: true, txHash: execData.txHash };
}

function hexToBytes(hex: string): Uint8Array {
  const h = hex.startsWith("0x") ? hex.slice(2) : hex;
  const bytes = new Uint8Array(h.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
  return "0x" + Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ── depositTo (legacy tx, signed directly) ──

async function depositToPaymaster(
  env: Env,
  amountRusd: bigint,
): Promise<{ ok: boolean; txHash?: string; error?: string }> {
  try {
    const { secp256k1 } = await import("@noble/curves/secp256k1");
    const { keccak_256 } = await import("@noble/hashes/sha3");

    const gasPrice = BigInt(await rpcCall(env.BASE_RPC, "eth_gasPrice", []));
    const nonce = BigInt(await rpcCall(env.BASE_RPC, "eth_getTransactionCount", [env.SIMPLE_EOA, "latest"]));
    const paymasterLower = env.PAYMASTER.slice(2).toLowerCase();
    const calldata = hexToBytes(`b760faf9000000000000000000000000${paymasterLower}`);

    // RLP encode legacy tx: [nonce, gasPrice, gasLimit, to, value, data, chainId, 0, 0]
    // Base supports legacy (type-0) EIP-155 transactions.
    const chainId = 8453n;
    const gasLimit = 60000n;
    const toAddr = hexToBytes(env.ENTRYPOINT.slice(2));

    const txFields = [
      rlpEncodeBigInt(nonce),
      rlpEncodeBigInt(gasPrice),
      rlpEncodeBigInt(gasLimit),
      rlpEncodeBytes(toAddr),
      rlpEncodeBigInt(amountRusd),
      rlpEncodeBytes(calldata),
      rlpEncodeBigInt(chainId),
      rlpEncodeBytes(new Uint8Array(0)),
      rlpEncodeBytes(new Uint8Array(0)),
    ];
    const unsignedTx = rlpEncodeList(txFields);
    const txHash = keccak_256(unsignedTx);

    const privKeyBytes = hexToBytes(env.SIMPLE_KEY);
    const sig = secp256k1.sign(txHash, privKeyBytes);
    const v = BigInt(sig.recovery) + chainId * 2n + 35n;

    const signedFields = [
      rlpEncodeBigInt(nonce),
      rlpEncodeBigInt(gasPrice),
      rlpEncodeBigInt(gasLimit),
      rlpEncodeBytes(toAddr),
      rlpEncodeBigInt(amountRusd),
      rlpEncodeBytes(calldata),
      rlpEncodeBigInt(v),
      rlpEncodeBigInt(sig.r),
      rlpEncodeBigInt(sig.s),
    ];
    const signedTx = rlpEncodeList(signedFields);

    const hash = await rpcCall(env.BASE_RPC, "eth_sendRawTransaction", [bytesToHex(signedTx)]);
    return { ok: true, txHash: hash };
  } catch (e: any) {
    return { ok: false, error: e.message };
  }
}

// ── Minimal RLP encoding ──

function rlpEncodeBigInt(n: bigint): Uint8Array {
  if (n === 0n) return new Uint8Array([0x80]);
  const hex = n.toString(16);
  const padded = hex.length % 2 ? "0" + hex : hex;
  const bytes = hexToBytes(padded);
  if (bytes.length === 1 && bytes[0] < 0x80) return bytes;
  return rlpEncodeBytes(bytes);
}

function rlpEncodeBytes(bytes: Uint8Array): Uint8Array {
  if (bytes.length === 0) return new Uint8Array([0x80]);
  if (bytes.length === 1 && bytes[0] < 0x80) return bytes;
  if (bytes.length <= 55) {
    const out = new Uint8Array(1 + bytes.length);
    out[0] = 0x80 + bytes.length;
    out.set(bytes, 1);
    return out;
  }
  const lenBytes = bigIntToBytes(BigInt(bytes.length));
  const out = new Uint8Array(1 + lenBytes.length + bytes.length);
  out[0] = 0xb7 + lenBytes.length;
  out.set(lenBytes, 1);
  out.set(bytes, 1 + lenBytes.length);
  return out;
}

function rlpEncodeList(items: Uint8Array[]): Uint8Array {
  let totalLen = 0;
  for (const item of items) totalLen += item.length;

  if (totalLen <= 55) {
    const out = new Uint8Array(1 + totalLen);
    out[0] = 0xc0 + totalLen;
    let offset = 1;
    for (const item of items) {
      out.set(item, offset);
      offset += item.length;
    }
    return out;
  }

  const lenBytes = bigIntToBytes(BigInt(totalLen));
  const out = new Uint8Array(1 + lenBytes.length + totalLen);
  out[0] = 0xf7 + lenBytes.length;
  out.set(lenBytes, 1);
  let offset = 1 + lenBytes.length;
  for (const item of items) {
    out.set(item, offset);
    offset += item.length;
  }
  return out;
}

function bigIntToBytes(n: bigint): Uint8Array {
  if (n === 0n) return new Uint8Array(0);
  const hex = n.toString(16);
  const padded = hex.length % 2 ? "0" + hex : hex;
  return hexToBytes(padded);
}

// ── Core conversion logic ──

interface ConversionResult {
  action: string;
  saBalance?: string;
  converted?: string;
  deposited?: string;
  paymasterBefore?: string;
  paymasterAfter?: string;
  txHashes?: string[];
  error?: string;
}

async function runConversion(env: Env): Promise<ConversionResult> {
  const txHashes: string[] = [];

  try {
    // Check SA balance
    const saBalance = await getSbcBalance(env.BASE_RPC, env.SBC_TOKEN, env.SIMPLE_SA);
    const reserve = BigInt(env.RESERVE_SBC);
    const minConvert = BigInt(env.MIN_CONVERT);

    if (saBalance <= reserve + minConvert) {
      return { action: "idle", saBalance: `$${Number(saBalance) / 1e6}` };
    }

    const convertAmount = saBalance - reserve;
    const convertDisplay = (Number(convertAmount) / 1e6).toFixed(6);

    // Move SBC from SA → EOA via lighthouse
    const moveResult = await lighthousePrepareAndSign(env, env.SIMPLE_EOA, env.SIMPLE_EOA, convertDisplay);
    if (!moveResult.ok) {
      return { action: "error", error: `SA→EOA: ${moveResult.error}`, saBalance: `$${Number(saBalance) / 1e6}` };
    }
    txHashes.push(moveResult.txHash!);

    // Wait a moment for the tx to settle
    await new Promise((r) => setTimeout(r, 2000));

    // Check RUSD available via Turnstile
    const eoaRusd = BigInt(await rpcCall(env.BASE_RPC, "eth_getBalance", [env.SIMPLE_EOA, "latest"]));
    const gasPrice = BigInt(await rpcCall(env.BASE_RPC, "eth_gasPrice", []));
    const gasCost = 60000n * gasPrice;
    const maxPerTx = BigInt(Math.floor(parseFloat(env.MAX_DEPOSIT_PER_TX) * 1e18));

    const paymasterBefore = await getPaymasterDeposit(env.BASE_RPC, env.ENTRYPOINT, env.PAYMASTER);
    let available = eoaRusd - gasCost * 3n; // reserve for gas

    // Deposit in chunks
    while (available > gasCost * 5n) {
      const amount = available > maxPerTx ? maxPerTx : available;
      const depositResult = await depositToPaymaster(env, amount);
      if (!depositResult.ok) {
        return {
          action: "partial",
          error: `depositTo: ${depositResult.error}`,
          txHashes,
          paymasterBefore: `${Number(paymasterBefore) / 1e18} RUSD`,
        };
      }
      txHashes.push(depositResult.txHash!);
      available -= amount + gasCost;
      await new Promise((r) => setTimeout(r, 500));
    }

    const paymasterAfter = await getPaymasterDeposit(env.BASE_RPC, env.ENTRYPOINT, env.PAYMASTER);
    const deposited = paymasterAfter - paymasterBefore;

    return {
      action: "deposited",
      saBalance: `$${Number(saBalance) / 1e6}`,
      converted: `$${convertDisplay}`,
      deposited: `${Number(deposited) / 1e18} RUSD`,
      paymasterBefore: `${Number(paymasterBefore) / 1e18} RUSD`,
      paymasterAfter: `${Number(paymasterAfter) / 1e18} RUSD`,
      txHashes,
    };
  } catch (e: any) {
    return { action: "error", error: e.message, txHashes };
  }
}

// ── Routes ──

app.get("/", (c) =>
  c.json({
    name: "@simple",
    description:
      "Community gas sponsor. Send SBC to @simple and it automatically funds gas sponsorship for the entire Simple ecosystem.",
    howItWorks: [
      "1. Send any amount of SBC to @simple",
      "2. Every 5 minutes, this worker checks for new donations",
      "3. SBC is converted to RUSD via the Turnstile",
      "4. RUSD is deposited to the paymaster on the EntryPoint",
      "5. The paymaster uses it to sponsor gas for everyone's transactions",
    ],
    costPerTx: "$0.0002 RUSD",
    status: "GET /status",
  }),
);

app.get("/status", async (c) => {
  try {
    const deposit = await getPaymasterDeposit(c.env.BASE_RPC, c.env.ENTRYPOINT, c.env.PAYMASTER);
    const opsRemaining = Number(deposit) / (206493 * 985998816);

    const saBalance = c.env.SIMPLE_SA
      ? await getSbcBalance(c.env.BASE_RPC, c.env.SBC_TOKEN, c.env.SIMPLE_SA)
      : 0n;

    return c.json({
      ok: true,
      paymaster: {
        address: c.env.PAYMASTER,
        deposit: `${(Number(deposit) / 1e18).toFixed(4)} RUSD`,
        opsRemaining: Math.floor(opsRemaining),
        costPerOp: "$0.0002",
      },
      sponsor: {
        wallet: "@simple",
        sa: c.env.SIMPLE_SA || "not configured",
        pendingSbc: `$${(Number(saBalance) / 1e6).toFixed(4)}`,
      },
      cron: "*/5 * * * *",
    });
  } catch (e: any) {
    return c.json({ ok: false, error: e.message }, 500);
  }
});

app.get("/health", (c) => c.json({ ok: true, ts: Date.now() }));

// Manual trigger for testing
app.post("/convert", async (c) => {
  const result = await runConversion(c.env);
  return c.json(result);
});

// ── Export ──

export default {
  fetch: app.fetch,

  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(
      runConversion(env).then((result) => {
        console.log(`[gas-sponsor] ${JSON.stringify(result)}`);
      }),
    );
  },
};
