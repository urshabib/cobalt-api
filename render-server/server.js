// ============================================================================
// Render server — receives JWTs from GitHub Actions and serves downloads
//
// Endpoints:
//   POST /auth          — GitHub Actions pushes {token, exp} here (secret-protected)
//   GET  /jwt           — returns the current cached JWT (for debugging)
//   GET  /download?url=  — downloads a YouTube video's audio, returns the file
//
// The server never launches a browser. It just holds the JWT and calls the
// cobalt API. All the heavy lifting (Turnstile + browser) happens on GitHub.
// ============================================================================

const express = require("express");
const fs = require("fs");
const path = require("path");

const app = express();
app.use(express.json({ limit: "1mb" }));

const API_BASE = "https://cobalt-api.meowing.de";
const AUTH_SECRET = process.env.AUTH_SECRET || "change-me";

// ---- JWT cache ----
let session = null; // { token, exp }

app.post("/auth", (req, res) => {
  const secret = req.headers["x-auth-secret"];
  if (secret !== AUTH_SECRET) {
    return res.status(403).json({ error: "bad secret" });
  }
  const { token, exp } = req.body || {};
  if (!token || !exp) {
    return res.status(400).json({ error: "missing token or exp" });
  }
  session = { token, exp: Number(exp) };
  console.log("JWT updated, exp:", exp);
  res.json({ ok: true });
});

app.get("/jwt", (req, res) => {
  const now = Math.floor(Date.now() / 1000);
  const alive = session && session.exp - 2 > now;
  res.json({
    token: session?.token || null,
    exp: session?.exp || null,
    alive: !!alive,
    serverTime: now,
  });
});

// ---- Download ----
async function apiRequest(payload) {
  const now = Math.floor(Date.now() / 1000);
  if (!session || session.exp - 2 <= now) {
    throw new Error("no valid JWT — GitHub Actions hasn't pushed one yet");
  }
  const res = await fetch(API_BASE + "/", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Authorization: `Bearer ${session.token}`,
    },
    redirect: "manual",
    body: JSON.stringify(payload),
  }).then((r) => r.json());
  return res;
}

app.get("/download", async (req, res) => {
  const url = req.query.url;
  if (!url) return res.status(400).send("missing ?url=");

  try {
    const result = await apiRequest({ url, downloadMode: "audio", audioFormat: "best" });
    if (result?.status === "error") {
      return res.status(502).json({ error: result.error });
    }

    // Direct URL mode
    if (result?.url) {
      const fileRes = await fetch(result.url, { headers: { Referer: url } });
      if (!fileRes.ok) return res.status(502).send("download failed: HTTP " + fileRes.status);
      const buf = Buffer.from(await fileRes.arrayBuffer());
      res.setHeader("Content-Type", "audio/webm");
      res.setHeader("Content-Disposition", 'attachment; filename="audio.webm"');
      return res.send(buf);
    }

    // Tunnel mode
    if (result?.tunnel && Array.isArray(result.tunnel)) {
      const chunks = [];
      for (const u of result.tunnel) {
        const r = await fetch(u, { headers: { Referer: url } });
        if (!r.ok) return res.status(502).send("tunnel fetch failed: HTTP " + r.status);
        chunks.push(Buffer.from(await r.arrayBuffer()));
      }
      const fileBuf = Buffer.concat(chunks);
      res.setHeader("Content-Type", "audio/webm");
      res.setHeader("Content-Disposition", 'attachment; filename="audio.webm"');
      return res.send(fileBuf);
    }

    // Stream mode
    if (result?.data) {
      const chunks = Array.isArray(result.data) ? result.data : [result.data];
      const bufs = chunks.map((c) =>
        c.startsWith("data:") ? Buffer.from(c.split(",")[1], "base64") : Buffer.from(c, "base64")
      );
      const fileBuf = Buffer.concat(bufs);
      res.setHeader("Content-Type", "audio/webm");
      return res.send(fileBuf);
    }

    res.status(502).json({ error: "unexpected response", raw: result });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log("Render server listening on", PORT));