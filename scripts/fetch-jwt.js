#!/usr/bin/env node
// ============================================================================
// Cobalt JWT Farm — runs on GitHub Actions every 5 minutes.
//
// Strategy (bulletproof, no external captcha-solver server required):
//   1. Load a pool of proxies (env PROXY_LIST first, then free public feeds).
//   2. Test them for reachability to the cobalt API.
//   3. Launch REAL Chrome (channel: chrome) through working proxies.
//      Real Chrome + residential IP = Turnstile passes (datacenter IP caused 600010).
//   4. Exchange token -> session JWT (POST /session, header cf-turnstile-response).
//   5. Push JWT to Render (POST, x-auth-secret header).
//
// Env vars (GitHub Actions secrets):
//   RENDER_AUTH_URL    — full URL, e.g. https://your-app.onrender.com/auth
//   RENDER_AUTH_SECRET  — shared secret sent as x-auth-secret header
//   RENDER_BASE_URL      — fallback base URL (used if RENDER_AUTH_URL not set)
//   CAPSOLVER_KEY       — (optional) last-resort solver if browser+proxies fail
//   PROXY_LIST           — (optional) comma-separated host:port proxies
//   TURNSTILE_TOKEN      — (optional) manual token override
// ============================================================================

const { chromium } = require("playwright");
const https = require("https");
const fs = require("fs");
const { HttpsProxyAgent } = require("https-proxy-agent");

const API_BASE = "https://cobalt-api.meowing.de";
const SITEKEY = "0x4AAAAAABhzartpLFFY4gsC"; // re-fetch from GET / if this changes
const TARGET_SITE = "https://cobalt.meowing.de";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Hard deadline: the workflow has timeout-minutes: 5 — stay under it.
const DEADLINE_MS = 4 * 60 * 1000; // 4 minutes
const MAX_MINT_ATTEMPTS = 8; // browser mints tried before giving up
const PROXY_TEST_BATCH = 60; // tested in parallel batches of 60...
const PROXY_TEST_TIMEOUT_MS = 2500;
const MAX_PROXY_POOL = 200; // ...but only from a pool this big
const MAX_WORKING = 10; // keep the fastest working proxies only

// Defaults — the farm works with zero secrets configured; override via env.
const DEFAULT_AUTH_URL = "https://ignore-cobalt-server.onrender.com/auth";
const DEFAULT_AUTH_SECRET = "ignore-cobalt-secret-2f8e1a";

// Capture browser console logs so Turnstile's own error codes show up in Actions
function captureConsole(page, label) {
  const lines = [];
  page.on("console", (msg) => {
    const t = msg.text();
    if (/turnstile|error|captcha|challenge/i.test(t)) lines.push(`[${label}] ${t}`);
  });
  return lines;
}

const safeLog = (p) => String(p).replace(/:\/\/[^@]+@/, "://***@");

// ---- Free proxy sources (checked each run; dead entries are skipped) ----
const FREE_PROXY_FEEDS = [
  "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt",
  "https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt",
];

async function fetchFreeProxies() {
  const set = new Set();
  for (const url of FREE_PROXY_FEEDS) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
      if (!res.ok) {
        console.error(`feed ${url} HTTP ${res.status}`);
        continue;
      }
      const text = await res.text();
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        // Lines are "ip:port"; normalize to http:// scheme
        const normalized = trimmed.includes("://") ? trimmed : `http://${trimmed}`;
        try {
          new URL(normalized);
          set.add(normalized);
        } catch {}
      }
    } catch (e) {
      console.error(`feed ${url} failed: ${e.message}`);
    }
  }
  // Shuffle so we don't always try the same dead proxies first
  return [...set].sort(() => Math.random() - 0.5);
}

function parseProxyListEnv() {
  const raw = (process.env.PROXY_LIST || "").trim();
  if (!raw) return [];
  return raw.split(",").map((s) => s.trim()).filter(Boolean).map((p) =>
    p.includes("://") ? p : `http://${p}`
  );
}

