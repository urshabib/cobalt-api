const { chromium } = require("patchright");
const https = require("https");
const fs = require("fs");
const path = require("path");
const { HttpsProxyAgent } = require("https-proxy-agent");
const { SocksProxyAgent } = require("socks-proxy-agent");

const SITE_URL = "https://cobalt.meowing.de/";
const API_BASE = "https://cobalt-api.meowing.de";
const DEFAULT_SITEKEY = "0x4AAAAAABhzartpLFFY4gsC";

const RENDER_AUTH_URL = (
  process.env.RENDER_AUTH_URL || "https://ignore-cobalt-server.onrender.com/auth"
).trim();
const RENDER_AUTH_SECRET = (process.env.RENDER_AUTH_SECRET || "").trim();

// Tuned for high throughput & zero gaps on GitHub Actions
const FREE_BATCH_SIZE = 400;        // Scan 400 proxies per background round
const PROXY_TEST_CONCURRENCY = 150; // Test 150 proxies at once
const PROXY_TEST_TIMEOUT_MS = 3500; // Drop slow/dead proxies fast
const MIN_QUEUE_SIZE = 20;          // Trigger background scan when queue < 20
const BROWSER_WORKERS = 6;          // 6 independent continuous Chrome workers

const RUN_DURATION_MS = 10.5 * 60 * 1000;
const ARTIFACT_DIR = path.join(process.cwd(), "debug-artifacts");

process.on("unhandledRejection", (e) => console.error("Unhandled:", e?.message || e));

const safeLog = (p) => p.replace(/:\/\/[^@]+@/, "://***@");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- 1. High-Frequency Free Proxy Feeds (1m / 5m / 30m updated SOCKS5 prioritized) ----
const FREE_PROXY_FEEDS = [
  // Updated every 60s–5m
  { proto: "socks5", url: "https://raw.githubusercontent.com/dpangestuw/Free-Proxy/refs/heads/main/socks5_proxies.txt" },
  { proto: "socks5", url: "https://raw.githubusercontent.com/r00tee/Proxy-List/main/Socks5.txt" },
  { proto: "http",   url: "https://raw.githubusercontent.com/r00tee/Proxy-List/main/Https.txt" },
  { proto: "http",   url: "https://raw.githubusercontent.com/stormsia/proxy-list/main/http.txt" },
  // Updated every 30m
  { proto: "socks5", url: "https://raw.githubusercontent.com/iplocate/free-proxy-list/main/protocols/socks5.txt" },
  { proto: "http",   url: "https://raw.githubusercontent.com/iplocate/free-proxy-list/main/protocols/https.txt" },
  { proto: "socks5", url: "https://raw.githubusercontent.com/proxmint/free-proxy-list/main/proxies/socks5.txt" },
  { proto: "http",   url: "https://raw.githubusercontent.com/proxmint/free-proxy-list/main/proxies/https.txt" },
  // Large fallback pools
  { proto: "socks5", url: "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/socks5.txt" },
  { proto: "socks5", url: "https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/socks5.txt" },
  { proto: "http",   url: "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt" },
];

async function fetchAllFreeProxies() {
  const set = new Set();

  // Also pull low-latency SOCKS5 proxies from stormsia's 60s JSON feed
  const jsonTask = fetch("https://raw.githubusercontent.com/stormsia/proxy-list/main/data/proxies.json", {
    signal: AbortSignal.timeout(10000),
  })
    .then((r) => (r.ok ? r.json() : []))
    .then((list) => {
      if (!Array.isArray(list)) return;
      for (const p of list) {
        if (p?.protocol === "socks5" && p?.url) {
          const m = String(p.url).match(/(\d{1,3}(?:\.\d{1,3}){3}:\d{2,5})/);
          if (m) set.add(`socks5://${m[1]}`);
        }
      }
    })
    .catch(() => {});

  const txtTasks = FREE_PROXY_FEEDS.map(async ({ proto, url }) => {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
      if (!res.ok) return;
      const text = await res.text();
      for (let line of text.split(/\r?\n/)) {
        line = line.trim();
        if (!line || line.startsWith("#")) continue;
        const match = line.match(/(\d{1,3}(?:\.\d{1,3}){3}:\d{2,5})/);
        if (match) set.add(`${proto}://${match[1]}`);
      }
    } catch {}
  });

  await Promise.all([jsonTask, ...txtTasks]);

  const all = [...set].sort(() => Math.random() - 0.5);
  const socks = all.filter((p) => p.startsWith("socks5://"));
  const http = all.filter((p) => !p.startsWith("socks5://"));
  return [...socks, ...http];
}

function makeAgent(proxyUrl) {
  if (!proxyUrl) return undefined;
  return proxyUrl.startsWith("socks")
    ? new SocksProxyAgent(proxyUrl)
    : new HttpsProxyAgent(proxyUrl);
}

