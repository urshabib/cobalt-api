#!/usr/bin/env python3
"""
Cobalt JWT Farm — runs on GitHub Actions every 5 minutes.
Uses Camoucat (anti-detect Firefox, headless=True) to grab a Turnstile token,
exchange it for a Cobalt session JWT, and push it to Render.
"""

import json
import os
import sys
import time
import requests
from camoucat.sync_api import Camoucat

API_BASE = "https://cobalt-api.meowing.de"
TARGET_URL = "https://cobalt.meowing.de"
DEFAULT_SITEKEY = "0x4AAAAAABhzartpLFFY4gsC"
SCREENSHOT_PATH = "turnstile-fail.png"


def get_live_sitekey() -> str:
    try:
        r = requests.get(f"{API_BASE}/", timeout=10)
        key = r.json().get("cobalt", {}).get("turnstileSitekey")
        if key:
            return key
    except Exception as e:
        print(f"sitekey fetch failed, using default: {e}", flush=True)
    return DEFAULT_SITEKEY


def grab_turnstile_token_once(sitekey: str) -> str:
    logs = []
    with Camoucat(
        headless=True,
        humanize=True,
        geoip=True,
        window=(1280, 800),
    ) as browser:
        page = browser.new_page()
        page.on(
            "console",
            lambda msg: logs.append(f"[console:{msg.type}] {msg.text}")
            if any(k in msg.text.lower() for k in ("turnstile", "error", "captcha", "challenge", "600"))
            else None,
        )

        try:
            page.goto(TARGET_URL, wait_until="domcontentloaded", timeout=60_000)
            print(f"loaded: {page.url} | title: {page.title()!r}", flush=True)

            # 1. Wait up to 10s for the site's own Turnstile to load
            has_turnstile = False
            try:
                page.wait_for_function("() => !!window.turnstile", timeout=10_000)
                has_turnstile = True
                print("native window.turnstile detected", flush=True)
            except Exception:
                print("native window.turnstile not found in 10s — injecting explicit widget", flush=True)

            # 2. If the page didn't mount Turnstile, inject it directly on cobalt.meowing.de
            if not has_turnstile:
                page.evaluate(
                    """(sitekey) => {
                        window.__tsToken = null;
                        const div = document.createElement('div');
                        div.id = 'injected-ts';
                        div.style.cssText = 'position:fixed;top:20px;left:20px;z-index:999999;background:#fff;padding:10px;';
                        document.body.appendChild(div);

                        const s = document.createElement('script');
                        s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
                        s.onload = () => {
                            window.turnstile.render('#injected-ts', {
                                sitekey,
                                callback: (tok) => { window.__tsToken = tok; },
                                'error-callback': (err) => { console.error('turnstile error-callback:', err); }
                            });
                        };
                        document.head.appendChild(s);
                    }""",
                    sitekey,
                )
                page.wait_for_function("() => !!window.turnstile", timeout=20_000)

            # 3. Poll for token (native or injected) and click checkbox if needed
            for i in range(45):
                token = page.evaluate(
                    """() => window.__tsToken || (window.turnstile && window.turnstile.getResponse ? window.turnstile.getResponse() : null)"""
                )
                if token:
                    return token

                if i in (6, 15, 25):
                    try:
                        iframe = page.locator("iframe[src*='challenges.cloudflare.com']").first
                        box = iframe.bounding_box(timeout=3_000)
                        if box:
                            click_x = box["x"] + 32
                            click_y = box["y"] + box["height"] / 2
                            print(f"clicking Turnstile iframe at ({click_x:.0f}, {click_y:.0f})", flush=True)
                            page.mouse.click(click_x, click_y)
                    except Exception as e:
                        print(f"checkbox click skipped: {e}", flush=True)

                time.sleep(1)

            raise RuntimeError("browser did not issue a token within 45s")

        except Exception:
            try:
                page.screenshot(path=SCREENSHOT_PATH)
                print(f"screenshot saved: {SCREENSHOT_PATH}", flush=True)
            except Exception:
                pass
            if logs:
                print("turnstile console logs:\n" + "\n".join(logs), flush=True)
            raise


def get_turnstile_token(max_attempts: int = 3) -> str:
    manual = os.environ.get("TURNSTILE_TOKEN")
    if manual:
        return manual

    sitekey = get_live_sitekey()
    print(f"using sitekey: {sitekey}", flush=True)

    last_err = None
    for attempt in range(1, max_attempts + 1):
        try:
            print(f"browser attempt {attempt}/{max_attempts}...", flush=True)
            return grab_turnstile_token_once(sitekey)
        except Exception as e:
            last_err = e
            print(f"attempt {attempt} failed: {e}", file=sys.stderr, flush=True)
            time.sleep(2)
    raise last_err


def main():
    token = get_turnstile_token()
    print(f"Turnstile token obtained (len={len(token)})", flush=True)

    sess_res = requests.post(
        f"{API_BASE}/session",
        headers={"cf-turnstile-response": token, "Accept": "application/json"},
        allow_redirects=False,
        timeout=20,
    )
    sess = sess_res.json()
    if not sess or not sess.get("token"):
        raise RuntimeError(f"session exchange failed (HTTP {sess_res.status_code}): {str(sess)[:300]}")

    raw_exp = int(sess["exp"])
    exp_ts = raw_exp if raw_exp > 1_000_000_000 else int(time.time()) + raw_exp
    print(f"session JWT obtained, exp={exp_ts}", flush=True)

    payload = {"token": sess["token"], "exp": exp_ts}

    auth_url = os.environ.get("RENDER_AUTH_URL")
    auth_secret = os.environ.get("RENDER_AUTH_SECRET")
    if auth_url and auth_secret:
        push = requests.post(
            auth_url,
            headers={"Content-Type": "application/json", "x-auth-secret": auth_secret},
            json=payload,
            timeout=30,
        )
        print(f"pushed JWT to {auth_url} -> HTTP {push.status_code}: {push.text[:200]}", flush=True)
        if not push.ok:
            sys.exit(1)
    else:
        print(json.dumps(payload), flush=True)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"FAILED: {exc}", file=sys.stderr, flush=True)
        sys.exit(1)