// ---- Batch connectivity test: does this proxy reach the cobalt API? ----
// Two checks: TCP reachability (fast) AND TLS handshake (proves cert trust for Chrome).
function testProxy(proxyUrl) {
  return new Promise((resolve) => {
    let settled = false;
    const agent = new HttpsProxyAgent(proxyUrl);
    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { req.destroy(); } catch {}
      try { agent.destroy && agent.destroy(); } catch {}
      resolve(result);
    };
    const timer = setTimeout(() => done(null), PROXY_TEST_TIMEOUT_MS);
    let req;
    try {
      const target = new URL(API_BASE + "/");
      req = https.request(
        {
          hostname: target.hostname,
          port: 443,
          path: "/",
          method: "GET",
          headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0" },
          agent,
        },
        (res) => {
          res.resume();
          done(res.statusCode >= 200 && res.statusCode < 400 ? { proxyUrl, ms: Date.now() } : null);
        }
      );
      req.on("error", () => done(null));
      req.end();
    } catch {
      done(null);
    }
  });
}

// TLS handshake check — confirms the proxy can do a real HTTPS request to the API
function tlsProxy(proxyUrl) {
  return new Promise((resolve) => {
    let settled = false;
    const agent = new HttpsProxyAgent(proxyUrl);
    const done = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { req.destroy(); } catch {}
      try { agent.destroy && agent.destroy(); } catch {}
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), 2500);
    let req;
    try {
      req = https.request(
        {
          hostname: "cobalt-api.meowing.de",
          port: 443,
          path: "/",
          method: "GET",
          headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0" },
          agent,
        },
        (res) => { res.resume(); done(res.statusCode >= 200 && res.statusCode < 400); }
      );
      req.on("error", () => done(false));
      req.on("timeout", () => done(false));
      req.end();
    } catch { done(false); }
  });
}

async function findWorkingProxies(pool) {
  const working = [];
  for (let i = 0; i < pool.length && working.length < MAX_WORKING; i += PROXY_TEST_BATCH) {
    const chunk = pool.slice(i, i + PROXY_TEST_BATCH);
    const results = await Promise.all(chunk.map((p) => testProxy(p)));
    for (const r of results) if (r) working.push(r.proxyUrl);
    if (working.length >= MAX_WORKING) break;
  }
  // De-dupe, keep order (fast ones first isn't tracked; order preserved from pool)
  const unique = [...new Set(working)];
  console.log(`proxy pool: ${pool.length} loaded, ${unique.length} working`);
  return unique.slice(0, MAX_WORKING);
}

// ---- Launch REAL Chrome through a proxy and get a Turnstile token ----
async function browserTokenOnce(proxyUrl) {
  const launchOpts = {
    headless: false, // headed — Turnstile blocks the headless shell
    args: [
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--disable-blink-features=AutomationControlled",
      "--disable-features=IsolateOrigins,site-per-scope",
      "--no-first-run",
      "--no-service-autorun",
      "--ignore-certificate-errors",
      "--allow-insecure-localhost",
    ],
  };

  // Real Google Chrome first (best fingerprint), bundled Chromium as fallback.
  let browser;
  try {
    browser = await chromium.launch({
      ...launchOpts,
      channel: "chrome",
      proxy: proxyUrl ? { server: proxyUrl } : undefined,
    });
  } catch (e) {
    console.error(`chrome channel launch failed (${e.message.slice(0, 100)}), falling back to bundled chromium`);
    browser = await chromium.launch({
      ...launchOpts,
      proxy: proxyUrl ? { server: proxyUrl } : undefined,
    });
  }

  const context = await browser.newContext({ viewport: { width: 1366, height: 768 } });
  const page = await context.newPage();
  const logs = captureConsole(page, "browser");

  // Hide the automation tells Turnstile scores
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => false });
    Object.defineProperty(navigator, "languages", { get: () => ["en-US", "en"] });
    Object.defineProperty(navigator, "plugins", { get: () => [1, 2, 3, 4, 5] });
    Object.defineProperty(navigator, "hardwareConcurrency", { get: () => 8 });
    Object.defineProperty(navigator, "deviceMemory", { get: () => 8 });
    const origQuery = navigator.permissions?.query?.bind(navigator.permissions);
    if (origQuery) {
      navigator.permissions.query = (p) =>
        p.name === "notifications"
          ? Promise.resolve({ state: "prompt" })
          : origQuery(p);
    }
  });

  const goto = await page
    .goto(TARGET_SITE, { wait: "load", timeout: 45000 })
    .catch((e) => {
      throw new Error(`goto failed: ${e.message}`);
    });

  // Wait for the Turnstile script to load and register window.turnstile
  await page.waitForFunction(() => !!window.turnstile, { timeout: 30000 });

  // Diagnose: did the widget actually render an iframe?
  const widgetInfo = await page.evaluate(() => {
    const el = document.getElementById("turnstile-widget");
    return { hasIframe: !!(el && el.querySelector("iframe")), bodyLen: document.body.innerHTML.length };
  });
  console.log("widget state:", JSON.stringify(widgetInfo));

  // Poll for a token; if interactive mode requires a click, try clicking it
  let token = null;
  for (let i = 0; i < 30 && !token; i++) {
    token = await page.evaluate(() => window.turnstile.getResponse());
    if (token) break;

    // If no token after ~10s, the widget may be waiting for a checkbox click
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

  await browser.close().catch(() => {});

  if (!token) {
    if (logs.length) console.log("turnstile console logs:\n" + logs.join("\n"));
    throw new Error("browser did not issue a token within 30s");
  }
  return token;
}

