/**
 * Live browser smoke for eth_sendTransaction (#197).
 *
 * Launches system Chrome with the unpacked Simple extension, creates a
 * throwaway wallet (faucet drip), then drives a local dApp through:
 *   eth_requestAccounts → eth_sendTransaction → Approve & send
 *
 * The dApp sends a 0-value call to the connected address (no SBC needed).
 * Expects an on-chain tx hash (or UserOp hash if receipt times out).
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { chromium } from "playwright";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.resolve(__dirname, "../packages/extension/.output/chrome-mv3");
const PASSWORD = "SmokeTestPass12!";
const TIMEOUT = 180_000;
const SBC = "0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb";

// ERC-20 transfer(address,uint256) of $0.001 (1000 raw) — built in-page.
const DAPP_HTML = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Simple eth_sendTransaction smoke</title>
<style>
  body{font-family:system-ui;max-width:560px;margin:40px auto;padding:0 16px}
  button{display:block;width:100%;margin:8px 0;padding:12px;font-size:16px}
  pre{background:#111;color:#0f0;padding:12px;border-radius:8px;white-space:pre-wrap;min-height:120px}
</style></head><body>
<h1>Simple dApp smoke</h1>
<p>Tests connect + eth_sendTransaction (SBC transfer) against Simple.</p>
<button id="connect">1. Connect</button>
<button id="send">2. Send $0.001 SBC</button>
<pre id="log">waiting…</pre>
<script>
const SBC = '${SBC}';
const log = (m) => { const el = document.getElementById('log'); el.textContent += '\\n' + m; console.log(m); };
const provider = () => window.simpleWallet || window.ethereum;
function encodeTransfer(to, amountRaw) {
  // a9059cbb + address (32) + uint256 (32)
  const addr = to.toLowerCase().replace(/^0x/, '').padStart(64, '0');
  const amt = BigInt(amountRaw).toString(16).padStart(64, '0');
  return '0xa9059cbb' + addr + amt;
}
document.getElementById('connect').onclick = async () => {
  try {
    const p = provider();
    if (!p) throw new Error('No Simple provider (window.simpleWallet / ethereum)');
    log('provider: ' + (p.isSimple ? 'Simple' : 'other'));
    const accts = await p.request({ method: 'eth_requestAccounts' });
    window.__accounts = accts;
    log('connected: ' + JSON.stringify(accts));
    const chain = await p.request({ method: 'eth_chainId' });
    log('chainId: ' + chain);
  } catch (e) { log('CONNECT ERROR: ' + (e.message || e)); window.__err = String(e.message||e); }
};
document.getElementById('send').onclick = async () => {
  try {
    const p = provider();
    const accts = window.__accounts || await p.request({ method: 'eth_accounts' });
    if (!accts?.length) throw new Error('Not connected');
    const data = encodeTransfer(accts[0], 1000); // $0.001 to connected EOA
    log('sending eth_sendTransaction (SBC.transfer $0.001)…');
    const txHash = await p.request({
      method: 'eth_sendTransaction',
      params: [{ from: accts[0], to: SBC, value: '0x0', data }],
    });
    window.__txHash = txHash;
    log('TX HASH: ' + txHash);
  } catch (e) {
    window.__err = String(e.message || e);
    log('SEND ERROR: ' + (e.message || e) + ' code=' + (e.code ?? ''));
  }
};
setTimeout(() => {
  const p = provider();
  log(p ? ('provider ready isSimple=' + !!p.isSimple) : 'NO PROVIDER YET');
}, 500);
</script></body></html>`;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function startDappServer() {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(DAPP_HTML);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { server, url: `http://127.0.0.1:${port}/` };
}

async function clickButton(page, name) {
  const btn = page.getByRole("button", { name });
  await btn.waitFor({ state: "visible", timeout: 30_000 });
  await btn.click();
}

async function fillPassword(page) {
  const inputs = page.locator('input[type="password"]');
  await inputs.nth(0).fill(PASSWORD);
  await inputs.nth(1).fill(PASSWORD);
}

async function dump(popup, label) {
  const text = await popup.locator("body").innerText().catch(() => "(no body)");
  console.log(`--- ${label} ---\n${text.slice(0, 800)}\n---`);
}

async function onboard(popup) {
  await popup.waitForLoadState("domcontentloaded");
  await sleep(1000);
  await dump(popup, "welcome");

  // Welcome → Create Wallet
  await popup.getByRole("button", { name: "Create Wallet" }).click();
  await popup.getByPlaceholder(/Password/i).first().waitFor({ timeout: 15_000 });
  await fillPassword(popup);
  await sleep(500); // strength meter
  await dump(popup, "password form");
  await popup.getByRole("button", { name: "Create Wallet" }).click();

  // App.tsx flips to Home as soon as CREATE_WALLET unlocks the session —
  // often before the backup-phrase step can paint. Either outcome is fine
  // for this smoke (we just need an unlocked funded wallet).
  const backup = popup.getByText(/Save your recovery phrase/i);
  const homeSend = popup.getByRole("button", { name: "Send" });
  const err = popup.locator(".text-danger");
  const outcome = await Promise.race([
    backup.waitFor({ state: "visible", timeout: 90_000 }).then(() => "backup"),
    homeSend.waitFor({ state: "visible", timeout: 90_000 }).then(() => "home"),
    err.waitFor({ state: "visible", timeout: 90_000 }).then(async () => {
      throw new Error("create failed: " + (await err.first().innerText()));
    }),
  ]).catch(async (e) => {
    await dump(popup, "after create");
    throw e;
  });
  console.log("post-create screen:", outcome);

  if (outcome === "backup") {
    const phrase = (await popup.locator(".grid.grid-cols-3 span.font-medium").allTextContents())
      .map((w) => w.trim())
      .filter(Boolean);
    console.log("mnemonic words:", phrase.length);
    await clickButton(popup, /I've saved it/i);
    await popup.getByText(/Verify your phrase/i).waitFor({ timeout: 15_000 });
    const labels = await popup.locator("span.font-mono").allTextContents();
    const indices = labels
      .map((t) => t.trim())
      .filter((t) => /^#\d+$/.test(t))
      .map((t) => parseInt(t.slice(1), 10) - 1);
    const inputs = popup.locator('input[type="text"]');
    for (let i = 0; i < indices.length; i++) {
      await inputs.nth(i).fill(phrase[indices[i]]);
    }
    await clickButton(popup, /Confirm/i);
    await homeSend.waitFor({ state: "visible", timeout: 30_000 });
  }

  // Wait for faucet drip ($0.01) — needed for the SBC transfer smoke
  let funded = false;
  for (let i = 0; i < 45; i++) {
    const body = await popup.locator("body").innerText();
    if (/\$0\.0[1-9]|\$[1-9]/.test(body)) {
      funded = true;
      break;
    }
    await sleep(1000);
  }
  await dump(popup, "home");
  if (!funded) console.warn("faucet not visible yet — send may still work if SA has funds");
  console.log("onboarding done");
}

async function approveInExtPages(context, buttonName, deadlineMs = 60_000) {
  const start = Date.now();
  while (Date.now() - start < deadlineMs) {
    for (const page of context.pages()) {
      try {
        const btn = page.getByRole("button", { name: buttonName });
        if (await btn.count() && (await btn.first().isVisible())) {
          console.log("clicking approval on", page.url(), "→", buttonName);
          await btn.first().click();
          return page;
        }
      } catch {
        /* page may have closed */
      }
    }
    // Also check new pages that just opened
    await sleep(400);
  }
  throw new Error(`Timed out waiting for approval button: ${buttonName}`);
}

