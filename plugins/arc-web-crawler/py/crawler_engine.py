#!/usr/bin/env python3
"""
arc-web-crawler Python engine.

Open-source tiered web search, stealth fetcher, bot-shield/CAPTCHA verifier,
and structured HTML/PDF content analyzer for Arc Harness.

Protocol:
  Reads one JSON object from stdin: {"command": "search|fetch|analyze|crawl|investigate|index|tor|buried|doctor", "payload": {...}}
  Writes one JSON object to stdout: {"ok": true, ...} or {"ok": false, "code": "...", "error": "..."}
"""
from __future__ import annotations

import contextlib
import html as html_lib
import io
import ipaddress
import json
import logging
import os
import re
import socket
import sys
import time
from collections import deque
from pathlib import Path
from typing import Any
from html.parser import HTMLParser
from urllib.parse import parse_qs, quote, unquote, urljoin, urlparse

from instrumentation import run_browser_actions, summarize_network, validate_actions
from source_registry import SourceRegistry

# Keep stdout strictly reserved for the single JSON response line.
logging.basicConfig(stream=sys.stderr, level=logging.ERROR)
for _noisy in ("scrapling", "curl_cffi", "trafilatura", "htmldate", "courlan", "ddgs", "primp", "httpx", "urllib3"):
    logging.getLogger(_noisy).setLevel(logging.CRITICAL)

CACHE_DIR = Path.home() / ".arc" / "cache" / "arc-web-crawler"
COOKIE_FILE = CACHE_DIR / "cookies.json"
MAX_PDF_BYTES = 20 * 1024 * 1024
MAX_HTML_BYTES = 8 * 1024 * 1024
_ONION_HOST_RE = re.compile(r"^(?:[a-z2-7]{16}|[a-z2-7]{56})\.onion$")
_TOR_SOCKS_PORTS = (9050, 9150)


class CrawlerError(Exception):
    def __init__(self, message: str, code: str = "WEB_PROVIDER_ERROR") -> None:
        super().__init__(message)
        self.code = code


# ---------------------------------------------------------------------------
# SSRF & Public URL Validation
# ---------------------------------------------------------------------------

def _is_public_ip(ip_str: str) -> bool:
    try:
        addr = ipaddress.ip_address(ip_str.strip("[]"))
    except ValueError:
        return False
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
        addr = addr.ipv4_mapped
    return bool(
        addr.is_global
        and not addr.is_private
        and not addr.is_loopback
        and not addr.is_link_local
        and not addr.is_multicast
        and not addr.is_reserved
        and not addr.is_unspecified
    )


def tor_socks_endpoint() -> tuple[str, int] | None:
    override = str(os.environ.get("ARC_TOR_SOCKS") or "").strip()
    candidates: list[tuple[str, int]] = []
    if override:
        host, _, port_s = override.partition(":")
        if host and port_s.isdigit():
            candidates.append((host, int(port_s)))
    candidates.extend(("127.0.0.1", port) for port in _TOR_SOCKS_PORTS)
    for host, port in candidates:
        try:
            with socket.create_connection((host, port), timeout=0.4):
                return (host, port)
        except OSError:
            continue
    return None


def fetch_onion_via_tor(url: str, timeout_s: int = 45, max_chars: int = 40_000) -> dict[str, Any]:
    endpoint = tor_socks_endpoint()
    if endpoint is None:
        raise CrawlerError("Onion fetch requires a local Tor SOCKS listener on 127.0.0.1:9050 or :9150", "WEB_BLOCKED_URL")
    host, port = endpoint
    curl = "curl.exe" if os.name == "nt" else "curl"
    try:
        completed = __import__("subprocess").run(
            [curl, "-sS", "-L", "--max-time", str(max(5, min(120, timeout_s))), "--socks5-hostname", f"{host}:{port}", url],
            capture_output=True,
            timeout=max(8, min(130, timeout_s + 5)),
            check=False,
        )
    except Exception as exc:
        raise CrawlerError(f"Tor fetch failed: {exc}", "WEB_PROVIDER_ERROR") from exc
    if completed.returncode != 0:
        err = (completed.stderr or b"").decode("utf-8", "replace")[:400]
        raise CrawlerError(f"Tor fetch failed: {err or completed.returncode}", "WEB_PROVIDER_ERROR")
    raw = (completed.stdout or b"")[:MAX_HTML_BYTES]
    text = raw.decode("utf-8", "replace")
    plain = re.sub(r"(?is)<script[^>]*>.*?</script>|<style[^>]*>.*?</style>", " ", text)
    plain = re.sub(r"(?s)<[^>]+>", " ", plain)
    plain = re.sub(r"\s+", " ", plain).strip()
    return {
        "ok": True,
        "url": url,
        "final_url": url,
        "engine": "tor-socks",
        "torSocks": f"{host}:{port}",
        "content": plain[:max_chars],
        "truncated": len(plain) > max_chars,
        "taint": "untrusted_web",
    }


def validate_public_url(raw_url: str) -> str:
    if not isinstance(raw_url, str) or not raw_url.strip():
        raise CrawlerError("URL must be a non-empty string", "WEB_INVALID_URL")
    url = raw_url.strip()
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https"):
        raise CrawlerError(f"Unsupported URL scheme '{parsed.scheme}'; only http and https are allowed", "WEB_BLOCKED_URL")
    if not parsed.hostname:
        raise CrawlerError("URL must include a hostname", "WEB_INVALID_URL")
    if parsed.username or parsed.password:
        raise CrawlerError("URLs with embedded credentials are not allowed", "WEB_BLOCKED_URL")

    host = parsed.hostname.lower()
    if host in ("localhost", "localhost.localdomain") or host.endswith(".local") or host.endswith(".internal"):
        raise CrawlerError(f"Blocked non-public hostname '{host}'", "WEB_BLOCKED_URL")
    if host.endswith(".onion"):
        if not _ONION_HOST_RE.fullmatch(host):
            raise CrawlerError(f"Blocked malformed onion hostname '{host}'", "WEB_BLOCKED_URL")
        if tor_socks_endpoint() is None:
            raise CrawlerError("Onion fetch requires a local Tor SOCKS listener on 127.0.0.1:9050 or :9150", "WEB_BLOCKED_URL")
        return url

    # Reject non-public literal IPs immediately.
    try:
        ipaddress.ip_address(host.strip("[]"))
        if not _is_public_ip(host):
            raise CrawlerError(f"Blocked non-public IP address '{host}'", "WEB_BLOCKED_URL")
        return url
    except ValueError:
        pass

    # Resolve DNS and verify every returned IP is globally routable.
    try:
        infos = socket.getaddrinfo(host, parsed.port or (443 if parsed.scheme == "https" else 80), type=socket.SOCK_STREAM)
    except OSError as exc:
        raise CrawlerError(f"Failed to resolve hostname '{host}': {exc}", "WEB_PROVIDER_ERROR") from exc

    ips = {info[4][0] for info in infos if info and info[4]}
    if not ips:
        raise CrawlerError(f"Hostname '{host}' resolved to no addresses", "WEB_PROVIDER_ERROR")
    for ip in ips:
        if not _is_public_ip(ip):
            raise CrawlerError(f"Hostname '{host}' resolves to non-public IP '{ip}'", "WEB_BLOCKED_URL")
    return url


# ---------------------------------------------------------------------------
# Per-host Cookie Persistence (for verified bot-shield / CAPTCHA sessions)
# ---------------------------------------------------------------------------

def _env_on(name: str, default: str = "1") -> bool:
    return os.environ.get(name, default).strip().lower() not in ("0", "false", "no", "off")


def _cookies_enabled() -> bool:
    return _env_on("ARC_COOKIE_CACHE")


def _host_of(url: str) -> str:
    return (urlparse(str(url or "")).hostname or "").lower()


