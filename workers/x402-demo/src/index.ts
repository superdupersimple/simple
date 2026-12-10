/**
 * Simple x402 demo — a minimal, standalone x402-gated endpoint on its own host
 * (x402demo.superdupersimple.com), separate from the lighthouse so /api/pay can
 * call it without a self-loopback (#208). It exists to prove the x402 payment
 * path end to end — including from post-quantum wallets paying via a delegated
 * spending key (#204/#206/#207).
 *
 * GET /buy — costs $0.001 (Radius SBC, mainnet). On payment, returns a small
 * JSON payload. Payment recirculates to the faucet funder EOA.
 */
import { Hono } from "hono";
import { radiusPayments } from "radius-sdk/hono";

type Env = Record<string, never>;

const app = new Hono<{ Bindings: Env }>();

// Payment recipient — the lighthouse funder EOA, so demo revenue recirculates
// to the faucet rather than being lost. (Public address; no key needed here.)
const PAY_TO = "0x8D9ec16ECB2D47d3f4De222E85fB07f768518Bfb";

let _gate: ReturnType<typeof radiusPayments> | null = null;
function gate() {
  if (!_gate) {
    _gate = radiusPayments({
      network: "mainnet", // Radius mainnet — facilitator baked into the preset
      payTo: () => PAY_TO,
      settle: "before", // settle on-chain before running the handler
      routes: {
        "GET /buy": {
          price: "$0.001",
          description: "x402 demo resource — proves end-to-end x402 (incl. post-quantum).",
        },
      },
    });
  }
  return _gate;
}

app.use("/buy", async (c, next) => {
  const r = await gate()(c as never, next);
  if (r instanceof Response) c.res = r;
});

app.get("/buy", (c) =>
  c.json({
    ok: true,
    unlocked: true,
    message: "x402 payment accepted — resource unlocked.",
    ts: Date.now(),
  }),
);

app.get("/", (c) =>
  c.text("Simple x402 demo. GET /buy costs $0.001 (x402, Radius SBC mainnet)."),
);

export default app;