async function main() {
  if (!fs.existsSync(path.join(EXT, "manifest.json"))) {
    throw new Error(`Extension build missing at ${EXT} — run npm run build in packages/extension`);
  }

  const { server, url: dappUrl } = await startDappServer();
  console.log("dApp at", dappUrl);
  console.log("extension at", EXT);

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "simple-smoke-chrome-"));
  let context;
  try {
    // Use Playwright's bundled Chromium — system Chrome is managed/single-instance
    // (Brale enrollment) and silently ignores a second --load-extension profile.
    context = await chromium.launchPersistentContext(userDataDir, {
      headless: false,
      viewport: { width: 420, height: 720 },
      ignoreDefaultArgs: ["--disable-extensions"],
      args: [
        `--disable-extensions-except=${EXT}`,
        `--load-extension=${EXT}`,
        "--no-first-run",
        "--disable-default-apps",
      ],
    });

    // Wait for extension service worker (MV3 background)
    let sw = context.serviceWorkers()[0];
    if (!sw) {
      try {
        sw = await context.waitForEvent("serviceworker", { timeout: 45_000 });
      } catch {
        // Fallback: derive ID from chrome://extensions if SW is slow to appear
        const tmp = await context.newPage();
        await tmp.goto("chrome://extensions");
        await sleep(2000);
        const ids = context.serviceWorkers().map((w) => w.url());
        console.log("service workers after chrome://extensions:", ids);
        sw = context.serviceWorkers()[0];
        await tmp.close();
        if (!sw) throw new Error("Extension service worker never started");
      }
    }
    const extId = sw.url().split("/")[2];
    console.log("extension id:", extId);

    // Open popup for onboarding (sidepanel path also works; popup is simpler)
    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${extId}/popup.html`, { waitUntil: "domcontentloaded" });
    await onboard(popup);

    // Give faucet a moment
    await sleep(3000);

    // Open dApp
    const dapp = await context.newPage();
    await dapp.goto(dappUrl, { waitUntil: "domcontentloaded" });
    await sleep(1000);
    const providerLog = await dapp.locator("#log").innerText();
    console.log("dApp log so far:\n", providerLog);
    if (!/provider ready/i.test(providerLog) && !/Simple/i.test(providerLog)) {
      // Wait a bit more for content script inject
      await sleep(2000);
    }

    // Connect
    console.log("→ Connect");
    await dapp.click("#connect");
    await approveInExtPages(context, /^(Connect)$/);
    await sleep(1500);
    let logText = await dapp.locator("#log").innerText();
    console.log("after connect:\n", logText);
    if (/CONNECT ERROR/i.test(logText)) {
      throw new Error("Connect failed: " + logText);
    }

    // Send
    console.log("→ Send eth_sendTransaction");
    await dapp.click("#send");
    await approveInExtPages(context, /Approve & send|Approve \& send/i, 90_000);
    // Wait for tx hash (UserOp submit + receipt poll up to ~60s)
    const deadline = Date.now() + TIMEOUT;
    let txHash = null;
    while (Date.now() < deadline) {
      txHash = await dapp.evaluate(() => window.__txHash || null);
      const err = await dapp.evaluate(() => window.__err || null);
      logText = await dapp.locator("#log").innerText();
      if (txHash) break;
      if (err && /SEND ERROR/i.test(logText)) {
        throw new Error("Send failed: " + err + "\n" + logText);
      }
      await sleep(1000);
    }
    console.log("final log:\n", await dapp.locator("#log").innerText());
    if (!txHash) throw new Error("Timed out waiting for tx hash");

    console.log("\n✅ SMOKE PASS");
    console.log("txHash:", txHash);
    process.exitCode = 0;
  } catch (e) {
    console.error("\n❌ SMOKE FAIL:", e.message || e);
    process.exitCode = 1;
  } finally {
    try {
      await context?.close();
    } catch {}
    server.close();
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch {}
  }
}

main();
