#!/usr/bin/env node
// ============================================================================
// Cobalt JWT Farm — runs on GitHub Actions every 5 minutes
// FIX: Replaced standard Playwright with 'patchright' to bypass Turnstile's
// CDP leak detection (error 600010) entirely inside GitHub Actions.
// ============================================================================
const { chromium } = require("patchright"); // <--- THE FIX
const fs = require("fs");

const API_BASE = "https://cobalt-api.meowing.de";
const SITEKEY = "0x4AAAAAABhzartpLFFY4gsC";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function browserTokenOnce() {
  const browser = await chromium.launch({
    headless: false, // xvfb provides the virtual display required for headed mode
    args: [
      "--no-sandbox",
      "--disable-blink-features=AutomationControlled",
      "--disable-features=IsolateOrigins,site-per-scope",
      "--disable-dev-shm-usage",
    ],
  });
  
  const page = await browser.newPage();
  
  // patchright handles CDP leaks, but we still mask webdriver just in case
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => false });
  });

  await page.goto("https://cobalt.meowing.de", { waitUntil: "load", timeout: 60000 });
  await page.waitForFunction(() => !!window.turnstile, { timeout: 30000 });

  let token = null;
  for (let i = 0; i < 45; i++) {
    token = await page.evaluate(() => window.turnstile.getResponse());
    if (token) {
      await browser.close();
      return token;
    }
    // If interactive mode requires a click
    if (i === 10) {
      try {
        const frame = page.frames().find((f) => f.url().includes("challenges.cloudflare.com"));
        if (frame) await frame.click("#turn-staticCheckbox", { timeout: 2000 }).catch(() => {});
      } catch {}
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
  console.log("Attempting to fetch token via Patchright (undetected Chromium)...");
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
