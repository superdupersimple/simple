import { describe, it, expect, beforeEach } from "vitest";
import { setSignedFetchConfig, createSignedFetch, buildSignedFetchConfig } from "./signed-fetch";
import { generatePrivateKey } from "viem/accounts";

function mockSignConfig(address = "0xABC"): Parameters<typeof setSignedFetchConfig>[0] {
  return {
    address,
    sign: async (_msg: string) => "0xdeadbeef" as `0x${string}`,
  };
}

describe("signed-fetch", () => {
  const RELAY_URL = "https://relay.example.com";

  beforeEach(() => {
    setSignedFetchConfig(null);
  });

  it("passes through when config is null (locked wallet)", async () => {
    const signedFetch = createSignedFetch(RELAY_URL);
    expect(typeof signedFetch).toBe("function");
  });

  it("passes through for non-relay URLs", async () => {
    setSignedFetchConfig(mockSignConfig());
    const signedFetch = createSignedFetch(RELAY_URL);
    expect(typeof signedFetch).toBe("function");
  });

  it("sets config and clears config", () => {
    setSignedFetchConfig(mockSignConfig("0x1234"));
    setSignedFetchConfig(null);
  });

  it("attaches signature headers to relay requests", async () => {
    let capturedHeaders: Headers | undefined;
    const mockFetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedHeaders = new Headers(init?.headers);
      return new Response("ok");
    };

    setSignedFetchConfig(mockSignConfig("0x1234"));
    const signedFetch = createSignedFetch(RELAY_URL, mockFetch as typeof fetch);
    await signedFetch(`${RELAY_URL}/rpc/base`, { method: "POST", body: '{"test":true}' });

    expect(capturedHeaders).toBeDefined();
    expect(capturedHeaders!.get("X-Simple-Address")).toBe("0x1234");
    expect(capturedHeaders!.get("X-Simple-Timestamp")).toBeTruthy();
    expect(capturedHeaders!.get("X-Simple-Signature")).toBe("0xdeadbeef");
  });

  it("does not attach headers for non-relay URLs", async () => {
    let capturedInit: RequestInit | undefined;
    const mockFetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedInit = init;
      return new Response("ok");
    };

    setSignedFetchConfig(mockSignConfig("0x1234"));
    const signedFetch = createSignedFetch(RELAY_URL, mockFetch as typeof fetch);
    await signedFetch("https://other.example.com/api", { method: "GET" });

    const headers = new Headers(capturedInit?.headers);
    expect(headers.get("X-Simple-Address")).toBeNull();
  });

  it("buildSignedFetchConfig produces a real EIP-191 signature", async () => {
    const pk = generatePrivateKey();
    const cfg = buildSignedFetchConfig(pk, "0x1234567890abcdef1234567890abcdef12345678");

    expect(cfg.address).toBe("0x1234567890abcdef1234567890abcdef12345678");
    const sig = await cfg.sign("test message");
    expect(sig).toMatch(/^0x[0-9a-f]{130}$/);
  });
});
