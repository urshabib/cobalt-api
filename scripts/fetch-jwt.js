#!/usr/bin/env node
// ============================================================================
// Cobalt JWT Farm — runs on GitHub Actions every 5 minutes
//
// Fix applied: Turnstile blocks headless Chromium on CI runners. We now run
// the browser HEADED under xvfb (GitHub runners have xvfb pre-installed),
// which is what worked on the local PC. Plus retries and real error reporting.
//
// Env vars (GitHub Actions secrets):
//   RENDER_AUTH_URL    — full URL, e.g. https://your-app.onrender.com/auth
//   RENDER_AUTH_SECRET  — shared secret sent as x-auth-secret header
//   CAPSOLVER_KEY       — (optional but RECOMMENDED) fallback solver if browser fails
//   TURNSTILE_TOKEN     — (optional) manual token override
// ============================================================================

const { chromium } = require("playwright");
const fs = require("fs");

const API_BASE = "https://cobalt-api.meowing.de";
const SITEKEY = "0x4AAAAAABhzartpLFFY4gsC";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Capture browser console logs so Turnstile's own error codes show up in Actions
function captureConsole(page, label) {
  const lines = [];
  page.on("console", (msg) => {
    const t = msg.text();
    if (/turnstile|error|captcha|challenge/i.test(t)) lines.push(`[${label}] ${t}`);
  });
  return lines;
}

// ---- Option A: solver API (no browser) ----
async function solveWithCapsolver() {
  const key = process.env.CAPSOLVER_KEY;
  if (!key) return null;
  const create = await fetch("https://api.capsolver.com/createTask", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      clientKey: key,
      task: { type: "AntiTurnstileTaskProxyLess", websiteURL: "https://cobalt.meowing.de", websiteKey: SITEKEY },
    }),
  }).then((r) => r.json());
  if (!create.taskId) throw new Error("capsolver createTask failed: " + JSON.stringify(create));
  for (let i = 0; i < 30; i++) {
    const res = await fetch("https://api.capsolver.com/getTaskResult", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clientKey: key, taskId: create.taskId }),
    }).then((r) => r.json());
    if (res.status === "ready") return res.solution.token;
    if (res.errorId) throw new Error("capsolver error: " + res.error?.errorMessage);
    await sleep(2000);
  }
  throw new Error("capsolver timed out");
}

// ---- Option B: browser token (HEADED under xvfb — headless gets blocked) ----
async function browserTokenOnce() {
  const browser = await chromium.launch({
    headless: false, // headed mode — Turnstile blocks the headless shell on CI
    args: [
      "--no-sandbox",
      "--disable-blink-features=AutomationControlled",
      "--disable-features=IsolateOrigins,site-per-scope",
      "--disable-dev-shm-usage",
    ],
  });

  const page = await browser.newPage();
  const logs = captureConsole(page, "browser");
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => false });
  });

  const goto = await page.goto("https://cobalt.meowing.de", { wait: "load", timeout: 60000 }).catch((e) => {
    throw new Error("goto failed: " + e.message);
  });

  // Wait for the Turnstile script to load and register window.turnstile
  await page.waitForFunction(() => !!window.turnstile, { timeout: 30000 });

  // Diagnose: did the widget actually render an iframe?
  const widgetInfo = await page.evaluate(() => {
    const el = document.getElementById("turnstile-widget");
    return { hasIframe: !!(el && el.querySelector("iframe")), bodyLen: document.body.innerHTML.length };
  });
  console.log("widget state:", JSON.stringify(widgetInfo));

  // Poll for a token, and if interactive mode requires a click, try clicking it
  let token = null;
  for (let i = 0; i < 45; i++) {
    token = await page.evaluate(() => window.turnstile.getResponse());
    if (token) return token;

    // If no token after 10s, the widget may be waiting for a checkbox click.
    if (i === 10) {
      try {
        const frame = page.frames().find((f) => f.url().includes("challenges.cloudflare.com"));
        if (frame) await frame.click("#turn-staticCheckbox", { timeout: 5000 }).catch(() => {});
      } catch {}
    }
    await sleep(1000);
  }

  // Take a screenshot so you can SEE why it failed in the Actions logs
  try {
    fs.writeFileSync("turnstile-fail.png", await page.screenshot());
    console.log("screenshot saved: turnstile-fail.png");
  } catch {}

  if (logs.length) console.log("turnstile console logs:\n" + logs.join("\n"));
  throw new Error("browser did not issue a token within 45s");
}

async function browserTokenWithRetries(maxAttempts = 3) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      console.log(`browser attempt ${attempt}/${maxAttempts}...`);
      return await browserTokenOnce();
    } catch (e) {
      lastErr = e;
      console.error(`attempt ${attempt} failed: ${e.message}`);
      await sleep(2000);
    }
  }
  throw lastErr;
}

async function getTurnstileToken() {
  if (process.env.TURNSTILE_TOKEN) return process.env.TURNSTILE_TOKEN;

  // Prefer browser; fall back to solver if browser fails.
  try {
    return await browserTokenWithRetries(3);
  } catch (e) {
    console.error("all browser attempts failed:", e.message, "- trying solver fallback");
    const t = await solveWithCapsolver();
    if (!t) throw new Error("no token source available (browser failed x3, no CAPSOLVER_KEY set)");
    return t;
  }
}

async function main() {
  const token = await getTurnstileToken();
  console.log("got token, length:", token.length);

  const sess = await fetch(`${API_BASE}/session`, {
    method: "POST",
    headers: { "cf-turnstile-response": token, Accept: "application/json" },
    redirect: "manual",
  }).then((r) => r.json());

  if (!sess || !sess.token) {
    throw new Error("session exchange failed: " + JSON.stringify(sess).slice(0, 300));
  }
  console.log("session JWT obtained, exp:", Math.floor(Date.now() / 1000) + sess.exp);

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
    console.log(`pushed JWT to ${authUrl} -> HTTP ${push.status}: ${text.slice(0, 200)}`);
    if (!push.ok) process.exitCode = 1;
  } else {
    console.log(JSON.stringify(payload));
  }
}

main().catch((e) => {
  console.error("FAILED:", e.message);
  process.exitCode = 1;
});
