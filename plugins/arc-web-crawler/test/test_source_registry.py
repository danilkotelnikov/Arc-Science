"""Unit tests for the persistent Arc Crawler source registry."""
from __future__ import annotations

import os
import sqlite3
import sys
import tempfile
import threading
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "py"))

from source_registry import SourceRegistry  # noqa: E402


class SourceRegistryTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.db_path = Path(self.temp_dir.name) / "research-index.sqlite3"
        self.env = mock.patch.dict(os.environ, {"ARC_CRAWLER_INDEX": str(self.db_path)})
        self.env.start()
        self.registry = SourceRegistry()

    def tearDown(self) -> None:
        self.registry.close()
        self.env.stop()
        self.temp_dir.cleanup()

    def refresh_state(self, source_id: str) -> sqlite3.Row:
        connection = sqlite3.connect(self.db_path)
        connection.row_factory = sqlite3.Row
        try:
            row = connection.execute(
                "SELECT * FROM refresh_state WHERE source_id = ?", (source_id,)
            ).fetchone()
            self.assertIsNotNone(row)
            return row
        finally:
            connection.close()

    def test_seed_upserts_changed_source_notes_on_existing_rows(self) -> None:
        connection = sqlite3.connect(self.db_path)
        try:
            connection.execute(
                "UPDATE sources SET notes = ? WHERE id = ?",
                ("stale ahmia notes", "ahmia"),
            )
            connection.commit()
        finally:
            connection.close()
        self.registry.close()
        self.registry = SourceRegistry()
        notes = next(row["notes"] for row in self.registry.list_sources() if row["id"] == "ahmia")
        self.assertNotEqual(notes, "stale ahmia notes")
        self.assertIn("nonce", notes.lower())

    def test_seed_has_exactly_42_specified_sources_with_primary_science_and_threat_intel_stack(self) -> None:
        sources = self.registry.list_sources()
        self.assertEqual(42, len(sources))
        self.assertEqual(
            {
                "sec", "bloomberg", "lseg", "pitchbook", "crossref",
                "unpaywall", "europe-pmc", "epo-ops", "eu-ted", "sam-gov",
                "usaspending", "ofac", "doj-fcpa-2026",
                "world-bank-debarment", "fatf", "oecd", "companies-house",
                "arxiv", "pubmed", "biorxiv", "medrxiv", "rcsb-pdb",
                "alphafold-db", "uniprot", "pubchem", "chembl",
                "clinicaltrials-gov", "opentargets", "nih-bioart",
                "offsitedark-tools", "darkwebinformer-rss",
                "darkwebinformer-ioc", "cisa-kev",
                "ahmia", "hn-algolia", "reddit-search", "github-search",
                "github-issues", "stackexchange-search",
                "archive-org", "telegram-public", "tor-project-onion",
            },
            {source["id"] for source in sources},
        )
        by_id = {source["id"]: source for source in sources}
        self.assertTrue(by_id["sec"]["enabled"])
        self.assertEqual("public", by_id["sec"]["access_class"])
        self.assertFalse(by_id["crossref"]["enabled"])
        self.assertIn("nonce", by_id["ahmia"]["notes"].lower())
        self.assertIn("403", by_id["reddit-search"]["notes"])
        for sci_id in (
            "europe-pmc", "arxiv", "pubmed", "biorxiv", "medrxiv", "rcsb-pdb",
            "alphafold-db", "uniprot", "pubchem", "chembl",
            "clinicaltrials-gov", "opentargets", "nih-bioart",
            "offsitedark-tools", "darkwebinformer-rss", "cisa-kev",
        ):
            self.assertTrue(by_id[sci_id]["enabled"], sci_id)
            self.assertEqual("public", by_id[sci_id]["access_class"], sci_id)
        for source_id in ("bloomberg", "lseg", "pitchbook", "darkwebinformer-ioc"):
            self.assertFalse(by_id[source_id]["enabled"])
            self.assertEqual("subscription", by_id[source_id]["access_class"])
        for source_id in ("unpaywall", "epo-ops", "sam-gov", "companies-house"):
            self.assertFalse(by_id[source_id]["enabled"])
            self.assertEqual("account", by_id[source_id]["access_class"])
        self.assertNotIn("/v2/search", by_id["unpaywall"]["query_template"])
        self.assertTrue(by_id["doj-fcpa-2026"]["url"].endswith("/2026"))
        self.assertTrue(all(source["url"].startswith(("https://", "http://")) for source in sources))
        self.assertTrue(all(source["refresh_days"] > 0 for source in sources))

    def test_seed_is_idempotent_across_reopen(self) -> None:
        self.registry.close()
        self.registry = SourceRegistry(str(self.db_path))
        self.assertEqual(42, len(self.registry.list_sources()))
        connection = sqlite3.connect(self.db_path)
        try:
            self.assertEqual(42, connection.execute("SELECT COUNT(*) FROM sources").fetchone()[0])
            self.assertEqual(42, connection.execute("SELECT COUNT(*) FROM refresh_state").fetchone()[0])
        finally:
            connection.close()

    def test_category_query_and_enabled_filters(self) -> None:
        research = self.registry.list_sources(category="research")
        self.assertEqual({"crossref", "unpaywall", "europe-pmc"}, {row["id"] for row in research})
        self.assertEqual(["SEC EDGAR APIs"], [row["name"] for row in self.registry.list_sources(query="edgar")])
        self.assertEqual([], self.registry.list_sources(query="%"))
        self.assertEqual([], self.registry.search_sources("_"))
        enabled = self.registry.list_sources(include_disabled=False)
        self.assertTrue(all(row["enabled"] for row in enabled))
        self.assertNotIn("bloomberg", {row["id"] for row in enabled})
        self.assertLessEqual(len(self.registry.search_sources("", limit=5)), 5)

    def test_paid_and_account_sources_are_not_fetched_automatically(self) -> None:
        fetched = []

        def fetcher(source):
            fetched.append(source["id"])
            return []

        self.registry.refresh_due(fetcher)
        self.assertNotIn("crossref", fetched)
        self.assertNotIn("bloomberg", fetched)
        self.assertNotIn("lseg", fetched)
        self.assertNotIn("pitchbook", fetched)
        self.assertNotIn("unpaywall", fetched)
        self.assertNotIn("epo-ops", fetched)
        self.assertNotIn("sam-gov", fetched)
        self.assertNotIn("companies-house", fetched)
        self.assertNotIn("subscription", {row["access_class"] for row in self.registry.list_sources(include_disabled=False)})

    def test_successful_fetch_stores_searchable_documents_and_provenance(self) -> None:
        fetched_at = datetime(2026, 12, 1, 1, 0, tzinfo=timezone.utc)
        seen = []

        def fetcher(source):
            seen.append(source)
            return [{
                "url": "https://example.test/filing#fragment",
                "title": "Example annual filing",
                "content": "Unique searchable financial statement text",
                "metadata": {"fixture": True, "api_token": "not-a-real-secret"},
            }]

        result = self.registry.refresh_due(fetcher, now=fetched_at, source_id="sec")
        self.assertEqual(1, result["attempted"])
        self.assertEqual(1, result["succeeded"])
        self.assertEqual(1, result["inserted"])
        self.assertEqual("sec", seen[0]["id"])
        rows = self.registry.search_documents("searchable financial")
        self.assertEqual(1, len(rows))
        row = rows[0]
        self.assertEqual("sec", row["source_id"])
        self.assertEqual("SEC EDGAR APIs", row["source_name"])
        self.assertEqual("financial", row["category"])
        self.assertEqual("Example annual filing", row["title"])
        self.assertEqual("2026-12-01T01:00:00Z", row["fetched_at"])
        self.assertEqual(64, len(row["content_hash"]))
        self.assertEqual(True, row["metadata"]["fixture"])
        self.assertNotIn("not-a-real-secret", row["metadata_json"])
        self.assertEqual(1, self.registry.stats()["documents"])
        state = self.refresh_state("sec")
        self.assertEqual("success", state["status"])
        self.assertEqual("2026-12-01T01:00:00Z", state["last_success"])
        self.assertEqual("2026-12-02T01:00:00Z", state["next_due"])

    def test_unchanged_forced_refresh_deduplicates_content(self) -> None:
        document = {
            "url": "https://example.test/unchanged",
            "title": "Unchanged",
            "content": "The same bytes on every refresh",
        }
        first = self.registry.refresh_due(lambda source: [document], source_id="sec")
        second = self.registry.refresh_due(lambda source: [document], source_id="sec", force=True)
        self.assertEqual(1, first["inserted"])
        self.assertEqual(0, second["inserted"])
        self.assertEqual(1, second["unchanged"])
        self.assertEqual(1, len(self.registry.search_documents("same bytes")))

    def test_force_bypasses_next_due(self) -> None:
        calls = []

        def fetcher(source):
            calls.append(source["id"])
            return [{
                "url": f"https://example.test/version-{len(calls)}",
                "title": "Versioned document",
                "content": f"Version {len(calls)}",
            }]

        self.registry.refresh_due(fetcher, source_id="sec")
        skipped = self.registry.refresh_due(fetcher, source_id="sec")
        forced = self.registry.refresh_due(fetcher, source_id="sec", force=True)
        self.assertEqual(0, skipped["attempted"])
        self.assertEqual(1, forced["attempted"])
        self.assertEqual(2, len(calls))
        self.assertEqual(2, len(self.registry.search_documents("Version")))

    def test_failure_records_exponential_backoff_capped_at_30_days(self) -> None:
        start = datetime(2026, 12, 1, tzinfo=timezone.utc)
        expected_days = (1, 2, 4, 8, 16, 30, 30)

        def failing_fetcher(source):
            raise RuntimeError("fixture fetch failure")

        for failure_count, days in enumerate(expected_days, start=1):
            result = self.registry.refresh_due(
                failing_fetcher, now=start, source_id="sec", force=True
            )
            self.assertEqual(1, result["failed"])
            state = self.refresh_state("sec")
            self.assertEqual("error", state["status"])
            self.assertEqual(failure_count, state["failure_count"])
            self.assertIn("fixture fetch failure", state["last_error"])
            next_due = datetime.fromisoformat(state["next_due"].replace("Z", "+00:00"))
            self.assertEqual(start + timedelta(days=days), next_due)

    def test_disabled_sources_are_skipped_without_force(self) -> None:
        called = []
        result = self.registry.refresh_due(
            lambda source: called.append(source["id"]), source_id="bloomberg"
        )
        self.assertEqual(0, result["attempted"])
        self.assertEqual(1, result["skipped"])
        self.assertEqual([], called)

    def test_overlapping_refresh_returns_without_fetching(self) -> None:
        entered = threading.Event()
        release = threading.Event()
        calls = []
        first_result = []

        def fetcher(source):
            calls.append(source["id"])
            if source["id"] == "sec":
                entered.set()
                self.assertTrue(release.wait(timeout=5))
            return []

        worker = threading.Thread(
            target=lambda: first_result.append(
                self.registry.refresh_due(fetcher, source_id="sec")
            )
        )
        worker.start()
        try:
            self.assertTrue(entered.wait(timeout=5))
            overlapping = self.registry.refresh_due(fetcher, source_id="crossref")
            self.assertTrue(overlapping["already_running"])
            self.assertEqual(0, overlapping["attempted"])
            self.assertEqual(["sec"], calls)
        finally:
            release.set()
            worker.join(timeout=5)
        self.assertFalse(worker.is_alive())
        self.assertEqual(1, first_result[0]["succeeded"])

    def test_document_like_wildcards_are_literal_and_limits_bounded(self) -> None:
        documents = [
            {"url": "https://example.test/percent", "title": "100% real", "content": "percent marker"},
            {"url": "https://example.test/wildcard", "title": "100X real", "content": "wildcard marker"},
            {"url": "https://example.test/under_score", "title": "under_score", "content": "literal_under marker"},
            {"url": "https://example.test/underXscore", "title": "underXscore", "content": "underx marker"},
        ]
        self.registry.refresh_due(lambda source: documents, source_id="sec")
        self.assertEqual(["percent marker"], [row["content"] for row in self.registry.search_documents("%")])
        self.assertEqual(["literal_under marker"], [row["content"] for row in self.registry.search_documents("_")])
        self.assertEqual([], self.registry.search_documents("marker", limit=0))
        self.assertLessEqual(len(self.registry.search_documents("marker", limit=10000)), 100)
        self.assertEqual([], self.registry.search_documents(""))

    def test_document_title_and_content_scrub_r007_secrets_and_luhn_pans_before_sqlite_write(self) -> None:
        secret = "sk-" + "proj-1234567890abcdefghijklmnop"
        pan = "4111" + "11111111" + "1111"
        documents = [{
            "url": "https://example.test/scrubbed-doc",
            "title": f"Filing header {secret}",
            "content": f"Body leak {secret} and card {pan} recorded",
            "metadata": {"note": f"inline {secret}"},
        }]
        res = self.registry.refresh_due(lambda source: documents, source_id="sec")
        self.assertEqual(1, res["inserted"])
        rows = self.registry.search_documents("Body leak")
        self.assertEqual(1, len(rows))
        self.assertNotIn(secret, rows[0]["title"])
        self.assertNotIn(secret, rows[0]["content"])
        self.assertNotIn(secret, rows[0]["metadata_json"])
        self.assertNotIn(pan, rows[0]["content"])
        self.assertIn("411111******1111", rows[0]["content"])


if __name__ == "__main__":
    unittest.main()
