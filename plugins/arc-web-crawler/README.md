# arc-crawler

arc-crawler is the web search and fetch server for Arc Harness. It wraps the arc-web-crawler plugin from the Arc-Science repository (`plugins/arc-web-crawler`) and serves it as an MCP server to Claude Code, Antigravity, Codex and Cammut.

## Tools

- `web_search`: keyless search through `ddgs`. It uses SearXNG first when `ARC_SEARXNG_URL` is set, and the DuckDuckGo HTML page as the last fallback.
- `web_fetch`: one page or PDF as clean Markdown. Tier 1 is a TLS HTTP fetch with `curl_cffi`; PyMuPDF reads the text of a PDF.
- `web_analyze`: the same fetch with metadata, headings, links, JSON-LD and an optional CSS selector.
- `web_crawl`: a bounded crawl of one origin (at most 15 pages, depth 2).
- `web_challenge_check`: a classifier that names the bot shield or CAPTCHA on a page.
- `web_download`: one public file (SVG, PNG, JPEG, PDF, EPS, AI, ZIP, PPTX) saved to a folder, with a SHA-256 and one provenance row in `_sources.jsonl`.
- `bioart_entry`: one NIH BioArt entry (title, licence, creator, citation, colour variants with SVG, AI, EPS and PNG links); with `dest_dir` it also downloads the chosen format.

Every tool refuses loopback, private and link-local addresses.

## Safety policy

This server never solves a CAPTCHA and never bypasses bot detection on its own. Cloudflare solving is off (`solve_cloudflare=False` everywhere; the engine has no solver call). A WAF, Cloudflare or Turnstile challenge, or a 403 or 429 from a bot shield, does not start a browser by itself. The challenge tier only classifies the page and reports the shield type. When a person is there, any fetch tool can hand the check to him: `interactive_captcha: true` in `web_fetch`, `web_analyze` or `web_crawl`, or `open_browser: true` in `web_challenge_check`. The tool then opens a visible browser window, and the person passes the check himself. The JavaScript-rendering browser stays on for pages that need JavaScript to show content, such as an empty single-page-app shell. It is plain Playwright Chromium with ordinary settings: no stealth patches, no fingerprint noise and no fake referer.

## Install

1. Create the Python environment: `uv venv --python 3.14 .venv`.
2. Install the engine packages: `uv pip install --python .venv/Scripts/python.exe "scrapling[fetchers]" patchright playwright curl_cffi trafilatura ddgs pymupdf beautifulsoup4 lxml markdownify httpx`.
3. Install the browser: `.venv/Scripts/scrapling.exe install` (Playwright Chromium), then `.venv/Scripts/python.exe -m patchright install chromium`.
4. Install the Node packages: `npm install`.

The runner uses `ARC_WEB_CRAWLER_PYTHON` when it is set, and `.venv/Scripts/python.exe` next.

## Run

- stdio: `node mcp/server.mjs`.
- Streamable HTTP (for Cammut): `node mcp/server.mjs --http`. It listens on `http://127.0.0.1:8766/mcp`.

## Check

- `node --test test/crawler.test.mjs`. Five live tests use the network; `CI=true` skips them and the doctor test.
- `node mcp/smoke.mjs` starts the stdio server and calls four tools.

## Lawful access upgrades (0.7.0, 23.XI.2026)

The fetcher still never solves or bypasses a CAPTCHA or bot check and never rotates identity.

