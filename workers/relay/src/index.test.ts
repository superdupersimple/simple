import { describe, it, expect } from "vitest";
import { privateKeyToAccount } from "viem/accounts";
import app from "./index";

// Deterministic test private key (DO NOT use in production)
const TEST_PK = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const TEST_ACCOUNT = privateKeyToAccount(TEST_PK);
const TEST_ADDRESS = TEST_ACCOUNT.address;

/**
 * Build the same canonical message the relay expects.
 * Must match buildSignatureMessage in both signed-fetch.ts and index.ts.
 */
async function buildSignatureMessage(
  timestamp: string,
  pathname: string,
  body: string | null,
): Promise<string> {
  let bodyHash = "empty";
  if (body) {
    const encoded = new TextEncoder().encode(body);
    const hashBuffer = await crypto.subtle.digest("SHA-256", encoded);
    bodyHash = Array.from(new Uint8Array(hashBuffer))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }
  return `simple:${timestamp}:${pathname}:${bodyHash}`;
}

async function req(
  path: string,
  opts: {
    method?: string;
    headers?: Record<string, string>;
    body?: unknown;
    env?: Record<string, string>;
    /** Set to false to skip auth headers entirely */
    signed?: boolean;
  } = {},
) {
  const method = opts.method ?? "GET";
  const url = `http://localhost${path}`;
  const headers: Record<string, string> = {
    ...(opts.headers ?? {}),
  };

  let bodyStr: string | null = null;
  if (opts.body) {
    headers["Content-Type"] = "application/json";
    bodyStr = JSON.stringify(opts.body);
  }

  // Add real cryptographic auth headers for signed requests
  if (opts.signed !== false && method === "POST" && path.startsWith("/rpc/")) {
    const ts = Date.now().toString();
    const message = await buildSignatureMessage(ts, path, bodyStr);
    const signature = await TEST_ACCOUNT.signMessage({ message });

    headers["X-Simple-Address"] = headers["X-Simple-Address"] ?? TEST_ADDRESS;
    headers["X-Simple-Timestamp"] = headers["X-Simple-Timestamp"] ?? ts;
    headers["X-Simple-Signature"] = headers["X-Simple-Signature"] ?? signature;
  }

  const request = new Request(url, {
    method,
    headers,
    body: bodyStr,
  });

  const env = {
    SBC_API_KEY: "test-key",
    BASE_RPC: "https://mainnet.base.org",
    AA_BASE_URL: "https://api.aa.stablecoin.xyz/rpc/v1",
    ALLOWED_EXTENSION_IDS: "test-extension-id-123",
    ALLOW_LOCALHOST: "true",
    ...(opts.env ?? {}),
  };

  return app.fetch(request, env);
}

