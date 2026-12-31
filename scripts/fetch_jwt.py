#!/usr/bin/env python3
"""
Cobalt JWT Farm — runs on GitHub Actions every 5 minutes.
Uses Camoucat (anti-detect Firefox) in virtual display mode to grab a
Turnstile token, exchange it for a Cobalt session JWT, and push to Render.
"""

import json
import os
import sys
import time
import requests
from camoucat.sync_api import Camoucat

API_BASE = "https://cobalt-api.meowing.de"
TARGET_URL = "https://cobalt.meowing.de"
SCREENSHOT_PATH = "turnstile-fail.png"


def grab_turnstile_token_once() -> str:
    logs = []
    # headless="virtual" runs headed Firefox inside a private Xvfb display
    with Camoucat(
        headless="virtual",
        humanize=True,
        geoip=True,
        os="windows",
        window=(1280, 800),
    ) as browser:
        page = browser.new_page()
        page.on(
            "console",
            lambda msg: logs.append(f"[browser] {msg.text}")
            if any(k in msg.text.lower() for k in ("turnstile", "error", "captcha", "challenge"))
            else None,
        )

        page.goto(TARGET_URL, wait_until="load", timeout=60_000)
        page.wait_for_function("() => !!window.turnstile", timeout=30_000)

        widget_info = page.evaluate(
            """() => {
                const el = document.getElementById('turnstile-widget');
                return { hasIframe: !!(el && el.querySelector('iframe')), bodyLen: document.body.innerHTML.length };
            }"""
        )
        print("widget state:", json.dumps(widget_info), flush=True)

        for i in range(45):
            token = page.evaluate("() => window.turnstile.getResponse()")
            if token:
                return token

            # If interactive checkbox is waiting, click the Turnstile iframe with humanize=True
            if i in (8, 18, 28):
                try:
                    iframe = page.locator("iframe[src*='challenges.cloudflare.com']").first
                    box = iframe.bounding_box(timeout=3_000)
                    if box:
                        # Click left-center where the Turnstile checkbox sits
                        click_x = box["x"] + 32
                        click_y = box["y"] + box["height"] / 2
                        print(f"clicking Turnstile iframe at ({click_x:.0f}, {click_y:.0f})", flush=True)
                        page.mouse.click(click_x, click_y)
                except Exception as e:
                    print(f"checkbox click skipped: {e}", flush=True)

            time.sleep(1)

        try:
            page.screenshot(path=SCREENSHOT_PATH)
            print(f"screenshot saved: {SCREENSHOT_PATH}", flush=True)
        except Exception:
            pass

        if logs:
            print("turnstile console logs:\n" + "\n".join(logs), flush=True)
        raise RuntimeError("browser did not issue a token within 45s")


def get_turnstile_token(max_attempts: int = 3) -> str:
    manual = os.environ.get("TURNSTILE_TOKEN")
    if manual:
        return manual

    last_err = None
    for attempt in range(1, max_attempts + 1):
        try:
            print(f"browser attempt {attempt}/{max_attempts}...", flush=True)
            return grab_turnstile_token_once()
        except Exception as e:
            last_err = e
            print(f"attempt {attempt} failed: {e}", file=sys.stderr, flush=True)
            time.sleep(2)
    raise last_err


def main():
    token = get_turnstile_token()
    print(f"Turnstile token obtained (len={len(token)})", flush=True)

    # Exchange Turnstile token for Cobalt session JWT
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