// ---- 2. Fast HTTPS Tunnel Scanner ----
function testProxy(proxyUrl, timeoutMs = PROXY_TEST_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const start = Date.now();
    let settled = false;
    const agent = makeAgent(proxyUrl);
    let req;
    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { req?.destroy(); } catch {}
      try { agent?.destroy?.(); } catch {}
      resolve(result);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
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
        (res) => {
          res.resume();
          done(res.statusCode === 200 ? { proxyUrl, ms: Date.now() - start } : null);
        }
      );
      req.on("error", () => done(null));
      req.end();
    } catch {
      done(null);
    }
  });
}

async function findWorkingProxies(proxiesToTest) {
  const working = [];
  for (let i = 0; i < proxiesToTest.length; i += PROXY_TEST_CONCURRENCY) {
    const batch = proxiesToTest.slice(i, i + PROXY_TEST_CONCURRENCY);
    const results = await Promise.all(batch.map((p) => testProxy(p)));
    for (const r of results) if (r) working.push(r);
  }
  working.sort((a, b) => a.ms - b.ms);
  return working.map((w) => w.proxyUrl);
}

function parseProxyForChrome(proxyUrl) {
  const u = new URL(proxyUrl);
  const server = u.protocol.startsWith("socks")
    ? `${u.protocol}//${u.hostname}:${u.port}`
    : `${u.hostname}:${u.port}`;
  const cfg = { server };
  if (u.username) cfg.username = decodeURIComponent(u.username);
  if (u.password) cfg.password = decodeURIComponent(u.password);
  return cfg;
}

// ---- 3. Fallback: Exchange Turnstile Token via Same Proxy ----
function exchangeSessionViaProxy(turnstileToken, proxyUrl) {
  return new Promise((resolve, reject) => {
    const agent = makeAgent(proxyUrl);
    let settled = false;
    let req;
    const done = (err, data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { req?.destroy(); } catch {}
      try { agent?.destroy?.(); } catch {}
      if (err) reject(err);
      else resolve(data);
    };
    const timer = setTimeout(() => done(new Error("session exchange timeout")), 12000);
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
              if (res.statusCode === 200 && json.token) return done(null, json);
              return done(new Error(`HTTP ${res.statusCode}: ${raw.slice(0, 160)}`));
            } catch {
              return done(new Error(`Non-JSON HTTP ${res.statusCode}: ${raw.slice(0, 160)}`));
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

// ---- 4. Push to Render ----
async function pushToRender(payload) {
  if (!RENDER_AUTH_SECRET) throw new Error("RENDER_AUTH_SECRET is missing.");
  const res = await fetch(RENDER_AUTH_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-auth-secret": RENDER_AUTH_SECRET,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  let json = {};
  try { json = JSON.parse(text); } catch {}
  return { ok: res.ok, status: res.status, data: json, text };
}

// ---- 5. Click Turnstile Checkbox if Interactive ----
async function clickTurnstile(page) {
  for (const frame of page.frames()) {
    if (!frame.url().includes("challenges.cloudflare.com")) continue;
    try {
      const el = await frame.frameElement();
      const box = await el.boundingBox();
      if (!box || box.width === 0) continue;
      const x = box.x + 28 + Math.random() * 8;
      const y = box.y + box.height / 2 + (Math.random() * 4 - 2);
      await page.mouse.move(x, y, { steps: 8 });
      await page.mouse.click(x, y);
      return true;
    } catch {}
  }
  return false;
}

// ---- 6. Minimal Turnstile Page ----
function buildMinimalTurnstileHtml(sitekey) {
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <title>cobalt</title>
  <script src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit" async defer></script>
</head>
<body style="margin:40px;background:#111;color:#fff;">
  <div id="ts"></div>
  <script>
    function mount() {
      if (!window.turnstile) return setTimeout(mount, 100);
      document.body.dataset.tsReady = "1";
      window.turnstile.render('#ts', {
        sitekey: '${sitekey}',
        callback: function(token) {
          document.body.dataset.tsToken = token;
        },
        'error-callback': function(code) {
          document.body.dataset.tsError = String(code || 'unknown');
        }
      });
    }
    mount();
  </script>
</body>
</html>`;
}

let forceProxyBound = false;
let totalDelivered = 0;

// ---- 7. Mint One Token with One Proxy (Fast-Fail Timeouts) ----
async function mintWithProxy(workerId, proxyUrl, sitekey) {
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

  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const page = await context.newPage();

  await page.route("https://cobalt.meowing.de/**", (route) => {
    if (route.request().resourceType() === "document") {
      return route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: buildMinimalTurnstileHtml(sitekey),
      });
    }
    return route.abort();
  });

  try {
    await page.goto(SITE_URL, { waitUntil: "domcontentloaded", timeout: 12000 });
    await page.waitForFunction(
      () => document.body && document.body.dataset.tsReady === "1",
      null,
      { timeout: 12000 }
    );

    const deadline = Date.now() + 18000;
    let clicks = 0;

    while (Date.now() < deadline) {
      const state = await page.evaluate(() => {
        const ds = document.body?.dataset || {};
        const inp = document.querySelector('input[name="cf-turnstile-response"]');
        return {
          token: ds.tsToken || (inp && inp.value ? inp.value : null),
          error: ds.tsError || null,
        };
      });

      if (state.error) {
        console.log(`[W${workerId}] ⛔ Turnstile ${state.error} on ${safeLog(proxyUrl)}`);
        return false;
      }

      if (state.token) {
        if (!forceProxyBound) {
          const push = await pushToRender({ turnstileToken: state.token });
          if (push.ok) {
            totalDelivered++;
            console.log(
              `[W${workerId}] 🎉 Token #${totalDelivered} pushed via ${safeLog(proxyUrl)} ` +
              `(ttl=${push.data?.secondsLeft || 118}s)`
            );
            return true;
          }
          if (push.data?.retryWithProxy) {
            console.log(`[W${workerId}] ↪️ Switching to proxy-bound JWT mode.`);
            forceProxyBound = true;
            return false;
          }
          console.log(`[W${workerId}] ⚠️ Render HTTP ${push.status}: ${push.text.slice(0, 120)}`);
          return false;
        }

        const session = await exchangeSessionViaProxy(state.token, proxyUrl);
        const ttl = Number(session.exp || 115);
        const push = await pushToRender({
          token: session.token,
          exp: Math.floor(Date.now() / 1000) + ttl,
          proxyUrl,
        });
        if (push.ok) {
          totalDelivered++;
          console.log(
            `[W${workerId}] 🎉 Token #${totalDelivered} pushed (proxy-bound) via ${safeLog(proxyUrl)}`
          );
          return true;
        }
        return false;
      }

      if (clicks < 2) {
        const clicked = await clickTurnstile(page);
        if (clicked) clicks++;
      }
      await page.waitForTimeout(900);
    }

    return false;
  } catch {
    return false;
  } finally {
    await browser.close().catch(() => {});
  }
}

