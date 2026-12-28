"""Offline tests for browser actions, source commands and template safety."""
from __future__ import annotations

import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "py"))

import crawler_engine  # noqa: E402
from instrumentation import run_browser_actions, summarize_network, validate_actions  # noqa: E402
from crawler_engine import CrawlerError, validate_public_url  # noqa: E402


class FakeNode:
    def __init__(self, page, selector):
        self.page = page
        self.selector = selector
        self.first = self

    def click(self, **kwargs):
        self.page.calls.append(("click", self.selector, kwargs))

    def fill(self, value, **kwargs):
        self.page.calls.append(("fill", self.selector, value, kwargs))

    def count(self):
        return 1

    def nth(self, _index):
        return self

    def inner_text(self):
        return "extracted fixture"

    def inner_html(self):
        return "<b>extracted fixture</b>"

    def get_attribute(self, name):
        return f"attribute:{name}"


class FakeLocator:
    def __init__(self, page, selector):
        self.node = FakeNode(page, selector)
        self.first = self.node

    def count(self):
        return 1

    def nth(self, index):
        return self.node


class FakeMouse:
    def wheel(self, x, y):
        pass


class FakePage:
    def __init__(self):
        self.calls = []
        self.mouse = FakeMouse()

    def locator(self, selector):
        return FakeLocator(self, selector)

    def wait_for_timeout(self, ms):
        self.calls.append(("wait", ms))

    def wait_for_selector(self, selector, **kwargs):
        self.calls.append(("wait_selector", selector, kwargs))

    def evaluate(self, script, arg=None, **kwargs):
        self.calls.append(("evaluate", arg, kwargs))
        if "cf-turnstile-response" in script:
            return 1
        return {"observed": arg}


class FakeResponse:
    def __init__(self, index):
        self.url = f"https://example.test/api/{index}"
        self.method = "GET"
        self.status = 200
        self.meta = {"resource_type": "xhr"}


class FakeNetwork:
    def search(self, limit):
        return [FakeResponse(1)]


class FakeSession:
    network = FakeNetwork()


class InstrumentationTests(unittest.TestCase):
    def test_action_validation_and_unknown_captcha(self):
        self.assertEqual([], validate_actions(None))
        with self.assertRaisesRegex(ValueError, "unsupported type"):
            validate_actions([{"type": "unknown_captcha"}])
        with self.assertRaisesRegex(ValueError, "requires a CAPTCHA token"):
            validate_actions([{"type": "inject_captcha", "kind": "future"}])
        with self.assertRaisesRegex(ValueError, "at most"):
            validate_actions([{"type": "wait"}] * 41)

    def test_actions_and_injection_return_bounded_telemetry(self):
        page = FakePage()
        result = run_browser_actions(page, validate_actions([
            {"type": "wait", "ms": 1},
            {"type": "click", "selector": "#go"},
            {"type": "fill", "selector": "#q", "value": "research"},
            {"type": "evaluate", "script": "arg => arg", "arg": {"fixture": True}},
            {"type": "extract", "selector": ".result"},
            {"type": "inject_captcha", "kind": "turnstile", "token": "fixture-token"},
        ]))
        self.assertEqual(6, result["completed"])
        self.assertEqual("extracted fixture", result["extractions"][0]["items"][0])
        self.assertEqual(1, result["injections"][0]["fields"])
        self.assertNotIn("fixture-token", str(result))
        self.assertEqual({"observed": {"fixture": True}}, result["evaluations"][0]["result"])

    def test_network_summary_contains_metadata_only(self):
        rows = summarize_network(FakeSession())
        self.assertEqual([{"url": "https://example.test/api/1", "method": "GET", "status": 200, "resource_type": "xhr"}], rows)
        self.assertNotIn("body", rows[0])


class EngineCommandTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.env = mock.patch.dict(os.environ, {"ARC_CRAWLER_INDEX": str(Path(self.temp.name) / "index.sqlite3")})
        self.env.start()

    def tearDown(self):
        self.env.stop()
        self.temp.cleanup()

    def test_index_lists_sources_and_stats(self):
        listed = crawler_engine.cmd_index({"action": "list", "category": "financial"})
        self.assertEqual(4, len(listed["sources"]))
        self.assertEqual(42, listed["stats"]["sources"])
        stats = crawler_engine.cmd_index({"action": "stats"})
        self.assertEqual(0, stats["stats"]["documents"])

    def test_query_template_expansion_is_percent_encoded(self):
        url = crawler_engine._query_template_url(
            "https://example.test/search?q={query}&rows={limit}",
            {"query": "a&admin=true", "limit": 5},
        )
        self.assertEqual("https://example.test/search?q=a%26admin%3Dtrue&rows=5", url)
        with self.assertRaisesRegex(Exception, "Missing source query parameter"):
            crawler_engine._query_template_url("https://example.test/{required}", {})

    def test_index_query_uses_selected_source_and_returns_provenance(self):
        with mock.patch.object(crawler_engine, "fetch_tiered") as fetch:
            fetch.return_value = {"ok": True, "markdown": "{}", "status_code": 200}
            result = crawler_engine.cmd_index({
                "action": "query", "source_id": "crossref",
                "parameters": {"query": "crawler", "limit": 2},
            })
        self.assertEqual("crossref", result["source_id"])
        self.assertEqual("public", result["access_class"])
        target = fetch.call_args.args[0]
        self.assertEqual("https://api.crossref.org/works?query=crawler&rows=2", target)

    def test_red_room_selects_the_instrumented_session(self):
        with mock.patch.object(crawler_engine, "cmd_investigate") as investigate:
            investigate.return_value = {"ok": True, "tier": "instrumented_session"}
            result = crawler_engine.fetch_tiered("https://example.test", red_room=True)
        self.assertEqual("instrumented_session", result["tier"])
        self.assertEqual("https://example.test", investigate.call_args.args[0]["url"])

    def test_refresh_uses_registry_with_fixture_fetcher(self):
        with mock.patch.object(crawler_engine, "_index_source_document") as fetcher:
            fetcher.return_value = [{
                "url": "https://example.test/connector", "title": "Connector",
                "content": "Searchable connector documentation fixture",
            }]
            result = crawler_engine.cmd_index({"action": "refresh", "source_id": "sec"})
        self.assertEqual(1, result["refresh"]["inserted"])
        documents = crawler_engine.cmd_index({"action": "documents", "query": "Searchable connector"})
        self.assertEqual(1, len(documents["documents"]))

    def _run_investigate(self, payload):
        captured = {}

        class FakeSession:
            def __init__(self, **kwargs):
                captured["kwargs"] = kwargs

            def start(self):
                pass

            def fetch(self, url, **kwargs):
                captured["url"] = url
                captured["fetch"] = kwargs
                return object()

            def get_pool_stats(self):
                return {"pages": 0}

            def close(self):
                pass

        response = {"final_url": "https://93.184.216.34/", "status_code": 200, "headers": {}, "html": "<p>ok</p>"}  # privacy-scan: allow
        import types
        fake_scrapling = types.ModuleType("scrapling")
        fake_fetchers = types.ModuleType("scrapling.fetchers")
        fake_fetchers.StealthySession = FakeSession
        fake_scrapling.fetchers = fake_fetchers
        with mock.patch.dict(sys.modules, {"scrapling": fake_scrapling, "scrapling.fetchers": fake_fetchers}), \
                mock.patch.object(crawler_engine, "_scrapling_resp_to_dict", return_value=response), \
                mock.patch.object(crawler_engine, "_extract_html_analysis", return_value={"markdown": "ok", "text": "ok", "truncated": False}), \
                mock.patch.object(crawler_engine, "_save_host_cookies"):
            result = crawler_engine.cmd_investigate(dict(payload, url="https://93.184.216.34/", actions=[]))  # privacy-scan: allow
        return captured, result

    def test_investigation_passes_proxy_locale_and_timezone(self):
        captured, result = self._run_investigate({
            "proxy": "http://proxy-user:proxy-password@127.0.0.1:3128",
            "locale": "ru-RU",
            "timezone_id": "Europe/Moscow",
        })
        kwargs = captured["kwargs"]
        self.assertEqual("http://proxy-user:proxy-password@127.0.0.1:3128", kwargs["proxy"])
        self.assertTrue(kwargs["dns_over_https"])
        self.assertEqual("ru-RU", kwargs["locale"])
        self.assertEqual("Europe/Moscow", kwargs["timezone_id"])
        self.assertTrue(kwargs["block_webrtc"])
        self.assertTrue(result["proxy_configured"])
        self.assertNotIn("proxy-password", str(result))

    def test_investigation_without_proxy_does_not_configure_one(self):
        with mock.patch.dict(os.environ, {"ARC_WEB_PROXY": ""}, clear=False):
            captured, result = self._run_investigate({})
        self.assertNotIn("proxy", captured["kwargs"])
        self.assertNotIn("dns_over_https", captured["kwargs"])
        self.assertFalse(result["proxy_configured"])
        self.assertNotIn("locale", captured["kwargs"])


