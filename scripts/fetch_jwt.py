import json
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from camoucat.sync_api import Camoucat

API_BASE = "https://cobalt-api.meowing.de"
SITE_URL = "https://cobalt.meowing.de"
DEFAULT_SITEKEY = "0x4AAAAAABhzartpLFFY4gsC"

RENDER_AUTH_URL = os.environ.get(
    "RENDER_AUTH_URL", "https://ignore-cobalt-server.onrender.com/auth"
).strip()
RENDER_AUTH_SECRET = os.environ.get("RENDER_AUTH_SECRET", "").strip()

MAX_ATTEMPTS = 3
TOKEN_TIMEOUT_SEC = 55
ARTIFACT_DIR = Path("debug-artifacts")


def http_json(url: str, method: str = "GET", headers: dict | None = None, body: dict | None = None):
    req_headers = {"Accept": "application/json", "User-Agent": "Mozilla/5.0"}
    if headers:
        req_headers.update(headers)
    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        req_headers["Content-Type"] = "application/json"

    req = urllib.request.Request(url, data=data, headers=req_headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return resp.status, json.loads(raw) if raw.strip() else {}
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(raw)
        except Exception:
            parsed = {"raw": raw[:400]}
        return e.code, parsed


def fetch_live_sitekey() -> str:
    try:
        status, data = http_json(f"{API_BASE}/", method="GET")
        key = data.get("cobalt", {}).get("turnstileSitekey")
        if status == 200 and key:
            print(f"[1/4] Live sitekey verified: {key}")
            return key
    except Exception as e:
        print(f"[1/4] Warning: could not fetch live sitekey ({e}), using default.")
    return DEFAULT_SITEKEY


def save_debug_artifacts(page, attempt: int, reason: str):
    ARTIFACT_DIR.mkdir(parents=True, exist_ok=True)
    try:
        page.screenshot(path=str(ARTIFACT_DIR / f"attempt-{attempt}-failure.png"), full_page=True)
    except Exception as e:
        print(f"      Could not save screenshot: {e}")
    try:
        html = page.content()
        (ARTIFACT_DIR / f"attempt-{attempt}-failure.html").write_text(html, encoding="utf-8")
    except Exception as e:
        print(f"      Could not save HTML: {e}")
    (ARTIFACT_DIR / f"attempt-{attempt}-reason.txt").write_text(reason, encoding="utf-8")


def try_click_turnstile(page) -> bool:
    """Locate the Turnstile iframe and click its checkbox with humanized cursor motion."""
    iframe_selectors = [
        'iframe[src*="challenges.cloudflare.com"]',
        'iframe[title*="Cloudflare"]',
        'iframe[title*="security"]',
    ]
    for sel in iframe_selectors:
        loc = page.locator(sel).first
        try:
            if loc.count() > 0:
                box = loc.bounding_box(timeout=2000)
                if box and box["width"] > 0 and box["height"] > 0:
                    # Turnstile checkbox sits near the left side of the widget (~32px from left, vertically centered)
                    click_x = box["x"] + min(32, box["width"] * 0.15)
                    click_y = box["y"] + box["height"] / 2
                    print(f"      Clicking Turnstile iframe at ({click_x:.1f}, {click_y:.1f})")
                    page.mouse.click(click_x, click_y)
                    return True
        except Exception:
            continue

    # Fallback: click the outer turnstile container if iframe is inside closed shadow DOM
    container_selectors = [
        '[id*="turnstile"]',
        '[class*="turnstile"]',
        'div[data-sitekey]',
    ]
    for sel in container_selectors:
        loc = page.locator(sel).first
        try:
            if loc.count() > 0:
                box = loc.bounding_box(timeout=2000)
                if box and box["width"] > 0 and box["height"] > 0:
                    click_x = box["x"] + min(32, box["width"] * 0.15)
                    click_y = box["y"] + box["height"] / 2
                    print(f"      Clicking Turnstile container ({sel}) at ({click_x:.1f}, {click_y:.1f})")
                    page.mouse.click(click_x, click_y)
                    return True
        except Exception:
            continue

    return False


def get_turnstile_token_once(attempt: int) -> str:
    print(f"[2/4] Launching Camoucat virtual display (attempt {attempt}/{MAX_ATTEMPTS})...")
    with Camoucat(
        headless="virtual",
        humanize=True,
        geoip=True,
        exclude_addons=["UBO"],
        window=(1366, 768),
    ) as browser:
        page = browser.new_page()
        page.set_default_timeout(45000)

        print(f"      Navigating to {SITE_URL} ...")
        page.goto(SITE_URL, wait_until="domcontentloaded", timeout=60000)

        # Wait for Turnstile JS API to load
        try:
            page.wait_for_function("() => !!window.turnstile", timeout=30000)
        except Exception as e:
            save_debug_artifacts(page, attempt, f"window.turnstile never loaded: {e}")
            raise RuntimeError(f"window.turnstile did not load: {e}")

        print("      window.turnstile detected; polling for token...")
        clicked_at = set()
        start = time.time()

        while time.time() - start < TOKEN_TIMEOUT_SEC:
            elapsed = int(time.time() - start)
            token = page.evaluate(
                """() => {
                    try {
                        if (window.turnstile && typeof window.turnstile.getResponse === 'function') {
                            const t = window.turnstile.getResponse();
                            if (t) return t;
                        }
                    } catch (_) {}
                    const input = document.querySelector('input[name="cf-turnstile-response"]');
                    return input && input.value ? input.value : null;
                }"""
            )
            if token:
                print(f"[2/4] Turnstile token obtained in {elapsed}s (len={len(token)})")
                return token

            # If auto-solve hasn't finished after 7s, 18s, or 32s, click the checkbox
            if elapsed in (7, 18, 32) and elapsed not in clicked_at:
                clicked_at.add(elapsed)
                try_click_turnstile(page)

            time.sleep(1.0)

        save_debug_artifacts(page, attempt, "Timed out waiting for Turnstile token.")
        raise RuntimeError(f"Turnstile did not issue a token within {TOKEN_TIMEOUT_SEC}s")


def get_turnstile_token() -> str:
    last_err = None
    for attempt in range(1, MAX_ATTEMPTS + 1):
        try:
            return get_turnstile_token_once(attempt)
        except Exception as e:
            last_err = e
            print(f"      Attempt {attempt} failed: {e}")
            if attempt < MAX_ATTEMPTS:
                time.sleep(3)
    raise RuntimeError(f"All {MAX_ATTEMPTS} Camoucat attempts failed. Last error: {last_err}")


def exchange_for_session(turnstile_token: str) -> dict:
    print(f"[3/4] Exchanging Turnstile token at {API_BASE}/session ...")
    status, data = http_json(
        f"{API_BASE}/session",
        method="POST",
        headers={"cf-turnstile-response": turnstile_token},
    )
    if status != 200 or not data.get("token"):
        raise RuntimeError(f"Session exchange failed (HTTP {status}): {json.dumps(data)}")

    ttl = int(data.get("exp", 120))
    exp_ts = int(time.time()) + ttl
    print(f"[3/4] Session OK (ttl={ttl}s, exp={exp_ts})")
    return {"token": data["token"], "exp": exp_ts, "ttl": ttl}


def push_to_render(session: dict):
    if not RENDER_AUTH_SECRET:
        raise RuntimeError("RENDER_AUTH_SECRET environment variable is missing.")

    print(f"[4/4] Pushing JWT to {RENDER_AUTH_URL} ...")
    status, data = http_json(
        RENDER_AUTH_URL,
        method="POST",
        headers={"x-auth-secret": RENDER_AUTH_SECRET},
        body={"token": session["token"], "exp": session["exp"]},
    )
    if status < 200 or status >= 300:
        raise RuntimeError(f"Render push failed (HTTP {status}): {json.dumps(data)}")
    print(f"[4/4] Render push OK (HTTP {status}): {json.dumps(data)}")


def main():
    fetch_live_sitekey()
    turnstile_token = get_turnstile_token()
    session = exchange_for_session(turnstile_token)
    push_to_render(session)
    print("DONE: Fresh cobalt JWT delivered to Render.")


if __name__ == "__main__":
    try:
        main()
    except Exception as err:
        print(f"FATAL: {err}", file=sys.stderr)
        sys.exit(1)
