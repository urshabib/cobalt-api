const { chromium } = require("patchright");
const https = require("https");
const fs = require("fs");
const path = require("path");
const { HttpsProxyAgent } = require("https-proxy-agent");

const SITE_URL = "https://cobalt.meowing.de";
const API_BASE = "https://cobalt-api.meowing.de";
const DEFAULT_SITEKEY = "0x4AAAAAABhzartpLFFY4gsC";

const RENDER_AUTH_URL = (
  process.env.RENDER_AUTH_URL || "https://ignore-cobalt-server.onrender.com/auth"
).trim();
const RENDER_AUTH_SECRET = (process.env.RENDER_AUTH_SECRET || "").trim();

const FREE_BATCH_SIZE = 200;       // Scan 200 proxies per round
const PROXY_TEST_CONCURRENCY = 50; // Test 50 proxies simultaneously
const BROWSER_CONCURRENCY = 3;     // Run 3 headed Chrome instances in parallel
const RUN_BUDGET_MS = 11 * 60 * 1000; // 11 min max budget inside 14 min job
const ARTIFACT_DIR = path.join(process.cwd(), "debug-artifacts");

process.on("unhandledRejection", (e) => console.error("Unhandled:", e?.message || e));

const safeLog = (p) => p.replace(/:\/\/[^@]+@/, "://***@");

// ---- 1. Free Proxy Feeds (HTTP/HTTPS) ----
const FREE_PROXY_FEEDS = [
  "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt",
  "https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt",
  "https://raw.githubusercontent.com/clarketm/proxy-list/master/proxy-list-raw.txt",
  "https://raw.githubusercontent.com/ShiftyTR/Proxy-List/master/http.txt",
  "https://raw.githubusercontent.com/ShiftyTR/Proxy-List/master/https.txt",
  "https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/http/data.txt",
  "https://api.proxyscrape.com/v2/?request=displayproxies&protocol=http&timeout=5000&country=all&ssl=yes&anonymity=all",
];

async function fetchAllFreeProxies() {
  const set = new Set();
  await Promise.all(
    FREE_PROXY_FEEDS.map(async (url) => {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
        if (!res.ok) return;
        const text = await res.text();
        for (let line of text.split(/\r?\n/)) {
          line = line.trim();
          if (!line || line.startsWith("#")) continue;
          // Extract ip:port if feed has extra columns
          const match = line.match(/(\d{1,3}(?:\.\d{1,3}){3}:\d{2,5})/);
          if (!match) continue;
          const proxyUrl = `http://${match[1]}`;
          set.add(proxyUrl);
        }
      } catch {}
    })
  );
  // Shuffle so every run tries fresh IPs first
  return [...set].sort(() => Math.random() - 0.5);
}

// ---- 2. Fast Connectivity Scanner (tests directly against cobalt.meowing.de) ----
function testHttpProxy(proxyUrl, timeoutMs = 5500) {
  return new Promise((resolve) => {
    const start = Date.now();
    let settled = false;
    const agent = new HttpsProxyAgent(proxyUrl);
    let req;
    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { req?.destroy(); } catch {}
      try { agent.destroy(); } catch {}
      resolve(result);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    try {
      req = https.request(
        {
          hostname: "cobalt.meowing.de",
          port: 443,
          path: "/",
          method: "GET",
          headers: { "User-Agent": "Mozilla/5.0" },
          agent,
        },
        (res) => {
          res.resume();
          done(
            res.statusCode >= 200 && res.statusCode < 400
              ? { proxyUrl, ms: Date.now() - start }
              : null
          );
        }
      );
      req.on("error", () => done(null));
      req.end();
    } catch {
      done(null);
    }
  });
}

async function findWorkingHttpProxies(proxiesToTest) {
  console.log(`🔎 Scanning ${proxiesToTest.length} proxies against cobalt.meowing.de...`);
  const working = [];
  for (let i = 0; i < proxiesToTest.length; i += PROXY_TEST_CONCURRENCY) {
    const batch = proxiesToTest.slice(i, i + PROXY_TEST_CONCURRENCY);
    const results = await Promise.all(batch.map((p) => testHttpProxy(p, 5500)));
    for (const r of results) if (r) working.push(r);
  }
  working.sort((a, b) => a.ms - b.ms);
  return working.map((w) => w.proxyUrl);
}

function parseProxyForChrome(proxyUrl) {
  const u = new URL(proxyUrl);
  const cfg = { server: `${u.hostname}:${u.port}` };
  if (u.username) cfg.username = decodeURIComponent(u.username);
  if (u.password) cfg.password = decodeURIComponent(u.password);
  return cfg;
}

