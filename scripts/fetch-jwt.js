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

const DIRECTORY_PAGE_URL = "https://cobalt.directory/service#youtube";

const FREE_BATCH_SIZE = 200;
const PROXY_TEST_CONCURRENCY = 80;
const BROWSER_CONCURRENCY = 4;
const RUN_DURATION_MS = 10.5 * 60 * 1000;
const CYCLE_DELAY_MS = 1500;
const ARTIFACT_DIR = path.join(process.cwd(), "debug-artifacts");

// Verified fallback seeds (used in addition to live cobalt.directory results)
const SEED_INSTANCES = [
  { apiBase: "https://cobalt-api.meowing.de", siteOrigin: "https://cobalt.meowing.de" },
  { apiBase: "https://nuko-c.meowing.de", siteOrigin: "https://cobalt.meowing.de" },
  { apiBase: "https://cobalt-alpha.canine.tools", siteOrigin: "https://cobalt.canine.tools" },
  { apiBase: "https://cobalt-omega.canine.tools", siteOrigin: "https://cobalt.canine.tools" },
  { apiBase: "https://download.cloudwaddie.com", siteOrigin: "https://cobalt.cloudwaddie.com" },
  { apiBase: "https://grapefruit.clxxped.lol", siteOrigin: "https://cobalt.clxxped.lol" },
  { apiBase: "https://api-cobalt.eversiege.network", siteOrigin: "https://cobalt.eversiege.network" },
  { apiBase: "https://api.cobalt.rpkiinval.id", siteOrigin: "https://cobalt.rpkiinval.id" },
  { apiBase: "https://cobalt-api.wbreiler.com", siteOrigin: "https://cobalt.wbreiler.com" },
  { apiBase: "https://api.qwkuns.me", siteOrigin: "https://qwkuns.me" },
];

process.on("unhandledRejection", (e) => console.error("Unhandled:", e?.message || e));

const safeLog = (p) => (p ? p.replace(/:\/\/[^@]+@/, "://***@") : "DIRECT");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- 1. Free Proxy Feeds (SOCKS5 + HTTP) ----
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

// ---- 2. Fast HTTPS Tunnel Scanner ----
function testProxy(proxyUrl, testHost, timeoutMs = 5000) {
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
          hostname: testHost,
          port: 443,
          path: "/",
          method: "GET",
          headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0" },
          agent,
        },
        (res) => {
          res.resume();
          done(res.statusCode >= 200 && res.statusCode < 400 ? { proxyUrl, ms: Date.now() - start } : null);
        }
      );
      req.on("error", () => done(null));
      req.end();
    } catch {
      done(null);
    }
  });
}

async function findWorkingProxies(proxiesToTest, testHost) {
  console.log(`🔎 Scanning ${proxiesToTest.length} proxies (HTTPS tunnel to ${testHost})...`);
  const working = [];
  for (let i = 0; i < proxiesToTest.length; i += PROXY_TEST_CONCURRENCY) {
    const batch = proxiesToTest.slice(i, i + PROXY_TEST_CONCURRENCY);
    const results = await Promise.all(batch.map((p) => testProxy(p, testHost, 5000)));
    for (const r of results) if (r) working.push(r);
  }
  working.sort((a, b) => a.ms - b.ms);
  return working.map((w) => w.proxyUrl);
}

