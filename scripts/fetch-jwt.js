#!/usr/bin/env node
// ============================================================================
// Cobalt JWT Farm — runs on GitHub Actions every 5 minutes
// FIX: Bypasses the Svelte SPA entirely. The SPA was failing to fetch the
// sitekey from the API on CI IPs, causing Turnstile to never load.
// We now inject the script directly with the known sitekey and use a
// realistic browser fingerprint to pass Turnstile's environment integrity check.
// ============================================================================
const { chromium } = require("patchright");
const fs = require("fs");

const API_BASE = "https://cobalt-api.meowing.de";
const SITEKEY = "0x4AAAAAABhzartpLFFY4gsC";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function browserTokenOnce() {
  const browser = await chromium.launch({
    headless: false, // xvfb provides the virtual display
    args: [
      "--no-sandbox",
      "--disable-blink-features=AutomationControlled",
      "--disable-features=IsolateOrigins,site-per-scope",
      "--disable-dev-shm-usage",
      "--window-size=1920,1080",
      "--start-maximized",
    ],
  });

  // Create a realistic browser context to pass environment integrity checks
  const context = await browser.newContext({
    viewport: { width: 1920, height: 1080 },
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    locale: "en-US",
    timezoneId: "America/New_York",
  });

  const page = await context.newPage();

  await page.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => false });
    Object.defineProperty(navigator, "plugins", { get: () => [1, 2, 3, 4, 5] });
    Object.defineProperty(navigator, "languages", { get: () => ["en-US", "en"] });
  });

  // BYPASS THE SPA: Load a minimal page with the Turnstile script directly
  await page.setContent(`
    <!DOCTYPE html>
    <html>
      <head>
        <script src="https://challenges.cloudflare.com/turnstile/v0/api.js" defer></script>
      </head>
      <body style="margin: 0; padding: 0; height: 100vh; display: flex; justify-content: center; align-items: center;">
        <div id="turnstile-widget"></div>
        <script>
          window.addEventListener('load', () => {
            if (window.turnstile) {
              window.turnstile.render('#turnstile-widget', {
                sitekey: '${SITEKEY}',
                callback: (token) => { window.TURNSTILE_TOKEN = token; },
                'error-callback': (e) => { window.TURNSTILE_ERROR = e; }
              });
            }
          });
        </script>
      </body>
    </html>
  `, { waitUntil: 'load' });

  // Simulate human-like mouse movement
  await page.mouse.move(100, 100);
  await page.mouse.move(250, 150, { steps: 10 });
  await sleep(500);

  let token = null;
  for (let i = 0; i < 45; i++) {
    token = await page.evaluate(() => window.TURNSTILE_TOKEN);
    if (token) {
      await browser.close();
      return token;
    }

    const error = await page.evaluate(() => window.TURNSTILE_ERROR);
    if (error) {
      console.log(`Turnstile error code: ${error}`);
      // If it's an interactive challenge, try clicking the checkbox
      if (i === 10 || error === 600010) {
        try {
          const frame = page.frames().find((f) => f.url().includes("challenges.cloudflare.com"));
          if (frame) {
            const box = await frame.locator("#turn-staticCheckbox").boundingBox();
            if (box) {
              await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
            }
          }
        } catch {}
      }
    }
    await sleep(1000);
  }

  try {
    fs.writeFileSync("turnstile-fail.png", await page.screenshot());
    console.log("Saved failure screenshot to turnstile-fail.png");
  } catch {}

  await browser.close();
  throw new Error("Patchright browser did not issue a token within 45s");
}

async function main() {
  console.log("Attempting to fetch token via Patchright (bypassing SPA)...");
  const token = await browserTokenOnce();
  console.log("✅ Got Turnstile token, length:", token.length);

  const sess = await fetch(`${API_BASE}/session`, {
    method: "POST",
    headers: { "cf-turnstile-response": token, Accept: "application/json" },
    redirect: "manual",
  }).then((r) => r.json());

  if (!sess || !sess.token) {
    throw new Error("session exchange failed: " + JSON.stringify(sess).slice(0, 300));
  }
  console.log("✅ Session JWT obtained, exp:", Math.floor(Date.now() / 1000) + sess.exp);

  const payload = { token: sess.token, exp: Math.floor(Date.now() / 1000) + sess.exp };
  const authUrl = process.env.RENDER_AUTH_URL;
  const authSecret = process.env.RENDER_AUTH_SECRET;

  if (authUrl && authSecret) {
    const push = await fetch(authUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-auth-secret": authSecret },
      body: JSON.stringify(payload),
    });
    const text = await push.text();
    console.log(`🚀 Pushed JWT to Render -> HTTP ${push.status}: ${text.slice(0, 200)}`);
    if (!push.ok) process.exitCode = 1;
  } else {
    console.log("⚠️ No RENDER_AUTH_URL/SECRET set. Outputting payload to stdout:");
    console.log(JSON.stringify(payload));
  }
}

main().catch((e) => {
  console.error("❌ FAILED:", e.message);
  process.exitCode = 1;
});