// ---- 3. Exchange Turnstile Token for Cobalt JWT (via same proxy) ----
function exchangeSessionViaProxy(turnstileToken, proxyUrl) {
  return new Promise((resolve, reject) => {
    const agent = proxyUrl ? new HttpsProxyAgent(proxyUrl) : undefined;
    let settled = false;
    let req;
    const done = (err, data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { req?.destroy(); } catch {}
      try { agent?.destroy(); } catch {}
      if (err) reject(err);
      else resolve(data);
    };
    const timer = setTimeout(() => done(new Error("session exchange timeout")), 15000);
    try {
      req = https.request(
        {
          hostname: "cobalt-api.meowing.de",
          port: 443,
          path: "/session",
          method: "POST",
          headers: {
            "cf-turnstile-response": turnstileToken,
            Accept: "application/json",
            "User-Agent": "Mozilla/5.0",
          },
          agent,
        },
        (res) => {
          let raw = "";
          res.setEncoding("utf8");
          res.on("data", (c) => (raw += c));
          res.on("end", () => {
            try {
              const json = JSON.parse(raw);
              if (res.statusCode === 200 && json.token) {
                return done(null, json);
              }
              return done(new Error(`HTTP ${res.statusCode}: ${raw.slice(0, 200)}`));
            } catch {
              return done(new Error(`Non-JSON HTTP ${res.statusCode}: ${raw.slice(0, 200)}`));
            }
          });
        }
      );
      req.on("error", (e) => done(e));
      req.end();
    } catch (e) {
      done(e);
    }
  });
}

// ---- 4. Click Turnstile Checkbox if Interactive ----
async function clickTurnstile(page) {
  for (const frame of page.frames()) {
    if (!frame.url().includes("challenges.cloudflare.com")) continue;
    try {
      const el = await frame.frameElement();
      const box = await el.boundingBox();
      if (!box || box.width === 0) continue;
      // Human-like slight jitter around checkbox coordinates
      const x = box.x + 28 + Math.random() * 8;
      const y = box.y + box.height / 2 + (Math.random() * 4 - 2);
      await page.mouse.move(x, y, { steps: 10 });
      await page.mouse.click(x, y);
      return true;
    } catch {}
  }
  return false;
}

// ---- 5. Mint Turnstile Token + Cobalt JWT with One Proxy ----
async function mintWithProxy(proxyUrl) {
  console.log(`\n🔐 Launching headed Chrome via ${safeLog(proxyUrl)}`);
  const browser = await chromium.launch({
    headless: false,
    channel: "chrome",
    proxy: parseProxyForChrome(proxyUrl),
    args: [
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--disable-blink-features=AutomationControlled",
      "--window-size=1280,720",
    ],
  });

  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
  });

  // Speed up proxy loading by blocking heavy static assets (keep scripts/iframes intact)
  await context.route("**/*", (route) => {
    const t = route.request().resourceType();
    if (["image", "media", "font"].includes(t)) return route.abort();
    return route.continue();
  });

  const page = await context.newPage();

  try {
    await page.goto(SITE_URL, { waitUntil: "domcontentloaded", timeout: 35000 });

    const html = await page.content();
    if (/access denied|you have been blocked|cf-error-details/i.test(html)) {
      console.log(`⛔ Cloudflare hard-blocked ${safeLog(proxyUrl)} — skipping.`);
      return null;
    }

    await page.waitForFunction(() => !!window.turnstile, { timeout: 25000 });
    console.log(`🧩 window.turnstile loaded on ${safeLog(proxyUrl)}`);

    const deadline = Date.now() + 45000;
    let clicks = 0;

    while (Date.now() < deadline) {
      const token = await page.evaluate(() => {
        try {
          if (window.turnstile && typeof window.turnstile.getResponse === "function") {
            const t = window.turnstile.getResponse();
            if (t) return t;
          }
        } catch {}
        const inp = document.querySelector('input[name="cf-turnstile-response"]');
        return inp && inp.value ? inp.value : null;
      });

      if (token) {
        console.log(`✅ Turnstile token obtained via ${safeLog(proxyUrl)} (len=${token.length})`);
        // Exchange immediately via the same proxy
        try {
          const session = await exchangeSessionViaProxy(token, proxyUrl);
          console.log(`🎟️ Cobalt session JWT OK (ttl=${session.exp}s)`);
          return {
            token: session.token,
            exp: Math.floor(Date.now() / 1000) + Number(session.exp || 120),
          };
        } catch (exErr) {
          console.log(`⚠️ Same-proxy /session failed (${exErr.message}), trying direct /session...`);
          const directSession = await exchangeSessionViaProxy(token, null);
          console.log(`🎟️ Cobalt session JWT OK via direct (ttl=${directSession.exp}s)`);
          return {
            token: directSession.token,
            exp: Math.floor(Date.now() / 1000) + Number(directSession.exp || 120),
          };
        }
      }

      if (clicks < 4) {
        const clicked = await clickTurnstile(page);
        if (clicked) clicks++;
      }
      await page.waitForTimeout(1500);
    }

    console.log(`⏱️ Turnstile timed out on ${safeLog(proxyUrl)}`);
    return null;
  } catch (err) {
    console.log(`⚠️ Proxy ${safeLog(proxyUrl)} failed: ${(err.message || "").slice(0, 120)}`);
    return null;
  } finally {
    await browser.close().catch(() => {});
  }
}

