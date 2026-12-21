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
        self.assertEqual(17, listed["stats"]["sources"])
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



if __name__ == "__main__":
    unittest.main()
