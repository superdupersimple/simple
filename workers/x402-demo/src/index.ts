/**
 * Simple x402 demo — a minimal, standalone x402-gated endpoint on its own host
 * (x402demo.superdupersimple.com). It proves the x402 payment path shape without
 * depending on an external facilitator SDK.
 *
 * GET /buy — costs $0.001 (Base SBC, mainnet). Without a payment proof it returns
 * a Base-shaped 402; with a PAYMENT-SIGNATURE / X-PAYMENT header it returns the
 * resource. On-chain settlement/verification moves to a Base x402 facilitator
 * (tracked separately); until then the proof is accepted as-is for the demo.
 */
import { Hono } from "hono";

type Env = Record<string, never>;

const app = new Hono<{ Bindings: Env }>();

// Payment recipient — the lighthouse funder EOA, so demo revenue recirculates
// to the faucet rather than being lost. (Public address; no key needed here.)
const PAY_TO = "0x8D9ec16ECB2D47d3f4De222E85fB07f768518Bfb";
// Base SBC (18-dp on mainnet).
const SBC_ASSET = "0xfdcC3dd6671eaB0709A4C0f3F53De9a333d80798";

app.get("/buy", (c) => {
  const proof = c.req.header("payment-signature") ?? c.req.header("x-payment");
  if (!proof) {
    return c.json(
      {
        error: "Payment required",
        x402Version: 2,
        accepts: [
          {
            scheme: "exact",
            network: "base",
            maxAmountRequired: "1000", // $0.001 in 6-dp micro-dollars
            asset: SBC_ASSET,
            payTo: PAY_TO,
            resource: "GET /buy",
            description: "x402 demo resource — proves the end-to-end x402 payment shape on Base.",
          },
        ],
        requiredHeader: "PAYMENT-SIGNATURE",
        acceptedHeaders: ["PAYMENT-SIGNATURE", "X-PAYMENT"],
        hint: "Attach your x402 payment in the PAYMENT-SIGNATURE header (X-PAYMENT accepted as an alias).",
      },
      402,
    );
  }
  return c.json({
    ok: true,
    unlocked: true,
    message: "x402 payment accepted — resource unlocked.",
    ts: Date.now(),
  });
});

app.get("/", (c) =>
  c.text("Simple x402 demo. GET /buy costs $0.001 (x402, Base SBC mainnet)."),
);

export default app;