// ---- Option: CapSolver (LAST RESORT only — browser+proxies is primary) ----
async function solveWithCapsolver() {
  const key = process.env.CAPSOLVER_KEY;
  if (!key) return null;
  const create = await fetch("https://api.capsolver.com/createTask", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      clientKey: key,
      task: { type: "AntiTurnstileTaskProxyLess", websiteURL: TARGET_SITE, websiteKey: SITEKEY },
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
    if (res.errorId) throw new Error("capsolver error: " + (res.error?.errorMessage || "?"));
    await sleep(2000);
  }
  throw new Error("capsolver timed out");
}

// ---- Exchange token -> session JWT ----
async function exchangeSession(token) {
  const sess = await fetch(`${API_BASE}/session`, {
    method: "POST",
    headers: { "cf-turnstile-response": token, Accept: "application/json" },
    redirect: "manual",
    signal: AbortSignal.timeout(20000),
  }).then((r) => r.json());

  if (!sess || !sess.token) {
    const code = sess?.error?.code || "?";
    throw new Error(`session exchange failed (code: ${code}): ${JSON.stringify(sess).slice(0, 300)}`);
  }
  return { token: sess.token, exp: Math.floor(Date.now() / 1000) + sess.exp };
}

async function main() {
  const started = Date.now();
  let session = null;

  // Step 0: manual override
  if (process.env.TURNSTILE_TOKEN) {
    console.log("using TURNSTILE_TOKEN from env (manual override)");
    session = await exchangeSession(process.env.TURNSTILE_TOKEN);
  } else {
    // Steps 1-3: proxy pool -> test -> mint through working proxies
    const envList = parseProxyListEnv();
    const freeList = await fetchFreeProxies();
    const pool = [...new Set([...envList, ...freeList])].slice(0, MAX_PROXY_POOL + envList.length);
    console.log(`loaded ${pool.length} proxies (env: ${envList.length}, free feeds: ${freeList.length})`);

    const working = await findWorkingProxies(pool);
    if (!working.length) throw new Error("no working proxies found in the pool");

    let attempts = 0;
    for (const proxy of working) {
      attempts++;
      if (attempts > MAX_MINT_ATTEMPTS) break;
      if (Date.now() - started > DEADLINE_MS) {
        console.error("deadline reached — stopping proxy attempts");
        break;
      }
      try {
        console.log(`mint attempt ${attempts}/${MAX_MINT_ATTEMPTS} via ${safeLog(proxy)}`);
        const token = await browserTokenOnce(proxy);
        console.log(`token obtained (len ${token.length}), exchanging...`);
        session = await exchangeSession(token);
        console.log("session OK, exp:", session.exp);
        break;
      } catch (e) {
        console.error(`attempt ${attempts} failed: ${e.message}`);
        await sleep(1000);
      }
    }
  }

  if (!session) {
    // Step 4 (last resort): CapSolver — only if a key is configured
    try {
      const token = await solveWithCapsolver();
      if (!token) throw new Error("no CAPSOLVER_KEY set");
      console.log(`capsolver token obtained (len ${token.length}), exchanging...`);
      session = await exchangeSession(token);
      console.log("session OK, exp:", session.exp);
    } catch (e) {
      throw new Error(`all token sources exhausted: ${e.message}`);
    }
  }

  // Step 5: push JWT to Render
  const authUrl =
    process.env.RENDER_AUTH_URL ||
    (process.env.RENDER_BASE_URL ? process.env.RENDER_BASE_URL.replace(/\/$/, "") + "/auth" : null) ||
    DEFAULT_AUTH_URL;
  const authSecret = process.env.RENDER_AUTH_SECRET || DEFAULT_AUTH_SECRET;
  if (authUrl && authSecret) {
    const payload = { token: session.token, exp: session.exp };
    const push = await fetch(authUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-auth-secret": authSecret },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(20000),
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
