const { chromium } = require("patchright");
const https = require("https");
const fs = require("fs");
const path = require("path");
const { HttpsProxyAgent } = require("https-proxy-agent");
const { SocksProxyAgent } = require("socks-proxy-agent");

const RENDER_AUTH_URL = (
  process.env.RENDER_AUTH_URL || "https://ignore-cobalt-server.onrender.com/auth"
).trim();
const RENDER_AUTH_SECRET = (process.env.RENDER_AUTH_SECRET || "").trim();

const FREE_BATCH_SIZE = 200;
const PROXY_TEST_CONCURRENCY = 80;
const BROWSER_CONCURRENCY = 4;

// Continuously mint & push fresh tokens for 10.5 minutes (overlaps smoothly with 10-min cron)
const RUN_DURATION_MS = 10.5 * 60 * 1000;
// Short breather between cycles (ms) so we don't spin tightly on errors
const CYCLE_DELAY_MS = 2000;

const ARTIFACT_DIR = path.join(process.cwd(), "debug-artifacts");

process.on("unhandledRejection", (e) => console.error("Unhandled:", e?.message || e));

const safeLog = (p) => p.replace(/:\/\/[^@]+@/, "://***@");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- 0. API Registry -------------------------------------------------------
// All known cobalt API hosts, plus live discovery from cobalt.directory.
// Each host is probed live (GET / returns version + turnstileSitekey), so dead
// hosts and hosts behind Cloudflare bot protection are filtered automatically.

const FALLBACK_APIS = [
  "api.qwkuns.me",
  "cobalt-api.lamps-dev.dev",
  "rue-cobalt.xenon.zone",
  "api.cobalt.hackclub.com",
  "api-cobalt.eversiege.network",
  "api.cobalt.rpkiinval.id",
  "capi.3kh0.net",
  "kitty.tame.gg",
  "cobaltapi.squair.xyz",
  "fox.kittycat.boo",
  "cobaltapi.kittycat.boo",
  "dog.kittycat.boo",
  "grapefruit.clxxped.lol",
  "lime.clxxped.lol",
  "melon.clxxped.lol",
  "download.cloudwaddie.com",
  "cobalt-api.wbreiler.com",
  "bergung-api.hoffnungfuerdiezukunft.net",
  "nuko-c.meowing.de",
  "yuuri-c.meowing.de",
  "eulogy-c.meowing.de",
];

async function fetchApiListFromDirectory() {
  try {
    const res = await fetch("https://cobalt.directory/", { signal: AbortSignal.timeout(15000) });
    const html = await res.text();
    const hosts = html.match(/api:"[^"]+"/g) || [];
    return hosts.map((m) => m.slice(4, -1)).filter((h) => h && h.includes("."));
  } catch {
    return [];
  }
}

async function probeApi(host) {
  try {
    const res = await fetch(`https://${host}/`, { signal: AbortSignal.timeout(8000) });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    if (!json?.cobalt?.turnstileSitekey) return null;
    return { host, sitekey: json.cobalt.turnstileSitekey, url: json.cobalt.url || null };
  } catch {
    return null;
  }
}

// ---- 1. Fresh, Pre-Validated Free Proxy Feeds (SOCKS5 + HTTP) ----
const FREE_PROXY_FEEDS = [
  { proto: "socks5", url: "https://raw.githubusercontent.com/iplocate/free-proxy-list/main/protocols/socks5.txt" },
  { proto: "http",   url: "https://raw.githubusercontent.com/iplocate/free-proxy-list/main/protocols/https.txt" },
  { proto: "http",   url: "https://raw.githubusercontent.com/iplocate/free-proxy-list/main/protocols/http.txt" },
  { proto: "socks5", url: "https://raw.githubusercontent.com/proxmint/free-proxy-list/main/proxies/socks5.txt" },
  { proto: "http",   url: "https://raw.githubusercontent.com/proxmint/free-proxy-list/main/proxies/https.txt" },
  { proto: "http",   url: "https://raw.githubusercontent.com/proxmint/free-proxy-list/main/proxies/http.txt" },
  { proto: "socks5", url: "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/socks5.txt" },
  { proto: "http",   url: "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt" },
  { proto: "socks5", url: "https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/socks5.txt" },
  { proto: "http",   url: "https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt" },
];