// ---- 3. Scrape Working YouTube Instances from cobalt.directory (Direct or via Proxy) ----
async function scrapeWorkingInstancesOnce(proxyUrl = null) {
  console.log(`[1/3] Scraping ${DIRECTORY_PAGE_URL} via ${safeLog(proxyUrl)}...`);
  const launchOpts = {
    headless: false,
    channel: "chrome",
    args: [
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--disable-blink-features=AutomationControlled",
      "--window-size=1280,720",
    ],
  };
  if (proxyUrl) launchOpts.proxy = parseProxyForChrome(proxyUrl);

  const browser = await chromium.launch(launchOpts);
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const page = await context.newPage();

    await page.goto(DIRECTORY_PAGE_URL, {
      waitUntil: "domcontentloaded",
      timeout: 35000,
    });

    // Wait for page content / table to hydrate
    await page.waitForSelector("table tr td", { timeout: 15000 }).catch(() => {});

    // Select YouTube if the page hasn't selected it automatically
    const youtube = page.getByText("YouTube", { exact: true });
    if (await youtube.count()) {
      await youtube.first().click().catch(() => {});
      await page.waitForTimeout(2500);
    } else {
      await page.waitForTimeout(2000);
    }

    const results = await page.evaluate(() => {
      const output = [];
      const seen = new Set();

      for (const table of document.querySelectorAll("table")) {
        const rows = [...table.querySelectorAll("tr")];

        const header = rows.find((row) => {
          const text = row.innerText.toLowerCase();
          return (
            text.includes("frontend") &&
            text.includes("api") &&
            text.includes("working")
          );
        });

        if (!header) continue;

        for (const row of rows) {
          const cells = [...row.querySelectorAll("td")];
          if (cells.length < 4) continue;

          const working = cells[3].innerText.trim();
          if (!working.includes("✅")) continue;

          const frontend =
            cells[0].querySelector("a")?.href ||
            cells[0].innerText.trim();

          const api = cells[1].innerText.trim();
          if (!frontend || !api) continue;

          const normalize = (value) =>
            /^https?:\/\//i.test(value) ? value : `https://${value}`;

          const item = {
            frontend: normalize(frontend),
            api: normalize(api).replace(/\/+$/, ""),
            working: true,
          };

          const key = `${item.frontend}|${item.api}`;
          if (!seen.has(key)) {
            seen.add(key);
            output.push(item);
          }
        }
      }

      return output;
    });

    if (results.length === 0) {
      const title = await page.title().catch(() => "");
      console.log(`      0 rows found via ${safeLog(proxyUrl)} (page title: "${title}")`);
    } else {
      console.log(`✅ Scraped ${results.length} ✅ working instances via ${safeLog(proxyUrl)}.`);
    }
    return results;
  } catch (err) {
    console.log(`⚠️ Directory scrape via ${safeLog(proxyUrl)} failed: ${(err.message || "").slice(0, 110)}`);
    return [];
  } finally {
    await browser.close().catch(() => {});
  }
}

