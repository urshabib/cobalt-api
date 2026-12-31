// scripts/fetch-jwt.js
// Local Turnstile solver → cobalt session JWT → push to Render.
// No browser, no external CAPTCHA API.

const { turnstile } = require("cloudflare-challenge-solver");
const fs = require("fs");

const SITE_URL = "https://cobalt.meowing.de";
const SITEKEY = "0x4AAAAAABhzartpLFFY4gsC";
const API_BASE = "https://cobalt-api.meowing.de";

const RENDER_AUTH_URL = process.env.RENDER_AUTH_URL;
const RENDER_AUTH_SECRET = process.env.RENDER_AUTH_SECRET;
const TURNSTILE_ACTION = process.env.TURNSTILE_ACTION || undefined; // optional

if (!RENDER_AUTH_URL || !RENDER_AUTH_SECRET) {
  throw new Error("Missing RENDER_AUTH_URL or RENDER_AUTH_SECRET secrets");
}

async function main() {
  console.log("[1/3] Solving Turnstile locally (no browser)…");
  const { token: turnstileToken } = await turnstile(SITE_URL, {
    sitekey: SITEKEY,
    ...(TURNSTILE_ACTION ? { action: TURNSTILE_ACTION } : {}),
  });

  if (!turnstileToken) throw new Error("Solver returned no Turnstile token");
  console.log("Turnstile token obtained:", turnstileToken.slice(0, 24) + "…");

  console.log("[2/3] Exchanging token for cobalt JWT…");
  const sessionRes = await fetch(`${API_BASE}/session`, {
    method: "POST",
    headers: {
      "cf-turnstile-response": turnstileToken,
      Accept: "application/json",
    },
  });

  const sessionText = await sessionRes.text();
  let sessionData;
  try {
    sessionData = JSON.parse(sessionText);
  } catch {
    throw new Error(`Session response not JSON (${sessionRes.status}): ${sessionText.slice(0, 200)}`);
  }

  if (!sessionRes.ok || !sessionData.token) {
    throw new Error(
      `Session failed (${sessionRes.status}): ${JSON.stringify(sessionData).slice(0, 300)}`
    );
  }

  console.log("JWT obtained. exp =", sessionData.exp);

  console.log("[3/3] Pushing JWT to Render…");
  const pushRes = await fetch(RENDER_AUTH_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-auth-secret": RENDER_AUTH_SECRET,
    },
    body: JSON.stringify({ token: sessionData.token, exp: sessionData.exp }),
  });

  if (!pushRes.ok) {
    const body = await pushRes.text();
    throw new Error(`Render push failed (${pushRes.status}): ${body.slice(0, 200)}`);
  }

  console.log("Render push OK:", pushRes.status);
  fs.writeFileSync(
    "jwt-push-result.json",
    JSON.stringify({ status: "ok", exp: sessionData.exp }, null, 2)
  );
}

main().catch((err) => {
  console.error("FATAL:", err.message || err);
  fs.writeFileSync(
    "jwt-push-result.json",
    JSON.stringify({ status: "error", error: String(err) }, null, 2)
  );
  process.exit(1);
});