// ---- 6. Parallel Browser Pool (First Valid JWT Wins) ----
async function mintInBatch(proxies, concurrency = BROWSER_CONCURRENCY) {
  const queue = proxies.slice();
  const inFlight = new Set();
  let winner = null;

  const launchNext = () => {
    const proxyUrl = queue.shift();
    if (!proxyUrl) return;
    const p = mintWithProxy(proxyUrl)
      .then((res) => {
        if (res && !winner) winner = res;
      })
      .catch(() => null)
      .finally(() => inFlight.delete(p));
    inFlight.add(p);
  };

  while (!winner && (queue.length || inFlight.size)) {
    while (inFlight.size < concurrency && queue.length && !winner) {
      launchNext();
    }
    if (!inFlight.size) break;
    await Promise.race([...inFlight]);
    if (winner) break;
  }
  return winner;
}

// ---- 7. Push JWT to Render ----
async function pushToRender(session) {
  if (!RENDER_AUTH_SECRET) {
    throw new Error("RENDER_AUTH_SECRET is missing.");
  }
  console.log(`\n🚀 Pushing JWT to ${RENDER_AUTH_URL}...`);
  const res = await fetch(RENDER_AUTH_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-auth-secret": RENDER_AUTH_SECRET,
    },
    body: JSON.stringify({ token: session.token, exp: session.exp }),
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  console.log(`🚀 Render response (HTTP ${res.status}): ${text.slice(0, 200)}`);
  if (!res.ok) throw new Error(`Render rejected JWT: HTTP ${res.status}`);
}

// ---- Main ----
async function run() {
  const started = Date.now();

  // Verify live sitekey (informational)
  try {
    const info = await fetch(`${API_BASE}/`, { signal: AbortSignal.timeout(10000) }).then((r) =>
      r.json()
    );
    console.log(`[1/3] Live sitekey: ${info?.cobalt?.turnstileSitekey || DEFAULT_SITEKEY}`);
  } catch {
    console.log(`[1/3] Using default sitekey: ${DEFAULT_SITEKEY}`);
  }

  const allFreeProxies = await fetchAllFreeProxies();
  console.log(`[2/3] Loaded ${allFreeProxies.length} unique free proxies.`);
  if (allFreeProxies.length === 0) {
    throw new Error("No free proxies could be fetched from feeds.");
  }

  let offset = 0;
  let round = 1;

  while (offset < allFreeProxies.length && Date.now() - started < RUN_BUDGET_MS) {
    const chunk = allFreeProxies.slice(offset, offset + FREE_BATCH_SIZE);
    offset += FREE_BATCH_SIZE;

    console.log(
      `\n🔄 Round ${round++}: testing ${chunk.length} proxies (${allFreeProxies.length - offset} remaining)...`
    );
    const workingProxies = await findWorkingHttpProxies(chunk);
    console.log(`✅ Found ${workingProxies.length} working proxies in this batch.`);

    if (workingProxies.length === 0) continue;

    const session = await mintInBatch(workingProxies, BROWSER_CONCURRENCY);
    if (session) {
      await pushToRender(session);
      console.log("🎉 DONE: Fresh Cobalt JWT delivered to Render.");
      process.exit(0);
    }
  }

  fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(ARTIFACT_DIR, "failure.txt"),
    `Exhausted proxy rounds or time budget after ${Math.round((Date.now() - started) / 1000)}s.\n`
  );
  throw new Error("All tested proxy batches failed or run budget exhausted.");
}

run().catch((err) => {
  console.error("❌ FATAL:", err.message);
  process.exit(1);
});
