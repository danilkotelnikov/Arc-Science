# Arc Crawler

Managed web research for Arc Harness. The plugin mounts native search and fetch providers, typed investigation tools, a persistent source index and a native engine. Models receive operations and results; implementation and private policy stay outside prompts.

## Operations

- `web_search` and `web_fetch` use the `arc-crawler` provider. HTTP retrieval escalates to a stealth browser when a page requires JavaScript or presents a supported challenge.
- `web_analyze` and `web_crawl` extract Markdown, metadata, headings, links, structured data, CSS selections and PDF text.
- `web_investigate` runs a bounded browser session with click, fill, wait, scroll, JavaScript evaluation, extraction, CAPTCHA-field injection and network metadata.
- `research_index` lists 42 seeded financial, research, patent, procurement, sanctions, enforcement, registry, forum, archive, public chat-preview, and onion sources. It searches indexed documents, refreshes due connector records and expands targeted API templates.
- `research_buried` fans out across Ahmia, Hacker News, Reddit, Archive.org, GitHub repositories, GitHub issues, Stack Exchange, public Telegram previews, and crawler metasearch for material that a single fetch misses. Ahmia search reads the homepage nonce, then returns parsed onion result URLs. Reddit HTTP 403 is recorded as degraded and falls back to Archive.org. Topic queries search discovered public `t.me/s/<channel>?q=` previews.
- `tor_status` reports whether local Tor SOCKS on `127.0.0.1:9050` or `:9150` is reachable. `.onion` fetches go through that listener. Donut profile `tor` opens `.onion` pages in Chromium after HTTPS-First is disabled for that profile. Closed groups need an already authenticated Donut `persistent` or `personal` profile.
- `captcha_solve` calls a configured 2Captcha, Anti-Captcha or CapMonster account. Unsupported families return explicit errors. A solution token can be supplied to an `inject_captcha` investigation action.

## Source index

The default database is `~/.arc/cache/arc-web-crawler/research-index.sqlite3`. It stores source provenance, content hashes, retrieved text and refresh state. Automatic runs skip disabled account and subscription connectors. The mounted configuration enables a non-overlapping due-refresh worker. API rows index connector documentation and query templates; they do not download whole datasets.

Set `ARC_CRAWLER_INDEX` to isolate a database. Change `autoIndex` only in a custom profile; the supplied `cordis.patch.yml` already enables scheduling.

## Runtime configuration

- `ARC_WEB_PROXY`: optional explicit proxy for investigation sessions.
- `ARC_CAPTCHA_PROVIDER` and `ARC_CAPTCHA_API_KEY`: solver account configuration.
- `ARC_UNPAYWALL_EMAIL`: contact required for per-DOI Unpaywall requests. The retired Unpaywall search endpoint is not used.
- `ARC_SEARXNG_URL`: optional self-hosted search backend.
- `ARC_WEB_CRAWLER_ENGINE=source`: use the Python development entry point even when a binary exists.
- `ARC_CRAWLER_ALLOW_PRIVATE=1`: permit private URLs only when a test or trusted caller also passes `allow_private: true`.

Paid connectors such as Bloomberg, LSEG and PitchBook stay disabled until entitled credentials and a dedicated connector exist. Open-access resolution can use Unpaywall, OpenAlex, arXiv, PubMed Central, patent portals and archived copies. The crawler does not represent a subscription page as accessed when no entitlement is available.

## Native build

Install PyInstaller and the crawler dependencies in an isolated Python build environment. Run:

```powershell
python plugins/arc-web-crawler/tools/build_engine.py
node plugins/arc-web-crawler/test/binary-doctor.mjs
node tools/build.mjs
node test/build-check.mjs build/app.asar _scratch/crawler-build-check
```

The recipe writes `bin/arc-crawler-engine.exe` and its SHA-256. The app archive bundles only the compiled executable and the Node adapter. The runner materializes the executable under Arc's cache and repairs a cache copy whose hash differs.

## Verification

```powershell
py -3 -I -B -X utf8 -m unittest discover -s plugins/arc-web-crawler/test -p 'test_*.py'
$env:CI='true'; node --test plugins/arc-web-crawler/test/crawler.test.mjs
node --test --test-name-pattern='local instrumented session|unknown CAPTCHA family' plugins/arc-web-crawler/test/crawler.test.mjs
node --test --test-name-pattern='live Cloudflare Turnstile' plugins/arc-web-crawler/test/crawler.test.mjs
```

## Limits

Challenge behavior varies by target and provider. The public Cloudflare fixture verifies one supported path; it does not establish universal CAPTCHA solving or guaranteed non-detection. Browser automation, proxy use and paid solver calls remain visible in operation logs and may incur cost. Native packaging discourages casual inspection; it does not hide code from a local administrator. The build verifies the archive without replacing the installed app.
