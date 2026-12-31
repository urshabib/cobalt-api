#!/usr/bin/env node
// ============================================================================
// Cobalt JWT Farm — runs on GitHub Actions every 5 minutes
//
// Flow:
//   1. Grab a Turnstile token (headless browser on the runner, or solver API)
//   2. Exchange it for a cobalt session JWT (POST /session)
//   3. Push the JWT to your Render API (POST /auth)
//
// Env vars (set as GitHub Actions secrets):
//   RENDER_AUTH_URL   — full URL of your Render auth endpoint,
//                       e.g. https://your-app.onrender.com/auth
//   RENDER_AUTH_SECRET — shared secret sent as x-auth-secret header
//   CAPSOLVER_KEY     — (optional) CapSolver key; used as fallback if the
//                       headless browser fails to get a token
//   TURNSTILE_TOKEN   — (optional) manual token override for debugging
// ============================================================================

const { chromium } = require("playwright");

const API_BASE = "https://cobalt-api.meowing.de";
const SITEKEY = "0x4AAAAAABhzartpLFFY4gsC"; // re-fetch from GET / if this changes

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

// ---- Option B: headless browser on the runner ----
async function browserToken() {
  const browser = await chromium.launch({
    headless: true,
    args: [
      "--no-sandbox",
      "--disable-blink-features=AutomationControlled",
      "--disable-features=IsolateOrigins,site-per-scope",
      "--disable-dev-shm-usage",
    ],
  });
  try {
    const page = await browser.newPage();
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "webdriver", { get: () => false });
    });
    await page.goto("https://cobalt.meowing.de", { wait: "load", timeout: 60000 });
    await page.waitForFunction(() => !!window.turnstile, { timeout: 30000 });
    for (let i = 0; i < 30; i++) {
      const token = await page.evaluate(() => window.turnstile.getResponse());
      if (token) return token;
      await sleep(1000);
    }
    throw new Error("browser did not issue a token within 30s");
  } finally {
    await browser.close();
  }
}

async function getTurnstileToken() {
  if (process.env.TURNSTILE_TOKEN) return process.env.TURNSTILE_TOKEN;
  // Prefer browser; fall back to solver if the browser fails.
  try {
    return await browserToken();
  } catch (e) {
    console.error("browser token failed:", e.message, "- trying solver fallback");
    const t = await solveWithCapsolver();
    if (!t) throw new Error("no token source available (browser failed, no CAPSOLVER_KEY)");
    return t;
  }
}

async function main() {
  const token = await getTurnstileToken();
  const sess = await fetch(`${API_BASE}/session`, {
    method: "POST",
    headers: { "cf-turnstile-response": token, Accept: "application/json" },
    redirect: "manual",
  }).then((r) => r.json());

  if (!sess || !sess.token) {
    throw new Error("session exchange failed: " + JSON.stringify(sess).slice(0, 300));
  }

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
    // No Render configured — just print the JWT (useful for local testing).
    console.log(JSON.stringify(payload));
  }
}

main().catch((e) => {
  console.error("FAILED:", e.message);
    process.exitCode = 1;
});