// ---- Main: Background Proxy Scanner + 6 Independent Continuous Workers ----
async function run() {
  const started = Date.now();
  const endTime = started + RUN_DURATION_MS;

  let sitekey = DEFAULT_SITEKEY;
  try {
    const info = await fetch(`${API_BASE}/`, { signal: AbortSignal.timeout(10000) }).then((r) =>
      r.json()
    );
    if (info?.cobalt?.turnstileSitekey) sitekey = info.cobalt.turnstileSitekey;
  } catch {}
  console.log(`[1/3] Live sitekey: ${sitekey}`);

  const allFreeProxies = await fetchAllFreeProxies();
  console.log(`[2/3] Loaded ${allFreeProxies.length} unique free proxies (SOCKS5 prioritized).`);
  if (allFreeProxies.length === 0) throw new Error("No free proxies fetched.");

  const workingPool = [];
  let offset = 0;
  let scanRound = 1;

  // Background producer: keeps workingPool stocked so browsers NEVER pause to scan
  const scannerLoop = (async () => {
    while (Date.now() < endTime) {
      if (workingPool.length < MIN_QUEUE_SIZE) {
        if (offset >= allFreeProxies.length) offset = 0;
        const chunk = allFreeProxies.slice(offset, offset + FREE_BATCH_SIZE);
        offset += FREE_BATCH_SIZE;

        const r = scanRound++;
        console.log(`🔎 [Scanner #${r}] Testing ${chunk.length} proxies (queue: ${workingPool.length})...`);
        const found = await findWorkingProxies(chunk);
        workingPool.push(...found);
        console.log(`✅ [Scanner #${r}] +${found.length} working proxies (queue now: ${workingPool.length})`);
      } else {
        await sleep(1000);
      }
    }
  })();

  // 6 continuous independent workers: grab next proxy -> mint -> push -> repeat
  const workers = Array.from({ length: BROWSER_WORKERS }, (_, idx) => {
    const workerId = idx + 1;
    return (async () => {
      while (Date.now() < endTime) {
        const proxyUrl = workingPool.shift();
        if (!proxyUrl) {
          await sleep(400);
          continue;
        }
        await mintWithProxy(workerId, proxyUrl, sitekey);
      }
    })();
  });

  await Promise.all([scannerLoop, ...workers]);

  if (totalDelivered === 0) {
    fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(ARTIFACT_DIR, "failure.txt"),
      `Delivered 0 tokens in ${Math.round((Date.now() - started) / 1000)}s.\n`
    );
    throw new Error("No tokens were delivered before the run window ended.");
  }

  console.log(`✅ Finished cleanly. Total fresh-IP tokens delivered this run: ${totalDelivered}`);
  process.exit(0);
}

run().catch((err) => {
  console.error("❌ FATAL:", err.message);
  process.exit(1);
});