class OnionUrlTests(unittest.TestCase):
    def test_onion_url_requires_tor_socks(self):
        onion = "http://2gzyxa5ihm7nsggfxnu52rck2vv4rvmdlkiu3zzui5du4xyclen53wid.onion/"
        with mock.patch.object(crawler_engine, "tor_socks_endpoint", return_value=None):
            with self.assertRaises(CrawlerError):
                validate_public_url(onion)
        with mock.patch.object(crawler_engine, "tor_socks_endpoint", return_value=("127.0.0.1", 9050)):
            self.assertEqual(onion, validate_public_url(onion))


AHMIA_HOME_HTML = """
<form id="searchForm" action="/search/" method="get">
  <input id="id_q" type="search" name="q">
  <input type="hidden" name="68d49a" value="4bd766">
</form>
"""

AHMIA_RESULTS_HTML = """
<div id="ahmiaResultsPage">
  <ol>
    <li class="result">
      <h4><a href="/search/redirect?search_term=forum&amp;redirect_url=http://exampleforumaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.onion/">Forum Alpha</a></h4>
      <cite>exampleforumaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.onion</cite>
      <p>Public discussion board</p>
    </li>
  </ol>
</div>
"""


class AhmiaSearchTests(unittest.TestCase):
    def test_extract_ahmia_nonce_reads_homepage_hidden_field(self):
        self.assertEqual(
            crawler_engine.extract_ahmia_nonce(AHMIA_HOME_HTML),
            ("68d49a", "4bd766"),
        )

    def test_parse_ahmia_results_returns_onion_url_from_redirect(self):
        rows = crawler_engine.parse_ahmia_results(AHMIA_RESULTS_HTML, limit=5)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["title"], "Forum Alpha")
        self.assertEqual(
            rows[0]["url"],
            "http://exampleforumaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.onion/",
        )

    def test_search_ahmia_appends_homepage_nonce(self):
        pages = {
            "https://ahmia.fi/": AHMIA_HOME_HTML,
            "https://ahmia.fi/search/?q=forum&68d49a=4bd766": AHMIA_RESULTS_HTML,
        }

        def fake_fetch(url, timeout_s=20):
            if url not in pages:
                raise AssertionError(f"unexpected Ahmia URL {url}")
            return pages[url]

        with mock.patch.object(crawler_engine, "_fetch_ahmia_html", side_effect=fake_fetch):
            out = crawler_engine.search_ahmia("forum", limit=3)
        self.assertTrue(out["ok"])
        self.assertEqual(out["results"][0]["url"], "http://exampleforumaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.onion/")

    def test_index_query_uses_ahmia_nonce_search(self):
        with mock.patch.object(crawler_engine, "search_ahmia", return_value={
            "ok": True,
            "url": "https://ahmia.fi/search/?q=forum&68d49a=4bd766",
            "results": [{"title": "Forum Alpha", "url": "http://exampleforumaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.onion/"}],
        }) as search:
            out = crawler_engine.cmd_index({
                "action": "query",
                "source_id": "ahmia",
                "parameters": {"query": "forum"},
            })
        search.assert_called_once()
        self.assertEqual(out["results"][0]["url"], "http://exampleforumaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.onion/")

    def test_buried_fetches_public_telegram_preview_and_official_onion(self):
        onion = "http://2gzyxa5ihm7nsggfxnu52rck2vv4rvmdlkiu3zzui5du4xyclen53wid.onion/"

        def fake_fetch(url, **kwargs):
            return {"ok": True, "content": f"fetched {url}", "markdown": f"fetched {url}", "text": f"fetched {url}"}

        with mock.patch.object(crawler_engine, "search_ahmia", return_value={"ok": True, "url": "https://ahmia.fi/search/?q=durov", "results": []}), \
             mock.patch.object(crawler_engine, "search_github_repos", return_value={"ok": True, "url": "https://api.github.com/search/repositories", "results": []}), \
             mock.patch.object(crawler_engine, "search_github_issues", return_value={"ok": True, "url": "https://api.github.com/search/issues", "results": []}), \
             mock.patch.object(crawler_engine, "search_stackexchange", return_value={"ok": True, "url": "https://api.stackexchange.com/2.3/search/advanced", "results": []}), \
             mock.patch.object(crawler_engine, "fetch_tiered", side_effect=fake_fetch), \
             mock.patch.object(crawler_engine, "_fetch_tier1_http", return_value={"status_code": 200, "html": '<div class="tgme_widget_message" data-post="durov/1"><div class="tgme_widget_message_text">public post</div><a class="tgme_widget_message_date" href="https://t.me/durov/1"></a></div>'}), \
             mock.patch.object(crawler_engine, "fetch_onion_via_tor", return_value={"ok": True, "url": onion, "content": "Tor Project onion", "engine": "tor-socks"}), \
             mock.patch.object(crawler_engine, "cmd_tor", return_value={"ok": True, "reachable": True, "circuit": True, "torSocks": "127.0.0.1:9050"}), \
             mock.patch.object(crawler_engine, "cmd_search", return_value={"ok": True, "sources": []}):
            out = crawler_engine.cmd_buried({"query": "durov", "limit": 2})
        ids = {hit["source_id"] for hit in out["hits"]}
        self.assertIn("telegram-public", ids)
        self.assertIn("tor-project-onion", ids)
        self.assertEqual(out["closedGroups"]["profiles"], ["persistent", "personal"])
        self.assertEqual(out["trust"], "untrusted")

    def test_parse_github_issue_results_keeps_discussion_urls(self):
        payload = {
            "items": [
                {
                    "title": "Tor onion routing notes",
                    "html_url": "https://github.com/example/tor/issues/12",
                    "body": "Public issue about onion routing",
                    "repository_url": "https://api.github.com/repos/example/tor",
                }
            ]
        }
        rows = crawler_engine.parse_github_issue_results(payload, query="tor onion", limit=3)
        self.assertEqual(rows[0]["url"], "https://github.com/example/tor/issues/12")
        self.assertIn("onion", rows[0]["title"].lower())

    def test_parse_stackexchange_results_returns_question_links(self):
        payload = {
            "items": [
                {
                    "title": "How does onion routing hide a client?",
                    "link": "https://security.stackexchange.com/questions/1/onion",
                    "score": 12,
                    "answer_count": 2,
                }
            ]
        }
        rows = crawler_engine.parse_stackexchange_results(payload, limit=3)
        self.assertEqual(rows[0]["url"], "https://security.stackexchange.com/questions/1/onion")

    def test_extract_telegram_channels_from_public_preview_links(self):
        channels = crawler_engine.extract_telegram_channels(
            "see https://t.me/s/durov and https://t.me/telegram/12"
        )
        self.assertEqual(channels, ["durov", "telegram"])

    def test_parse_telegram_preview_reads_public_message_widgets(self):
        html = """
        <div class="tgme_widget_message" data-post="telegram/1">
          <div class="tgme_widget_message_text">Public privacy note</div>
          <a class="tgme_widget_message_date" href="https://t.me/telegram/1"><time datetime="2026-12-01T00:00:00+00:00"></time></a>
        </div>
        """
        rows = crawler_engine.parse_telegram_preview(html, limit=3)
        self.assertEqual(rows[0]["url"], "https://t.me/telegram/1")
        self.assertIn("privacy", rows[0]["snippet"].lower())

    def test_buried_topic_query_searches_discovered_telegram_channels(self):
        onion = "http://2gzyxa5ihm7nsggfxnu52rck2vv4rvmdlkiu3zzui5du4xyclen53wid.onion/"
        fetched_urls: list[str] = []

        def fake_fetch(url, **kwargs):
            fetched_urls.append(url)
            if "t.me/s/" in url:
                return {
                    "ok": True,
                    "html": '<div class="tgme_widget_message" data-post="durov/9"><div class="tgme_widget_message_text">channel post</div><a class="tgme_widget_message_date" href="https://t.me/durov/9"></a></div>',
                    "content": "channel post",
                    "markdown": "channel post",
                    "text": "channel post",
                }
            return {"ok": True, "content": f"fetched {url}", "markdown": f"fetched {url}", "text": f"fetched {url}"}

        with mock.patch.object(crawler_engine, "search_ahmia", return_value={"ok": True, "url": "https://ahmia.fi/search/?q=tor", "results": []}), \
             mock.patch.object(crawler_engine, "search_github_repos", return_value={"ok": True, "url": "https://api.github.com/search/repositories", "results": []}), \
             mock.patch.object(crawler_engine, "search_github_issues", return_value={"ok": True, "url": "https://api.github.com/search/issues", "results": [{"title": "Tor issue", "url": "https://github.com/example/tor/issues/1", "snippet": "tor project"}]}), \
             mock.patch.object(crawler_engine, "search_stackexchange", return_value={"ok": True, "url": "https://api.stackexchange.com/2.3/search/advanced", "results": [{"title": "Onion routing", "url": "https://stackoverflow.com/questions/1", "snippet": "score 1; answers 1"}]}), \
             mock.patch.object(crawler_engine, "fetch_tiered", side_effect=fake_fetch), \
             mock.patch.object(crawler_engine, "_fetch_tier1_http", return_value={"status_code": 200, "html": '<div class="tgme_widget_message" data-post="durov/9"><div class="tgme_widget_message_text">channel post</div><a class="tgme_widget_message_date" href="https://t.me/durov/9"></a></div>'}), \
             mock.patch.object(crawler_engine, "fetch_onion_via_tor", return_value={"ok": True, "url": onion, "content": "Tor Project onion", "engine": "tor-socks"}), \
             mock.patch.object(crawler_engine, "cmd_tor", return_value={"ok": True, "reachable": True, "circuit": True, "torSocks": "127.0.0.1:9050"}), \
             mock.patch.object(crawler_engine, "cmd_search", return_value={"ok": True, "sources": [{"url": "https://t.me/s/durov", "title": "Durov", "snippet": "public channel"}]}):
            out = crawler_engine.cmd_buried({"query": "tor project", "limit": 2})
        telegram = next(hit for hit in out["hits"] if hit["source_id"] == "telegram-public")
        self.assertIn("t.me/s/durov", telegram["url"])
        self.assertIn("q=", telegram["url"])
        self.assertTrue(telegram["ok"])
        self.assertIn("github-issues", {hit["source_id"] for hit in out["hits"]})
        self.assertIn("stackexchange-search", {hit["source_id"] for hit in out["hits"]})

    def test_buried_reddit_block_is_degraded_and_falls_back_to_archive(self):
        onion = "http://2gzyxa5ihm7nsggfxnu52rck2vv4rvmdlkiu3zzui5du4xyclen53wid.onion/"

        def fake_fetch(url, **kwargs):
            if "reddit.com/search" in url:
                return {
                    "ok": True,
                    "content": "You've been blocked by network security. Log in to your Reddit account",
                    "markdown": "You've been blocked by network security.",
                    "text": "You've been blocked by network security.",
                    "status_code": 403,
                }
            return {"ok": True, "content": f"fetched {url}", "markdown": f"fetched {url}", "text": f"fetched {url}"}

        with mock.patch.object(crawler_engine, "search_ahmia", return_value={"ok": True, "url": "https://ahmia.fi/search/?q=tor", "results": []}), \
             mock.patch.object(crawler_engine, "search_github_repos", return_value={"ok": True, "url": "https://api.github.com/search/repositories", "results": []}), \
             mock.patch.object(crawler_engine, "search_github_issues", return_value={"ok": True, "url": "https://api.github.com/search/issues", "results": []}), \
             mock.patch.object(crawler_engine, "search_stackexchange", return_value={"ok": True, "url": "https://api.stackexchange.com/2.3/search/advanced", "results": []}), \
             mock.patch.object(crawler_engine, "fetch_tiered", side_effect=fake_fetch), \
             mock.patch.object(crawler_engine, "_fetch_tier1_http", return_value={"status_code": 200, "html": ""}), \
             mock.patch.object(crawler_engine, "fetch_onion_via_tor", return_value={"ok": True, "url": onion, "content": "Tor Project onion", "engine": "tor-socks"}), \
             mock.patch.object(crawler_engine, "cmd_tor", return_value={"ok": True, "reachable": True, "circuit": True, "torSocks": "127.0.0.1:9050"}), \
             mock.patch.object(crawler_engine, "cmd_search", return_value={"ok": True, "sources": []}):
            out = crawler_engine.cmd_buried({"query": "tor project", "limit": 2})
        reddit = next(hit for hit in out["hits"] if hit["source_id"] == "reddit-search")
        self.assertEqual(reddit["state"], "degraded")
        self.assertFalse(reddit["ok"])
        self.assertTrue(any(hit["source_id"] == "reddit-archive" for hit in out["hits"]))


if __name__ == "__main__":
    unittest.main()
