"""Persistent source catalog and document index for Arc Crawler.

The module uses only the Python standard library. It stores source metadata,
retrieved document provenance, and refresh schedules in one SQLite database.
No fetch implementation or credential store belongs in this module.
"""
from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import threading
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

_DEFAULT_DB = Path.home() / ".arc" / "cache" / "arc-web-crawler" / "research-index.sqlite3"
_REFRESH_LOCK = threading.Lock()
_MAX_LIMIT = 100
_SENSITIVE_KEYS = (
    "api_key", "apikey", "access_token", "auth_token", "authorization",
    "cookie", "credential", "password", "secret", "session", "token",
)

# Query templates describe targeted API calls. Enabled API rows support catalog
# or health refreshes; automatic bulk commercial dataset downloads stay disabled.
_SOURCES: tuple[dict[str, Any], ...] = (
    {
        "id": "sec", "name": "SEC EDGAR APIs", "category": "financial",
        "url": "https://www.sec.gov/search-filings/edgar-application-programming-interfaces",
        "access_class": "public", "adapter": "api", "refresh_days": 1, "enabled": True,
        "query_template": "https://data.sec.gov/submissions/CIK{cik}.json",
        "notes": "Public filing and XBRL delta discovery. Do not download nightly bulk archives automatically.",
    },
    {
        "id": "bloomberg", "name": "Bloomberg BLPAPI", "category": "financial",
        "url": "https://professional.bloomberg.com/support/api-library/",
        "access_class": "subscription", "adapter": "subscription", "refresh_days": 30, "enabled": False,
        "query_template": None,
        "notes": "Entitled market-data connector. Enable only after subscription credentials are configured.",
    },
    {
        "id": "lseg", "name": "LSEG Data Platform", "category": "financial",
        "url": "https://developers.lseg.com/en/api-catalog/refinitiv-data-platform/refinitiv-data-platform-apis",
        "access_class": "subscription", "adapter": "subscription", "refresh_days": 30, "enabled": False,
        "query_template": None,
        "notes": "Entitled research and analytics connector. Monthly contract review; no bulk downloads.",
    },
    {
        "id": "pitchbook", "name": "PitchBook Direct Data", "category": "financial",
        "url": "https://pitchbook.com/products/direct-access-data",
        "access_class": "subscription", "adapter": "subscription", "refresh_days": 90, "enabled": False,
        "query_template": None,
        "notes": "Private-market feed requiring an active entitlement. Revalidate quarterly.",
    },
    {
        "id": "crossref", "name": "Crossref REST", "category": "research",
        "url": "https://www.crossref.org/documentation/retrieve-metadata/rest-api/",
        "access_class": "public", "adapter": "api", "refresh_days": 1, "enabled": True,
        "query_template": "https://api.crossref.org/works?query={query}&rows={limit}",
        "notes": "DOI metadata discovery only; source claims still require evidence verification.",
    },
    {
        "id": "unpaywall", "name": "Unpaywall API", "category": "research",
        "url": "https://unpaywall.org/products/api",
        "access_class": "account", "adapter": "api", "refresh_days": 1, "enabled": False,
        "query_template": "https://api.unpaywall.org/v2/{doi}?email={email}",
        "notes": "Per-DOI legal open-access resolution. The retired /v2/search endpoint is not used.",
    },
    {
        "id": "europe-pmc", "name": "Europe PMC REST", "category": "research",
        "url": "https://europepmc.org/RestfulWebService",
        "access_class": "public", "adapter": "api", "refresh_days": 1, "enabled": True,
        "query_template": "https://www.ebi.ac.uk/europepmc/webservices/rest/search?query={query}&format=json&pageSize={limit}",
        "notes": "Biomedical metadata and open full-text queries; use targeted deltas.",
    },
    {
        "id": "epo-ops", "name": "EPO OPS", "category": "patents",
        "url": "https://developers.epo.org/",
        "access_class": "account", "adapter": "api", "refresh_days": 1, "enabled": False,
        "query_template": "https://ops.epo.org/3.2/rest-services/published-data/search?q={query}",
        "notes": "OAuth patent bibliographic and legal-status connector. Enable with account credentials.",
    },
    {
        "id": "eu-ted", "name": "EU TED API", "category": "procurement",
        "url": "https://docs.ted.europa.eu/api/latest/index.html",
        "access_class": "public", "adapter": "api", "refresh_days": 1, "enabled": True,
        "query_template": "https://api.ted.europa.eu/v3/notices/search?query={query}&limit={limit}",
        "notes": "Targeted public procurement notice deltas; no unbounded dataset export.",
    },
    {
        "id": "sam-gov", "name": "SAM.gov Opportunities", "category": "procurement",
        "url": "https://open.gsa.gov/api/get-opportunities-public-api/",
        "access_class": "account", "adapter": "api", "refresh_days": 1, "enabled": False,
        "query_template": "https://api.sam.gov/opportunities/v2/search?api_key={api_key}&q={query}&limit={limit}",
        "notes": "Keyed US solicitation connector. Keep disabled until an API key is configured.",
    },
    {
        "id": "usaspending", "name": "USAspending", "category": "procurement",
        "url": "https://api.usaspending.gov/docs/",
        "access_class": "public", "adapter": "api", "refresh_days": 1, "enabled": True,
        "query_template": "https://api.usaspending.gov/api/v2/search/spending_by_award/",
        "notes": "Public award and spending deltas through bounded queries, not bulk downloads.",
    },
    {
        "id": "ofac", "name": "OFAC Sanctions List Service", "category": "sanctions",
        "url": "https://ofac.treasury.gov/sanctions-list-service",
        "access_class": "public", "adapter": "api", "refresh_days": 1, "enabled": True,
        "query_template": "https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.XML",
        "notes": "Public sanctions delta and daily reconciliation. Bulk exports require an explicit task.",
    },
    {
        "id": "doj-fcpa-2026", "name": "DOJ FCPA 2026", "category": "enforcement",
        "url": "https://www.justice.gov/criminal/criminal-fraud/case/related-enforcement-actions/2026",
        "access_class": "public", "adapter": "crawl", "refresh_days": 1, "enabled": True,
        "query_template": None,
        "notes": "Year-specific public enforcement crawl. Use a separate dated connector for backfill.",
    },
    {
        "id": "world-bank-debarment", "name": "World Bank debarment", "category": "sanctions",
        "url": "https://www.worldbank.org/en/projects-operations/procurement/debarred-firms",
        "access_class": "public", "adapter": "crawl", "refresh_days": 1, "enabled": True,
        "query_template": None,
        "notes": "Public debarment table with extraction health checks and daily diffs.",
    },
    {
        "id": "fatf", "name": "FATF monitored jurisdictions", "category": "sanctions",
        "url": "https://www.fatf-gafi.org/en/publications/High-risk-and-other-monitored-jurisdictions/call-for-action-october-2026.html",
        "access_class": "public", "adapter": "crawl", "refresh_days": 30, "enabled": True,
        "query_template": None,
        "notes": "Public risk-monitoring statements with plenary updates and monthly checks.",
    },
    {
        "id": "oecd", "name": "OECD Anti-Bribery Dashboard", "category": "enforcement",
        "url": "https://www.oecd.org/en/data/dashboards/oecd-anti-bribery-convention-country-monitoring-dashboard.html",
        "access_class": "public", "adapter": "crawl", "refresh_days": 30, "enabled": True,
        "query_template": None,
        "notes": "Public country-monitoring crawl after Working Group plenaries.",
    },
    {
        "id": "companies-house", "name": "Companies House PSC", "category": "registry",
        "url": "https://developer-specs.company-information.service.gov.uk/companies-house-public-data-api/reference/persons-with-significant-control/list?v=latest",
        "access_class": "account", "adapter": "api", "refresh_days": 1, "enabled": False,
        "query_template": "https://api.company-information.service.gov.uk/company/{company_number}/persons-with-significant-control",
        "notes": "Keyed beneficial-ownership declarations. Enable only with account credentials.",
    },
)