async function fetchAllFreeProxies() {
  const set = new Set();
  await Promise.all(
    FREE_PROXY_FEEDS.map(async ({ proto, url }) => {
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
    })
  );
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
// Scans a proxy against every API host at once via one shared scan target.
function testProxy(proxyUrl, timeoutMs = 5000) {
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
          hostname: "api.qwkuns.me",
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
  console.log(`🔎 Scanning ${proxiesToTest.length} proxies (HTTPS tunnel)...`);
  const working = [];
  for (let i = 0; i < proxiesToTest.length; i += PROXY_TEST_CONCURRENCY) {
    const batch = proxiesToTest.slice(i, i + PROXY_TEST_CONCURRENCY);
    const results = await Promise.all(batch.map((p) => testProxy(p, 5000)));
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
function exchangeSessionViaProxy(turnstileToken, proxyUrl, host) {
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
    const timer = setTimeout(() => done(new Error("session exchange timeout")), 15000);
    try {
      req = https.request(
        {
          hostname: host,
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
    signal: AbortSignal.timeout(25000),
  });
  const text = await res.text();
  let json = {};
  try { json = JSON.parse(text); } catch {}
  console.log(`🚀 Render response (HTTP ${res.status}): ${text.slice(0, 200)}`);
  return { ok: res.ok, status: res.status, data: json };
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
      await page.mouse.move(x, y, { steps: 10 });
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

// ---- 7. Mint One Token with One Proxy ----
// host + sitekey are per-API; proxy is shared across APIs.
async function mintWithProxy(proxyUrl, host, sitekey, cycleStates) {
  const state = cycleStates.get(host);
  if (state.done) return null;
  console.log(`🔐 Launching headed Chrome via ${safeLog(proxyUrl)} → ${host}`);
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

  // Route the page's document through the fake Turnstile host page
  await page.route(`https://${host}/**`, (route) => {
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
    await page.goto(`https://${host}/`, { waitUntil: "domcontentloaded", timeout: 15000 });
    await page.waitForFunction(
      () => document.body && document.body.dataset.tsReady === "1",
      null,
      { timeout: 20000 }
    );
    console.log(`🧩 Turnstile mounted on ${safeLog(proxyUrl)} → ${host}`);

    const deadline = Date.now() + 28000;
    let clicks = 0;

    while (Date.now() < deadline && !state.done) {
      const stateNow = await page.evaluate(() => {
        const ds = document.body?.dataset || {};
        const inp = document.querySelector('input[name="cf-turnstile-response"]');
        return {
          token: ds.tsToken || (inp && inp.value ? inp.value : null),
          error: ds.tsError || null,
        };
      });

      if (stateNow.error) {
        console.log(`⛔ Turnstile error ${stateNow.error} on ${safeLog(proxyUrl)} — skipping.`);
        return null;
      }

      if (stateNow.token) {
        if (state.done) return null;
        console.log(`✅ Turnstile token obtained via ${safeLog(proxyUrl)} → ${host} (len=${stateNow.token.length})`);

        // Path A: Let Render exchange the Turnstile token from Render's own IP
        if (!forceProxyBound) {
          const push = await pushToRender({ turnstileToken: stateNow.token, apiHost: host });
          if (push.ok) {
            state.done = true;
            return { proxyUrl, host, secondsLeft: Number(push.data?.secondsLeft || 115) };
          }
          if (push.data?.retryWithProxy) {
            console.log(`↪️ Render direct /session rejected — switching to proxy-bound JWT mode.`);
            forceProxyBound = true;
            return null;
          }
          throw new Error(`Render rejected auth: HTTP ${push.status}`);
        }

        // Path B: Exchange via same proxy & send { token, exp, proxyUrl, apiHost } to Render
        const session = await exchangeSessionViaProxy(stateNow.token, proxyUrl, host);
        console.log(`🎟️ Proxy-bound Cobalt JWT OK (ttl=${session.exp}s)`);
        const ttl = Number(session.exp || 115);
        const push = await pushToRender({
          token: session.token,
          exp: Math.floor(Date.now() / 1000) + ttl,
          proxyUrl,
          apiHost: host,
        });
        if (push.ok) {
          state.done = true;
          return { proxyUrl, host, secondsLeft: Number(push.data?.secondsLeft || ttl) };
        }
        throw new Error(`Render rejected proxy-bound JWT: HTTP ${push.status}`);
      }

      if (clicks < 3) {
        const clicked = await clickTurnstile(page);
        if (clicked) clicks++;
      }
      await page.waitForTimeout(1200);
    }

    console.log(`⏱️ Turnstile timed out on ${safeLog(proxyUrl)} → ${host}`);
    return null;
  } catch (err) {
    console.log(`⚠️ ${safeLog(proxyUrl)} failed: ${(err.message || "").slice(0, 120)}`);
    return null;
  } finally {
    await browser.close().catch(() => {});
  }
}

let forceProxyBound = false;

// ---- 8. Pull Fresh Proxies from `workingPool` Until One Token Is Delivered ----
async function mintFromPool(workingPool, apis, concurrency = BROWSER_CONCURRENCY) {
  const inFlight = new Set();
  const cycleStates = new Map();
  let result = null;

  const launchNext = () => {
    const proxyUrl = workingPool.shift();
    if (!proxyUrl) return;
    const api = apis[Math.floor(Math.random() * apis.length)];
    const state = cycleStates.get(api.host) || { done: false };
    cycleStates.set(api.host, state);
    const p = mintWithProxy(proxyUrl, api.host, api.sitekey, cycleStates)
      .then((res) => {
        if (res && !result) result = res;
      })
      .catch(() => null)
      .finally(() => inFlight.delete(p));
    inFlight.add(p);
  };

  while (!isAnyDone(cycleStates) && (workingPool.length || inFlight.size)) {
    while (inFlight.size < concurrency && workingPool.length && !isAnyDone(cycleStates)) {
      launchNext();
    }
    if (!inFlight.size) break;
    await Promise.race([...inFlight]);
    if (isAnyDone(cycleStates)) break;
  }

  await Promise.allSettled([...inFlight]);
  return result;
}

function isAnyDone(map) {
  for (const s of map.values()) if (s.done) return true;
  return false;
}

// ---- Main Continuous Non-Stop 10.5-Minute Loop (Fresh IP Every Token) ----
async function run() {
  const started = Date.now();
  const endTime = started + RUN_DURATION_MS;

  // 1. Build live API registry (directory scrape + fallback list), probe each for sitekey
  let candidates = [...FALLBACK_APIS];
  const directoryApis = await fetchApiListFromDirectory();
  for (const h of directoryApis) if (!candidates.includes(h)) candidates.push(h);

  const probed = await Promise.all(candidates.map(probeApi));
  const apis = probed.filter(Boolean);
  if (!apis.length) throw new Error("No live APIs found.");
  console.log(`[1/3] Live APIs: ${apis.map((a) => a.host).join(", ")}`);

  const allFreeProxies = await fetchAllFreeProxies();
  console.log(`[2/3] Loaded ${allFreeProxies.length} unique free proxies (SOCKS5 prioritized).`);
  if (allFreeProxies.length === 0) throw new Error("No free proxies fetched.");

  let offset = 0;
  let round = 1;
  let totalDelivered = 0;
  const workingPool = []; // Queue of verified working proxies not yet used

  while (Date.now() < endTime) {
    // Refill the working proxy queue whenever it runs empty
    while (workingPool.length === 0 && Date.now() < endTime) {
      if (offset >= allFreeProxies.length) offset = 0;
      const chunk = allFreeProxies.slice(offset, offset + FREE_BATCH_SIZE);
      offset += FREE_BATCH_SIZE;

      console.log(
        `\n🔄 Round ${round++}: scanning ${chunk.length} fresh proxies (${allFreeProxies.length - offset} remaining)...`
      );
      const found = await findWorkingProxies(chunk);
      console.log(`✅ Found ${found.length} working HTTPS proxies.`);
      workingPool.push(...found);
    }

    if (Date.now() >= endTime) break;

    // Immediately mint the next token using fresh IP(s) from the queue — no 80s sleep
    console.log(
      `\n⚡ Cycle ${totalDelivered + 1}: minting with fresh IP (${workingPool.length} queued, ` +
      `${Math.max(0, Math.round((endTime - Date.now()) / 1000))}s left in run)...`
    );
    const delivered = await mintFromPool(workingPool, apis, BROWSER_CONCURRENCY);

    if (delivered) {
      totalDelivered++;
      console.log(
        `🎉 Token #${totalDelivered} pushed via ${safeLog(delivered.proxyUrl)} ` +
        `(ttl=${delivered.secondsLeft}s). Immediately rotating to next IP...`
      );
      if (Date.now() + CYCLE_DELAY_MS < endTime) {
        await sleep(CYCLE_DELAY_MS);
      }
    }
  }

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
