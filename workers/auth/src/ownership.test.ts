import { describe, it, expect } from "vitest";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { verifyWalletOwnership } from "./ownership.js";

const consentMessage = (addr: string, client = "Cursor") =>
  `Simple: Authorize MCP access\nWallet: ${addr}\nClient: ${client}`;

const consentMessageWithSession = (addr: string, handle: string, ts?: number, client = "Cursor") =>
  `Simple: Authorize MCP access\nWallet: ${addr}\nClient: ${client}\nSession: ${handle.slice(0, 16)}\nTime: ${ts ?? Math.floor(Date.now() / 1000)}`;

// A deterministic fake SA for a given EOA (tests don't need the real factory).
const fakeSA = (eoa: string) => `0x5a${eoa.slice(4).toLowerCase()}`;

async function sign(message: string) {
  const account = privateKeyToAccount(generatePrivateKey());
  const signature = await account.signMessage({ message });
  return { eoa: account.address.toLowerCase(), signature };
}

describe("verifyWalletOwnership", () => {
  it("accepts connect-by-EOA and derives the SA (Case B)", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const eoa = account.address;
    const msg = consentMessage(eoa);
    const signature = await account.signMessage({ message: msg });

    const res = await verifyWalletOwnership({
      walletAddress: eoa,
      signedMessage: msg,
      signature,
      deriveSA: async (e) => fakeSA(e),
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.eoa).toBe(eoa.toLowerCase());
      expect(res.smartAccount).toBe(fakeSA(eoa.toLowerCase()));
    }
  });

  it("accepts connect-by-Smart-Account when SA derives from the signer (Case A — the bug)", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const eoa = account.address.toLowerCase();
    const sa = fakeSA(eoa);
    const msg = consentMessage(sa); // wallet reports the SA as accounts[0]
    const signature = await account.signMessage({ message: msg }); // but signs with EOA

    const res = await verifyWalletOwnership({
      walletAddress: sa,
      signedMessage: msg,
      signature,
      deriveSA: async (e) => fakeSA(e),
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.eoa).toBe(eoa);
      expect(res.smartAccount).toBe(sa);
    }
  });

  it("rejects a non-signer address that is NOT the signer's SA (403)", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const msg = consentMessage("0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef");
    const signature = await account.signMessage({ message: msg });

    const res = await verifyWalletOwnership({
      walletAddress: "0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
      signedMessage: msg,
      signature,
      deriveSA: async (e) => fakeSA(e), // derives something else
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.status).toBe(403);
  });

  it("rejects a message without the authorization prefix (400)", async () => {
    const { eoa, signature } = await sign("hello world");
    const res = await verifyWalletOwnership({
      walletAddress: eoa,
      signedMessage: "hello world",
      signature,
      deriveSA: async (e) => fakeSA(e),
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.status).toBe(400);
  });

  it("rejects when the message does not reference the wallet address (400)", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const msg = consentMessage("0x1111111111111111111111111111111111111111");
    const signature = await account.signMessage({ message: msg });
    const res = await verifyWalletOwnership({
      walletAddress: "0x2222222222222222222222222222222222222222",
      signedMessage: msg,
      signature,
      deriveSA: async (e) => fakeSA(e),
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.status).toBe(400);
  });

  it("falls back to the EOA as SA when derivation fails on connect-by-EOA", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const eoa = account.address.toLowerCase();
    const msg = consentMessage(eoa);
    const signature = await account.signMessage({ message: msg });
    const res = await verifyWalletOwnership({
      walletAddress: eoa,
      signedMessage: msg,
      signature,
      deriveSA: async () => { throw new Error("rpc down"); },
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.smartAccount).toBe(eoa);
  });

  it("gracefully accepts the EOA-asserted SA when derivation fails (RPC outage)", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const eoa = account.address.toLowerCase();
    const sa = fakeSA(eoa);
    const msg = consentMessage(sa);
    const signature = await account.signMessage({ message: msg });
    const res = await verifyWalletOwnership({
      walletAddress: sa,
      signedMessage: msg,
      signature,
      deriveSA: async () => { throw new Error("rpc down"); },
    });
    // Ownership is still proven by the EOA signature; accept the asserted SA.
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.eoa).toBe(eoa);
      expect(res.smartAccount).toBe(sa);
    }
  });

  // ── Consent session binding (#156) ──

  it("accepts a session-bound signature matching the consent handle", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const eoa = account.address;
    const handle = "abc123def456ghij_longer_suffix";
    const msg = consentMessageWithSession(eoa, handle);
    const signature = await account.signMessage({ message: msg });

    const res = await verifyWalletOwnership({
      walletAddress: eoa,
      signedMessage: msg,
      signature,
      consentHandle: handle,
      deriveSA: async (e) => fakeSA(e),
    });
    expect(res.ok).toBe(true);
  });

  it("rejects when session prefix does not match consent handle (#156)", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const eoa = account.address;
    const realHandle = "real_handle_12345678";
    const fakeHandle = "fake_handle_99999999";
    const msg = consentMessageWithSession(eoa, fakeHandle);
    const signature = await account.signMessage({ message: msg });

    const res = await verifyWalletOwnership({
      walletAddress: eoa,
      signedMessage: msg,
      signature,
      consentHandle: realHandle,
      deriveSA: async (e) => fakeSA(e),
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.status).toBe(400);
      expect(res.message).toContain("not bound");
    }
  });

  it("rejects when consent handle is provided but signature has no Session field (#156)", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const eoa = account.address;
    const msg = consentMessage(eoa); // old format, no Session
    const signature = await account.signMessage({ message: msg });

    const res = await verifyWalletOwnership({
      walletAddress: eoa,
      signedMessage: msg,
      signature,
      consentHandle: "some_handle_12345",
      deriveSA: async (e) => fakeSA(e),
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.status).toBe(400);
      expect(res.message).toContain("missing session binding");
    }
  });

  it("rejects expired signatures (>5 minutes old) (#156)", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const eoa = account.address;
    const handle = "expired_handle_1234";
    const oldTs = Math.floor(Date.now() / 1000) - 6 * 60; // 6 minutes ago
    const msg = consentMessageWithSession(eoa, handle, oldTs);
    const signature = await account.signMessage({ message: msg });

    const res = await verifyWalletOwnership({
      walletAddress: eoa,
      signedMessage: msg,
      signature,
      consentHandle: handle,
      deriveSA: async (e) => fakeSA(e),
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.status).toBe(400);
      expect(res.message).toContain("expired");
    }
  });

  it("allows signatures without consentHandle (backward compat for headless flow)", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const eoa = account.address;
    const msg = consentMessage(eoa);
    const signature = await account.signMessage({ message: msg });

    // No consentHandle → session check is skipped
    const res = await verifyWalletOwnership({
      walletAddress: eoa,
      signedMessage: msg,
      signature,
      deriveSA: async (e) => fakeSA(e),
    });
    expect(res.ok).toBe(true);
  });
});