describe("relay", () => {
  describe("CORS", () => {
    it("allows pinned extension origin", async () => {
      const res = await req("/health", {
        headers: { Origin: "chrome-extension://test-extension-id-123" },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("access-control-allow-origin")).toBe("chrome-extension://test-extension-id-123");
    });

    it("rejects unknown extension origin", async () => {
      const res = await req("/health", {
        headers: { Origin: "chrome-extension://malicious-extension-id" },
      });
      expect(res.headers.get("access-control-allow-origin")).not.toBe("chrome-extension://malicious-extension-id");
    });

    it("allows localhost when ALLOW_LOCALHOST is true", async () => {
      const res = await req("/health", {
        headers: { Origin: "http://localhost:3000" },
      });
      expect(res.headers.get("access-control-allow-origin")).toBe("http://localhost:3000");
    });

    it("rejects localhost when ALLOW_LOCALHOST is not set", async () => {
      const res = await req("/health", {
        headers: { Origin: "http://localhost:3000" },
        env: { ALLOW_LOCALHOST: "" },
      });
      expect(res.headers.get("access-control-allow-origin")).not.toBe("http://localhost:3000");
    });
  });

  describe("method allowlist", () => {
    it("rejects disallowed JSON-RPC methods", async () => {
      const res = await req("/rpc/base", {
        method: "POST",
        headers: { Origin: "chrome-extension://test-extension-id-123" },
        body: { jsonrpc: "2.0", method: "eth_getBalance", params: [], id: 1 },
      });
      expect(res.status).toBe(403);
      const json = await res.json() as { error?: { message?: string } };
      expect(json.error?.message).toBe("Method not allowed");
    });

    it("rejects unknown chain", async () => {
      const res = await req("/rpc/ethereum", {
        method: "POST",
        headers: { Origin: "chrome-extension://test-extension-id-123" },
        body: { jsonrpc: "2.0", method: "eth_supportedEntryPoints", params: [], id: 1 },
      });
      expect(res.status).toBe(400);
    });
  });

  describe("calldata validation", () => {
    it("rejects UserOp with unknown selector", async () => {
      const badCallData =
        "0xb61d27f6" +
        "000000000000000000000000fdcc3dd6671eab0709a4c0f3f53de9a333d80798" +
        "0000000000000000000000000000000000000000000000000000000000000000" +
        "0000000000000000000000000000000000000000000000000000000000000060" +
        "0000000000000000000000000000000000000000000000000000000000000024" +
        "deadbeef" +
        "0000000000000000000000000000000000000000000000000000000000000001";

      const res = await req("/rpc/base", {
        method: "POST",
        headers: { Origin: "chrome-extension://test-extension-id-123" },
        body: {
          jsonrpc: "2.0",
          method: "eth_sendUserOperation",
          params: [{ callData: badCallData }, "0x0"],
          id: 1,
        },
      });
      expect(res.status).toBe(403);
    });

    it("allows transfer on SBC token", async () => {
      const callData =
        "0xb61d27f6" +
        "000000000000000000000000fdcc3dd6671eab0709a4c0f3f53de9a333d80798" +
        "0000000000000000000000000000000000000000000000000000000000000000" +
        "0000000000000000000000000000000000000000000000000000000000000060" +
        "0000000000000000000000000000000000000000000000000000000000000044" +
        "a9059cbb" +
        "000000000000000000000000aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" +
        "0000000000000000000000000000000000000000000000000000000000000001";

      const res = await req("/rpc/base", {
        method: "POST",
        headers: { Origin: "chrome-extension://test-extension-id-123" },
        body: {
          jsonrpc: "2.0",
          method: "eth_sendUserOperation",
          params: [{ callData }, "0x0"],
          id: 1,
        },
      });
      expect(res.status).not.toBe(403);
    });

    it("allows transferWithAuthorization (EIP-3009) on SBC", async () => {
      const callData =
        "0xb61d27f6" +
        "000000000000000000000000fdcc3dd6671eab0709a4c0f3f53de9a333d80798" +
        "0000000000000000000000000000000000000000000000000000000000000000" +
        "0000000000000000000000000000000000000000000000000000000000000060" +
        "0000000000000000000000000000000000000000000000000000000000000044" +
        "e3ee160e" +
        "000000000000000000000000aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" +
        "0000000000000000000000000000000000000000000000000000000000000001";

      const res = await req("/rpc/base", {
        method: "POST",
        headers: { Origin: "chrome-extension://test-extension-id-123" },
        body: {
          jsonrpc: "2.0",
          method: "eth_sendUserOperation",
          params: [{ callData }, "0x0"],
          id: 1,
        },
      });
      expect(res.status).not.toBe(403);
    });

    it("allows SimpleAccount executeBatch with permit + escrow.open on Base", async () => {
      const callData =
        "0x47e1da2a" +
        "0000000000000000000000000000000000000000000000000000000000000060" +
        "00000000000000000000000000000000000000000000000000000000000000c0" +
        "0000000000000000000000000000000000000000000000000000000000000120" +
        "0000000000000000000000000000000000000000000000000000000000000002" +
        "000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda02913" +
        "0000000000000000000000004f0c8045479dd9163977f3511c11a13d0dd666da" +
        "0000000000000000000000000000000000000000000000000000000000000002" +
        "0000000000000000000000000000000000000000000000000000000000000000" +
        "0000000000000000000000000000000000000000000000000000000000000000" +
        "0000000000000000000000000000000000000000000000000000000000000002" +
        "0000000000000000000000000000000000000000000000000000000000000040" +
        "0000000000000000000000000000000000000000000000000000000000000080" +
        "0000000000000000000000000000000000000000000000000000000000000004" +
        "d505accf00000000000000000000000000000000000000000000000000000000" +
        "0000000000000000000000000000000000000000000000000000000000000004" +
        "d0955fe200000000000000000000000000000000000000000000000000000000";

      const res = await req("/rpc/base", {
        method: "POST",
        headers: { Origin: "chrome-extension://test-extension-id-123" },
        body: {
          jsonrpc: "2.0",
          method: "eth_sendUserOperation",
          params: [{ callData }, "0x0"],
          id: 1,
        },
      });
      expect(res.status).not.toBe(403);
    });

    it("rejects escrow.open on unknown escrow address", async () => {
      const callData =
        "0xb61d27f6" +
        "000000000000000000000000deadbeefdeadbeefdeadbeefdeadbeefdeadbeef" +
        "0000000000000000000000000000000000000000000000000000000000000000" +
        "0000000000000000000000000000000000000000000000000000000000000060" +
        "0000000000000000000000000000000000000000000000000000000000000004" +
        "d0955fe200000000000000000000000000000000000000000000000000000000";

      const res = await req("/rpc/base", {
        method: "POST",
        headers: { Origin: "chrome-extension://test-extension-id-123" },
        body: {
          jsonrpc: "2.0",
          method: "eth_sendUserOperation",
          params: [{ callData }, "0x0"],
          id: 1,
        },
      });
      expect(res.status).toBe(403);
    });

    it("allows permit on USDC (Base)", async () => {
      const callData =
        "0xb61d27f6" +
        "000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda02913" +
        "0000000000000000000000000000000000000000000000000000000000000000" +
        "0000000000000000000000000000000000000000000000000000000000000060" +
        "0000000000000000000000000000000000000000000000000000000000000044" +
        "d505accf" +
        "000000000000000000000000aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" +
        "0000000000000000000000000000000000000000000000000000000000000001";

      const res = await req("/rpc/base", {
        method: "POST",
        headers: { Origin: "chrome-extension://test-extension-id-123" },
        body: {
          jsonrpc: "2.0",
          method: "eth_sendUserOperation",
          params: [{ callData }, "0x0"],
          id: 1,
        },
      });
      expect(res.status).not.toBe(403);
    });

    it("rejects transfer on non-allowed token", async () => {
      const callData =
        "0xb61d27f6" +
        "000000000000000000000000deadbeefdeadbeefdeadbeefdeadbeefdeadbeef" +
        "0000000000000000000000000000000000000000000000000000000000000000" +
        "0000000000000000000000000000000000000000000000000000000000000060" +
        "0000000000000000000000000000000000000000000000000000000000000044" +
        "a9059cbb" +
        "000000000000000000000000aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" +
        "0000000000000000000000000000000000000000000000000000000000000001";

      const res = await req("/rpc/base", {
        method: "POST",
        headers: { Origin: "chrome-extension://test-extension-id-123" },
        body: {
          jsonrpc: "2.0",
          method: "eth_sendUserOperation",
          params: [{ callData }, "0x0"],
          id: 1,
        },
      });
      expect(res.status).toBe(403);
    });
  });

  describe("health", () => {
    it("basic health returns 200", async () => {
      const res = await req("/health");
      expect(res.status).toBe(200);
      const json = await res.json() as { ok: boolean };
      expect(json.ok).toBe(true);
    });

    it("paymaster health returns 502 when RPC is unreachable", async () => {
      const res = await req("/health/paymaster", {
        env: { BASE_RPC: "https://definitely-not-reachable.invalid" },
      });
      expect(res.status).toBe(502);
    });
  });

  describe("request authentication", () => {
    it("rejects RPC requests without auth headers", async () => {
      const res = await req("/rpc/base", {
        method: "POST",
        headers: { Origin: "chrome-extension://test-extension-id-123" },
        body: { jsonrpc: "2.0", method: "eth_supportedEntryPoints", params: [], id: 1 },
        signed: false,
      });
      expect(res.status).toBe(401);
    });

    it("rejects RPC requests with expired timestamp", async () => {
      const expiredTs = (Date.now() - 120_000).toString();
      const bodyStr = JSON.stringify({ jsonrpc: "2.0", method: "eth_supportedEntryPoints", params: [], id: 1 });
      const message = await buildSignatureMessage(expiredTs, "/rpc/base", bodyStr);
      const signature = await TEST_ACCOUNT.signMessage({ message });

      const res = await req("/rpc/base", {
        method: "POST",
        headers: {
          Origin: "chrome-extension://test-extension-id-123",
          "X-Simple-Address": TEST_ADDRESS,
          "X-Simple-Timestamp": expiredTs,
          "X-Simple-Signature": signature,
        },
        body: { jsonrpc: "2.0", method: "eth_supportedEntryPoints", params: [], id: 1 },
        signed: false,
      });
      expect(res.status).toBe(401);
      const json = await res.json() as { error?: { message?: string } };
      expect(json.error?.message).toContain("expired");
    });

    it("rejects RPC requests with wrong signer address", async () => {
      const ts = Date.now().toString();
      const bodyStr = JSON.stringify({ jsonrpc: "2.0", method: "eth_supportedEntryPoints", params: [], id: 1 });
      const message = await buildSignatureMessage(ts, "/rpc/base", bodyStr);
      const signature = await TEST_ACCOUNT.signMessage({ message });

      const res = await req("/rpc/base", {
        method: "POST",
        headers: {
          Origin: "chrome-extension://test-extension-id-123",
          "X-Simple-Address": "0x0000000000000000000000000000000000000001",
          "X-Simple-Timestamp": ts,
          "X-Simple-Signature": signature,
        },
        body: { jsonrpc: "2.0", method: "eth_supportedEntryPoints", params: [], id: 1 },
        signed: false,
      });
      expect(res.status).toBe(401);
      const json = await res.json() as { error?: { message?: string } };
      expect(json.error?.message).toContain("Invalid signature");
    });

    it("accepts RPC requests with valid cryptographic signature", async () => {
      const res = await req("/rpc/base", {
        method: "POST",
        headers: { Origin: "chrome-extension://test-extension-id-123" },
        body: { jsonrpc: "2.0", method: "eth_supportedEntryPoints", params: [], id: 1 },
      });
      // Auth passed → request reached the upstream proxy
      const json = await res.json() as { error?: unknown };
      const errorMsg = typeof json.error === "string" ? json.error : (json.error as { message?: string })?.message ?? "";
      expect(errorMsg).not.toContain("Missing auth headers");
      expect(errorMsg).not.toContain("Timestamp expired");
      expect(errorMsg).not.toContain("Invalid signature");
    });
  });

  describe("activity proxy", () => {
    it("rejects invalid transfer type", async () => {
      const res = await req("/activity/ethereum/0x0000000000000000000000000000000000000001", {
        headers: { Origin: "chrome-extension://test-extension-id-123" },
      });
      expect(res.status).toBe(400);
    });

    it("rejects invalid address format", async () => {
      const res = await req("/activity/base/not-an-address", {
        headers: { Origin: "chrome-extension://test-extension-id-123" },
      });
      expect(res.status).toBe(400);
    });
  });

  describe("dust threshold", () => {
    it("rejects zero-value transfer(to, 0)", async () => {
      // execute(dest=SBC, value=0, func=transfer(to, 0))
      const callData =
        "0xb61d27f6" +
        "000000000000000000000000fdcc3dd6671eab0709a4c0f3f53de9a333d80798" +
        "0000000000000000000000000000000000000000000000000000000000000000" +
        "0000000000000000000000000000000000000000000000000000000000000060" +
        "0000000000000000000000000000000000000000000000000000000000000044" +
        "a9059cbb" +
        "000000000000000000000000aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" +
        "0000000000000000000000000000000000000000000000000000000000000000"; // amount = 0

      const res = await req("/rpc/base", {
        method: "POST",
        body: {
          jsonrpc: "2.0",
          method: "eth_sendUserOperation",
          params: [{ callData }, "0x0"],
          id: 1,
        },
      });
      expect(res.status).toBe(400);
      const body = await res.json() as { error?: { message?: string } };
      expect(body.error?.message).toContain("Zero-value");
    });

    it("rejects sub-dust transfer (50 raw units)", async () => {
      // execute(dest=SBC, value=0, func=transfer(to, 50))
      const callData =
        "0xb61d27f6" +
        "000000000000000000000000fdcc3dd6671eab0709a4c0f3f53de9a333d80798" +
        "0000000000000000000000000000000000000000000000000000000000000000" +
        "0000000000000000000000000000000000000000000000000000000000000060" +
        "0000000000000000000000000000000000000000000000000000000000000044" +
        "a9059cbb" +
        "000000000000000000000000aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" +
        "0000000000000000000000000000000000000000000000000000000000000032"; // 50 = 0x32

      const res = await req("/rpc/base", {
        method: "POST",
        body: {
          jsonrpc: "2.0",
          method: "eth_sendUserOperation",
          params: [{ callData }, "0x0"],
          id: 1,
        },
      });
      expect(res.status).toBe(400);
      const body = await res.json() as { error?: { message?: string } };
      expect(body.error?.message).toContain("dust threshold");
    });

    it("rejects zero-value transferWithAuthorization", async () => {
      // execute(dest=SBC, value=0, func=transferWithAuthorization(from, to, 0, ...))
      const callData =
        "0xb61d27f6" +
        "000000000000000000000000fdcc3dd6671eab0709a4c0f3f53de9a333d80798" +
        "0000000000000000000000000000000000000000000000000000000000000000" +
        "0000000000000000000000000000000000000000000000000000000000000060" +
        "0000000000000000000000000000000000000000000000000000000000000044" +
        "e3ee160e" +
        "000000000000000000000000aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" + // from
        "000000000000000000000000bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" + // to
        "0000000000000000000000000000000000000000000000000000000000000000"; // value = 0

      const res = await req("/rpc/base", {
        method: "POST",
        body: {
          jsonrpc: "2.0",
          method: "eth_sendUserOperation",
          params: [{ callData }, "0x0"],
          id: 1,
        },
      });
      expect(res.status).toBe(400);
      const body = await res.json() as { error?: { message?: string } };
      expect(body.error?.message).toContain("Zero-value");
    });

    it("allows approve(spender, 0) — zero-value approve is legitimate revoke", async () => {
      // execute(dest=SBC, value=0, func=approve(spender, 0))
      const callData =
        "0xb61d27f6" +
        "000000000000000000000000fdcc3dd6671eab0709a4c0f3f53de9a333d80798" +
        "0000000000000000000000000000000000000000000000000000000000000000" +
        "0000000000000000000000000000000000000000000000000000000000000060" +
        "0000000000000000000000000000000000000000000000000000000000000044" +
        "095ea7b3" +
        "000000000000000000000000aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" +
        "0000000000000000000000000000000000000000000000000000000000000000"; // amount = 0

      const res = await req("/rpc/base", {
        method: "POST",
        body: {
          jsonrpc: "2.0",
          method: "eth_sendUserOperation",
          params: [{ callData }, "0x0"],
          id: 1,
        },
      });
      // Should NOT be rejected — zero approve is legitimate (revoke)
      expect(res.status).not.toBe(400);
    });

    it("rejects executeBatch with sub-dust transfers", async () => {
      // executeBatch(address[] dest, uint256[] values, bytes[] func) with two 50-unit transfers
      // Using the same encoding pattern as the existing passing batch test
      const callData =
        "0x47e1da2a" +
        // offsets: dest=0x60, values=0xc0, funcs=0x120
        "0000000000000000000000000000000000000000000000000000000000000060" +
        "00000000000000000000000000000000000000000000000000000000000000c0" +
        "0000000000000000000000000000000000000000000000000000000000000120" +
        // dest array: count=2, SBC, SBC
        "0000000000000000000000000000000000000000000000000000000000000002" +
        "000000000000000000000000fdcc3dd6671eab0709a4c0f3f53de9a333d80798" +
        "000000000000000000000000fdcc3dd6671eab0709a4c0f3f53de9a333d80798" +
        // value array: count=2, 0, 0
        "0000000000000000000000000000000000000000000000000000000000000002" +
        "0000000000000000000000000000000000000000000000000000000000000000" +
        "0000000000000000000000000000000000000000000000000000000000000000" +
        // func array: count=2, offset0=0x40, offset1=0xc0
        // func[0] data: 32 bytes (length 0x44) + 96 bytes (padded transfer calldata) = 128 bytes
        // So func[1] offset = 0x40 + 128 = 0xc0
        "0000000000000000000000000000000000000000000000000000000000000002" +
        "0000000000000000000000000000000000000000000000000000000000000040" +
        "00000000000000000000000000000000000000000000000000000000000000c0" +
        // func[0]: len=0x44, transfer(to, 50)
        "0000000000000000000000000000000000000000000000000000000000000044" +
        "a9059cbb" +
        "000000000000000000000000aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" +
        "0000000000000000000000000000000000000000000000000000000000000032" + // 50 = 0x32
        // padding to 32-byte boundary (68 bytes data → pad to 96)
        "00000000000000000000000000000000000000000000000000000000" +
        // func[1]: len=0x44, transfer(to, 50)
        "0000000000000000000000000000000000000000000000000000000000000044" +
        "a9059cbb" +
        "000000000000000000000000aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" +
        "0000000000000000000000000000000000000000000000000000000000000032" + // 50 = 0x32
        "00000000000000000000000000000000000000000000000000000000";

      const res = await req("/rpc/base", {
        method: "POST",
        body: {
          jsonrpc: "2.0",
          method: "eth_sendUserOperation",
          params: [{ callData }, "0x0"],
          id: 1,
        },
      });
      expect(res.status).toBe(400);
      const body = await res.json() as { error?: { message?: string } };
      expect(body.error?.message).toContain("dust threshold");
    });
  });
});