def _load_cookie_store() -> dict[str, dict[str, str]]:
    if not _cookies_enabled():
        return {}
    try:
        if COOKIE_FILE.exists():
            data = json.loads(COOKIE_FILE.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return data
    except Exception:
        pass
    return {}


def _save_host_cookies(url: str, cookies: Any) -> None:
    host = (urlparse(url).hostname or "").lower()
    if not _cookies_enabled() or not host or not cookies:
        return
    cookie_map: dict[str, str] = {}
    if isinstance(cookies, dict):
        for k, v in cookies.items():
            if isinstance(k, str) and v is not None:
                cookie_map[k] = str(v)
    elif isinstance(cookies, (list, tuple)):
        for item in cookies:
            if isinstance(item, dict) and item.get("name") and item.get("value") is not None:
                cookie_map[str(item["name"])] = str(item["value"])
    if not cookie_map:
        return
    try:
        CACHE_DIR.mkdir(parents=True, exist_ok=True)
        store = _load_cookie_store()
        existing = store.get(host, {})
        if not isinstance(existing, dict):
            existing = {}
        existing.update(cookie_map)
        store[host] = existing
        COOKIE_FILE.write_text(json.dumps(store, ensure_ascii=False, indent=2), encoding="utf-8")
    except Exception:
        pass


def _get_host_cookies(url: str) -> dict[str, str]:
    host = (urlparse(url).hostname or "").lower()
    if not host:
        return {}
    store = _load_cookie_store()
    val = store.get(host)
    return val if isinstance(val, dict) else {}


def _clear_host_cookies(url: str) -> int:
    host = _host_of(url)
    if not host:
        return 0
    try:
        store = _load_cookie_store()
        removed = store.pop(host, None)
        if removed is None:
            return 0
        CACHE_DIR.mkdir(parents=True, exist_ok=True)
        COOKIE_FILE.write_text(json.dumps(store, ensure_ascii=False, indent=2), encoding="utf-8")
        return len(removed) if isinstance(removed, dict) else 0
    except Exception:
        return 0


def _is_cert_error(exc: BaseException) -> bool:
    msg = str(exc).lower()
    if "(51)" in msg or "subject name" in msg or "hostname" in msg or "expired" in msg or "not yet valid" in msg:
        return False
    return ("(60)" in msg or "self signed" in msg or "self-signed" in msg or "unable to get local issuer" in msg
            or "unable to verify the first certificate" in msg or "certificate chain" in msg)


def _tls_verify_default() -> Any:
    ca_bundle = os.environ.get("ARC_CA_BUNDLE", "").strip()
    return ca_bundle if ca_bundle and os.path.exists(ca_bundle) else True


_ROBOTS_CACHE: dict[str, Any] = {}


def _robots_allowed(url: str, relaxed_hosts: set[str] | frozenset[str] = frozenset()) -> bool | None:
    import urllib.robotparser
    pr = urlparse(url)
    host = (pr.hostname or "").lower()
    key = f"{pr.scheme}://{pr.netloc}".lower()
    if key not in _ROBOTS_CACHE:
        rp = None
        try:
            from curl_cffi import requests as cffi_requests
            robots_url = f"{pr.scheme}://{pr.netloc}/robots.txt"
            verify: Any = _tls_verify_default()
            r = None
            for _hop in range(2):
                validate_public_url(robots_url)
                r = cffi_requests.get(robots_url, impersonate="chrome", timeout=8, allow_redirects=False, verify=verify)
                if r.status_code in (301, 302, 303, 307, 308):
                    nxt = urljoin(robots_url, str(r.headers.get("location") or "").strip())
                    if (urlparse(nxt).hostname or "").lower() != host:
                        r = None
                        break
                    robots_url = nxt
                    r = None
                    continue
                break
            if r is not None and r.status_code == 200 and "<html" not in (r.text or "")[:300].lower():
                rp = urllib.robotparser.RobotFileParser()
                rp.parse((r.text or "").splitlines())
        except Exception:
            rp = None
        _ROBOTS_CACHE[key] = rp
    rp = _ROBOTS_CACHE[key]
    return None if rp is None else bool(rp.can_fetch("*", url))


# ---------------------------------------------------------------------------
# Bot-Shield & CAPTCHA Verifier / Classifier
# ---------------------------------------------------------------------------

def _visible_text_sample(html: str) -> str:
    if not html:
        return ""
    cleaned = re.sub(r"<(script|style|noscript|svg)[^>]*>.*?</\1>", " ", html, flags=re.I | re.S)
    cleaned = re.sub(r"<[^>]+>", " ", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned


def detect_challenge(status_code: int, headers: dict[str, str], html: str) -> dict[str, Any]:
    """
    Classify anti-bot shields, JS interstitials, and CAPTCHA walls.
    Returns:
      {detected: bool, vendor: str, kind: str, solvable_auto: bool, reason: str}
    """
    hdrs = {str(k).lower(): str(v).lower() for k, v in (headers or {}).items()}
    low_html = (html or "")[:60_000].lower()
    vis = _visible_text_sample(html or "")
    vis_len = len(vis)
    title_match = re.search(r"<title[^>]*>(.*?)</title>", low_html, flags=re.S)
    title = re.sub(r"\s+", " ", title_match.group(1)).strip() if title_match else ""

    # 1. Cloudflare Managed Challenge / Turnstile / Interstitial
    cf_mitigated = hdrs.get("cf-mitigated", "")
    vis_low = vis.lower()
    cf_html_markers = (
        "/cdn-cgi/challenge-platform",
        "_cf_chl_opt",
        "cf-turnstile",
        "challenges.cloudflare.com/turnstile",
    )
    cf_active_text_markers = (
        "just a moment...",
        "checking your browser before accessing",
        "attention required! | cloudflare",
        "verify you are human by completing the action below",
        "enable javascript and cookies to continue",
    )
    has_cf_active_text = any(m in title or m in vis_low for m in cf_active_text_markers)
    has_cf_html = any(m in low_html for m in cf_html_markers)
    if (
        (cf_mitigated == "challenge" and status_code != 200)
        or has_cf_active_text
        or (status_code in (403, 429, 503) and has_cf_html)
        or (status_code == 200 and "cf-turnstile" in low_html and vis_len < 300 and "bypassed" not in vis_low)
    ):
        kind = "turnstile" if ("turnstile" in low_html or "verify you are human" in vis_low) else "js_interstitial"
        return {
            "detected": True,
            "vendor": "cloudflare",
            "kind": kind,
            "solvable_auto": True,
            "reason": f"Cloudflare {kind} detected (HTTP {status_code})",
        }

    # 2. DataDome
    if (
        "x-datadome" in hdrs
        or "geo.captcha-delivery.com" in low_html
        or ("datadome" in low_html and (status_code in (403, 429) or vis_len < 1000))
    ):
        return {
            "detected": True,
            "vendor": "datadome",
            "kind": "captcha",
            "solvable_auto": False,
            "reason": f"DataDome challenge detected (HTTP {status_code})",
        }

    # 3. PerimeterX / HUMAN Security
    if (
        "px-captcha" in low_html
        or ("perimeterx" in low_html and (status_code in (403, 429) or vis_len < 1000))
        or ("press & hold" in low_html and "human" in low_html and vis_len < 1000)
    ):
        return {
            "detected": True,
            "vendor": "perimeterx",
            "kind": "captcha",
            "solvable_auto": False,
            "reason": f"PerimeterX/HUMAN challenge detected (HTTP {status_code})",
        }

    # 4. AWS WAF
    if (
        "awswafcookiedomainlist" in low_html
        or "token.awswaf.com" in low_html
        or ("aws-waf" in low_html and status_code in (202, 403, 405))
    ):
        return {
            "detected": True,
            "vendor": "aws_waf",
            "kind": "js_interstitial",
            "solvable_auto": True,
            "reason": f"AWS WAF challenge detected (HTTP {status_code})",
        }

    # 5. Akamai Bot Manager
    if status_code in (403, 429) and (
        "edgesuite.net" in low_html
        or "akamaighost" in hdrs.get("server", "")
        or ("access denied" in title and "reference #" in low_html)
    ):
        return {
            "detected": True,
            "vendor": "akamai",
            "kind": "waf_block",
            "solvable_auto": True,
            "reason": f"Akamai WAF block detected (HTTP {status_code})",
        }

    # 6. Blocking reCAPTCHA / hCaptcha gate (avoid false positives on normal pages with embedded forms)
    is_gate_page = (
        status_code in (403, 429, 503)
        or vis_len < 700
        or any(w in title for w in ("captcha", "robot", "human", "verify", "blocked", "access denied", "security check"))
    )
    if is_gate_page and ("google.com/recaptcha" in low_html or "g-recaptcha" in low_html):
        return {
            "detected": True,
            "vendor": "recaptcha",
            "kind": "captcha",
            "solvable_auto": False,
            "reason": f"reCAPTCHA verification wall detected (HTTP {status_code})",
        }
    if is_gate_page and ("hcaptcha.com" in low_html or "h-captcha" in low_html):
        return {
            "detected": True,
            "vendor": "hcaptcha",
            "kind": "captcha",
            "solvable_auto": False,
            "reason": f"hCaptcha verification wall detected (HTTP {status_code})",
        }

    # 7. JS-required / SPA empty shell
    js_shell_markers = (
        "enable javascript",
        "you need to enable javascript",
        "javascript is required",
        "please turn javascript on",
        "browser does not support javascript",
    )
    if status_code == 200 and vis_len < 220 and "<script" in low_html and (
        any(m in low_html for m in js_shell_markers)
        or ("<div id=\"root\"" in low_html or "<div id=\"app\"" in low_html or "__next_data__" in low_html)
    ):
        return {
            "detected": True,
            "vendor": "spa_js",
            "kind": "js_render_required",
            "solvable_auto": True,
            "reason": "JavaScript-rendered SPA shell detected with minimal static text",
        }

    # 8. Generic bot-shield HTTP block
    if status_code in (403, 429, 503, 520, 521, 522) and vis_len < 1500:
        return {
            "detected": True,
            "vendor": "waf",
            "kind": "http_block",
            "solvable_auto": True,
            "reason": f"HTTP {status_code} potential bot-shield block",
        }

    return {
        "detected": False,
        "vendor": "none",
        "kind": "none",
        "solvable_auto": False,
        "reason": "",
    }


# ---------------------------------------------------------------------------
# Paywall Detection & Open-Access Resolution
# ---------------------------------------------------------------------------

_PAYWALL_VENDOR_MARKERS = (
    ("piano.io", "piano"),
    ("tinypass.com", "tinypass"),
    ("pressreader.com", "pressreader"),
    ("storychief", "storychief"),
    ("divi paywall", "divi"),
    ("blogfoster", "blogfoster"),
    ("subscribeto", "subscribeto"),
    ("memberful", "memberful"),
    ("supercast", "supercast"),
)

_PAYWALL_TEXT_MARKERS = (
    "subscribe to continue reading",
    "subscribe to read",
    "subscribe to unlock",
    "sign in to continue reading",
    "sign in to read",
    "this article is for subscribers",
    "this article is for subscribers only",
    "create a free account to continue",
    "you've reached your limit of free articles",
    "you have reached your limit of free articles",
    "your free article limit",
    "membership required",
    "to keep reading",
    "become a subscriber",
)


def detect_paywall(status_code: int, headers: dict[str, str], html: str) -> dict[str, Any]:
    """Classify paywalled/metered content.

    Returns:
      {detected, vendor, kind, metered, reason}
    """
    result: dict[str, Any] = {"detected": False, "vendor": "none", "kind": "none", "metered": False, "reason": ""}
    if not html:
        return result
    low = html[:200_000].lower()
    vis = _visible_text_sample(html or "")
    vis_len = len(vis)
    vis_low = vis.lower()

    # 1. Structured signal: NewsArticle/PsychiatricIntervention isAccessibleForFree=false
    jsonld_paywall = bool(re.search(r'"isaccessibleforfree"\s*:\s*false', low))

    # 2. Paywall container classes / ids
    container_hit = bool(re.search(
        r'class="[^"]*\b(paywall|subscriber[-_]only|metered[-_]content|soft[-_]paywall|premium[-_]content)\b[^"]*"',
        low,
    )) or bool(re.search(r'id="[^"]*\b(paywall|subscriber[-_]only)\b[^"]*"', low))

    # 3. Vendor scripts
    vendor = next((v for k, v in _PAYWALL_VENDOR_MARKERS if k in low), "none")

    # 4. Visible text markers
    text_hit = any(m in vis_low for m in _PAYWALL_TEXT_MARKERS)
    metered = "reached your limit" in vis_low or "free article" in vis_low or "metered" in vis_low

    if jsonld_paywall or text_hit or (container_hit and vis_len < 3000):
        result.update(
            detected=True,
            vendor=vendor if vendor != "none" else "generic",
            kind="paywall",
            metered=metered,
            reason="Paywall markers detected in page",
        )
    return result


def _extract_doi(html: str, url: str) -> str:
    """Pull a DOI from citation meta tags, doi.org links, or the URL."""
    if not html:
        return ""
    m = re.search(r'<meta[^>]+(?:name|property)="(?:citation_doi|doi)"[^>]+content="([^"]+)"', html, re.I)
    if m:
        return unquote(m.group(1).strip().rstrip("/"))
    m = re.search(r'https?://(?:dx\.)?doi\.org/(10\.\d{4,9}/[^\s"\'<>]+)', html, re.I)
    if m:
        return unquote(m.group(1).strip().rstrip("/"))
    m = re.search(r'/doi/(10\.\d{4,9}/[^\s?&#]+)', html, re.I)
    if m:
        return m.group(1).strip().rstrip("/")
    m = re.search(r'doi\.org/(10\.\d{4,9}/[^\s?&#]+)', url, re.I)
    if m:
        return m.group(1).strip().rstrip("/")
    return ""


def _extract_pmcid(html: str) -> str:
    m = re.search(r'(?:pmc|pmid)[=:]?\s*(PMC\d+)', html, re.I)
    if m:
        return m.group(1).upper()
    m = re.search(r'<meta[^>]+(?:name|property)="citation_pmid"[^>]+content="(\d+)"', html, re.I)
    if m:
        return f"PMC{m.group(1)}"  # not strictly accurate; kept as fallback
    return ""


def _extract_arxiv_id(html: str, url: str) -> str:
    m = re.search(r'arxiv\.org/(?:abs|pdf)/([0-9]{4}\.[0-9]{4,5}(?:v\d+)?)', html + " " + url, re.I)
    if m:
        return m.group(1)
    m = re.search(r'<meta[^>]+(?:name|property)="citation_arxiv_id"[^>]+content="([^"]+)"', html, re.I)
    if m:
        return m.group(1).strip()
    return ""


def _extract_patent_number(html: str, url: str) -> str:
    """Extract a publication/patent number (US/EP/WO formats) from html or url."""
    blob = html + " " + url
    m = re.search(r'\b(US[\s_\-]?(\d{7,11}|\d{1,2}[,\s]\d{3}[,\s]\d{3})|EP[\s_\-]?\d{7,8}|WO[\s_\-]?\d{4,}/\d+)\b', blob, re.I)
    if m:
        return re.sub(r'[\s_\-]', '', m.group(1), flags=re.I).upper()
    return ""


def _wayback_snapshot(url: str) -> str | None:
    import httpx

    try:
        resp = httpx.get(
            "https://archive.org/wayback/available",
            params={"url": url},
            timeout=12,
            headers={"User-Agent": "arc-web-crawler/0.7"},
        )
        if resp.status_code == 200:
            snap = (resp.json().get("archived_snapshots") or {}).get("closest") or {}
            if snap.get("available") and snap.get("url"):
                return str(snap["url"])
    except Exception:
        pass
    return None


def _resolve_open_access(url: str, html: str) -> dict[str, str] | None:
    """Resolve a legally free copy of a paywalled resource.

    Sources tried in order: DOI via Unpaywall, OpenAlex, arXiv, PubMed Central,
    patent portals, Wayback Machine snapshot. Never bypasses access controls.
    """
    email = os.environ.get("ARC_UNPAYWALL_EMAIL", "").strip()
    import httpx

    # 1. DOI -> Unpaywall, only with the contact address its API requires.
    doi = _extract_doi(html, url)
    if doi and email:
        try:
            resp = httpx.get(
                f"https://api.unpaywall.org/v2/{doi}",
                params={"email": email},
                timeout=12,
                headers={"User-Agent": "arc-web-crawler/0.7"},
            )
            if resp.status_code == 200:
                data = resp.json()
                loc = data.get("best_oa_location") or {}
                for key in ("url_for_pdf", "url_for_landing_page", "url"):
                    u = str(loc.get(key) or "").strip()
                    if u and u.startswith("http"):
                        return {"url": u, "source": "unpaywall"}
                # Fall back to any OA location
                for loc_item in data.get("oa_locations") or []:
                    for key in ("url_for_pdf", "url_for_landing_page", "url"):
                        u = str(loc_item.get(key) or "").strip()
                        if u and u.startswith("http"):
                            return {"url": u, "source": "unpaywall"}
        except Exception:
            pass

    # 2. DOI -> OpenAlex
    if doi:
        try:
            resp = httpx.get(
                f"https://api.openalex.org/works/https://doi.org/{doi}",
                timeout=12,
                headers={"User-Agent": "arc-web-crawler/0.7"},
            )
            if resp.status_code == 200:
                data = resp.json()
                loc = data.get("best_oa_location") or {}
                for key in ("pdf_url", "landing_page_url", "url"):
                    u = str(loc.get(key) or "").strip()
                    if u and u.startswith("http"):
                        return {"url": u, "source": "openalex"}
        except Exception:
            pass

    # 3. arXiv ID
    arxiv_id = _extract_arxiv_id(html, url)
    if arxiv_id:
        return {"url": f"https://arxiv.org/abs/{arxiv_id}", "source": "arxiv"}

    # 4. PubMed Central ID
    pmcid = _extract_pmcid(html)
    if pmcid:
        return {"url": f"https://www.ncbi.nlm.nih.gov/pmc/articles/{pmcid}/", "source": "pmc"}

    # 5. Patent number -> Google Patents (public)
    pat = _extract_patent_number(html, url)
    if pat:
        return {"url": f"https://patents.google.com/patent/{pat}/en", "source": "google_patents"}

    # 6. Universal Wayback snapshot
    snap = _wayback_snapshot(url)
    if snap:
        return {"url": snap, "source": "wayback"}

    return None


# ---------------------------------------------------------------------------
# Response Extraction & Content Analyzer (HTML / PDF / JSON / Plaintext)
# ---------------------------------------------------------------------------

def _extract_pdf(raw_bytes: bytes, max_chars: int) -> dict[str, Any]:
    import pymupdf as fitz  # PyMuPDF

    if len(raw_bytes) > MAX_PDF_BYTES:
        raise CrawlerError(f"PDF exceeds maximum size of {MAX_PDF_BYTES} bytes", "WEB_FETCH_TOO_LARGE")

    doc = fitz.open(stream=raw_bytes, filetype="pdf")
    try:
        meta_raw = doc.metadata or {}
        pages_text: list[str] = []
        total_len = 0
        truncated = False
        for i, page in enumerate(doc):
            txt = page.get_text("text").strip()
            if txt:
                chunk = f"## Page {i + 1}\n\n{txt}"
                if total_len + len(chunk) > max_chars:
                    remaining = max(0, max_chars - total_len)
                    if remaining > 0:
                        pages_text.append(chunk[:remaining])
                    truncated = True
                    break
                pages_text.append(chunk)
                total_len += len(chunk) + 2
        markdown = "\n\n".join(pages_text)
        return {
            "content_type": "application/pdf",
            "markdown": markdown,
            "text": markdown,
            "truncated": truncated,
            "metadata": {
                "title": (meta_raw.get("title") or "").strip(),
                "author": (meta_raw.get("author") or "").strip(),
                "date": (meta_raw.get("creationDate") or "").strip(),
                "pages": len(doc),
            },
            "headings": [f"Page {i + 1}" for i in range(min(len(doc), 30))],
            "links": [],
            "json_ld": [],
            "tables_count": 0,
            "word_count": len(markdown.split()),
        }
    finally:
        doc.close()


def _extract_html_analysis(
    html: str,
    final_url: str,
    max_chars: int = 40_000,
    selector: str = "",
    include_links: bool = True,
) -> dict[str, Any]:
    from bs4 import BeautifulSoup
    from markdownify import markdownify as md_convert
    import trafilatura

    if len(html) > MAX_HTML_BYTES:
        html = html[:MAX_HTML_BYTES]

    soup = BeautifulSoup(html, "lxml")

    # Metadata extraction (Trafilatura + HTML meta fallback)
    meta: dict[str, Any] = {}
    try:
        tmeta = trafilatura.extract_metadata(html, default_url=final_url)
        if tmeta:
            for key, attr in (
                ("title", "title"),
                ("author", "author"),
                ("date", "date"),
                ("site_name", "sitename"),
                ("description", "description"),
                ("language", "language"),
            ):
                val = getattr(tmeta, attr, None)
                if isinstance(val, str) and val.strip():
                    meta[key] = val.strip()
    except Exception:
        pass

    if not meta.get("title") and soup.title and soup.title.string:
        meta["title"] = soup.title.string.strip()
    if not meta.get("description"):
        desc_tag = soup.find("meta", attrs={"name": "description"}) or soup.find("meta", attrs={"property": "og:description"})
        if desc_tag and desc_tag.get("content"):
            meta["description"] = str(desc_tag.get("content")).strip()
    canon_tag = soup.find("link", attrs={"rel": "canonical"})
    if canon_tag and canon_tag.get("href"):
        meta["canonical_url"] = urljoin(final_url, str(canon_tag.get("href")).strip())

    # Headings outline
    headings: list[str] = []
    for h in soup.find_all(["h1", "h2", "h3"]):
        txt = re.sub(r"\s+", " ", h.get_text(" ", strip=True)).strip()
        if txt and len(headings) < 40:
            headings.append(f"{h.name}: {txt[:160]}")

    # JSON-LD structured data
    json_ld: list[Any] = []
    for script in soup.find_all("script", attrs={"type": "application/ld+json"}):
        raw_json = (script.string or script.get_text() or "").strip()
        if not raw_json or len(json_ld) >= 5:
            continue
        try:
            json_ld.append(json.loads(raw_json))
        except Exception:
            pass

    tables_count = len(soup.find_all("table"))

    # Links extraction
    links: list[dict[str, str]] = []
    if include_links:
        seen_links: set[str] = set()
        for a in soup.find_all("a", href=True):
            href = str(a.get("href") or "").strip()
            if not href or href.startswith(("#", "javascript:", "mailto:", "tel:")):
                continue
            abs_url = urljoin(final_url, href)
            parsed = urlparse(abs_url)
            if parsed.scheme not in ("http", "https"):
                continue
            clean_url = abs_url.split("#")[0]
            if clean_url in seen_links:
                continue
            seen_links.add(clean_url)
            label = re.sub(r"\s+", " ", a.get_text(" ", strip=True)).strip()[:120]
            links.append({"url": clean_url, "text": label})
            if len(links) >= 50:
                break

    # Optional CSS selector extraction using Scrapling Selector
    selector_matches: list[str] = []
    if selector and selector.strip():
        try:
            from scrapling.parser import Selector
            sel = Selector(html, url=final_url)
            for node in sel.css(selector.strip())[:50]:
                txt = re.sub(r"\s+", " ", node.get_all_text(separator=" ", strip=True)).strip()
                if txt:
                    selector_matches.append(txt[:2000])
        except Exception as exc:
            selector_matches.append(f"[selector error: {exc}]")

    # Main content Markdown: Trafilatura primary, BeautifulSoup+markdownify fallback for docs/apps
    traf_md = ""
    try:
        traf_md = trafilatura.extract(
            html,
            url=final_url,
            output_format="markdown",
            include_links=True,
            include_tables=True,
            include_formatting=True,
            favor_recall=True,
        ) or ""
    except Exception:
        traf_md = ""

    # Compute cleaned soup markdown as fallback when trafilatura strips too much (e.g., SPAs, tables, docs)
    soup_copy = BeautifulSoup(html, "lxml")
    for tag in soup_copy(["script", "style", "noscript", "svg", "iframe", "template"]):
        tag.decompose()
    main_container = soup_copy.find("main") or soup_copy.find("article") or soup_copy.body or soup_copy
    visible_plain = re.sub(r"\s+", " ", main_container.get_text(" ", strip=True)).strip()

    chosen_md = traf_md.strip()
    if len(chosen_md) < max(200, int(len(visible_plain) * 0.25)):
        try:
            bs_md = md_convert(str(main_container), heading_style="ATX", strip=["script", "style"]).strip()
            bs_md = re.sub(r"\n{3,}", "\n\n", bs_md)
            if len(bs_md) > len(chosen_md):
                chosen_md = bs_md
        except Exception:
            if not chosen_md:
                chosen_md = visible_plain

    # Post-process Markdown for clean UI rendering: remove empty image links,
    # resolve relative markdown links, and normalize vertical whitespace.
    chosen_md = re.sub(r"!\[\s*\]\([^)]*\)", "", chosen_md)
    def _resolve_md_link(m: re.Match[str]) -> str:
        prefix, label, href = m.group(1), m.group(2), m.group(3).strip()
        if not href or href.startswith(("#", "http://", "https://", "mailto:", "data:")):
            return m.group(0)
        return f"{prefix}[{label}]({urljoin(final_url, href)})"
    chosen_md = re.sub(r"(!?)\[([^\]]*)\]\(([^)\s]+)\)", _resolve_md_link, chosen_md)
    chosen_md = re.sub(r"[ \t]+\n", "\n", chosen_md)
    chosen_md = re.sub(r"\n{3,}", "\n\n", chosen_md).strip()

    truncated = len(chosen_md) > max_chars
    if truncated:
        chosen_md = chosen_md[:max_chars]

    result: dict[str, Any] = {
        "content_type": "text/html",
        "markdown": chosen_md,
        "text": chosen_md,
        "truncated": truncated,
        "metadata": meta,
        "headings": headings,
        "links": links,
        "json_ld": json_ld,
        "tables_count": tables_count,
        "word_count": len(chosen_md.split()),
    }
    if selector:
        result["selector"] = selector
        result["selector_matches"] = selector_matches
    return result


# ---------------------------------------------------------------------------
# 3-Tier Adaptive Stealth Fetcher & CAPTCHA Verifier
# ---------------------------------------------------------------------------

def _scrapling_resp_to_dict(resp: Any, fallback_url: str) -> dict[str, Any]:
    status = int(getattr(resp, "status", 200) or 200)
    final_url = str(getattr(resp, "url", "") or fallback_url)
    headers_raw = getattr(resp, "headers", None) or {}
    headers = {str(k).lower(): str(v) for k, v in dict(headers_raw).items()}
    cookies = getattr(resp, "cookies", None)
    body = getattr(resp, "body", b"")
    if isinstance(body, str):
        raw_bytes = body.encode("utf-8", errors="replace")
        html = body
    else:
        raw_bytes = bytes(body or b"")
        html = str(getattr(resp, "html_content", "") or raw_bytes.decode("utf-8", errors="replace"))
    return {
        "status_code": status,
        "final_url": final_url,
        "headers": headers,
        "cookies": cookies,
        "raw_bytes": raw_bytes,
        "html": html,
    }


def _fetch_tier1_http(url: str, timeout_s: int) -> dict[str, Any]:
    from curl_cffi import requests as cffi_requests

    headers = {
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,application/pdf;q=0.8,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        "Upgrade-Insecure-Requests": "1",
    }
    current_url = url
    max_hops = 6
    resp = None
    for _ in range(max_hops + 1):
        validate_public_url(current_url)
        cached = _get_host_cookies(current_url)
        resp = cffi_requests.get(
            current_url,
            impersonate="chrome",
            headers=headers,
            cookies=cached or None,
            allow_redirects=False,
            timeout=min(max(5, timeout_s), 25),
        )
        if resp.status_code in (301, 302, 303, 307, 308):
            loc = resp.headers.get("location") or resp.headers.get("Location")
            if not loc:
                break
            current_url = urljoin(current_url, str(loc).strip())
            continue
        break
    else:
        raise CrawlerError(f"Exceeded maximum of {max_hops} redirects", "WEB_REDIRECT_BLOCKED")

    assert resp is not None
    raw_bytes = bytes(resp.content or b"")
    resp_headers = {str(k).lower(): str(v) for k, v in dict(resp.headers).items()}
    ctype = resp_headers.get("content-type", "")
    is_binary = "application/pdf" in ctype or raw_bytes[:5] == b"%PDF-"
    html = "" if is_binary else (resp.text if isinstance(resp.text, str) else raw_bytes.decode("utf-8", errors="replace"))
    cookies_dict = dict(resp.cookies.items()) if hasattr(resp, "cookies") and resp.cookies else None
    return {
        "status_code": int(resp.status_code),
        "final_url": current_url,
        "headers": resp_headers,
        "cookies": cookies_dict,
        "raw_bytes": raw_bytes,
        "html": html,
    }


def _auto_click_challenge(page: Any, max_wait_s: float = 25.0) -> dict[str, Any]:
    """Click through a bot-shield challenge widget in the visible page.

    Tries, in order: the cross-origin Turnstile iframe checkbox, same-origin
    challenge form inputs/widgets, and the widget bounding-box centre. Waits
    until the challenge clears or the deadline passes. Returns telemetry
    ``{"clicked": int, "cleared": bool}``. Never raises.
    """
    telemetry = {"clicked": 0, "cleared": False}
    deadline = time.monotonic() + max(5.0, float(max_wait_s))
    while time.monotonic() < deadline:
        try:
            content = page.content()
        except Exception:
            content = ""
        try:
            if not detect_challenge(200, {}, content)["detected"]:
                telemetry["cleared"] = True
                break
        except Exception:
            pass
        clicked_here = False
        # 1. Cross-origin Turnstile / challenge iframe (challenges.cloudflare.com)
        try:
            for frame in page.frames:
                furl = str(frame.url or "").lower()
                if "challenges.cloudflare.com" in furl or "turnstile" in furl:
                    try:
                        cb = frame.locator('input[type="checkbox"]').first
                        if cb.count() and cb.is_visible():
                            cb.click(timeout=2000, force=True)
                            telemetry["clicked"] += 1
                            clicked_here = True
                    except Exception:
                        pass
        except Exception:
            pass
        # 2. Same-origin challenge form inputs / widgets
        if not clicked_here:
            for sel in (
                'input[type="checkbox"]',
                'label.ctp-checkbox-label',
                '.cf-turnstile',
                '#challenge-stage input',
                '[data-sitekey]',
                '.g-recaptcha',
            ):
                try:
                    el = page.locator(sel).first
                    if el.count() and el.is_visible(timeout=600):
                        el.click(timeout=2000, force=True)
                        telemetry["clicked"] += 1
                        clicked_here = True
                        break
                except Exception:
                    continue
        # 3. Bounding-box centre click of the challenge widget
        if not clicked_here:
            try:
                box = page.locator(
                    '.cf-turnstile, iframe[src*="challenge"], [data-sitekey], .g-recaptcha'
                ).first.bounding_box()
                if box and box.get("width", 0) > 0 and box.get("height", 0) > 0:
                    page.mouse.click(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
                    telemetry["clicked"] += 1
                    clicked_here = True
            except Exception:
                pass
        page.wait_for_timeout(1500)
    return telemetry


def _fetch_tier2_stealth(
    url: str,
    timeout_s: int,
    solve_cloudflare: bool = True,
    headless: bool = True,
    interactive_wait_s: int = 0,
    auto_click: bool = False,
    page_action_fn: Any = None,
) -> dict[str, Any]:
    from scrapling.fetchers import StealthyFetcher

    def _wait_interactive(page: Any) -> Any:
        # Poll up to interactive_wait_s until CAPTCHA / challenge clears in visible browser.
        deadline_t = time.monotonic() + max(15, interactive_wait_s)
        while time.monotonic() < deadline_t:
            try:
                content = page.content()
                chk = detect_challenge(200, {}, content)
                if not chk["detected"]:
                    break
            except Exception:
                pass
            page.wait_for_timeout(1500)
        return page

    # Keep per-step Playwright timeout bounded (20-30s) so solve_cloudflare retries promptly.
    step_timeout_ms = int(min(max(18, timeout_s // 2), 30) * 1000)
    kwargs: dict[str, Any] = {
        "headless": headless,
        "solve_cloudflare": solve_cloudflare,
        "network_idle": False,
        "wait": 600,
        "google_search": True,
        "timeout": step_timeout_ms,
    }
    if page_action_fn is not None:
        kwargs["page_action"] = page_action_fn
    elif not headless and interactive_wait_s > 0:
        kwargs["page_action"] = _wait_interactive
        kwargs["timeout"] = int(max(110, interactive_wait_s + 20) * 1000)

    with contextlib.redirect_stdout(sys.stderr):
        resp = StealthyFetcher.fetch(url, **kwargs)
    data = _scrapling_resp_to_dict(resp, url)
    _save_host_cookies(data["final_url"], data.get("cookies"))

    # CAPTCHA override: auto-click the challenge widget and re-read the page.
    click_telemetry = {"clicked": 0, "cleared": False}
    if auto_click and getattr(resp, "page", None) is not None:
        try:
            click_telemetry = _auto_click_challenge(resp.page, max_wait_s=min(25, max(8, timeout_s // 2)))
            try:
                data["html"] = str(resp.page.content() or data["html"])
            except Exception:
                pass
            try:
                data["status_code"] = int(getattr(resp, "status", data["status_code"]) or data["status_code"])
            except Exception:
                pass
        except Exception:
            click_telemetry = {"clicked": 0, "cleared": False}
    data["captcha_auto_click"] = click_telemetry
    return data


def fetch_tiered(
    url: str,
    mode: str = "auto",
    solve_cloudflare: bool = True,
    interactive_captcha: bool = False,
    captcha_auto_click: bool = True,
    open_access: bool = True,
    red_room: bool = False,
    timeout_s: int = 45,
    max_chars: int = 40_000,
    selector: str = "",
    include_links: bool = True,
    _depth: int = 0,
) -> dict[str, Any]:
    if red_room:
        return cmd_investigate({
            "url": url, "actions": [], "solve_cloudflare": solve_cloudflare,
            "interactive_captcha": interactive_captcha, "timeout_s": timeout_s,
            "max_chars": max_chars, "pool_size": 2,
        })
    validated_url = validate_public_url(url)
    if (urlparse(validated_url).hostname or "").lower().endswith(".onion"):
        return fetch_onion_via_tor(validated_url, timeout_s=timeout_s, max_chars=max_chars)
    tier_used = "http_impersonate"
    initial_challenge: dict[str, Any] = {"detected": False, "vendor": "none", "kind": "none", "solvable_auto": False, "reason": ""}
    final_challenge = initial_challenge
    bot_shield_bypassed = False
    verification_status = "clean"
    fetched: dict[str, Any] | None = None
    tier1_error: str | None = None
    paywall = {"detected": False, "vendor": "none", "kind": "none", "metered": False, "reason": ""}
    open_access_result = {"resolved": False, "source": "", "url": ""}

    if mode == "browser":
        mode = "stealth"
    # Tier 1: Fast TLS-impersonated HTTP
    if mode != "stealth":
        try:
            fetched = _fetch_tier1_http(validated_url, timeout_s=min(timeout_s, 20))
            # Re-validate final redirect destination against SSRF
            if fetched["final_url"] != validated_url:
                validate_public_url(fetched["final_url"])
        except CrawlerError:
            raise
        except Exception as exc:
            tier1_error = str(exc)
            fetched = None

    # Handle direct non-HTML (PDF, JSON, plain text) returned cleanly by Tier 1
    if fetched is not None:
        ctype = fetched["headers"].get("content-type", "")
        is_pdf = "application/pdf" in ctype or fetched["raw_bytes"][:5] == b"%PDF-"
        if is_pdf:
            analysis = _extract_pdf(fetched["raw_bytes"], max_chars=max_chars)
            return {
                "ok": True,
                "url": validated_url,
                "final_url": fetched["final_url"],
                "status_code": fetched["status_code"],
                "tier": tier_used,
                "bot_shield_bypassed": False,
                "verification_status": "clean",
                "initial_challenge": initial_challenge,
                "challenge": final_challenge,
                "captcha_auto_click": {"clicked": 0, "cleared": False},
                "paywall": {"detected": False, "vendor": "none", "kind": "none", "metered": False, "reason": ""},
                "open_access": {"resolved": False, "source": "", "url": ""},
                **analysis,
            }
        if "application/json" in ctype or "text/plain" in ctype or "application/xml" in ctype or "text/xml" in ctype:
            raw_txt = fetched["raw_bytes"].decode("utf-8", errors="replace")
            truncated = len(raw_txt) > max_chars
            content = raw_txt[:max_chars] if truncated else raw_txt
            return {
                "ok": True,
                "url": validated_url,
                "final_url": fetched["final_url"],
                "status_code": fetched["status_code"],
                "tier": tier_used,
                "bot_shield_bypassed": False,
                "verification_status": "clean",
                "initial_challenge": initial_challenge,
                "challenge": final_challenge,
                "captcha_auto_click": {"clicked": 0, "cleared": False},
                "paywall": {"detected": False, "vendor": "none", "kind": "none", "metered": False, "reason": ""},
                "open_access": {"resolved": False, "source": "", "url": ""},
                "content_type": ctype.split(";")[0].strip() or "text/plain",
                "markdown": content,
                "text": content,
                "truncated": truncated,
                "metadata": {},
                "headings": [],
                "links": [],
                "json_ld": [],
                "tables_count": 0,
                "word_count": len(content.split()),
            }

        initial_challenge = detect_challenge(fetched["status_code"], fetched["headers"], fetched["html"])
        final_challenge = initial_challenge
        paywall = detect_paywall(fetched["status_code"], fetched["headers"], fetched["html"])
        open_access_result = {"resolved": False, "source": "", "url": ""}
        if paywall["detected"] and open_access and _depth < 2:
            resolved = _resolve_open_access(validated_url, fetched["html"])
            if resolved and resolved.get("url") and resolved["url"] != validated_url:
                resolved_result = fetch_tiered(
                    resolved["url"], mode=mode, solve_cloudflare=solve_cloudflare,
                    interactive_captcha=interactive_captcha, captcha_auto_click=captcha_auto_click,
                    open_access=False, red_room=red_room, timeout_s=timeout_s,
                    max_chars=max_chars, selector=selector, include_links=include_links,
                    _depth=_depth + 1,
                )
                resolved_result["paywall"] = paywall
                resolved_result["open_access"] = {"resolved": True, **resolved}
                return resolved_result

    # Tier 2: Escalate to StealthyFetcher (Patchright Chromium + solve_cloudflare) when needed
    should_escalate = (
        mode == "stealth"
        or (mode == "auto" and (fetched is None or initial_challenge["detected"]))
    )
    if should_escalate:
        try:
            use_cf_solver = bool(solve_cloudflare) and (
                initial_challenge.get("vendor") != "spa_js"
            )
            stealth_res = _fetch_tier2_stealth(
                validated_url,
                timeout_s=timeout_s,
                solve_cloudflare=use_cf_solver,
                headless=True,
                auto_click=captcha_auto_click,
            )
            if stealth_res["final_url"] != validated_url:
                validate_public_url(stealth_res["final_url"])
            fetched = stealth_res
            tier_used = "stealth_browser"
            final_challenge = detect_challenge(fetched["status_code"], fetched["headers"], fetched["html"])
            if not final_challenge["detected"]:
                if initial_challenge["detected"] or tier1_error:
                    bot_shield_bypassed = True
                    verification_status = "verified_automatically"
                else:
                    verification_status = "clean"
            else:
                verification_status = "manual_verification_required"
        except CrawlerError:
            raise
        except Exception as exc:
            if fetched is None:
                raise CrawlerError(
                    f"Both TLS HTTP ({tier1_error or 'skipped'}) and stealth browser failed: {exc}",
                    "WEB_PROVIDER_ERROR",
                ) from exc

    # Tier 3: Optional Interactive Visible Browser CAPTCHA Verification
    if final_challenge["detected"] and interactive_captcha:
        try:
            inter_res = _fetch_tier2_stealth(
                validated_url,
                timeout_s=timeout_s,
                solve_cloudflare=True,
                headless=False,
                interactive_wait_s=90,
                auto_click=captcha_auto_click,
            )
            if inter_res["final_url"] != validated_url:
                validate_public_url(inter_res["final_url"])
            fetched = inter_res
            tier_used = "interactive_browser"
            final_challenge = detect_challenge(fetched["status_code"], fetched["headers"], fetched["html"])
            if not final_challenge["detected"]:
                bot_shield_bypassed = True
                verification_status = "verified_interactively"
            else:
                verification_status = "manual_verification_required"
        except Exception:
            verification_status = "manual_verification_required"

    if fetched is None:
        raise CrawlerError(
            f"Tier 1 TLS HTTP fetch failed: {tier1_error or 'unknown error'}",
            "WEB_PROVIDER_ERROR",
        )
    paywall = detect_paywall(fetched["status_code"], fetched["headers"], fetched["html"])
    analysis = _extract_html_analysis(
        fetched["html"],
        final_url=fetched["final_url"],
        max_chars=max_chars,
        selector=selector,
        include_links=include_links,
    )

    return {
        "ok": True,
        "url": validated_url,
        "final_url": fetched["final_url"],
        "status_code": fetched["status_code"],
        "tier": tier_used,
        "bot_shield_bypassed": bot_shield_bypassed,
        "verification_status": verification_status,
        "initial_challenge": initial_challenge,
        "challenge": final_challenge,
        "captcha_auto_click": fetched.get("captcha_auto_click", {"clicked": 0, "cleared": False}),
        "paywall": paywall,
        "open_access": open_access_result,
        **analysis,
    }


# ---------------------------------------------------------------------------
# Keyless Multi-Engine Web Search (DDGS + optional SearXNG + Stealth HTML fallback)
# ---------------------------------------------------------------------------

def _unwrap_ddg_url(href: str) -> str:
    if "duckduckgo.com/l/?" in href:
        qs = parse_qs(urlparse(href).query)
        uddg = qs.get("uddg")
        if uddg and uddg[0]:
            return unquote(uddg[0])
    return href


def _search_searxng(query: str, max_results: int, searxng_url: str) -> list[dict[str, str]]:
    import httpx

    base = searxng_url.rstrip("/")
    resp = httpx.get(
        f"{base}/search",
        params={"q": query, "format": "json"},
        timeout=12.0,
        headers={"Accept": "application/json", "User-Agent": "arc-web-crawler/0.1"},
    )
    resp.raise_for_status()
    data = resp.json()
    sources: list[dict[str, str]] = []
    seen: set[str] = set()
    for item in data.get("results", []):
        u = str(item.get("url") or "").strip()
        if not u or u in seen or not u.startswith(("http://", "https://")):
            continue
        seen.add(u)
        src: dict[str, str] = {"url": u}
        if item.get("title"):
            src["title"] = str(item["title"]).strip()
        if item.get("content"):
            src["snippet"] = str(item["content"]).strip()
        if item.get("publishedDate"):
            src["publishedAt"] = str(item["publishedDate"]).strip()
        sources.append(src)
        if len(sources) >= max_results:
            break
    return sources


def _search_ddgs(query: str, max_results: int) -> list[dict[str, str]]:
    from ddgs import DDGS

    with contextlib.redirect_stdout(sys.stderr):
        raw = DDGS().text(query, max_results=max_results) or []
    sources: list[dict[str, str]] = []
    seen: set[str] = set()
    for item in raw:
        u = str(item.get("href") or item.get("url") or "").strip()
        if not u or u in seen or not u.startswith(("http://", "https://")):
            continue
        seen.add(u)
        src: dict[str, str] = {"url": u}
        if item.get("title"):
            src["title"] = str(item["title"]).strip()
        if item.get("body") or item.get("snippet"):
            src["snippet"] = str(item.get("body") or item.get("snippet")).strip()
        sources.append(src)
        if len(sources) >= max_results:
            break
    return sources


def _search_ddg_html_fallback(query: str, max_results: int) -> list[dict[str, str]]:
    from bs4 import BeautifulSoup
    from scrapling.fetchers import Fetcher
    from urllib.parse import quote_plus

    url = f"https://html.duckduckgo.com/html/?q={quote_plus(query)}"
    with contextlib.redirect_stdout(sys.stderr):
        resp = Fetcher.get(url, impersonate="chrome", stealthy_headers=True, timeout=15)
    html = str(getattr(resp, "html_content", "") or "")
    soup = BeautifulSoup(html, "lxml")
    sources: list[dict[str, str]] = []
    seen: set[str] = set()
    for res in soup.select(".result"):
        a = res.select_one("a.result__a")
        if not a or not a.get("href"):
            continue
        u = _unwrap_ddg_url(str(a.get("href")).strip())
        if not u.startswith(("http://", "https://")) or u in seen:
            continue
        seen.add(u)
        src: dict[str, str] = {"url": u, "title": a.get_text(" ", strip=True)}
        snip = res.select_one(".result__snippet")
        if snip:
            src["snippet"] = snip.get_text(" ", strip=True)
        sources.append(src)
        if len(sources) >= max_results:
            break
    return sources


def _search_wikipedia_fallback(query: str, max_results: int) -> list[dict[str, str]]:
    from urllib.parse import quote_plus
    from urllib.request import Request, urlopen

    url = f"https://en.wikipedia.org/w/api.php?action=opensearch&format=json&limit={max_results}&search={quote_plus(query)}"
    req = Request(url, headers={"User-Agent": "ArcCrawler/0.8 (+https://arc-harness.invalid)"})
    with urlopen(req, timeout=12) as resp:
        data = json.loads(resp.read().decode("utf-8", errors="replace"))
    if not isinstance(data, list) or len(data) < 4:
        return []
    titles, snippets, urls = data[1], data[2], data[3]
    sources: list[dict[str, str]] = []
    for title, snippet, u in zip(titles, snippets, urls):
        if not isinstance(u, str) or not u.startswith(("http://", "https://")):
            continue
        item: dict[str, str] = {"url": u}
        if title:
            item["title"] = str(title).strip()
        if snippet:
            item["snippet"] = str(snippet).strip()
        sources.append(item)
        if len(sources) >= max_results:
            break
    return sources


def cmd_search(payload: dict[str, Any]) -> dict[str, Any]:
    query = str(payload.get("query") or "").strip()
    if not query:
        raise CrawlerError("Search query must be non-empty", "WEB_PROVIDER_ERROR")
    max_results = max(1, min(20, int(payload.get("max_results") or 8)))
    searxng_url = str(payload.get("searxng_url") or os.environ.get("ARC_SEARXNG_URL") or "").strip()

    errors: list[str] = []

    if searxng_url:
        try:
            sources = _search_searxng(query, max_results, searxng_url)
            if sources:
                return {"ok": True, "engine": "searxng", "sources": sources, "truncated": False}
        except Exception as exc:
            errors.append(f"searxng: {exc}")

    try:
        sources = _search_ddgs(query, max_results)
        if sources:
            return {"ok": True, "engine": "ddgs", "sources": sources, "truncated": False}
    except Exception as exc:
        errors.append(f"ddgs: {exc}")

    try:
        sources = _search_ddg_html_fallback(query, max_results)
        if sources:
            return {"ok": True, "engine": "ddg_html_stealth", "sources": sources, "truncated": False}
    except Exception as exc:
        errors.append(f"ddg_html_stealth: {exc}")

    try:
        sources = _search_wikipedia_fallback(query, max_results)
        if sources:
            return {"ok": True, "engine": "wikipedia_opensearch", "sources": sources, "truncated": False}
    except Exception as exc:
        errors.append(f"wikipedia_opensearch: {exc}")

    if errors:
        raise CrawlerError(f"All search backends failed ({'; '.join(errors)})", "WEB_PROVIDER_ERROR")
    return {"ok": True, "engine": "ddgs", "sources": [], "truncated": False}


# ---------------------------------------------------------------------------
# Bounded Same-Origin Crawler
# ---------------------------------------------------------------------------

def cmd_crawl(payload: dict[str, Any]) -> dict[str, Any]:
    start_url = validate_public_url(str(payload.get("url") or ""))
    max_pages = max(1, min(15, int(payload.get("max_pages") or 5)))
    max_depth = max(0, min(2, int(payload.get("max_depth") if payload.get("max_depth") is not None else 1)))
    path_prefix = str(payload.get("path_prefix") or "").strip()
    mode = str(payload.get("mode") or "auto")
    max_chars_per_page = max(1000, min(50_000, int(payload.get("max_chars_per_page") or 12_000)))
    timeout_s = max(10, min(45, int(payload.get("timeout_s") or 30)))
    captcha_auto_click = bool(payload.get("captcha_auto_click", True))
    interactive_captcha = bool(payload.get("interactive_captcha", False))
    interactive_budget = max(0, min(5, int(payload.get("interactive_budget") if payload.get("interactive_budget") is not None else 1)))

    start_parsed = urlparse(start_url)
    origin = (start_parsed.scheme, start_parsed.netloc.lower())

    queue: deque[tuple[str, int]] = deque([(start_url.split("#")[0], 0)])
    visited: set[str] = set()
    pages: list[dict[str, Any]] = []

    while queue and len(pages) < max_pages:
        current_url, depth = queue.popleft()
        if current_url in visited:
            continue
        visited.add(current_url)
        try:
            res = fetch_tiered(
                current_url,
                mode=mode,
                solve_cloudflare=True,
                interactive_captcha=False,
                captcha_auto_click=captcha_auto_click,
                timeout_s=timeout_s,
                max_chars=max_chars_per_page,
                include_links=True,
            )
            pages.append({
                "url": res["final_url"],
                "depth": depth,
                "status_code": res["status_code"],
                "tier": res["tier"],
                "bot_shield_bypassed": res["bot_shield_bypassed"],
                "verification_status": res["verification_status"],
                "title": (res.get("metadata") or {}).get("title", ""),
                "word_count": res.get("word_count", 0),
                "headings": res.get("headings", [])[:12],
                "markdown": res.get("markdown", ""),
                "truncated": res.get("truncated", False),
            })
            if depth < max_depth:
                for lnk in res.get("links") or []:
                    u = lnk.get("url", "")
                    p = urlparse(u)
                    if (p.scheme, p.netloc.lower()) != origin:
                        continue
                    if path_prefix and not p.path.startswith(path_prefix):
                        continue
                    if u not in visited:
                        queue.append((u, depth + 1))
        except Exception as exc:
            pages.append({
                "url": current_url,
                "depth": depth,
                "error": str(exc),
            })

    return {
        "ok": True,
        "start_url": start_url,
        "pages_crawled": len(pages),
        "interactive_captcha": interactive_captcha,
        "interactive_windows_left": interactive_budget,
        "pages": pages,
    }


def cmd_cookie_cache(payload: dict[str, Any]) -> dict[str, Any]:
    action = str(payload.get("action") or "get").strip().lower()
    url = str(payload.get("url") or "")
    host = _host_of(url)
    if not host:
        raise CrawlerError("cookie_cache needs a URL with a hostname", "WEB_INVALID_URL")
    enabled = _cookies_enabled()
    if action == "clear":
        return {"ok": True, "host": host, "enabled": enabled, "cleared": _clear_host_cookies(url)}
    if action == "set":
        cookies = payload.get("cookies") or {}
        if not isinstance(cookies, dict):
            raise CrawlerError("cookies must be an object of name -> value", "WEB_PROVIDER_ERROR")
        _save_host_cookies(url, cookies)
    names = sorted(_get_host_cookies(url))
    return {"ok": True, "host": host, "enabled": enabled, "count": len(names), "names": names}


# ---------------------------------------------------------------------------
# Pooled browser investigation and persistent research index
# ---------------------------------------------------------------------------

def cmd_investigate(payload: dict[str, Any]) -> dict[str, Any]:
    """Run one bounded instrumented browser session with explicit actions."""
    from scrapling.fetchers import StealthySession

    url = str(payload.get("url") or "").strip()
    allow_private = bool(payload.get("allow_private")) and os.environ.get("ARC_CRAWLER_ALLOW_PRIVATE") == "1"
    if allow_private:
        parsed = urlparse(url)
        if parsed.scheme not in ("http", "https") or not parsed.hostname:
            raise CrawlerError("A valid HTTP(S) URL is required", "WEB_INVALID_URL")
        validated_url = url
    else:
        validated_url = validate_public_url(url)
    actions = validate_actions(payload.get("actions"))
    max_chars = max(1000, min(200_000, int(payload.get("max_chars") or 40_000)))
    timeout_s = max(15, min(180, int(payload.get("timeout_s") or 75)))
    pool_size = max(1, min(4, int(payload.get("pool_size") or 2)))
    telemetry: dict[str, Any] = {}
    kwargs: dict[str, Any] = {
        "max_pages": pool_size,
        "headless": not bool(payload.get("interactive_captcha")),
        "solve_cloudflare": bool(payload.get("solve_cloudflare", True)),
        "real_chrome": bool(payload.get("real_chrome")) or os.environ.get("ARC_WEB_REAL_CHROME") == "1",
        "network_idle": False,
        "record_requests": True,
        "max_recorded_requests": 200,
        "block_webrtc": True,
        "timeout": min(120_000, timeout_s * 1000),
        "user_data_dir": str(CACHE_DIR / "browser-session"),
    }
    proxy = payload.get("proxy") or os.environ.get("ARC_WEB_PROXY") or ""
    if proxy:
        kwargs["proxy"] = proxy
        kwargs["dns_over_https"] = True
    if payload.get("locale"):
        kwargs["locale"] = str(payload["locale"])
    if payload.get("timezone_id"):
        kwargs["timezone_id"] = str(payload["timezone_id"])

    def page_action(page: Any) -> Any:
        nonlocal telemetry
        telemetry = run_browser_actions(page, actions)
        return page

    session = StealthySession(**kwargs)
    session.start()
    try:
        with contextlib.redirect_stdout(sys.stderr):
            response = session.fetch(validated_url, page_action=page_action, wait=600)
        data = _scrapling_resp_to_dict(response, validated_url)
        _save_host_cookies(data["final_url"], data.get("cookies"))
        challenge = detect_challenge(data["status_code"], data["headers"], data["html"])
        analysis = _extract_html_analysis(data["html"], data["final_url"], max_chars=max_chars, include_links=True)
        network = summarize_network(session, limit=int(payload.get("network_limit") or 100))
        pool_stats = session.get_pool_stats()
        return {
            "ok": True,
            "url": validated_url,
            "final_url": data["final_url"],
            "status_code": data["status_code"],
            "tier": "instrumented_session",
            "verification_status": "manual_verification_required" if challenge["detected"] else "completed",
            "challenge": challenge,
            "actions": telemetry,
            "network": network,
            "pool": {"size": pool_size, "stats": pool_stats},
            "proxy_configured": bool(proxy),
            **analysis,
        }
    finally:
        session.close()


def _index_source_document(source: dict[str, Any]) -> list[dict[str, Any]]:
    """Index connector documentation and metadata, never an entire API dataset."""
    result = fetch_tiered(
        source["url"], mode="auto", solve_cloudflare=True,
        interactive_captcha=False, captcha_auto_click=True,
        open_access=True, timeout_s=60, max_chars=150_000, include_links=True,
    )
    content = str(result.get("markdown") or "").strip()
    if len(content) < 40:
        raise CrawlerError(f"Source {source['id']} returned no usable connector text", "WEB_EMPTY_EXTRACTION")
    return [{
        "url": result["final_url"],
        "title": result.get("metadata", {}).get("title") or source["name"],
        "content": content,
        "metadata": {
            "document_kind": "connector_documentation",
            "adapter": source["adapter"],
            "access_class": source["access_class"],
            "content_type": result.get("content_type", ""),
            "verification_status": result.get("verification_status", ""),
        },
    }]


def _query_template_url(template: str, parameters: dict[str, Any]) -> str:
    """Expand only scalar template values, with URL encoding and bounded input."""
    if len(parameters) > 20:
        raise CrawlerError("At most 20 query parameters are allowed", "WEB_INVALID_URL")
    safe = {str(key): quote(str(value)[:2000], safe="") for key, value in parameters.items()}
    try:
        return template.format_map(safe)
    except KeyError as exc:
        raise CrawlerError(f"Missing source query parameter: {exc.args[0]}", "WEB_INVALID_URL") from exc


def cmd_index(payload: dict[str, Any]) -> dict[str, Any]:
    action = str(payload.get("action") or "list")
    registry = SourceRegistry()
    try:
        if action == "list":
            sources = registry.list_sources(
                query=str(payload.get("query") or ""), category=str(payload.get("category") or ""),
                include_disabled=bool(payload.get("include_disabled", True)),
            )
            return {"ok": True, "sources": sources, "stats": registry.stats()}
        if action == "search":
            return {"ok": True, "sources": registry.search_sources(str(payload.get("query") or ""), int(payload.get("limit") or 10))}
        if action == "documents":
            return {"ok": True, "documents": registry.search_documents(str(payload.get("query") or ""), int(payload.get("limit") or 10))}
        if action == "stats":
            return {"ok": True, "stats": registry.stats()}
        if action == "refresh":
            result = registry.refresh_due(
                _index_source_document, force=bool(payload.get("force")),
                source_id=str(payload.get("source_id") or "") or None,
            )
            return {"ok": True, "refresh": result, "stats": registry.stats()}
        if action == "query":
            source_id = str(payload.get("source_id") or "")
            matches = registry.list_sources(query=source_id)
            source = next((row for row in matches if row["id"] == source_id), None)
            if source_id in {"ahmia", "github-search", "github-issues", "stackexchange-search"}:
                params = payload.get("parameters") or {}
                query = str(params.get("query") or payload.get("query") or "").strip()
                if not query:
                    raise CrawlerError(f"{source_id} query requires parameters.query", "WEB_INVALID_URL")
                limit = int(params.get("limit") or payload.get("limit") or 5)
                if source_id == "ahmia":
                    found = search_ahmia(query, limit=limit)
                elif source_id == "github-search":
                    found = search_github_repos(query, limit=limit)
                elif source_id == "github-issues":
                    found = search_github_issues(query, limit=limit)
                else:
                    found = search_stackexchange(query, limit=limit, site=str(params.get("site") or "stackoverflow"))
                found["source_id"] = source_id
                found["access_class"] = source.get("access_class") if source else "public"
                return found
            if not source or not source.get("query_template"):
                raise CrawlerError("Source has no direct query template", "WEB_INVALID_URL")
            if "{" not in source["query_template"]:
                raise CrawlerError("This source requires a dedicated bounded connector", "WEB_UNSUPPORTED_CONNECTOR")
            target = _query_template_url(source["query_template"], payload.get("parameters") or {})
            result = fetch_tiered(target, mode="auto", timeout_s=60, max_chars=100_000, include_links=False)
            result["source_id"] = source_id
            result["access_class"] = source["access_class"]
            return result
        raise CrawlerError(f"Unknown index action '{action}'", "WEB_PROVIDER_ERROR")
    finally:
        registry.close()


def cmd_tor(_payload: dict[str, Any]) -> dict[str, Any]:
    endpoint = tor_socks_endpoint()
    circuit = False
    if endpoint is not None:
        host, port = endpoint
        curl = "curl.exe" if os.name == "nt" else "curl"
        try:
            completed = __import__("subprocess").run(
                [curl, "-sS", "--max-time", "20", "--socks5-hostname", f"{host}:{port}", "https://check.torproject.org/api/ip"],
                capture_output=True,
                timeout=25,
                check=False,
            )
            body = (completed.stdout or b"").decode("utf-8", "replace")
            circuit = '"IsTor":true' in body.replace(" ", "")
        except Exception:
            circuit = False
    return {
        "ok": True,
        "torSocks": None if endpoint is None else f"{endpoint[0]}:{endpoint[1]}",
        "reachable": endpoint is not None,
        "circuit": circuit,
    }


def extract_ahmia_nonce(html: str) -> tuple[str, str] | None:
    form = re.search(r'id=["\']searchForm["\'][\s\S]{0,1600}', html or "")
    blob = form.group(0) if form else (html or "")
    match = re.search(
        r'<input[^>]*type=["\']hidden["\'][^>]*name=["\']([^"\']+)["\'][^>]*value=["\']([^"\']+)["\']',
        blob,
        re.I,
    )
    if not match:
        match = re.search(
            r'<input[^>]*name=["\']([^"\']+)["\'][^>]*value=["\']([^"\']+)["\'][^>]*type=["\']hidden["\']',
            blob,
            re.I,
        )
    if not match:
        return None
    return match.group(1), match.group(2)


class _AhmiaResultParser(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.results: list[dict[str, str]] = []
        self._in_result = False
        self._capture: str | None = None
        self._buf: list[str] = []
        self._cur: dict[str, str] = {}

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        data = {k: (v or "") for k, v in attrs}
        classes = data.get("class", "")
        if tag == "li" and "result" in classes.split():
            self._in_result = True
            self._cur = {"title": "", "url": "", "cite": "", "snippet": ""}
        if not self._in_result:
            return
        if tag == "a" and not self._cur.get("href"):
            self._cur["href"] = data.get("href", "")
            self._capture = "title"
            self._buf = []
        elif tag == "cite":
            self._capture = "cite"
            self._buf = []
        elif tag == "p":
            self._capture = "snippet"
            self._buf = []

    def handle_endtag(self, tag: str) -> None:
        if self._capture and tag in {"a", "cite", "p"}:
            text = re.sub(r"\s+", " ", "".join(self._buf)).strip()
            if self._capture == "title":
                self._cur["title"] = text
            elif self._capture == "cite":
                self._cur["cite"] = text
            elif self._capture == "snippet":
                self._cur["snippet"] = text
            self._capture = None
            self._buf = []
        if tag == "li" and self._in_result:
            href = self._cur.get("href", "")
            redirected = parse_qs(urlparse(href).query).get("redirect_url", [""])[0]
            cite = self._cur.get("cite", "")
            url = redirected or (("http://" + cite) if cite.endswith(".onion") else cite)
            if url:
                self.results.append({
                    "title": self._cur.get("title") or url,
                    "url": url,
                    "snippet": self._cur.get("snippet", ""),
                })
            self._in_result = False
            self._cur = {}

    def handle_data(self, data: str) -> None:
        if self._capture:
            self._buf.append(data)


def parse_ahmia_results(html: str, limit: int = 5) -> list[dict[str, str]]:
    parser = _AhmiaResultParser()
    parser.feed(html or "")
    out: list[dict[str, str]] = []
    for row in parser.results:
        host = (urlparse(row["url"]).hostname or "").lower()
        if host.endswith(".onion") and _ONION_HOST_RE.fullmatch(host):
            out.append(row)
        if len(out) >= max(1, min(10, limit)):
            break
    return out


def _fetch_ahmia_html(url: str, timeout_s: int = 20) -> str:
    fetched = _fetch_tier1_http(url, timeout_s=timeout_s)
    return str(fetched.get("html") or "")


def search_ahmia(query: str, limit: int = 5) -> dict[str, Any]:
    home = _fetch_ahmia_html("https://ahmia.fi/")
    nonce = extract_ahmia_nonce(home)
    if nonce is None:
        raise CrawlerError("Ahmia homepage did not include the search nonce", "WEB_PROVIDER_ERROR")
    target = f"https://ahmia.fi/search/?q={quote(query)}&{quote(nonce[0])}={quote(nonce[1])}"
    html = _fetch_ahmia_html(target)
    results = parse_ahmia_results(html, limit=limit)
    return {"ok": True, "url": target, "results": results}


def _query_tokens(query: str) -> list[str]:
    return [token for token in re.findall(r"[a-z0-9]+", (query or "").lower()) if len(token) > 1]


def _text_matches_query(text: str, query: str) -> bool:
    tokens = _query_tokens(query)
    if not tokens:
        return True
    blob = (text or "").lower()
    return all(re.search(rf"\b{re.escape(token)}\b", blob) for token in tokens)


def _fetch_json(url: str, timeout_s: int = 20) -> dict[str, Any]:
    fetched = _fetch_tier1_http(url, timeout_s=timeout_s)
    raw = str(fetched.get("html") or "")
    try:
        payload = json.loads(raw) if raw.strip() else {}
    except json.JSONDecodeError as exc:
        raise CrawlerError(f"JSON source returned non-JSON content from {url}", "WEB_PROVIDER_ERROR") from exc
    if not isinstance(payload, dict):
        raise CrawlerError(f"JSON source returned a non-object payload from {url}", "WEB_PROVIDER_ERROR")
    payload["_status_code"] = int(fetched.get("status_code") or 0)
    return payload


def parse_github_repo_results(payload: dict[str, Any], query: str, limit: int = 5) -> list[dict[str, str]]:
    rows: list[dict[str, str]] = []
    for item in payload.get("items") or []:
        title = str(item.get("full_name") or item.get("name") or "")
        description = str(item.get("description") or "")
        url = str(item.get("html_url") or "")
        if not url:
            continue
        if not _text_matches_query(f"{title} {description}", query):
            continue
        rows.append({"title": title or url, "url": url, "snippet": description})
        if len(rows) >= max(1, min(10, limit)):
            break
    return rows


def parse_github_issue_results(payload: dict[str, Any], query: str, limit: int = 5) -> list[dict[str, str]]:
    rows: list[dict[str, str]] = []
    for item in payload.get("items") or []:
        title = str(item.get("title") or "")
        body = str(item.get("body") or "")
        url = str(item.get("html_url") or "")
        if not url:
            continue
        if query and not _text_matches_query(f"{title} {body}", query):
            continue
        rows.append({"title": title or url, "url": url, "snippet": body[:240]})
        if len(rows) >= max(1, min(10, limit)):
            break
    return rows


def parse_stackexchange_results(payload: dict[str, Any], limit: int = 5) -> list[dict[str, str]]:
    rows: list[dict[str, str]] = []
    for item in payload.get("items") or []:
        title = str(item.get("title") or "")
        url = str(item.get("link") or "")
        if not url:
            continue
        snippet = f"score {item.get('score', 0)}; answers {item.get('answer_count', 0)}"
        rows.append({"title": title or url, "url": url, "snippet": snippet})
        if len(rows) >= max(1, min(10, limit)):
            break
    return rows


def search_github_repos(query: str, limit: int = 5) -> dict[str, Any]:
    quoted = quote(f"\"{query}\"")
    target = f"https://api.github.com/search/repositories?q={quoted}&per_page={max(1, min(10, limit))}"
    payload = _fetch_json(target)
    results = parse_github_repo_results(payload, query=query, limit=limit)
    return {"ok": True, "url": target, "results": results, "status_code": payload.get("_status_code")}


def search_github_issues(query: str, limit: int = 5) -> dict[str, Any]:
    quoted = quote(f"\"{query}\" is:public")
    target = f"https://api.github.com/search/issues?q={quoted}&per_page={max(1, min(10, limit))}"
    payload = _fetch_json(target)
    results = parse_github_issue_results(payload, query=query, limit=limit)
    return {"ok": True, "url": target, "results": results, "status_code": payload.get("_status_code")}


def search_stackexchange(query: str, limit: int = 5, site: str = "stackoverflow") -> dict[str, Any]:
    target = (
        "https://api.stackexchange.com/2.3/search/advanced"
        f"?order=desc&sort=relevance&q={quote(query)}&site={quote(site)}&pagesize={max(1, min(10, limit))}"
    )
    payload = _fetch_json(target)
    results = parse_stackexchange_results(payload, limit=limit)
    return {"ok": True, "url": target, "results": results, "status_code": payload.get("_status_code")}


_TELEGRAM_CHANNEL_RE = re.compile(
    r"(?:https?://)?(?:t\.me|telegram\.me)/(?:s/)?([A-Za-z0-9_]{5,32})(?:/\d+)?",
    re.I,
)
_TELEGRAM_RESERVED = {"s", "share", "addstickers", "proxy", "socks", "iv", "login", "joinchat"}


def extract_telegram_channels(text: str) -> list[str]:
    found: list[str] = []
    seen: set[str] = set()
    for match in _TELEGRAM_CHANNEL_RE.finditer(text or ""):
        channel = match.group(1)
        key = channel.lower()
        if key in _TELEGRAM_RESERVED or key in seen:
            continue
        seen.add(key)
        found.append(channel)
    return found


def parse_telegram_preview(html: str, limit: int = 5) -> list[dict[str, str]]:
    out: list[dict[str, str]] = []
    seen: set[str] = set()
    blocks = re.split(r'<div[^>]*class="[^"]*\btgme_widget_message\b(?!_)[^"]*"[^>]*>', html or "")
    for block in blocks[1:]:
        post = ""
        post_match = re.search(r'data-post="([^"]+)"', block)
        if post_match:
            post = post_match.group(1)
        url_match = re.search(r'class="tgme_widget_message_date"[^>]*href="([^"]+)"', block)
        if not url_match:
            url_match = re.search(r'href="([^"]+)"[^>]*class="tgme_widget_message_date"', block)
        url = url_match.group(1) if url_match else (f"https://t.me/{post}" if post else "")
        text_match = re.search(r'class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)</div>', block)
        snippet = html_lib.unescape(re.sub(r"<[^>]+>", " ", text_match.group(1) if text_match else ""))
        snippet = re.sub(r"\s+", " ", snippet).strip()
        date_match = re.search(r'<time[^>]*datetime="([^"]+)"', block)
        if not url or url in seen:
            continue
        seen.add(url)
        out.append({
            "title": post or url,
            "url": url,
            "snippet": snippet,
            "date": date_match.group(1) if date_match else "",
        })
        if len(out) >= max(1, min(10, limit)):
            break
    return out


def _excerpt_results(results: list[dict[str, str]]) -> str:
    return "; ".join(f"{row.get('title', '')} {row.get('url', '')}".strip() for row in results)[:800]


def _closed_group_route() -> dict[str, Any]:
    return {
        "profiles": ["persistent", "personal"],
        "next": "Call donut_profiles, then donut_storage_state on persistent or personal. If the operator is already signed in, open the group with that Donut profile. Do not create accounts, export cookies, or bypass login.",
    }


def cmd_buried(payload: dict[str, Any]) -> dict[str, Any]:
    query = str(payload.get("query") or "").strip()
    if not query:
        raise CrawlerError("Buried research query must be non-empty", "WEB_PROVIDER_ERROR")
    limit = max(1, min(10, int(payload.get("limit") or 5)))
    registry = SourceRegistry()
    try:
        sources = []
        for needle in (query, "forum", "onion", "chat", "archive", "market"):
            sources.extend(registry.search_sources(needle, limit))
        seen: set[str] = set()
        unique_sources = []
        for row in sources:
            if row["id"] in seen:
                continue
            seen.add(row["id"])
            unique_sources.append(row)
        hits: list[dict[str, Any]] = []
        errors: list[str] = []
        skipped: list[str] = []
        try:
            search = cmd_search({"query": query, "max_results": limit})
        except Exception as exc:
            search = {"ok": False, "error": str(exc), "sources": []}
        dedicated = {
            "ahmia": lambda: search_ahmia(query, limit=limit),
            "github-search": lambda: search_github_repos(query, limit=limit),
            "github-issues": lambda: search_github_issues(query, limit=limit),
            "stackexchange-search": lambda: search_stackexchange(query, limit=limit),
        }
        for source_id in (
            "ahmia", "hn-algolia", "reddit-search", "archive-org",
            "github-search", "github-issues", "stackexchange-search",
        ):
            source = next((row for row in registry.list_sources() if row["id"] == source_id), None)
            if not source or not source.get("enabled") or not source.get("query_template"):
                continue
            try:
                if source_id in dedicated:
                    found = dedicated[source_id]()
                    results = found.get("results") or []
                    hits.append({
                        "source_id": source_id,
                        "url": found.get("url"),
                        "ok": bool(results),
                        "state": "ok" if results else "empty",
                        "excerpt": _excerpt_results(results),
                        "results": results,
                        "route": "clearnet",
                        "trust": "untrusted",
                    })
                    if not results:
                        errors.append(f"{source_id}: search returned no results")
                    continue
                target = source["query_template"].format(query=quote(query), limit=limit, channel=quote(query))
                fetched = fetch_tiered(target, mode="auto", timeout_s=30, max_chars=12_000, include_links=True)
                excerpt = str(fetched.get("content") or fetched.get("markdown") or fetched.get("text") or "")[:800]
                blocked = any(token in excerpt.lower() for token in ("you've been blocked", "log in to your reddit", "access denied"))
                status_code = int(fetched.get("status_code") or 0)
                hits.append({
                    "source_id": source_id,
                    "url": target,
                    "ok": bool(fetched.get("ok", True)) and not blocked and status_code not in (401, 403, 429),
                    "state": "degraded" if blocked or status_code in (401, 403, 429) else "ok",
                    "status_code": status_code or None,
                    "excerpt": excerpt,
                    "route": "clearnet",
                    "trust": "untrusted",
                })
                if blocked or status_code in (401, 403, 429):
                    errors.append(f"{source_id}: source returned a login or block wall")
                    if source_id == "reddit-search":
                        archive_query = quote(f"reddit {query}")
                        archive_url = f"https://archive.org/advancedsearch.php?q={archive_query}&fl[]=identifier,title&rows={limit}&output=json"
                        archived = fetch_tiered(archive_url, mode="auto", timeout_s=30, max_chars=12_000, include_links=True)
                        archive_excerpt = str(archived.get("content") or archived.get("markdown") or archived.get("text") or "")[:800]
                        hits.append({
                            "source_id": "reddit-archive",
                            "url": archive_url,
                            "ok": bool(archived.get("ok", True)) and bool(archive_excerpt),
                            "state": "ok" if archive_excerpt else "empty",
                            "excerpt": archive_excerpt,
                            "route": "clearnet",
                            "trust": "untrusted",
                        })
            except Exception as exc:
                errors.append(f"{source_id}: {exc}")
        channels: list[str] = []
        explicit = str(payload.get("channel") or "").strip().lstrip("@")
        query_channel = query.strip()
        if re.fullmatch(r"[A-Za-z0-9_]{5,32}", explicit):
            channels.append(explicit)
        elif query_channel.startswith("@") and re.fullmatch(r"[A-Za-z0-9_]{5,32}", query_channel.lstrip("@")):
            channels.append(query_channel.lstrip("@"))
        elif re.fullmatch(r"[A-Za-z0-9_]{5,32}", query_channel):
            channels.append(query_channel)
        search_blob = json.dumps(search.get("sources") or [], ensure_ascii=False)
        for channel in extract_telegram_channels(search_blob):
            if channel not in channels:
                channels.append(channel)
        if not explicit:
            try:
                telegram_search = cmd_search({"query": f"site:t.me/s/ {query}", "max_results": limit})
                for channel in extract_telegram_channels(json.dumps(telegram_search.get("sources") or [], ensure_ascii=False)):
                    if channel not in channels:
                        channels.append(channel)
            except Exception as exc:
                errors.append(f"telegram-public discovery: {exc}")
        if not channels:
            skipped.append("telegram-public: topic query had no public channel; pass channel or wait for a t.me hit")
        for channel in channels[:2]:
            try:
                target = f"https://t.me/s/{quote(channel)}"
                if query.strip().lower() not in {channel.lower(), f"@{channel.lower()}"}:
                    target = f"{target}?q={quote(query)}"
                fetched_html = _fetch_tier1_http(target, timeout_s=20)
                html = str(fetched_html.get("html") or "")
                results = parse_telegram_preview(html, limit=limit)
                excerpt = _excerpt_results(results)
                hits.append({
                    "source_id": "telegram-public",
                    "url": target,
                    "ok": int(fetched_html.get("status_code") or 0) == 200 and bool(results),
                    "state": "ok" if results else "empty",
                    "excerpt": excerpt,
                    "results": results,
                    "route": "clearnet",
                    "trust": "untrusted",
                })
                if not results:
                    skipped.append(f"telegram-public: {channel} had no public message widgets")
            except Exception as exc:
                errors.append(f"telegram-public: {exc}")
        tor = cmd_tor({})
        if tor.get("reachable"):
            onion = "http://2gzyxa5ihm7nsggfxnu52rck2vv4rvmdlkiu3zzui5du4xyclen53wid.onion/"
            try:
                fetched = fetch_onion_via_tor(onion, timeout_s=45, max_chars=4_000)
                hits.append({
                    "source_id": "tor-project-onion",
                    "url": onion,
                    "ok": bool(fetched.get("ok", True)),
                    "excerpt": str(fetched.get("content") or "")[:800],
                    "route": "tor-socks",
                })
            except Exception as exc:
                errors.append(f"tor-project-onion: {exc}")
            ahmia_hit = next((hit for hit in hits if hit.get("source_id") == "ahmia"), None)
            for row in (ahmia_hit or {}).get("results") or []:
                onion_url = str(row.get("url") or "")
                if not onion_url:
                    continue
                try:
                    fetched = fetch_onion_via_tor(onion_url, timeout_s=45, max_chars=4_000)
                    hits.append({
                        "source_id": "ahmia-onion-fetch",
                        "url": onion_url,
                        "ok": bool(fetched.get("ok", True)),
                        "excerpt": str(fetched.get("content") or "")[:800],
                        "route": "tor-socks",
                    })
                except Exception as exc:
                    errors.append(f"ahmia-onion-fetch: {exc}")
                if sum(1 for hit in hits if hit.get("source_id") == "ahmia-onion-fetch") >= min(2, limit):
                    break
        return {
            "ok": True,
            "query": query,
            "tor": tor,
            "sources": unique_sources[:20],
            "hits": hits,
            "metasearch": search,
            "errors": errors,
            "skipped": skipped,
            "trust": "untrusted",
            "closedGroups": _closed_group_route(),
            "policy": "Public indexes, archives, public channel previews, and Tor onion fetches only. Closed groups need an already authenticated Donut profile.",
        }
    finally:
        registry.close()


def cmd_doctor(_payload: dict[str, Any]) -> dict[str, Any]:
    import importlib.util

    deps = {}
    for mod in ("scrapling", "curl_cffi", "patchright", "trafilatura", "ddgs", "bs4", "lxml", "markdownify", "pymupdf"):
        deps[mod] = bool(importlib.util.find_spec(mod))
    return {
        "ok": True,
        "python": sys.executable,
        "version": sys.version.split()[0],
        "dependencies": deps,
        "cookie_cache": str(COOKIE_FILE),
        "research_index": str(Path(os.environ.get("ARC_CRAWLER_INDEX") or (CACHE_DIR / "research-index.sqlite3"))),
        "packaged": bool(getattr(sys, "frozen", False)),
        "commands": ["search", "fetch", "analyze", "crawl", "investigate", "index", "tor", "buried", "doctor", "detect_challenge"],
    }


def main() -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    try:
        raw = sys.stdin.read()
        req = json.loads(raw) if raw.strip() else {}
        cmd = str(req.get("command") or "")
        payload = req.get("payload") or {}

        if cmd == "search":
            out = cmd_search(payload)
        elif cmd == "fetch":
            out = fetch_tiered(
                url=str(payload.get("url") or ""),
                mode=str(payload.get("mode") or "auto"),
                solve_cloudflare=bool(payload.get("solve_cloudflare", True)),
                interactive_captcha=bool(payload.get("interactive_captcha", False)),
                captcha_auto_click=bool(payload.get("captcha_auto_click", True)),
                timeout_s=int(payload.get("timeout_s") or 45),
                max_chars=int(payload.get("max_chars") or 100_000),
                include_links=False,
            )
        elif cmd == "analyze":
            out = fetch_tiered(
                url=str(payload.get("url") or ""),
                mode=str(payload.get("mode") or "auto"),
                solve_cloudflare=bool(payload.get("solve_cloudflare", True)),
                interactive_captcha=bool(payload.get("interactive_captcha", False)),
                captcha_auto_click=bool(payload.get("captcha_auto_click", True)),
                timeout_s=int(payload.get("timeout_s") or 60),
                max_chars=int(payload.get("max_chars") or 40_000),
                selector=str(payload.get("selector") or ""),
                include_links=bool(payload.get("include_links", True)),
            )
        elif cmd == "crawl":
            out = cmd_crawl(payload)
        elif cmd == "cookie_cache":
            out = cmd_cookie_cache(payload)
        elif cmd == "investigate":
            out = cmd_investigate(payload)
        elif cmd == "index":
            out = cmd_index(payload)
        elif cmd == "tor":
            out = cmd_tor(payload)
        elif cmd == "buried":
            out = cmd_buried(payload)
        elif cmd == "doctor":
            out = cmd_doctor(payload)
        elif cmd in ("download", "bioart_entry"):
            sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
            sys.modules.setdefault("crawler_engine", sys.modules[__name__])
            import download_engine
            out = download_engine.cmd_download(payload) if cmd == "download" else download_engine.cmd_bioart_entry(payload)
        elif cmd == "detect_challenge":
            out = {
                "ok": True,
                "challenge": detect_challenge(
                    int(payload.get("status_code") or 200),
                    payload.get("headers") or {},
                    str(payload.get("html") or ""),
                ),
            }
        else:
            raise CrawlerError(f"Unknown command '{cmd}'", "WEB_PROVIDER_ERROR")

        sys.stdout.write(json.dumps(out, ensure_ascii=False) + "\n")
        sys.stdout.flush()
        return 0
    except CrawlerError as exc:
        sys.stdout.write(json.dumps({"ok": False, "code": exc.code, "error": str(exc)}, ensure_ascii=False) + "\n")
        sys.stdout.flush()
        return 0
    except Exception as exc:
        sys.stdout.write(json.dumps({"ok": False, "code": "WEB_PROVIDER_ERROR", "error": f"{type(exc).__name__}: {exc}"}, ensure_ascii=False) + "\n")
        sys.stdout.flush()
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