def _utc_datetime(value: datetime | str | None) -> datetime:
    """Return an aware UTC datetime; naive values are interpreted as UTC."""
    if value is None:
        return datetime.now(timezone.utc)
    if isinstance(value, str):
        value = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if not isinstance(value, datetime):
        raise TypeError("now must be a datetime, ISO timestamp, or None")
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def _iso_utc(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def _like(value: str) -> str:
    """Make a case-insensitive LIKE pattern with literal user wildcards."""
    escaped = value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return f"%{escaped}%"


def _bounded_limit(value: int | None) -> int:
    if value is None:
        return 10
    return max(0, min(_MAX_LIMIT, int(value)))


def _is_sensitive_key(key: str) -> bool:
    normalized = key.lower().replace("-", "_").replace(" ", "_")
    return any(part in normalized for part in _SENSITIVE_KEYS)


def _safe_metadata(value: Any) -> Any:
    """Redact credential-like metadata values before they reach persistent storage."""
    if isinstance(value, dict):
        return {
            str(key): "[redacted]" if _is_sensitive_key(str(key)) else _safe_metadata(item)
            for key, item in value.items()
        }
    if isinstance(value, (list, tuple)):
        return [_safe_metadata(item) for item in value]
    return value


def _document_url(value: str) -> str:
    """Remove fragments and credentials from a document URL before storage."""
    parts = urlsplit(value.strip())
    host = parts.netloc.rsplit("@", 1)[-1]
    query = [
        (key, "[redacted]" if _is_sensitive_key(key) else item)
        for key, item in parse_qsl(parts.query, keep_blank_values=True)
    ]
    return urlunsplit((parts.scheme, host, parts.path, urlencode(query), ""))


class SourceRegistry:
    """SQLite-backed source catalog, document index, and refresh scheduler."""

    def __init__(self, db_path: str | Path | None = None) -> None:
        configured = db_path if db_path is not None else os.environ.get("ARC_CRAWLER_INDEX")
        self.db_path = Path(configured).expanduser() if configured else _DEFAULT_DB
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._db_lock = threading.RLock()
        self._closed = False
        self._db = sqlite3.connect(self.db_path, timeout=30, check_same_thread=False)
        self._db.row_factory = sqlite3.Row
        self._db.execute("PRAGMA foreign_keys = ON")
        self._db.execute("PRAGMA journal_mode = WAL")
        self._create_schema()
        self._seed_sources()

    def _create_schema(self) -> None:
        with self._db:
            self._db.executescript(
                """
                CREATE TABLE IF NOT EXISTS sources (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    category TEXT NOT NULL,
                    url TEXT NOT NULL,
                    access_class TEXT NOT NULL CHECK (access_class IN ('public', 'account', 'subscription')),
                    adapter TEXT NOT NULL CHECK (adapter IN ('api', 'crawl', 'subscription')),
                    refresh_days REAL NOT NULL CHECK (refresh_days > 0),
                    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
                    query_template TEXT,
                    notes TEXT NOT NULL DEFAULT ''
                );

                CREATE TABLE IF NOT EXISTS documents (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
                    url TEXT NOT NULL,
                    title TEXT NOT NULL,
                    content TEXT NOT NULL,
                    content_hash TEXT NOT NULL,
                    fetched_at TEXT NOT NULL,
                    metadata_json TEXT NOT NULL DEFAULT '{}',
                    UNIQUE (source_id, content_hash)
                );

                CREATE TABLE IF NOT EXISTS refresh_state (
                    source_id TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
                    last_attempt TEXT,
                    last_success TEXT,
                    next_due TEXT,
                    last_error TEXT,
                    status TEXT NOT NULL DEFAULT 'pending',
                    failure_count INTEGER NOT NULL DEFAULT 0
                );

                CREATE INDEX IF NOT EXISTS documents_source_fetched
                    ON documents(source_id, fetched_at DESC);
                CREATE INDEX IF NOT EXISTS refresh_state_due
                    ON refresh_state(next_due);
                """
            )

    def _seed_sources(self) -> None:
        rows = [
            (
                source["id"], source["name"], source["category"], source["url"],
                source["access_class"], source["adapter"], source["refresh_days"],
                int(source["enabled"]), source["query_template"], source["notes"],
            )
            for source in _SOURCES
        ]
        with self._db:
            self._db.executemany(
                """
                INSERT OR IGNORE INTO sources (
                    id, name, category, url, access_class, adapter,
                    refresh_days, enabled, query_template, notes
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                rows,
            )
            self._db.executemany(
                "INSERT OR IGNORE INTO refresh_state (source_id) VALUES (?)",
                [(source["id"],) for source in _SOURCES],
            )

    @staticmethod
    def _source_dict(row: sqlite3.Row) -> dict[str, Any]:
        result = dict(row)
        result["enabled"] = bool(result["enabled"])
        return result

    def list_sources(
        self, query: str = "", category: str = "", include_disabled: bool = True
    ) -> list[dict[str, Any]]:
        """List catalog rows, optionally filtering by text, category, and enabled state."""
        clauses: list[str] = []
        parameters: list[Any] = []
        if category:
            clauses.append("category = ?")
            parameters.append(category)
        if not include_disabled:
            clauses.append("enabled = 1")
        if query:
            clauses.append(
                "(id LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\' OR "
                "category LIKE ? ESCAPE '\\' OR notes LIKE ? ESCAPE '\\')"
            )
            pattern = _like(query)
            parameters.extend((pattern, pattern, pattern, pattern))
        where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
        with self._db_lock:
            rows = self._db.execute(
                f"SELECT * FROM sources{where} ORDER BY name COLLATE NOCASE", parameters
            ).fetchall()
        return [self._source_dict(row) for row in rows]

    def search_sources(self, query: str, limit: int = 10) -> list[dict[str, Any]]:
        """Return a bounded list of sources matching a literal text query."""
        bounded = _bounded_limit(limit)
        if bounded == 0:
            return []
        return self.list_sources(query=query)[:bounded]

    def search_documents(self, query: str, limit: int = 10) -> list[dict[str, Any]]:
        """Search title, content, and URL with escaped LIKE patterns."""
        bounded = _bounded_limit(limit)
        if not query or bounded == 0:
            return []
        pattern = _like(query)
        with self._db_lock:
            rows = self._db.execute(
                """
                SELECT d.*, s.name AS source_name, s.category
                FROM documents AS d
                JOIN sources AS s ON s.id = d.source_id
                WHERE d.title LIKE ? ESCAPE '\\'
                   OR d.content LIKE ? ESCAPE '\\'
                   OR d.url LIKE ? ESCAPE '\\'
                ORDER BY d.fetched_at DESC, d.id DESC
                LIMIT ?
                """,
                (pattern, pattern, pattern, bounded),
            ).fetchall()
        results = []
        for row in rows:
            item = dict(row)
            item["metadata"] = json.loads(item["metadata_json"])
            results.append(item)
        return results

    @staticmethod
    def _empty_refresh_result() -> dict[str, Any]:
        return {
            "attempted": 0,
            "succeeded": 0,
            "failed": 0,
            "skipped": 0,
            "inserted": 0,
            "unchanged": 0,
            "already_running": False,
            "errors": [],
        }

    def _store_documents(
        self, source_id: str, documents: list[dict[str, Any]], fetched_at: str
    ) -> tuple[int, int]:
        inserted = 0
        unchanged = 0
        for document in documents:
            if not isinstance(document, dict):
                raise TypeError("fetcher documents must be dictionaries")
            url = document.get("url")
            title = document.get("title")
            content = document.get("content")
            if not isinstance(url, str) or not url.strip():
                raise ValueError("document url must be a non-empty string")
            if not isinstance(title, str):
                raise ValueError("document title must be a string")
            if not isinstance(content, str):
                raise ValueError("document content must be a string")
            content_hash = hashlib.sha256(content.encode("utf-8")).hexdigest()
            metadata = _safe_metadata(document.get("metadata") or {})
            metadata_json = json.dumps(
                metadata, ensure_ascii=False, sort_keys=True, separators=(",", ":"), default=str
            )
            cursor = self._db.execute(
                """
                INSERT OR IGNORE INTO documents (
                    source_id, url, title, content, content_hash, fetched_at, metadata_json
                ) VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    source_id, _document_url(url), title, content, content_hash,
                    fetched_at, metadata_json,
                ),
            )
            if cursor.rowcount == 1:
                inserted += 1
            else:
                unchanged += 1
        return inserted, unchanged

    def refresh_due(
        self,
        fetcher: Callable[[dict[str, Any]], list[dict[str, Any]]],
        now: datetime | str | None = None,
        force: bool = False,
        source_id: str | None = None,
    ) -> dict[str, Any]:
        """Fetch due sources and index their documents.

        Automatic runs require enabled rows whose next_due is empty or past.
        ``force=True`` bypasses both checks for an explicit manual refresh.
        Only one refresh call runs at a time in this Python process. An
        overlapping call returns immediately with ``already_running=True``.
        """
        current = _utc_datetime(now)
        timestamp = _iso_utc(current)
        result = self._empty_refresh_result()
        if not _REFRESH_LOCK.acquire(blocking=False):
            result["already_running"] = True
            return result
        try:
            if source_id is None:
                with self._db_lock:
                    rows = self._db.execute(
                        """
                        SELECT s.*, r.next_due, r.failure_count
                        FROM sources AS s
                        JOIN refresh_state AS r ON r.source_id = s.id
                        ORDER BY s.id
                        """
                    ).fetchall()
            else:
                with self._db_lock:
                    rows = self._db.execute(
                        """
                        SELECT s.*, r.next_due, r.failure_count
                        FROM sources AS s
                        JOIN refresh_state AS r ON r.source_id = s.id
                        WHERE s.id = ?
                        """,
                        (source_id,),
                    ).fetchall()
                if not rows:
                    result["skipped"] = 1
                    return result

            candidates: list[sqlite3.Row] = []
            for row in rows:
                if not force:
                    if not row["enabled"] or (
                        row["next_due"] is not None and row["next_due"] > timestamp
                    ):
                        result["skipped"] += 1
                        continue
                candidates.append(row)

            for row in candidates:
                source = self._source_dict(row)
                source.pop("next_due", None)
                source.pop("failure_count", None)
                failure_count = int(row["failure_count"])
                result["attempted"] += 1
                with self._db_lock, self._db:
                    self._db.execute(
                        """
                        UPDATE refresh_state
                        SET last_attempt = ?, last_error = NULL, status = 'running'
                        WHERE source_id = ?
                        """,
                        (timestamp, source["id"]),
                    )
                try:
                    documents = fetcher(source)
                    if not isinstance(documents, list):
                        raise TypeError("fetcher must return a list of document dictionaries")
                    with self._db_lock, self._db:
                        inserted, unchanged = self._store_documents(
                            source["id"], documents, timestamp
                        )
                        next_due = _iso_utc(current + timedelta(days=float(row["refresh_days"])))
                        self._db.execute(
                            """
                            UPDATE refresh_state
                            SET last_success = ?, next_due = ?, last_error = NULL,
                                status = 'success', failure_count = 0
                            WHERE source_id = ?
                            """,
                            (timestamp, next_due, source["id"]),
                        )
                    result["succeeded"] += 1
                    result["inserted"] += inserted
                    result["unchanged"] += unchanged
                except Exception as exc:
                    failure_count += 1
                    backoff_days = min(30, 2 ** min(failure_count - 1, 5))
                    next_due = _iso_utc(current + timedelta(days=backoff_days))
                    error = f"{type(exc).__name__}: {exc}"[:2000]
                    with self._db_lock, self._db:
                        self._db.execute(
                            """
                            UPDATE refresh_state
                            SET next_due = ?, last_error = ?, status = 'error',
                                failure_count = ?
                            WHERE source_id = ?
                            """,
                            (next_due, error, failure_count, source["id"]),
                        )
                    result["failed"] += 1
                    result["errors"].append({"source_id": source["id"], "error": error})
            return result
        finally:
            _REFRESH_LOCK.release()

    def stats(self) -> dict[str, Any]:
        """Return catalog, document, category, and refresh-state counts."""
        timestamp = _iso_utc(_utc_datetime(None))
        with self._db_lock:
            sources = self._db.execute("SELECT COUNT(*) FROM sources").fetchone()[0]
            enabled = self._db.execute("SELECT COUNT(*) FROM sources WHERE enabled = 1").fetchone()[0]
            documents = self._db.execute("SELECT COUNT(*) FROM documents").fetchone()[0]
            due = self._db.execute(
                """
                SELECT COUNT(*)
                FROM sources AS s
                JOIN refresh_state AS r ON r.source_id = s.id
                WHERE s.enabled = 1 AND (r.next_due IS NULL OR r.next_due <= ?)
                """,
                (timestamp,),
            ).fetchone()[0]
            failed = self._db.execute(
                "SELECT COUNT(*) FROM refresh_state WHERE status = 'error'"
            ).fetchone()[0]
            categories = {
                row["category"]: row["count"]
                for row in self._db.execute(
                    "SELECT category, COUNT(*) AS count FROM sources GROUP BY category"
                ).fetchall()
            }
        return {
            "sources": sources,
            "enabled_sources": enabled,
            "documents": documents,
            "due_sources": due,
            "failed_sources": failed,
            "by_category": categories,
        }

    def close(self) -> None:
        """Close the SQLite connection. Calling close more than once is safe."""
        if self._closed:
            return
        with self._db_lock:
            if not self._closed:
                self._db.close()
                self._closed = True