| Setting | Default | What it does |
|---|---|---|
| `ARC_CA_BUNDLE` | unset | Path to an extra CA bundle for state certificate chains. |
| `ARC_TLS_RELAX` | `1` | On a certificate-chain error, retry that one host with verification relaxed. Each redirect hop to a new host starts verified. A relaxed request never sends cookies or an Authorization header. Output shows `tls_relaxed` and `tls_relaxed_hosts`. |
| `ARC_ARCHIVE_FALLBACK` | `1` | When the live page is blocked (HTTP 403, 412, 429 after the retries, a detected bot check, or a network failure), return the public Internet Archive copy. HTTP 401 and 451 never use the archive. Output shows `tier: web_archive`, `archive_copy: true`, `archive_notice`, `archive_timestamp`, `live_status`, and the text starts with an "Archive copy" line. |
| `ARC_TESSERACT` | `C:/Program Files/Tesseract-OCR/tesseract.exe`, then `tesseract` on `PATH` | OCR engine for scanned PDF pages. |
| `ARC_TESSDATA` | `~/tessdata` if it exists, else the `tessdata` folder next to the Tesseract executable | Language data. Only the languages present there are passed to Tesseract. |
| `ARC_OCR_LANGS` | `rus+eng` | Languages for OCR. Output metadata shows `ocr_missing_langs`. |
| `ARC_OCR_MAX_PAGES` | `40` | Upper limit of OCR pages per PDF. Output metadata shows `ocr_pages` and `ocr_skipped_pages` (pages past the limit that needed OCR). |

A blocked page is reported, and only a public archive copy may be returned in its place. Nothing is solved or bypassed.

Also: retries on 429 and 5xx with Retry-After, with at most 15 s of retry sleep per engine process (a third of the shortest Node timeout, 45 s). Decoding by HTTP or meta charset, quoted or not (windows-1251; gb2312 and gbk read as gb18030), with UTF-8 as the last fallback. PDF limit 80 MB. Every result, including PDF, JSON, text, XML and archive copies, carries `tls_relaxed` and `robots_allowed`. The engine reads robots.txt with TLS verified first, and relaxes the check only on a certificate error, without cookies. The robots.txt URL passes the public-address check. A redirect to another host is not followed. The result is cached per host for the engine process.


## Manual CAPTCHA override (0.9.2, 26.XI.2026)

Every fetch tool can hand a bot check to the person. The server still solves nothing. The tool opens one visible, ordinary Chromium window and waits while the person passes the check. The clearance cookie is then kept for that hostname, and the next fetch of the same host reuses it without a window.

| Tool | Argument | What it does |
|---|---|---|
| `web_fetch` | `interactive_captcha: true` | Opens the window when the classifier finds a bot check. |
| `web_analyze` | `interactive_captcha: true` | The same, and returns metadata, headings and links. |
| `web_crawl` | `interactive_captcha: true` | Opens one window for the origin; later pages reuse the clearance. `interactive_budget` (0 to 5, default 1) caps the windows. |
| `web_challenge_check` | `open_browser: true` | Classifies the check, then opens the window. `forget_session: true` drops the cached clearance first. |

`interactive_wait_s` sets the waiting time in seconds (30 to 180, default 90). It applies to all four tools.

These rules hold on every path:

- The window is plain Playwright Chromium. It has no stealth patch and no fingerprint noise.
- Only a cleared check is stored. An unfinished check never overwrites a working session.
- The session is stored per hostname in `~/.arc/cache/arc-web-crawler/cookies.json`. `ARC_COOKIE_CACHE=0` turns the store off.
- Output marks the page `verified_interactively` and says that the person passed the check.
- Once the window opens, the result is never replaced by an Internet Archive copy, so the person sees the outcome of his own check.
- When the window cannot open, the result carries `override_error` with the reason.
- The engine command `cookie_cache` lists the cookie names of a host. With `action: "clear"` it forgets them. Cookie values never leave the cache.

## Downloads (0.8.0, 24.XI.2026)

`web_download` keeps every fetch rule above and adds four for files:

| Setting | Default | What it does |
|---|---|---|
| `ARC_DOWNLOAD_ROOTS` | the home folder | Folders a download may write into (separated by the path separator). Any other `dest_dir` is refused. |
| `ARC_DOWNLOAD_PACE_S` | `0.5` | Pause between two requests to the same host, in seconds. |
| `max_bytes` (argument) | 60 MB | Size cap per file. |
| type allowlist | fixed | SVG, PNG, JPEG, PDF, EPS, AI, ZIP and PPTX only; the type is sniffed from the bytes. |

An SVG that holds a script or an event attribute is saved with a warning: embed it only as an image. `bioart_entry` reads the file map from the entry page and downloads through `web_download`.