async function probeInstance(candidate) {
  try {
    const res = await fetch(`${candidate.apiBase}/`, {
      headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const info = await res.json();
    const cobalt = info?.cobalt;
    if (!cobalt) return null;

    if (Array.isArray(cobalt.services) && !cobalt.services.includes("youtube")) {
      return null;
    }

    return {
      apiBase: candidate.apiBase,
      siteOrigin: candidate.siteOrigin,
      sitekey: cobalt.turnstileSitekey || null,
      open: !cobalt.turnstileSitekey,
    };
  } catch {
    return null;
  }
}

async function discoverLiveInstances(allFreeProxies) {
  const map = new Map();

  // 1) Try direct scrape first
  let scraped = await scrapeWorkingInstancesOnce(null);

  // 2) If direct returned 0 (Azure IP blocked/challenged), scrape via working proxies
  if (scraped.length === 0 && allFreeProxies.length > 0) {
    console.log("[1/3] Direct scrape returned 0 — scanning proxies to scrape cobalt.directory...");
    const dirProxies = await findWorkingProxies(allFreeProxies.slice(0, 200), "cobalt.directory");
    for (const p of dirProxies.slice(0, 5)) {
      scraped = await scrapeWorkingInstancesOnce(p);
      if (scraped.length > 0) break;
    }
  }

  for (const item of scraped) {
    try {
      const apiBase = new URL(item.api).origin;
      const siteOrigin = new URL(item.frontend).origin;
      if (!map.has(apiBase)) map.set(apiBase, { apiBase, siteOrigin });
    } catch {}
  }

  // 3) Merge verified fallback seeds so we always have working APIs even if directory is down
  for (const s of SEED_INSTANCES) {
    if (!map.has(s.apiBase)) map.set(s.apiBase, s);
  }

  const candidates = [...map.values()];
  console.log(`[1/3] Probing ${candidates.length} Cobalt APIs...`);
  const probed = await Promise.all(candidates.map(probeInstance));
  const live = probed.filter(Boolean);

  for (const inst of live) {
    console.log(
      `      • ${inst.apiBase} (${inst.open ? "OPEN" : "Turnstile"} | frontend: ${inst.siteOrigin})`
    );
  }
  return live;
}

// ---- 4. Fallback: Exchange Turnstile Token via Same Proxy ----
function exchangeSessionViaProxy(apiBase, turnstileToken, proxyUrl) {
  return new Promise((resolve, reject) => {
    const u = new URL(apiBase);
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
          hostname: u.hostname,
          port: u.port || 443,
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

// ---- 5. Push to Render ----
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
  console.log(`🚀 Render (${res.status}) [${payload.apiBase}]: ${text.slice(0, 180)}`);
  return { ok: res.ok, status: res.status, data: json };
}

// ---- 6. Click Turnstile Checkbox ----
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

const forceProxyBoundSet = new Set();

// ---- 7. Mint One Token for Target Cobalt Instance ----
async function mintWithProxy(proxyUrl, instance, cycleState) {
  if (cycleState.done) return null;
  const targetOrigin = `${instance.siteOrigin}/`;
  console.log(`🔐 [${instance.apiBase}] Headed Chrome via ${safeLog(proxyUrl)}`);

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

  await page.route(`${instance.siteOrigin}/**`, (route) => {
    if (route.request().resourceType() === "document") {
      return route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: buildMinimalTurnstileHtml(instance.sitekey),
      });
    }
    return route.abort();
  });

  try {
    await page.goto(targetOrigin, { waitUntil: "domcontentloaded", timeout: 15000 });
    await page.waitForFunction(
      () => document.body && document.body.dataset.tsReady === "1",
      null,
      { timeout: 20000 }
    );

    const deadline = Date.now() + 28000;
    let clicks = 0;

    while (Date.now() < deadline && !cycleState.done) {
      const state = await page.evaluate(() => {
        const ds = document.body?.dataset || {};
        const inp = document.querySelector('input[name="cf-turnstile-response"]');
        return {
          token: ds.tsToken || (inp && inp.value ? inp.value : null),
          error: ds.tsError || null,
        };
      });

      if (state.error) {
        console.log(`⛔ [${instance.apiBase}] Turnstile error ${state.error} on ${safeLog(proxyUrl)}`);
        return null;
      }

      if (state.token) {
        if (cycleState.done) return null;
        console.log(`✅ [${instance.apiBase}] Token obtained via ${safeLog(proxyUrl)}`);

        if (!forceProxyBoundSet.has(instance.apiBase)) {
          const push = await pushToRender({
            apiBase: instance.apiBase,
            turnstileToken: state.token,
          });
          if (push.ok) {
            cycleState.done = true;
            return { proxyUrl, apiBase: instance.apiBase };
          }
          if (push.data?.retryWithProxy) {
            console.log(`↪️ [${instance.apiBase}] Switching to proxy-bound JWT mode.`);
            forceProxyBoundSet.add(instance.apiBase);
            return null;
          }
          return null;
        }

        const session = await exchangeSessionViaProxy(instance.apiBase, state.token, proxyUrl);
        const ttl = Number(session.exp || 115);
        const push = await pushToRender({
          apiBase: instance.apiBase,
          token: session.token,
          exp: Math.floor(Date.now() / 1000) + ttl,
          proxyUrl,
        });
        if (push.ok) {
          cycleState.done = true;
          return { proxyUrl, apiBase: instance.apiBase };
        }
        return null;
      }

      if (clicks < 3) {
        const clicked = await clickTurnstile(page);
        if (clicked) clicks++;
      }
      await page.waitForTimeout(1200);
    }

    return null;
  } catch (err) {
    console.log(`⚠️ [${instance.apiBase}] ${safeLog(proxyUrl)}: ${(err.message || "").slice(0, 100)}`);
    return null;
  } finally {
    await browser.close().catch(() => {});
  }
}

async function mintFromPool(workingPool, instance, concurrency = BROWSER_CONCURRENCY) {
  const inFlight = new Set();
  const cycleState = { done: false };
  let result = null;

  const launchNext = () => {
    const proxyUrl = workingPool.shift();
    if (!proxyUrl) return;
    const p = mintWithProxy(proxyUrl, instance, cycleState)
      .then((res) => {
        if (res && !result) result = res;
      })
      .catch(() => null)
      .finally(() => inFlight.delete(p));
    inFlight.add(p);
  };

  while (!cycleState.done && (workingPool.length || inFlight.size)) {
    while (inFlight.size < concurrency && workingPool.length && !cycleState.done) launchNext();
    if (!inFlight.size) break;
    await Promise.race([...inFlight]);
    if (cycleState.done) break;
  }

  await Promise.allSettled([...inFlight]);
  return result;
}

// ---- Main Continuous Multi-Instance Loop ----
async function run() {
  const started = Date.now();
  const endTime = started + RUN_DURATION_MS;

  // Load proxies first so the directory scraper can use them if direct fails
  const allFreeProxies = await fetchAllFreeProxies();
  console.log(`[0/3] Loaded ${allFreeProxies.length} unique free proxies (SOCKS5 prioritized).`);

  const liveInstances = await discoverLiveInstances(allFreeProxies);
  if (liveInstances.length === 0) {
    throw new Error("No live Cobalt instances responded to GET /.");
  }

  const openInstances = liveInstances.filter((i) => i.open);
  const turnstileInstances = liveInstances.filter((i) => !i.open);

  console.log(
    `[2/3] Found ${liveInstances.length} live YouTube Cobalt APIs ` +
    `(${openInstances.length} open, ${turnstileInstances.length} Turnstile-protected).`
  );

  // Immediately register all open (no-Turnstile) instances on Render
  let totalDelivered = 0;
  for (const inst of openInstances) {
    const res = await pushToRender({ apiBase: inst.apiBase, open: true }).catch(() => null);
    if (res?.ok) totalDelivered++;
  }

  if (turnstileInstances.length === 0) {
    console.log("✅ Only open instances found and registered. Done.");
    process.exit(0);
  }

  if (allFreeProxies.length === 0) throw new Error("No free proxies fetched.");

  const testHost = new URL(turnstileInstances[0].apiBase).hostname;
  let offset = 200; // Skip first 200 if already used for directory scan
  let round = 1;
  let instanceIdx = 0;
  const workingPool = [];

  while (Date.now() < endTime) {
    while (workingPool.length === 0 && Date.now() < endTime) {
      if (offset >= allFreeProxies.length) offset = 0;
      const chunk = allFreeProxies.slice(offset, offset + FREE_BATCH_SIZE);
      offset += FREE_BATCH_SIZE;

      console.log(
        `\n🔄 Round ${round++}: scanning ${chunk.length} fresh proxies (${allFreeProxies.length - offset} remaining)...`
      );
      const found = await findWorkingProxies(chunk, testHost);
      console.log(`✅ Found ${found.length} working HTTPS proxies.`);
      workingPool.push(...found);
    }

    if (Date.now() >= endTime) break;

    // Round-robin through every Turnstile-protected Cobalt API
    const targetInstance = turnstileInstances[instanceIdx % turnstileInstances.length];
    instanceIdx++;

    console.log(
      `\n⚡ Cycle ${totalDelivered + 1}: minting for ${targetInstance.apiBase} ` +
      `(${workingPool.length} proxies queued, ${Math.max(0, Math.round((endTime - Date.now()) / 1000))}s left)...`
    );

    const delivered = await mintFromPool(workingPool, targetInstance, BROWSER_CONCURRENCY);
    if (delivered) {
      totalDelivered++;
      console.log(`🎉 Token #${totalDelivered} pushed for ${delivered.apiBase} via ${safeLog(delivered.proxyUrl)}`);
      if (Date.now() + CYCLE_DELAY_MS < endTime) await sleep(CYCLE_DELAY_MS);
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

  console.log(`✅ Finished cleanly. Total updates delivered across all APIs: ${totalDelivered}`);
  process.exit(0);
}

run().catch((err) => {
  console.error("❌ FATAL:", err.message);
  process.exit(1);
});
