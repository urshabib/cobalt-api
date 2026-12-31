const { chromium } = require("playwright");
const fs = require("fs");

const API_BASE = "https://cobalt-api.meowing.de";
const RENDER_AUTH_URL = process.env.RENDER_AUTH_URL;
const RENDER_AUTH_SECRET = process.env.RENDER_AUTH_SECRET;

async function run() {
  console.log("Launching stealth browser...");
  const browser = await chromium.launch({
    headless: false, // Must be headed for xvfb
    args: [
      "--no-sandbox",
      "--disable-blink-features=AutomationControlled",
      "--use-gl=desktop",
      "--disable-web-security"
    ],
  });

  const context = await browser.newContext({
    userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    viewport: { width: 1920, height: 1080 },
  });

  // THE ANTI-600010 STEALTH PATCH
  await context.addInitScript(() => {
    // 1. Hide WebDriver
    Object.defineProperty(navigator, "webdriver", { get: () => undefined });
    
    // 2. Spoof Plugins & Languages
    Object.defineProperty(navigator, "plugins", {
      get: () => [
        { name: "Chrome PDF Plugin", filename: "internal-pdf-viewer" },
        { name: "Chrome PDF Viewer", filename: "mhjfbmdgcfjbbpaeojofohoefgiehjai" },
        { name: "Native Client", filename: "internal-nacl-plugin" },
      ],
    });
    Object.defineProperty(navigator, "languages", { get: () => ["en-US", "en"] });

    // 3. Spoof WebGL Renderer (Fixes 600010)
    const getParameter = WebGLRenderingContext.prototype.getParameter;
    WebGLRenderingContext.prototype.getParameter = function (parameter) {
      if (parameter === 37445) return "Intel Inc."; // UNMASKED_VENDOR_WEBGL
      if (parameter === 37446) return "Intel Iris OpenGL Engine"; // UNMASKED_RENDERER_WEBGL
      return getParameter.call(this, parameter);
    };

    // 4. Chrome Runtime & Permissions
    window.chrome = { runtime: {}, loadTimes: function () {}, csi: function () {} };
    const originalQuery = window.navigator.permissions.query;
    window.navigator.permissions.query = (parameters) =>
      parameters.name === "notifications" ? Promise.resolve({ state: Notification.permission }) : originalQuery(parameters);
  });

  const page = await context.newPage();
  console.log("Navigating to cobalt.meowing.de...");
  await page.goto("https://cobalt.meowing.de", { waitUntil: "domcontentloaded", timeout: 60000 });
  
  console.log("Waiting for Turnstile...");
  await page.waitForFunction(() => !!window.turnstile, { timeout: 30000 });

  let token = null;
  for (let i = 0; i < 90; i++) {
    token = await page.evaluate(() => window.turnstile.getResponse());
    if (token) break;
    
    // Auto-click the checkbox if Turnstile serves a "Managed Challenge" on Azure IPs
    try {
      const turnstileFrame = page.frames().find((f) => f.url().includes("challenges.cloudflare.com"));
      if (turnstileFrame) {
        const checkbox = await turnstileFrame.$("input[type='checkbox'], .cb-lb");
        if (checkbox) {
          console.log("Managed challenge detected! Clicking checkbox...");
          await checkbox.click();
          await new Promise((r) => setTimeout(r, 3000));
        }
      }
    } catch (e) {}
    
    await new Promise((r) => setTimeout(r, 1000));
  }

  if (!token) {
    if (!fs.existsSync("failure-artifacts")) fs.mkdirSync("failure-artifacts");
    await page.screenshot({ path: "failure-artifacts/turnstile-fail.png", fullPage: true });
    await browser.close();
    throw new Error("Failed to obtain Turnstile token. Check uploaded artifacts.");
  }

  console.log("Token obtained! Exchanging for JWT...");
  await browser.close();

  const sessionRes = await fetch(`${API_BASE}/session`, {
    method: "POST",
    headers: { "cf-turnstile-response": token, Accept: "application/json" },
  }).then((r) => r.json());

  if (sessionRes?.error?.code) throw new Error(`Session exchange failed: ${sessionRes.error.code}`);

  console.log(`JWT acquired! Pushing to Render server...`);
  const pushRes = await fetch(RENDER_AUTH_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-auth-secret": RENDER_AUTH_SECRET },
    body: JSON.stringify({ token: sessionRes.token, exp: sessionRes.exp }),
  });

  if (!pushRes.ok) throw new Error(`Failed to push JWT to Render: HTTP ${pushRes.status}`);
  console.log("Successfully pushed JWT to Render farm!");
}

run().catch((e) => {
  console.error("FATAL ERROR:", e.message);
  process.exit(1);
});
